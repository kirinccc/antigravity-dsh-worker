/**
 * index.ts — the `dsh-worker` stdio MCP server.
 *
 * Registers 4 model-visible tools, 2 App-only tools and 2 MCP App resources, and
 * owns the `dsh_execute` pipeline: mutex -> Git baseline -> task spec -> dsh ->
 * deterministic gates -> compact receipt.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  DSH_HINT,
  DshNotFoundError,
  cleanAnsi,
  getDshVersion,
  killProcessTree,
  resolveDeepSeekApiKey,
  resolveDshRuntime,
  runHeadless,
  truncate,
  type DshRuntime,
  type HeadlessRunResult,
} from './dsh-adapter.js';
import {
  GatekeeperError,
  auditChanges,
  computeChangeSet,
  determineStatus,
  readFileDiff,
  runVerifyCommands,
  snapshotBaseline,
  type Baseline,
} from './gatekeeper.js';
import {
  DshExecuteInputSchema,
  DshExploreInputSchema,
  DshGetDashboardDataInputSchema,
  DshGetRunLogInputSchema,
  DshReadDiffInputSchema,
  DshStatusInputSchema,
  DshWaitInputSchema,
  DEVIATIONS_MAX,
  JSON_SCHEMAS,
  WORKER_SUMMARY_MAX,
  truncateText,
  type DshExecuteInput,
  type DshWaitInput,
  type EnvironmentStatus,
  type GateResult,
  type HistoryEntry,
  type LockStatusEntry,
  type OutOfScopeFile,
  type Receipt,
  type TaskStatus,
  type TouchedFile,
} from './schemas.js';
import { StateStore, classifyLock, newTaskId, resolveLockScopeDir } from './state-store.js';

/* -------------------------------------------------------------------------- */
/* Configuration                                                               */
/* -------------------------------------------------------------------------- */

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

export function resolveDefaultTimeoutSec(env: NodeJS.ProcessEnv = process.env): number {
  return Math.min(900, Math.max(30, intFromEnv(env, 'DSH_DEFAULT_TIMEOUT_SEC', 420)));
}

export function resolveDefaultWaitSec(env: NodeJS.ProcessEnv = process.env): number {
  return Math.min(165, Math.max(0, intFromEnv(env, 'DSH_DEFAULT_WAIT_SEC', 140)));
}

export function resolveIdleTimeoutSec(env: NodeJS.ProcessEnv = process.env): number {
  const value = intFromEnv(env, 'DSH_IDLE_TIMEOUT_SEC', 360);
  return value < 0 ? 0 : value;
}

export function resolveVerifyTimeoutSec(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(10, intFromEnv(env, 'DSH_VERIFY_TIMEOUT_SEC', 120));
}

export function resolveMaxRetainedRuns(env: NodeJS.ProcessEnv = process.env): number {
  const value = intFromEnv(env, 'DSH_MAX_RETAINED_RUNS', 200);
  return value < 0 ? 0 : value;
}

const SERVER_INFO = { name: 'dsh-worker', version: '1.4.0' } as const;
const UI_BASE = 'ui://dsh-worker';
const TASK_CARD_URI = `${UI_BASE}/task-card`;
const DASHBOARD_URI = `${UI_BASE}/dashboard`;
const MCP_APP_MIME = 'text/html;profile=mcp-app';

// `stateStore` is reassignable so tests can point it at an isolated data dir.
let stateStore: StateStore = new StateStore();

export function __setStateStoreForTests(next: StateStore): void {
  stateStore = next;
}
const DIST_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui');
const UI_DIR = fs.existsSync(DIST_DIR) ? DIST_DIR : path.join(process.cwd(), 'dist', 'ui');

/* -------------------------------------------------------------------------- */
/* Permission mode                                                             */
/* -------------------------------------------------------------------------- */

export type PermissionMode = 'workspace-write' | 'danger-full-access' | 'read-only';

const PERMISSION_MODES: readonly PermissionMode[] = [
  'workspace-write',
  'danger-full-access',
  'read-only',
];

/**
 * dsh sandbox preset for `dsh_execute`. Windows `workspace-write` ACLs block
 * `pytest` / `gradlew` self-checks, so the plugin is normally deployed with
 * `DSH_PERMISSION_MODE=danger-full-access` (still audited by the gatekeeper).
 * Missing or unknown values fall back to `workspace-write`.
 */
export function resolvePermissionMode(env: NodeJS.ProcessEnv = process.env): PermissionMode {
  const raw = env.DSH_PERMISSION_MODE?.trim();
  if (raw && (PERMISSION_MODES as readonly string[]).includes(raw)) {
    return raw as PermissionMode;
  }
  return 'workspace-write';
}

export function resolveMaxConcurrent(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DSH_MAX_CONCURRENT?.trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/* -------------------------------------------------------------------------- */
/* Active child tracking (signal cleanup)                                      */
/* -------------------------------------------------------------------------- */

/**
 * Every live dsh child PID. A set (not a single slot) so a background
 * `dsh_execute` and a concurrent `dsh_explore` never overwrite each other's
 * tracking, and one finishing run cannot clear the other's PID.
 */
const activePids = new Set<number>();
/** Maps active `task_id` -> `lock_scope_dir` so exit cleanup releases all repo locks. */
const activeLocks = new Map<string, string>();

let cleaningUp = false;

function cleanupOnExit(forceImmediate = false): void {
  if (cleaningUp) return;
  cleaningUp = true;
  for (const pid of activePids) killProcessTree(pid, process.platform, forceImmediate);
  activePids.clear();
  for (const [taskId, scopeDir] of activeLocks) {
    stateStore.releaseLock(taskId, scopeDir);
  }
  activeLocks.clear();
}

/* -------------------------------------------------------------------------- */
/* Small formatters                                                            */
/* -------------------------------------------------------------------------- */

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${minutes}m${rest.toFixed(0)}s`;
}

const STATUS_ICONS: Record<TaskStatus, string> = {
  done: 'OK',
  warn: 'WARN',
  failed: 'FAILED',
  blocked: 'BLOCKED',
  timeout: 'TIMEOUT',
  busy: 'BUSY',
  running: 'RUNNING',
};

function sanitizePromptLine(text: string, maxChars: number): string {
  const cleaned = text
    .replace(/[\r\n]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[&|^%$"'`<>;]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(cleaned, maxChars);
}

