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
  DEVIATIONS_MAX,
  JSON_SCHEMAS,
  WORKER_SUMMARY_MAX,
  truncateText,
  type DshExecuteInput,
  type EnvironmentStatus,
  type GateResult,
  type HistoryEntry,
  type OutOfScopeFile,
  type Receipt,
  type TaskStatus,
  type TouchedFile,
} from './schemas.js';
import { StateStore, classifyLock, newTaskId } from './state-store.js';

/* -------------------------------------------------------------------------- */
/* Configuration                                                               */
/* -------------------------------------------------------------------------- */

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

const SERVER_INFO = { name: 'dsh-worker', version: '1.0.0' } as const;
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

const DEFAULT_TIMEOUT_SEC = intFromEnv('DSH_DEFAULT_TIMEOUT_SEC', 180);
const IDLE_TIMEOUT_SEC = intFromEnv('DSH_IDLE_TIMEOUT_SEC', 180);
const VERIFY_TIMEOUT_SEC = intFromEnv('DSH_VERIFY_TIMEOUT_SEC', 120);

/* -------------------------------------------------------------------------- */
/* Active child tracking (signal cleanup)                                      */
/* -------------------------------------------------------------------------- */

let activeChildPid: number | null = null;
let activeTaskId: string | null = null;

function cleanupOnExit(): void {
  if (activeChildPid) {
    killProcessTree(activeChildPid);
    activeChildPid = null;
  }
  if (activeTaskId) {
    stateStore.releaseLock(activeTaskId);
    activeTaskId = null;
  }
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
  const dir = path.join(os.tmpdir(), 'dsh-worker-specs');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${taskId}.md`);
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
  lines.push(
    `lock: ${status.lock.busy ? `BUSY by ${status.lock.task_id} (pid ${status.lock.pid})` : 'free'}`,
  );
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
      'Delegate a concrete coding task to local DeepSeek Harness (dsh --profile headless). Writes task_spec.md, runs dsh in the workspace, then independently verifies with Git baselines, whitelist/test protection and the provided verify_cmds, and returns a compact structured receipt. The model gets the receipt, not the whole diff.',
    inputSchema: JSON_SCHEMAS.dsh_execute!,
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
  const lock = stateStore.readLock();
  const lockState = lock ? classifyLock(lock) : null;

  return {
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
    lock: lock
      ? {
          busy: lockState === 'active',
          task_id: lock.task_id,
          pid: lock.pid,
          workspace_dir: lock.workspace_dir,
          started_at: lock.started_at,
          zombie: lockState !== 'active',
        }
      : { busy: false },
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
  onProgress?: (progress: { progress: number; message: string }) => void;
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
): string {
  const lines: string[] = [];
  lines.push(`# Task: ${input.title}`);
  lines.push('');
  lines.push(`- task_id: \`${taskId}\``);
  lines.push(`- workspace: \`${path.resolve(input.workspace_dir)}\``);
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
  if (previousReceipt) {
    lines.push('');
    lines.push('## Previous attempt (rework context)');
    lines.push('');
    lines.push(`- previous task_id: \`${previousReceipt.task_id}\``);
    lines.push(`- previous status: \`${previousReceipt.status}\``);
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

function buildDeviations(
  receipt: Omit<Receipt, 'deviations_or_assumptions'>,
  timedOut: boolean,
  idleTimedOut: boolean,
  blocked: boolean,
): string {
  const parts: string[] = [];
  if (timedOut) {
    parts.push(
      idleTimedOut
        ? 'dsh was killed by the idle timeout (no output and no workspace change).'
        : 'dsh was killed after the total timeout.',
    );
  }
  if (blocked) parts.push('dsh reported BLOCKED: it needs clarification or is blocked.');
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

function busyReceipt(input: DshExecuteInput, lockTaskId: string): ExecuteOutcome {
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
    deviations_or_assumptions:
      'Another DSH Worker task is already running (single-task mutex). Retry after it finishes.',
    log_path: '',
  };
  return {
    receipt,
    text: buildReceiptText(receipt),
    structured: receipt as unknown as Record<string, unknown>,
  };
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

  const taskId = newTaskId();
  const lock = stateStore.tryAcquire({
    task_id: taskId,
    pid: process.pid,
    workspace_dir: workspaceDir,
    started_at: new Date().toISOString(),
    max_timeout_sec: input.timeout_sec,
  });
  if (!lock.acquired) {
    return busyReceipt(input, lock.lock?.task_id ?? 'unknown');
  }

  activeTaskId = taskId;
  const startedAt = Date.now();
  let runtime: DshRuntime | null = null;
  try {
    stateStore.ensureRunDir(taskId);
    const baseline: Baseline = snapshotBaseline(workspaceDir);
    const previousReceipt = input.retry_from_task_id
      ? stateStore.readReceipt(input.retry_from_task_id)
      : null;
    const specContent = buildTaskSpecFile(input, taskId, previousReceipt);
    const specPath = stateStore.writeTaskSpec(taskId, specContent);

    const specPathForDsh = needsSafeSpecCopy(specPath) ? copySpecToSafeLocation(specPath, taskId) : specPath;
    const prompt =
      `Read the task specification file at ${specPathForDsh} and complete the task inside the current workspace. ` +
      'Do not run git commit. If requirements are contradictory or blocked, start your final reply with BLOCKED: and stop modifying files.';

    runtime = resolveDshRuntime();
    const apiKey = resolveDeepSeekApiKey();
    const extraEnv: NodeJS.ProcessEnv = {};
    if (apiKey.key) extraEnv.DEEPSEEK_API_KEY = apiKey.key;

    hooks.onProgress?.({ progress: 0, message: `DSH delegated: ${input.title}` });

    const runResult: HeadlessRunResult = await runHeadless({
      runtime,
      workspaceDir,
      prompt,
      timeoutSec: input.timeout_sec,
      idleTimeoutSec: IDLE_TIMEOUT_SEC,
      logPath: stateStore.fullLogPath(taskId),
      permissionMode: 'workspace-write',
      approvalPolicy: 'never',
      env: { ...process.env, ...extraEnv },
      onSpawn: (pid) => {
        activeChildPid = pid;
      },
      onHeartbeat: ({ elapsedSec }) => {
        hooks.onProgress?.({
          progress: Math.round(elapsedSec),
          message: `dsh running (${Math.round(elapsedSec)}s)`,
        });
      },
    });
    activeChildPid = null;

    hooks.onProgress?.({ progress: input.timeout_sec, message: 'Running verification gates' });

    const changeSet = computeChangeSet(workspaceDir, baseline);
    const audit = auditChanges(workspaceDir, changeSet, {
      allowedPaths: input.allowed_paths,
      protectExistingTests: input.protect_existing_tests,
      existingBefore: baseline.existingBefore,
    });
    const gateResults: GateResult[] = await runVerifyCommands(workspaceDir, input.verify_cmds, {
      timeoutSec: VERIFY_TIMEOUT_SEC,
    });

    const cleanedStdout = cleanAnsi(runResult.stdout).trim();
    const blocked = /^BLOCKED:/i.test(cleanedStdout);
    const spawnError = runResult.exitCode === null && !runResult.timedOut;
    const status = determineStatus({
      timedOut: runResult.timedOut,
      blocked,
      exitCode: runResult.exitCode,
      gateResults,
      outOfScopeCount: audit.outOfScopeFiles.length,
      headChanged: changeSet.headChanged,
      spawnError,
    });

    const workerSummary = cleanedStdout
      ? truncateText(cleanedStdout, WORKER_SUMMARY_MAX)
      : runResult.stderr.trim()
        ? truncateText(cleanAnsi(runResult.stderr).trim(), WORKER_SUMMARY_MAX)
        : '';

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
    };
    const receipt: Receipt = {
      ...receiptBase,
      deviations_or_assumptions: buildDeviations(
        receiptBase,
        runResult.timedOut,
        runResult.idleTimedOut,
        blocked,
      ),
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

    return {
      receipt,
      text: buildReceiptText(receipt),
      structured: receipt as unknown as Record<string, unknown>,
    };
  } finally {
    activeTaskId = null;
    if (activeChildPid) {
      killProcessTree(activeChildPid);
      activeChildPid = null;
    }
    stateStore.releaseLock(taskId);
  }
}

/* -------------------------------------------------------------------------- */
/* dsh_explore                                                                 */
/* -------------------------------------------------------------------------- */

export interface ExploreOutcome {
  text: string;
  structured: Record<string, unknown>;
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
  hooks.onProgress?.({ progress: 0, message: 'Read-only dsh exploration' });
  const runResult = await runHeadless({
    runtime,
    workspaceDir,
    prompt,
    timeoutSec,
    idleTimeoutSec: IDLE_TIMEOUT_SEC,
    logPath: stateStore.fullLogPath(taskId),
    permissionMode: 'read-only',
    approvalPolicy: 'never',
    env: { ...process.env, ...extraEnv },
    onSpawn: (pid) => {
      activeChildPid = pid;
    },
    onHeartbeat: ({ elapsedSec }) => {
      hooks.onProgress?.({ progress: Math.round(elapsedSec), message: `dsh exploring (${Math.round(elapsedSec)}s)` });
    },
  });
  activeChildPid = null;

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
      ? `[WARNING: READ-ONLY VIOLATION] The exploration task changed files: ${violations.join(', ')}. ` +
        'Treat the result as untrusted and inspect these files yourself.\n\n'
      : '';

  const text = truncate(`${warning}${output}`, maxChars + 400);
  const structured: Record<string, unknown> = {
    task_id: taskId,
    workspace_dir: workspaceDir,
    question: input.question,
    read_only_violations: violations,
    exit_code: runResult.exitCode,
    timed_out: runResult.timedOut,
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
  const log = stateStore.readLog(taskId, input.tail_lines ?? 400, input.full ?? false);
  const text = [
    `task_id: ${taskId}`,
    `receipt: ${receipt ? receipt.status : 'missing'}`,
    `log_lines: ${log.totalLines}`,
    '',
    log.text,
  ].join('\n');
  return {
    text: truncate(text, 900_000),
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
      'Prefer dsh_explore for read-only codebase reconnaissance and dsh_execute for multi-file changes, refactors and test fixes.',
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
    const sendProgress = (progress: number, message: string): void => {
      if (progressToken === undefined) return;
      void extra
        .sendNotification({
          method: 'notifications/progress',
          params: {
            progressToken,
            progress,
            total: 100,
            message: `[${Math.round(progress)}s] ${message}`,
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
          await runExplore(parsed.data, { onProgress: ({ progress, message }) => sendProgress(progress, message) }),
        );
      }
      case 'dsh_execute': {
        const parsed = DshExecuteInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new McpError(ErrorCode.InvalidParams, parsed.error.message);
        }
        return toCallToolResult(
          await runExecute(parsed.data, { onProgress: ({ progress, message }) => sendProgress(progress, message) }),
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
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      cleanupOnExit();
      process.exit(0);
    });
  }
  process.on('uncaughtException', (error) => {
    cleanupOnExit();
    console.error(`dsh-worker: uncaught exception: ${error.message}`);
    process.exit(1);
  });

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
    cleanupOnExit();
    console.error(`dsh-worker: failed to start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

export { DSH_HINT, DshNotFoundError };
export type { OutOfScopeFile, Receipt, TaskStatus };