/** Windows cmd fallback hates these characters inside a command line. */
function needsSafeSpecCopy(specPath: string): boolean {
  return /[\r\n"&|^%$<>]/.test(specPath);
}

function copySpecToSafeLocation(specPath: string, taskId: string): string {
  const candidates = [
    path.join(os.tmpdir(), 'dsh-worker-specs'),
    path.join(stateStore.dataDir, 'tmp-specs'),
  ];
  for (const dir of candidates) {
    if (!needsSafeSpecCopy(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, `${taskId}.md`);
      fs.copyFileSync(specPath, target);
      return target;
    }
  }
  const fallbackDir = path.join(os.tmpdir(), 'dsh-worker-specs');
  fs.mkdirSync(fallbackDir, { recursive: true });
  const target = path.join(fallbackDir, `${taskId}.md`);
  fs.copyFileSync(specPath, target);
  return target;
}

function humanTouchedList(files: TouchedFile[], limit = 20): string {
  const lines: string[] = [];
  for (const file of files.slice(0, limit)) {
    const flags = [file.is_new ? 'NEW' : '', file.out_of_scope ? 'OUT-OF-SCOPE' : '']
      .filter(Boolean)
      .join(' ');
    lines.push(
      `  +${file.added} -${file.deleted} ${file.path}${flags ? ` [${flags}]` : ''}`,
    );
  }
  if (files.length > limit) lines.push(`  ... (${files.length - limit} more)`);
  return lines.join('\n');
}

/**
 * When stdout is empty the useful diagnostics sit at the END of stderr (dsh
 * bootstrap noise comes first), so keep complete trailing lines and mark the cut.
 */
function stderrTailSummary(rawStderr: string): string {
  const cleaned = cleanAnsi(rawStderr).trim();
  if (cleaned.length <= WORKER_SUMMARY_MAX) return cleaned;
  const marker = '...(tail)\n';
  const budget = WORKER_SUMMARY_MAX - marker.length;
  const lines = cleaned.split('\n');
  const picked: string[] = [];
  let used = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    const cost = line.length + (picked.length > 0 ? 1 : 0);
    if (used + cost > budget) break;
    picked.unshift(line);
    used += cost;
  }
  if (picked.length === 0) return marker + cleaned.slice(-budget);
  return marker + picked.join('\n');
}

function renderStatusText(status: EnvironmentStatus): string {
  const lines: string[] = [];
  lines.push('DSH Worker status');
  lines.push(
    `dsh: ${status.dsh.found ? `${status.dsh.version || 'unknown version'} (${status.dsh.path})` : 'NOT FOUND'}`,
  );
  if (!status.dsh.found && status.dsh.error) lines.push(`  error: ${status.dsh.error}`);
  lines.push(
    `node: ${status.node.version} ${status.node.ok ? '(ok)' : `(unsupported, requires ${status.node.required})`}`,
  );
  lines.push(
    `api_key: ${status.api_key.status}${status.api_key.source !== 'none' ? ` (source: ${status.api_key.source})` : ''}`,
  );
  lines.push(`base_url: ${status.base_url.status}`);
  lines.push(`permission_mode: ${status.permission_mode ?? 'workspace-write'}`);
  const allLocks = status.locks ?? (status.lock.task_id ? [status.lock] : []);
  const active = allLocks.filter((entry) => entry.busy);
  if (active.length === 0) {
    lines.push('lock: free (per-workspace concurrent)');
  } else {
    lines.push(`lock: BUSY (${active.length} active)`);
    for (const entry of active) {
      lines.push(`  - ${entry.task_id} (pid ${entry.pid}) ${entry.workspace_dir}`);
    }
  }
  lines.push(`data_dir: ${status.data_dir}`);
  const stats = status.stats;
  const passRate =
    stats.gate_runs > 0 ? `${Math.round((stats.gate_passed / stats.gate_runs) * 100)}%` : 'n/a';
  lines.push(
    `runs: ${stats.total} (done=${stats.done} warn=${stats.warn} failed=${stats.failed} ` +
      `timeout=${stats.timeout} blocked=${stats.blocked})`,
  );
  lines.push(`gates: ${stats.gate_passed}/${stats.gate_runs} passed (${passRate})`);
  lines.push(`delegated_time: ${formatDuration(stats.total_duration_sec)}`);
  if (status.recent.length > 0) {
    lines.push('recent:');
    for (const entry of status.recent) {
      lines.push(
        `  ${entry.finished_at.slice(0, 19)} ${STATUS_ICONS[entry.status] ?? entry.status} ` +
          `${entry.task_id} ${entry.title}`,
      );
    }
  } else {
    lines.push('recent: (no delegated runs yet)');
  }
  return lines.join('\n');
}

/* -------------------------------------------------------------------------- */
/* Tool definitions                                                            */
/* -------------------------------------------------------------------------- */

interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

const PANE_META = {
  ui: { resourceUri: DASHBOARD_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'DSH Worker' },
      { type: 'global', title: 'DSH Worker' },
    ],
  },
};

const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'dsh_status',
    title: 'DSH Worker status',
    description:
      'Check the DSH Worker environment: dsh binary and version, Node.js version, DEEPSEEK_API_KEY readiness (only set/missing, never the value), current task lock, run statistics and recent delegated runs.',
    inputSchema: JSON_SCHEMAS.dsh_status!,
    _meta: PANE_META,
  },
  {
    name: 'dsh_explore',
    title: 'Delegate read-only exploration to DSH',
    description:
      'Ask local DeepSeek Harness to explore the codebase in READ-ONLY mode and return a compressed summary (file paths, symbol signatures, call chains). The server verifies afterwards that no file was modified and prefixes a warning if anything changed. Use this instead of reading many files into the main model context.',
    inputSchema: JSON_SCHEMAS.dsh_explore!,
  },
  {
    name: 'dsh_execute',
    title: 'Delegate a coding task to DSH',
    description:
      'Delegate a concrete coding task to local DeepSeek Harness (dsh --profile headless). Writes task_spec.md, runs dsh in the workspace, then independently verifies with Git baselines, whitelist/test protection and the provided verify_cmds, and returns a compact structured receipt. If still running after wait_sec (default 140s), returns status="running" without killing dsh; call dsh_wait(task_id) to retrieve the final receipt.',
    inputSchema: JSON_SCHEMAS.dsh_execute!,
    _meta: { ui: { resourceUri: TASK_CARD_URI } },
  },
  {
    name: 'dsh_wait',
    title: 'Wait for a running DSH task or fetch its receipt',
    description:
      'Wait up to wait_sec (default 140s, 0 = immediate check) for a running dsh_execute task to finish and return its compact structured receipt, or read the saved receipt.json from disk if already completed. Use this whenever dsh_execute returns status="running" or after a client disconnect.',
    inputSchema: JSON_SCHEMAS.dsh_wait!,
    _meta: { ui: { resourceUri: TASK_CARD_URI } },
  },
  {
    name: 'dsh_read_diff',
    title: 'Inspect one file diff',
    description:
      'Return a truncated git diff for a single file (falls back to file content for untracked files). Use it selectively after a warn/failed/timeout receipt; never to re-read every changed file.',
    inputSchema: JSON_SCHEMAS.dsh_read_diff!,
  },
  {
    name: 'dsh_get_run_log',
    title: 'Read a full DSH run log (app only)',
    description:
      'App-only tool: return full.log (tail or complete) and receipt.json for a task_id. Not visible to the model, so opening huge logs costs no model tokens.',
    inputSchema: JSON_SCHEMAS.dsh_get_run_log!,
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'dsh_get_dashboard_data',
    title: 'Refresh dashboard data (app only)',
    description:
      'App-only tool: return the full environment/statistics/recent-run payload used by the DSH Worker dashboard refresh button.',
    inputSchema: JSON_SCHEMAS.dsh_get_dashboard_data!,
    _meta: { ui: { visibility: ['app'] } },
  },
];

const RESOURCE_DEFINITIONS = [
  {
    uri: TASK_CARD_URI,
    name: 'DSH Worker task card',
    description: 'Inline receipt card for a delegated dsh_execute run.',
    mimeType: MCP_APP_MIME,
    _meta: { ui: { prefersBorder: true } },
  },
  {
    uri: DASHBOARD_URI,
    name: 'DSH Worker dashboard',
    description: 'Environment health, statistics and recent delegated runs.',
    mimeType: MCP_APP_MIME,
    _meta: { ui: { prefersBorder: true } },
  },
];

/* -------------------------------------------------------------------------- */
/* Environment status                                                          */
/* -------------------------------------------------------------------------- */

let dshVersionCache: { value: string | null; at: number; key: string } | null = null;

function cachedDshVersion(runtime: DshRuntime): string | null {
  const key = runtime.display;
  const now = Date.now();
  if (dshVersionCache && dshVersionCache.key === key && now - dshVersionCache.at < 60000) {
    return dshVersionCache.value;
  }
  const value = getDshVersion(runtime);
  dshVersionCache = { value, at: now, key };
  return value;
}

export function collectEnvironmentStatus(limit = 10): EnvironmentStatus {
  let dsh: EnvironmentStatus['dsh'] = {
    found: false,
    path: '',
    version: '',
    source: '',
  };
  try {
    const runtime = resolveDshRuntime();
    dsh = {
      found: true,
      path: runtime.resolvedPath,
      version: cachedDshVersion(runtime) ?? '',
      source: runtime.source,
    };
  } catch (error) {
    dsh = {
      found: false,
      path: '',
      version: '',
      source: '',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const nodeVersion = process.versions.node;
  const major = Number.parseInt(nodeVersion.split('.')[0] ?? '0', 10);
  const minor = Number.parseInt(nodeVersion.split('.')[1] ?? '0', 10);
  const nodeOk = major >= 24 || (major === 22 && minor >= 19);

  const key = resolveDeepSeekApiKey();
  const rawLocks = stateStore.readAllLocks();
  const locks: LockStatusEntry[] = rawLocks.map(({ lock: entry }) => {
    const state = classifyLock(entry);
    return {
      busy: state === 'active',
      task_id: entry.task_id,
      pid: entry.pid,
      workspace_dir: entry.workspace_dir,
      ...(entry.lock_scope_dir ? { lock_scope_dir: entry.lock_scope_dir } : {}),
      started_at: entry.started_at,
      zombie: state !== 'active',
    };
  });
  const primaryLock: LockStatusEntry =
    locks.find((entry) => entry.busy) ??
    locks.find((entry) => entry.zombie) ?? { busy: false };

  return {
    permission_mode: resolvePermissionMode(),
    dsh,
    node: {
      version: nodeVersion,
      ok: nodeOk,
      required: '^22.19.0 || >=24.0.0',
    },
    api_key: {
      status: key.key ? 'set' : 'missing',
      source: key.source,
    },
    base_url: {
      status: process.env.DEEPSEEK_BASE_URL ? 'set' : 'missing',
    },
    lock: primaryLock,
    locks,
    max_concurrent: resolveMaxConcurrent(),
    data_dir: stateStore.dataDir,
    stats: stateStore.stats(),
    recent: stateStore.recent(limit),
  };
}

export function runStatus(): { status: EnvironmentStatus; text: string; structured: Record<string, unknown> } {
  const status = collectEnvironmentStatus(10);
  return {
    status,
    text: renderStatusText(status),
    structured: status as unknown as Record<string, unknown>,
  };
}

/* -------------------------------------------------------------------------- */
/* dsh_execute                                                                 */
/* -------------------------------------------------------------------------- */

export interface ProgressHooks {
  onProgress?: (progress: { progress: number; total?: number; message: string }) => void;
}

interface ExecuteOutcome {
  receipt: Receipt;
  text: string;
  structured: Record<string, unknown>;
}

function buildTaskSpecFile(
  input: DshExecuteInput,
  taskId: string,
  previousReceipt: Receipt | null,
  timeoutSec: number,
): string {
  const lines: string[] = [];
  lines.push(`# Task: ${input.title}`);
  lines.push('');
  lines.push(`- task_id: \`${taskId}\``);
  lines.push(`- workspace: \`${path.resolve(input.workspace_dir)}\``);
  lines.push(`- time_budget: ${timeoutSec}s`);
  lines.push('');
  lines.push('## Specification');
  lines.push('');
  lines.push(input.task_spec.trim());
  lines.push('');
  lines.push('## Delivery rules (enforced by an independent gatekeeper)');
  lines.push('');
  lines.push('1. Modify only files that are necessary for this task.');
  if (input.allowed_paths.length > 0) {
    lines.push(`2. The allowed path whitelist is: ${input.allowed_paths.join(', ')}.`);
    lines.push('   Changes outside that whitelist are reported as out of scope.');
  } else {
    lines.push('2. No path whitelist was supplied; keep changes minimal and inside the workspace.');
  }
  lines.push(
    input.protect_existing_tests
      ? '3. Do NOT modify or delete test files that already exist in the repository. You may add new test files.'
      : '3. Existing tests may be changed when the specification requires it.',
  );
  lines.push('4. Do NOT run `git commit`, `git reset`, `git checkout` or any history-changing command.');
  lines.push('5. If the requirements are contradictory or blocked, start the final reply with `BLOCKED:` and stop modifying files.');
  if (input.verify_cmds.length > 0) {
    lines.push(
      `6. These verification commands will be run by the gatekeeper afterwards: ${input.verify_cmds.join(' ; ')}`,
    );
  }
  lines.push(
    '7. Implement ONLY what the Specification asks for. Keep code concise; do NOT invent speculative shims or dual-naming hacks for imaginary "hidden tests".',
  );
  lines.push(
    '8. If shell/command execution is unavailable or unnecessary, finish all file edits cleanly and exit so the gatekeeper can run verify_cmds.',
  );
  lines.push(
    '9. Self-check circuit breaker: if a build/test failure repeats after 2 fix attempts (or depends on missing environment/requirements), STOP retrying immediately—keep your valid edits on disk and exit cleanly (or start your final reply with BLOCKED: explaining the root error) instead of burning the timeout.',
  );
  lines.push(
    '10. Stop-after-green budget discipline: once all requested edits are on disk and at most 1 quick targeted check succeeds (or no self-check is needed), STOP further edge-case audits, do NOT write ad-hoc temp smoke scripts or repeat test loops, and output your concise final summary immediately—the independent gatekeeper will run verify_cmds.',
  );
  if (previousReceipt) {
    lines.push('');
    lines.push('## Previous attempt (rework context)');
    lines.push('');
    lines.push(`- previous task_id: \`${previousReceipt.task_id}\``);
    lines.push(`- previous status: \`${previousReceipt.status}\``);
    if (previousReceipt.touched_files.length > 0) {
      lines.push(
        '- previous touched_files (already on disk; inspect/update instead of rewriting from scratch):',
      );
      for (const file of previousReceipt.touched_files.slice(0, 20)) {
        lines.push(`  - \`${file.path}\`${file.is_new ? ' [NEW]' : ''} (+${file.added} -${file.deleted})`);
      }
    }
    if (previousReceipt.status === 'timeout') {
      lines.push(
        '- The previous attempt timed out. Verify existing touched files above and complete only the remaining missing pieces or fix the failing gate.',
      );
    }
    if (previousReceipt.out_of_scope_files.length > 0) {
      lines.push('- previous out-of-scope records:');
      for (const entry of previousReceipt.out_of_scope_files) {
        lines.push(`  - \`${entry.path}\` (${entry.reason})`);
      }
    }
    const failedGates = previousReceipt.gate_results.filter((gate) => !gate.passed);
    if (failedGates.length > 0) {
      lines.push('- previous failed verification commands:');
      for (const gate of failedGates) {
        lines.push(`  - \`${gate.cmd}\` (exit ${gate.exit_code})`);
        if (gate.error_tail) {
          lines.push('    ```text');
          for (const tailLine of gate.error_tail.split('\n').slice(-15)) {
            lines.push(`    ${tailLine}`);
          }
          lines.push('    ```');
        }
      }
    }
    if (previousReceipt.worker_summary) {
      lines.push(`- previous worker summary: ${previousReceipt.worker_summary}`);
    }
    lines.push('');
    lines.push('Fix the problems above and complete the original task.');
  }
  return `${lines.join('\n')}\n`;
}

interface BuildDeviationsContext {
  timedOut: boolean;
  idleTimedOut: boolean;
  blocked: boolean;
  exitCode: number | null;
  spawnError: boolean;
  skippedVerify: boolean;
  timeoutRecoveredByGates: boolean;
}

function buildDeviations(
  receipt: Omit<Receipt, 'deviations_or_assumptions'>,
  ctx: BuildDeviationsContext,
): string {
  const parts: string[] = [];
  if (ctx.timedOut) {
    if (ctx.timeoutRecoveredByGates) {
      parts.push(
        'dsh hit timeout, but all verify_cmds passed with zero out-of-scope changes; verify touched files before accepting.',
      );
    } else {
      parts.push(
        ctx.idleTimedOut
          ? 'dsh was killed by the idle timeout (no output and no workspace change).'
          : 'dsh was killed after the total timeout.',
      );
    }
  } else if (ctx.spawnError) {
    parts.push('dsh process terminated abnormally without an exit code (spawn error or external signal).');
  } else if (ctx.exitCode !== 0) {
    parts.push(
      `dsh exited with non-zero exit code ${ctx.exitCode}.` +
        (ctx.skippedVerify ? ' Skipped verify_cmds because no files were modified.' : ''),
    );
  }
  if (ctx.blocked) parts.push('dsh reported BLOCKED: it needs clarification or is blocked.');
  if (receipt.head_changed) {
    parts.push('DSH changed HEAD (it ran a git commit); the commit was not authorized.');
  }
  if (receipt.out_of_scope_files.length > 0) {
    const paths = receipt.out_of_scope_files.map((entry) => `${entry.path} (${entry.reason})`);
    parts.push(`Out-of-scope changes: ${paths.join(', ')}.`);
  }
  const failedGates = receipt.gate_results.filter((gate) => !gate.passed);
  if (failedGates.length > 0) {
    parts.push(
      `Verification failed: ${failedGates.map((gate) => `${gate.cmd} (exit ${gate.exit_code})`).join(', ')}.`,
    );
  }
  return truncateText(parts.join(' '), DEVIATIONS_MAX);
}

function buildReceiptText(receipt: Receipt): string {
  const lines: string[] = [];
  lines.push(`DSH Worker receipt — ${STATUS_ICONS[receipt.status]}`);
  lines.push(`task_id: ${receipt.task_id}`);
  lines.push(`title: ${receipt.title}`);
  lines.push(`status: ${receipt.status}`);
  lines.push(`duration: ${formatDuration(receipt.duration_sec)}`);
  lines.push(`head_changed: ${receipt.head_changed}`);
  if (receipt.touched_files.length === 0) {
    lines.push('touched_files: none');
  } else {
    lines.push(`touched_files (${receipt.touched_files.length}):`);
    lines.push(humanTouchedList(receipt.touched_files));
  }
  if (receipt.out_of_scope_files.length > 0) {
    lines.push(
      `out_of_scope: ${receipt.out_of_scope_files.map((entry) => `${entry.path} (${entry.reason})`).join(', ')}`,
    );
  }
  if (receipt.gate_results.length > 0) {
    lines.push('gates:');
    for (const gate of receipt.gate_results) {
      lines.push(
        `  ${gate.passed ? '[pass]' : '[fail]'} ${gate.cmd} (${gate.duration_ms}ms, exit ${gate.exit_code})`,
      );
      if (!gate.passed && gate.error_tail) {
        const tailLines = gate.error_tail.split('\n').slice(-6);
        for (const tailLine of tailLines) lines.push(`    | ${tailLine}`);
      }
    }
  }
  if (receipt.worker_summary) {
    lines.push('worker_summary:');
    lines.push(receipt.worker_summary);
  }
  if (receipt.deviations_or_assumptions) {
    lines.push(`deviations: ${receipt.deviations_or_assumptions}`);
  }
  lines.push(`log: ${receipt.log_path}`);
  return lines.join('\n');
}

function busyReceipt(input: DshExecuteInput, lockTaskId: string, detail: string): ExecuteOutcome {
  const receipt: Receipt = {
    task_id: lockTaskId,
    title: input.title,
    status: 'busy',
    duration_sec: 0,
    head_changed: false,
    touched_files: [],
    out_of_scope_files: [],
    gate_results: [],
    worker_summary: '',
    deviations_or_assumptions: truncateText(detail, DEVIATIONS_MAX),
    log_path: '',
  };
  return {
    receipt,
    text: buildReceiptText(receipt),
    structured: receipt as unknown as Record<string, unknown>,
  };
}

interface RunningJob {
  taskId: string;
  title: string;
  workspaceDir: string;
  startedAt: number;
  timeoutSec: number;
  logPath: string;
  onProgress?: (progress: { progress: number; total?: number; message: string }) => void;
  promise: Promise<ExecuteOutcome>;
}

const activeJobs = new Map<string, RunningJob>();

function runningReceipt(
  job: { taskId: string; title: string; startedAt: number; logPath: string },
  waitSec: number,
): ExecuteOutcome {
  const durationSec = Math.round(((Date.now() - job.startedAt) / 1000) * 10) / 10;
  const receipt: Receipt = {
    task_id: job.taskId,
    title: job.title,
    status: 'running',
    duration_sec: durationSec,
    head_changed: false,
    touched_files: [],
    out_of_scope_files: [],
    gate_results: [],
    worker_summary: '',
    deviations_or_assumptions:
      `Still running in background after soft wait (${waitSec}s). ` +
      `Call dsh_wait({ task_id: "${job.taskId}" }) to continue waiting and fetch the final receipt.`,
    log_path: job.logPath,
  };
  return {
    receipt,
    text: buildReceiptText(receipt),
    structured: receipt as unknown as Record<string, unknown>,
  };
}

async function waitForJobOrSoftTimeout(
  job: RunningJob,
  waitSec: number,
  hooks: ProgressHooks = {},
): Promise<ExecuteOutcome> {
  const saved = stateStore.readReceipt(job.taskId);
  if (saved) {
    return {
      receipt: saved,
      text: buildReceiptText(saved),
      structured: saved as unknown as Record<string, unknown>,
    };
  }
  if (waitSec <= 0) {
    return runningReceipt(job, 0);
  }

  job.onProgress = hooks.onProgress;
  let timer: NodeJS.Timeout | null = null;
  try {
    const softTimeout = new Promise<ExecuteOutcome>((resolve) => {
      timer = setTimeout(() => {
        resolve(runningReceipt(job, waitSec));
      }, waitSec * 1000);
      timer.unref?.();
    });
    return await Promise.race([job.promise, softTimeout]);
  } finally {
    if (timer) clearTimeout(timer);
    if (job.onProgress === hooks.onProgress) {
      job.onProgress = undefined;
    }
  }
}

function collectRetryCreatedPaths(startTaskId: string | undefined, maxDepth = 10): string[] {
  const paths = new Set<string>();
  const visited = new Set<string>();
  let currentId = startTaskId;
  let depth = 0;
  while (currentId && depth < maxDepth && !visited.has(currentId)) {
    visited.add(currentId);
    const receipt = stateStore.readReceipt(currentId);
    if (!receipt) break;
    for (const file of receipt.touched_files) {
      if (file.is_new) paths.add(file.path);
    }
    currentId = receipt.retry_from_task_id;
    depth += 1;
  }
  return [...paths];
}

export async function runExecute(
  input: DshExecuteInput,
  hooks: ProgressHooks = {},
): Promise<ExecuteOutcome> {
  const workspaceDir = path.resolve(input.workspace_dir);
  if (!fs.existsSync(workspaceDir) || !fs.statSync(workspaceDir).isDirectory()) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `workspace_dir does not exist or is not a directory: ${workspaceDir}`,
    );
  }

  const timeoutSec = input.timeout_sec ?? resolveDefaultTimeoutSec();
  const waitSec = input.wait_sec ?? resolveDefaultWaitSec();
  const idleTimeoutSec = resolveIdleTimeoutSec();
  const verifyTimeoutSec = resolveVerifyTimeoutSec();

  const taskId = newTaskId();
  const lockScopeDir = resolveLockScopeDir(workspaceDir);
  const maxConcurrent = resolveMaxConcurrent();
  const lock = stateStore.tryAcquire(
    {
      task_id: taskId,
      pid: process.pid,
      workspace_dir: workspaceDir,
      lock_scope_dir: lockScopeDir,
      started_at: new Date().toISOString(),
      max_timeout_sec: timeoutSec,
      verify_budget_sec: input.verify_cmds.length * verifyTimeoutSec,
    },
    { maxConcurrent },
  );
  if (!lock.acquired) {
    if (lock.limitReached) {
      const holders = (lock.activeLocks ?? []).map((entry) => entry.task_id).join(', ');
      const holderId = lock.lock?.task_id ?? lock.activeLocks?.[0]?.task_id ?? 'unknown';
      const detail =
        `已达到最大并发上限 DSH_MAX_CONCURRENT=${maxConcurrent}` +
        (holders ? `（当前占用任务：${holders}）` : '') +
        '。请等待任意任务完成后重试。';
      return busyReceipt(input, holderId, detail);
    }
    const holderId = lock.lock?.task_id ?? 'unknown';
    const detail = `同一仓库（${lockScopeDir}）已有进行中任务 ${holderId}，不同仓库可直接并发。请等待该任务完成后重试。`;
    return busyReceipt(input, holderId, detail);
  }

  activeLocks.set(taskId, lockScopeDir);
  const startedAt = Date.now();
  let baseline: Baseline;
  let specPathForDsh: string;
  let runtime: DshRuntime;
  let previousReceipt: Receipt | null = null;
  const extraEnv: NodeJS.ProcessEnv = {};
  const logPath = stateStore.fullLogPath(taskId);

  try {
    stateStore.ensureRunDir(taskId);
    baseline = snapshotBaseline(workspaceDir);
    previousReceipt = input.retry_from_task_id
      ? stateStore.readReceipt(input.retry_from_task_id)
      : null;
    const specContent = buildTaskSpecFile(input, taskId, previousReceipt, timeoutSec);
    const specPath = stateStore.writeTaskSpec(taskId, specContent);
    specPathForDsh = needsSafeSpecCopy(specPath) ? copySpecToSafeLocation(specPath, taskId) : specPath;
    runtime = resolveDshRuntime();
    const apiKey = resolveDeepSeekApiKey();
    if (apiKey.key) extraEnv.DEEPSEEK_API_KEY = apiKey.key;
  } catch (error) {
    activeLocks.delete(taskId);
    stateStore.releaseLock(taskId, lockScopeDir);
    throw error;
  }

  const prompt =
    `Read the task specification file at ${specPathForDsh} and complete the task inside the current workspace. ` +
    'Do not run git commit. If requirements are contradictory or blocked, start your final reply with BLOCKED: and stop modifying files.';

  const job: RunningJob = {
    taskId,
    title: input.title,
    workspaceDir,
    startedAt,
    timeoutSec,
    logPath,
    onProgress: hooks.onProgress,
    promise: Promise.resolve(runningReceipt({ taskId, title: input.title, startedAt, logPath }, 0)),
  };

  job.promise = (async (): Promise<ExecuteOutcome> => {
    let spawnedPid: number | null = null;
    try {
      job.onProgress?.({ progress: 0, total: timeoutSec, message: `DSH delegated: ${input.title}` });

      const runResult: HeadlessRunResult = await runHeadless({
        runtime,
        workspaceDir,
        prompt,
        timeoutSec,
        idleTimeoutSec,
        logPath,
        permissionMode: resolvePermissionMode(),
        approvalPolicy: 'never',
        env: { ...process.env, ...extraEnv },
        onSpawn: (pid) => {
          spawnedPid = pid;
          activePids.add(pid);
        },
        onHeartbeat: ({ elapsedSec }) => {
          job.onProgress?.({
            progress: Math.round(elapsedSec),
            total: timeoutSec,
            message: `dsh running (${Math.round(elapsedSec)}s)`,
          });
        },
      });
      if (spawnedPid !== null) {
        activePids.delete(spawnedPid);
        spawnedPid = null;
      }

      const changeSet = computeChangeSet(workspaceDir, baseline);
      const audit = auditChanges(workspaceDir, changeSet, {
        allowedPaths: input.allowed_paths,
        protectExistingTests: input.protect_existing_tests,
        existingBefore: baseline.existingBefore,
        allowExistingTestPaths: collectRetryCreatedPaths(input.retry_from_task_id),
      });

      const timedOut = runResult.timedOut || runResult.idleTimedOut;
      const cleanedStdout = cleanAnsi(runResult.stdout).trim();
      const blocked = /^BLOCKED:/i.test(cleanedStdout);
      const spawnError = runResult.exitCode === null && !timedOut;
      const skippedVerify =
        !timedOut &&
        !blocked &&
        (spawnError || runResult.exitCode !== 0) &&
        changeSet.changes.size === 0 &&
        input.verify_cmds.length > 0;

      if (!skippedVerify && input.verify_cmds.length > 0) {
        job.onProgress?.({ progress: timeoutSec, total: timeoutSec, message: 'Running verification gates' });
      }
      const gateResults: GateResult[] = skippedVerify
        ? []
        : await runVerifyCommands(workspaceDir, input.verify_cmds, {
            timeoutSec: verifyTimeoutSec,
            onSpawn: (pid) => activePids.add(pid),
            onExit: (pid) => activePids.delete(pid),
          });

      const status = determineStatus({
        timedOut,
        blocked,
        exitCode: runResult.exitCode,
        gateResults,
        outOfScopeCount: audit.outOfScopeFiles.length,
        headChanged: changeSet.headChanged,
        spawnError,
        touchedCount: audit.touchedFiles.length,
      });
      const timeoutRecoveredByGates = timedOut && status === 'warn';

      const workerSummary = cleanedStdout
        ? truncateText(cleanedStdout, WORKER_SUMMARY_MAX)
        : stderrTailSummary(runResult.stderr);

      const durationSec = Math.round(((Date.now() - startedAt) / 1000) * 10) / 10;
      const receiptBase: Omit<Receipt, 'deviations_or_assumptions'> = {
        task_id: taskId,
        title: input.title,
        status,
        duration_sec: durationSec,
        head_changed: changeSet.headChanged,
        touched_files: audit.touchedFiles,
        out_of_scope_files: audit.outOfScopeFiles,
        gate_results: gateResults,
        worker_summary: workerSummary,
        log_path: runResult.logPath,
        ...(input.retry_from_task_id ? { retry_from_task_id: input.retry_from_task_id } : {}),
        ...(timedOut ? { timed_out: true } : {}),
      };
      const receipt: Receipt = {
        ...receiptBase,
        deviations_or_assumptions: buildDeviations(receiptBase, {
          timedOut,
          idleTimedOut: runResult.idleTimedOut,
          blocked,
          exitCode: runResult.exitCode,
          spawnError,
          skippedVerify,
          timeoutRecoveredByGates,
        }),
      };

      stateStore.writeReceipt(taskId, receipt);
      const historyEntry: HistoryEntry = {
        task_id: taskId,
        title: input.title,
        status,
        duration_sec: durationSec,
        workspace_dir: workspaceDir,
        finished_at: new Date().toISOString(),
        gate_passed: gateResults.filter((gate) => gate.passed).length,
        gate_total: gateResults.length,
        touched_count: audit.touchedFiles.length,
        out_of_scope_count: audit.outOfScopeFiles.length,
      };
      stateStore.appendHistory(historyEntry);
      stateStore.pruneOldRuns(resolveMaxRetainedRuns());

      return {
        receipt,
        text: buildReceiptText(receipt),
        structured: receipt as unknown as Record<string, unknown>,
      };
    } catch (error) {
      const durationSec = Math.round(((Date.now() - startedAt) / 1000) * 10) / 10;
      const errMsg = error instanceof Error ? error.message : String(error);
      const receipt: Receipt = {
        task_id: taskId,
        title: input.title,
        status: 'failed',
        duration_sec: durationSec,
        head_changed: false,
        touched_files: [],
        out_of_scope_files: [],
        gate_results: [],
        worker_summary: '',
        deviations_or_assumptions: truncateText(`Internal execution error: ${errMsg}`, DEVIATIONS_MAX),
        log_path: logPath,
      };
      stateStore.writeReceipt(taskId, receipt);
      stateStore.appendHistory({
        task_id: taskId,
        title: input.title,
        status: 'failed',
        duration_sec: durationSec,
        workspace_dir: workspaceDir,
        finished_at: new Date().toISOString(),
        gate_passed: 0,
        gate_total: 0,
        touched_count: 0,
        out_of_scope_count: 0,
      });
      stateStore.pruneOldRuns(resolveMaxRetainedRuns());
      return {
        receipt,
        text: buildReceiptText(receipt),
        structured: receipt as unknown as Record<string, unknown>,
      };
    } finally {
      activeJobs.delete(taskId);
      activeLocks.delete(taskId);
      if (spawnedPid !== null) {
        activePids.delete(spawnedPid);
        killProcessTree(spawnedPid);
        spawnedPid = null;
      }
      stateStore.releaseLock(taskId, lockScopeDir);
    }
  })();

  job.promise.catch(() => {
    /* errors are converted to failed receipts inside job.promise */
  });
  activeJobs.set(taskId, job);

  return await waitForJobOrSoftTimeout(job, waitSec, hooks);
}

export async function runWait(
  input: DshWaitInput,
  hooks: ProgressHooks = {},
): Promise<ExecuteOutcome> {
  const saved = stateStore.readReceipt(input.task_id);
  if (saved) {
    return {
      receipt: saved,
      text: buildReceiptText(saved),
      structured: saved as unknown as Record<string, unknown>,
    };
  }

  const waitSec = input.wait_sec ?? resolveDefaultWaitSec();
  const activeJob = activeJobs.get(input.task_id);
  if (activeJob) {
    return await waitForJobOrSoftTimeout(activeJob, waitSec, hooks);
  }

  const lockEntry = stateStore.findLockByTaskId(input.task_id);
  const lock = lockEntry?.lock;
  if (lock && classifyLock(lock) === 'active') {
    const startedAt = Number.isFinite(Date.parse(lock.started_at)) ? Date.parse(lock.started_at) : Date.now();
    const deadline = Date.now() + waitSec * 1000;
    let lockLost = false;
    while (Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, Math.max(50, remainingMs))));
      const laterReceipt = stateStore.readReceipt(input.task_id);
      if (laterReceipt) {
        return {
          receipt: laterReceipt,
          text: buildReceiptText(laterReceipt),
          structured: laterReceipt as unknown as Record<string, unknown>,
        };
      }
      const currentLock = stateStore.findLockByTaskId(input.task_id)?.lock;
      if (!currentLock || classifyLock(currentLock) !== 'active') {
        lockLost = true;
        break;
      }
      hooks.onProgress?.({
        progress: Math.round((Date.now() - startedAt) / 1000),
        total: lock.max_timeout_sec,
        message: `waiting for ${input.task_id}`,
      });
    }
    if (lockLost) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const finalCheck = stateStore.readReceipt(input.task_id);
    if (finalCheck) {
      return {
        receipt: finalCheck,
        text: buildReceiptText(finalCheck),
        structured: finalCheck as unknown as Record<string, unknown>,
      };
    }
    if (lockLost) {
      const durationSec = Math.round(((Date.now() - startedAt) / 1000) * 10) / 10;
      const crashedReceipt: Receipt = {
        task_id: input.task_id,
        title: input.task_id,
        status: 'failed',
        duration_sec: durationSec,
        head_changed: false,
        touched_files: [],
        out_of_scope_files: [],
        gate_results: [],
        worker_summary: '',
        deviations_or_assumptions:
          'Background run process exited unexpectedly without writing receipt.json. Inspect full.log or retry.',
        log_path: stateStore.fullLogPath(input.task_id),
      };
      return {
        receipt: crashedReceipt,
        text: buildReceiptText(crashedReceipt),
        structured: crashedReceipt as unknown as Record<string, unknown>,
      };
    }
    return runningReceipt(
      {
        taskId: input.task_id,
        title: input.task_id,
        startedAt,
        logPath: stateStore.fullLogPath(input.task_id),
      },
      waitSec,
    );
  }

  throw new McpError(
    ErrorCode.InvalidParams,
    `No active run or saved receipt found for task_id: ${input.task_id}`,
  );
}

/* -------------------------------------------------------------------------- */
/* dsh_explore                                                                 */
/* -------------------------------------------------------------------------- */

export interface ExploreOutcome {
  text: string;
  structured: Record<string, unknown>;
}

function readActiveLockTaskId(lockScopeDir: string): string | null {
  const existing = stateStore.readLock(lockScopeDir);
  return existing && classifyLock(existing) === 'active' ? existing.task_id : null;
}

export async function runExplore(input: {
  workspace_dir: string;
  question: string;
  scope_paths?: string[];
  max_chars?: number;
  timeout_sec?: number;
}, hooks: ProgressHooks = {}): Promise<ExploreOutcome> {
  const workspaceDir = path.resolve(input.workspace_dir);
  if (!fs.existsSync(workspaceDir)) {
    throw new McpError(ErrorCode.InvalidParams, `workspace_dir does not exist: ${workspaceDir}`);
  }
  const maxChars = input.max_chars ?? 1800;
  const timeoutSec = input.timeout_sec ?? 120;
  const scope = (input.scope_paths ?? []).map((entry) => sanitizePromptLine(entry, 200)).filter(Boolean);

  const lockScopeDir = resolveLockScopeDir(workspaceDir);
  const concurrentBefore = readActiveLockTaskId(lockScopeDir);
  const baseline = snapshotBaseline(workspaceDir);
  const taskId = newTaskId();
  const runtime = resolveDshRuntime();
  const apiKey = resolveDeepSeekApiKey();
  const extraEnv: NodeJS.ProcessEnv = {};
  if (apiKey.key) extraEnv.DEEPSEEK_API_KEY = apiKey.key;

  const prompt = sanitizePromptLine(
    'Read-only exploration. Do not modify, create or delete any file; do not run write commands or git commands that change state. ' +
      (scope.length > 0 ? `Focus on: ${scope.join(', ')}. ` : '') +
      `Question: ${input.question}`,
    1500,
  );

  stateStore.ensureRunDir(taskId);
  hooks.onProgress?.({ progress: 0, total: timeoutSec, message: 'Read-only dsh exploration' });
  let spawnedPid: number | null = null;
  let runResult: HeadlessRunResult;
  try {
    runResult = await runHeadless({
      runtime,
      workspaceDir,
      prompt,
      timeoutSec,
      idleTimeoutSec: resolveIdleTimeoutSec(),
      logPath: stateStore.fullLogPath(taskId),
      permissionMode: 'read-only',
      approvalPolicy: 'never',
      env: { ...process.env, ...extraEnv },
      onSpawn: (pid) => {
        spawnedPid = pid;
        activePids.add(pid);
      },
      onHeartbeat: ({ elapsedSec }) => {
        hooks.onProgress?.({
          progress: Math.round(elapsedSec),
          total: timeoutSec,
          message: `dsh exploring (${Math.round(elapsedSec)}s)`,
        });
      },
    });
  } finally {
    // Only ever drop our own PID: a concurrent dsh_execute keeps its tracking.
    if (spawnedPid !== null) {
      activePids.delete(spawnedPid);
      spawnedPid = null;
    }
  }

  const concurrentAfter = readActiveLockTaskId(lockScopeDir);
  const concurrentTaskId = concurrentBefore ?? concurrentAfter;
  const changeSet = computeChangeSet(workspaceDir, baseline);
  const violations = [...changeSet.changes.keys()].map((entry) => entry.replace(/\\/g, '/')).sort();
  let output = cleanAnsi(runResult.stdout).trim();
  if (!output) {
    const stderr = cleanAnsi(runResult.stderr).trim();
    output = stderr ? `[dsh produced no final answer; stderr follows]\n${stderr}` : '(empty result)';
  }
  output = truncate(output, maxChars);

  const warning =
    violations.length > 0
      ? concurrentTaskId
        ? `[NOTE: concurrent dsh_execute (${concurrentTaskId}) active in this repo; detected file changes may come from that task: ${violations.join(', ')}]\n\n`
        : `[WARNING: READ-ONLY VIOLATION] The exploration task changed files: ${violations.join(', ')}. ` +
          'Treat the result as untrusted and inspect these files yourself.\n\n'
      : '';

  const text = truncate(`${warning}${output}`, maxChars + 400);
  const structured: Record<string, unknown> = {
    task_id: taskId,
    workspace_dir: workspaceDir,
    question: input.question,
    read_only_violations: violations,
    ...(concurrentTaskId ? { concurrent_execute_task_id: concurrentTaskId } : {}),
    exit_code: runResult.exitCode,
    timed_out: runResult.timedOut || runResult.idleTimedOut,
    duration_sec: Math.round((runResult.durationMs / 1000) * 10) / 10,
    output,
    log_path: runResult.logPath,
  };
  return { text, structured };
}

/* -------------------------------------------------------------------------- */
/* dsh_read_diff                                                               */
/* -------------------------------------------------------------------------- */

export function runReadDiff(input: {
  workspace_dir: string;
  file_path: string;
  max_lines?: number;
}): { text: string; structured: Record<string, unknown> } {
  const workspaceDir = path.resolve(input.workspace_dir);
  if (!fs.existsSync(workspaceDir)) {
    throw new McpError(ErrorCode.InvalidParams, `workspace_dir does not exist: ${workspaceDir}`);
  }
  let fileDiff;
  try {
    fileDiff = readFileDiff(workspaceDir, input.file_path, input.max_lines ?? 160);
  } catch (error) {
    if (error instanceof GatekeeperError) {
      throw new McpError(ErrorCode.InvalidParams, error.message);
    }
    throw error;
  }
  const header =
    fileDiff.source === 'none'
      ? `No diff and no file content for ${fileDiff.file_path}`
      : `${fileDiff.file_path} (${fileDiff.total_lines} lines${fileDiff.truncated ? ', truncated' : ''})`;
  const text = `${header}\n\n${fileDiff.diff}`.trim();
  return {
    text,
    structured: {
      file_path: fileDiff.file_path,
      diff: fileDiff.diff,
      total_lines: fileDiff.total_lines,
      truncated: fileDiff.truncated,
      source: fileDiff.source,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* App-only tools                                                              */
/* -------------------------------------------------------------------------- */

const MAX_LOG_BYTES = 400_000;
const LOG_TEXT_PREVIEW_CHARS = 8_000;

export function runGetRunLog(input: {
  task_id: string;
  tail_lines?: number;
  full?: boolean;
}): { text: string; structured: Record<string, unknown> } {
  const taskId = input.task_id;
  const logFile = stateStore.fullLogPath(taskId);
  if (!fs.existsSync(logFile)) {
    throw new McpError(ErrorCode.InvalidParams, `Unknown task_id: ${taskId}`);
  }
  const receipt = stateStore.readReceipt(taskId);
  const log = stateStore.readLog(taskId, input.tail_lines ?? 400, input.full ?? false, MAX_LOG_BYTES);
  const preview =
    log.text.length > LOG_TEXT_PREVIEW_CHARS
      ? `...(preview tail)\n${log.text.slice(-LOG_TEXT_PREVIEW_CHARS)}`
      : log.text;
  const text = [
    `task_id: ${taskId}`,
    `receipt: ${receipt ? receipt.status : 'missing'}`,
    `log_lines: ${log.totalLines}`,
    `truncated: ${log.truncated}`,
    '',
    preview,
  ].join('\n');
  return {
    text,
    structured: {
      task_id: taskId,
      receipt,
      log: log.text,
      log_total_lines: log.totalLines,
      truncated: log.truncated,
    },
  };
}

export function runGetDashboardData(input: { limit?: number }): {
  text: string;
  structured: Record<string, unknown>;
} {
  const status = collectEnvironmentStatus(input.limit ?? 10);
  return {
    text: renderStatusText(status),
    structured: status as unknown as Record<string, unknown>,
  };
}

/* -------------------------------------------------------------------------- */
/* MCP server wiring                                                           */
/* -------------------------------------------------------------------------- */

function resourcePayload(uri: string): string {
  const file = uri === TASK_CARD_URI ? 'task-card.html' : 'dashboard.html';
  const absolute = path.join(UI_DIR, file);
  try {
    return fs.readFileSync(absolute, 'utf8');
  } catch {
    throw new McpError(
      ErrorCode.InternalError,
      `MCP App UI asset missing: ${absolute}. Run "npm run build" in mcp-server/.`,
    );
  }
}

function toCallToolResult(outcome: { text: string; structured: Record<string, unknown> }): CallToolResult {
  return {
    content: [{ type: 'text', text: outcome.text }],
    structuredContent: outcome.structured,
  };
}

export function createServer(): Server {
  const server = new Server(SERVER_INFO, {
    capabilities: {
      tools: {},
      resources: {},
    },
    instructions:
      'DSH Worker delegates heavy coding tasks to a local DeepSeek Harness process and verifies results deterministically. ' +
      'Prefer dsh_explore for read-only codebase reconnaissance and dsh_execute for multi-file changes, refactors and test fixes. ' +
      'When dsh_execute returns status="running", call dsh_wait(task_id) to continue waiting for and retrieve the final receipt.',
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema as { type: 'object' },
      ...(tool._meta ? { _meta: tool._meta } : {}),
    })),
  }));

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: RESOURCE_DEFINITIONS,
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    if (!RESOURCE_DEFINITIONS.some((resource) => resource.uri === uri)) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown resource uri: ${uri}`);
    }
    return {
      contents: [
        {
          uri,
          mimeType: MCP_APP_MIME,
          text: resourcePayload(uri),
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: rawArguments } = request.params;
    const args = (rawArguments ?? {}) as Record<string, unknown>;

    const progressToken = extra._meta?.progressToken;
    const sendProgress = (progress: number, message: string, total?: number): void => {
      if (progressToken === undefined) return;
      void extra
        .sendNotification({
          method: 'notifications/progress',
          params: {
            progressToken,
            progress,
            ...(total !== undefined ? { total } : {}),
            message,
          },
        })
        .catch(() => {
          /* progress is best-effort */
        });
    };

    switch (name) {
      case 'dsh_status': {
        const parsed = DshStatusInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new McpError(ErrorCode.InvalidParams, parsed.error.message);
        }
        return toCallToolResult(runStatus());
      }
      case 'dsh_explore': {
        const parsed = DshExploreInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new McpError(ErrorCode.InvalidParams, parsed.error.message);
        }
        return toCallToolResult(
          await runExplore(parsed.data, {
            onProgress: ({ progress, total, message }) => sendProgress(progress, message, total),
          }),
        );
      }
      case 'dsh_execute': {
        const parsed = DshExecuteInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new McpError(ErrorCode.InvalidParams, parsed.error.message);
        }
        return toCallToolResult(
          await runExecute(parsed.data, {
            onProgress: ({ progress, total, message }) => sendProgress(progress, message, total),
          }),
        );
      }
      case 'dsh_wait': {
        const parsed = DshWaitInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new McpError(ErrorCode.InvalidParams, parsed.error.message);
        }
        return toCallToolResult(
          await runWait(parsed.data, {
            onProgress: ({ progress, total, message }) => sendProgress(progress, message, total),
          }),
        );
      }
      case 'dsh_read_diff': {
        const parsed = DshReadDiffInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new McpError(ErrorCode.InvalidParams, parsed.error.message);
        }
        return toCallToolResult(runReadDiff(parsed.data));
      }
      case 'dsh_get_run_log': {
        const parsed = DshGetRunLogInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new McpError(ErrorCode.InvalidParams, parsed.error.message);
        }
        return toCallToolResult(runGetRunLog(parsed.data));
      }
      case 'dsh_get_dashboard_data': {
        const parsed = DshGetDashboardDataInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new McpError(ErrorCode.InvalidParams, parsed.error.message);
        }
        const status = collectEnvironmentStatus(parsed.data.limit);
        return {
          content: [{ type: 'text', text: renderStatusText(status) }],
          structuredContent: status as unknown as Record<string, unknown>,
        };
      }
      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }
  });

  return server;
}

export async function main(): Promise<void> {
  stateStore.ensure();
  stateStore.pruneOldRuns(resolveMaxRetainedRuns());
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      cleanupOnExit(true);
      process.exit(0);
    });
  }
  process.on('uncaughtException', (error) => {
    cleanupOnExit(true);
    console.error(`dsh-worker: uncaught exception: ${error.message}`);
    process.exit(1);
  });
  const onPipeClosed = (): void => {
    cleanupOnExit(true);
    process.exit(0);
  };
  process.stdin.on('end', onPipeClosed);
  process.stdin.on('close', onPipeClosed);

  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('dsh-worker: MCP server ready on stdio');
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  void main().catch((error: unknown) => {
    cleanupOnExit(true);
    console.error(`dsh-worker: failed to start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

export { DSH_HINT, DshNotFoundError };
export type { OutOfScopeFile, Receipt, TaskStatus };
