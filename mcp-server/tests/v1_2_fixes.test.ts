/**
 * v1_2_fixes.test.ts — regression coverage for the V1.2 hardening spec:
 *
 *  - `resolvePermissionMode` (env-driven sandbox preset, safe fallback)
 *  - `worker_summary` falling back to the **tail** of stderr when stdout is empty
 *  - `buildTaskSpecFile` rework context: previous `touched_files` + timeout hint
 *  - reworked runs may edit the previous run's own new test files
 *  - `classifyLock` honours the reserved `verify_budget_sec`
 *  - a background `dsh_execute` and a concurrent `dsh_explore` keep independent
 *    child-process tracking (no cross-kill / state clobbering)
 *  - the deployment config carries the V1.2 timeout / permission defaults
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditChanges, computeChangeSet, snapshotBaseline } from '../src/gatekeeper.ts';
import {
  __setStateStoreForTests,
  collectEnvironmentStatus,
  resolveDefaultTimeoutSec,
  resolvePermissionMode,
  runExecute,
  runExplore,
  runWait,
} from '../src/index.ts';
import { DshExecuteInputSchema, JSON_SCHEMAS, type Receipt } from '../src/schemas.ts';
import { LOCK_GRACE_SEC, StateStore, classifyLock, isProcessAlive } from '../src/state-store.ts';
import {
  FAKE_DSH,
  createRepo,
  readPidFile,
  rmrf,
  tmpDir,
  waitFor,
  write,
  writePlan,
} from './helpers.ts';

let dataDir: string;
let store: StateStore;
let repo: string;
const cleanupDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

const MANAGED_ENV = [
  'DSH_BIN',
  'DSH_PROFILE',
  'DSH_PERMISSION_MODE',
  'FAKE_DSH_PLAN_FILE',
  'FAKE_DSH_CWD',
];

beforeEach(() => {
  dataDir = tmpDir('dsh-worker-v12-data-');
  store = new StateStore(dataDir);
  store.ensure();
  __setStateStoreForTests(store);
  repo = createRepo({ files: { 'src/app.ts': 'export const value = 1;\n' } });
  cleanupDirs.push(repo);
  for (const name of MANAGED_ENV) savedEnv[name] = process.env[name];
  process.env.DSH_BIN = FAKE_DSH;
  delete process.env.DSH_PROFILE;
  delete process.env.DSH_PERMISSION_MODE;
  delete process.env.FAKE_DSH_PLAN_FILE;
  delete process.env.FAKE_DSH_CWD;
});

afterEach(() => {
  for (const name of MANAGED_ENV) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmrf(dataDir);
  while (cleanupDirs.length > 0) rmrf(cleanupDirs.pop()!);
});

function usePlan(plan: unknown): void {
  process.env.FAKE_DSH_PLAN_FILE = writePlan(plan);
}

function previousReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    task_id: '20260101-000000-abcd',
    title: 'previous attempt',
    status: 'failed',
    duration_sec: 10,
    head_changed: false,
    touched_files: [],
    out_of_scope_files: [],
    gate_results: [],
    worker_summary: '',
    deviations_or_assumptions: '',
    log_path: '',
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Permission mode                                                             */
/* -------------------------------------------------------------------------- */

describe('resolvePermissionMode', () => {
  it('defaults to workspace-write when unset or blank', () => {
    expect(resolvePermissionMode({})).toBe('workspace-write');
    expect(resolvePermissionMode({ DSH_PERMISSION_MODE: '' })).toBe('workspace-write');
    expect(resolvePermissionMode({ DSH_PERMISSION_MODE: '   ' })).toBe('workspace-write');
  });

  it('accepts the documented values (trimmed)', () => {
    expect(resolvePermissionMode({ DSH_PERMISSION_MODE: 'danger-full-access' })).toBe(
      'danger-full-access',
    );
    expect(resolvePermissionMode({ DSH_PERMISSION_MODE: ' read-only ' })).toBe('read-only');
    expect(resolvePermissionMode({ DSH_PERMISSION_MODE: 'workspace-write' })).toBe(
      'workspace-write',
    );
  });

  it('falls back to workspace-write for unknown values', () => {
    expect(resolvePermissionMode({ DSH_PERMISSION_MODE: 'yolo' })).toBe('workspace-write');
    expect(resolvePermissionMode({ DSH_PERMISSION_MODE: 'Workspace-Write' })).toBe(
      'workspace-write',
    );
  });

  it('is surfaced by dsh_status', () => {
    process.env.DSH_PERMISSION_MODE = 'danger-full-access';
    const status = collectEnvironmentStatus(0);
    expect(status.permission_mode).toBe('danger-full-access');
  });
});

/* -------------------------------------------------------------------------- */
/* Schema / deployment config                                                  */
/* -------------------------------------------------------------------------- */

describe('V1.2 timeout defaults', () => {
  it('leaves schema timeout_sec optional and resolves default 420 dynamically (capped at 900)', () => {
    const parsed = DshExecuteInputSchema.parse({
      workspace_dir: repo,
      title: 't',
      task_spec: 's',
    });
    expect(parsed.timeout_sec).toBeUndefined();
    expect(resolveDefaultTimeoutSec({})).toBe(420);
    expect(
      DshExecuteInputSchema.safeParse({ workspace_dir: repo, title: 't', task_spec: 's', timeout_sec: 901 })
        .success,
    ).toBe(false);
    const schema = JSON_SCHEMAS.dsh_execute!.properties as Record<string, Record<string, unknown>>;
    expect(schema.timeout_sec!.default).toBe(420);
    expect(schema.timeout_sec!.maximum).toBe(900);
  });

  it('ships the V1.2 env defaults in mcp_config.json', () => {
    const configPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      'mcp_config.json',
    );
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      mcpServers: { dsh: { env: Record<string, string> } };
    };
    const env = config.mcpServers.dsh.env;
    expect(env.DSH_DEFAULT_TIMEOUT_SEC).toBe('420');
    expect(env.DSH_DEFAULT_WAIT_SEC).toBe('140');
    expect(env.DSH_IDLE_TIMEOUT_SEC).toBe('360');
    expect(env.DSH_PERMISSION_MODE).toBe('danger-full-access');
  });
});

/* -------------------------------------------------------------------------- */
/* worker_summary stderr tail                                                  */
/* -------------------------------------------------------------------------- */

describe('worker_summary stderr tail', () => {
  it('keeps the end of stderr (not its bootstrap head) when stdout is empty', async () => {
    const noise = Array.from({ length: 80 }, (_, index) => `bootstrap noise line ${index}`).join('\n');
    usePlan({
      ops: [
        { op: 'stderr', text: `${noise}\n` },
        { op: 'stderr', text: 'FATAL: missing tensor te.blk.0.attn_norm.weight\n' },
        { op: 'sleep', ms: 120000 },
      ],
    });

    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'stderr tail on timeout',
      task_spec: 'hang and log to stderr',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 3,
    });

    expect(receipt.status).toBe('timeout');
    expect(receipt.worker_summary.length).toBeLessThanOrEqual(600);
    expect(receipt.worker_summary.startsWith('...(tail)')).toBe(true);
    expect(receipt.worker_summary).toContain('FATAL: missing tensor te.blk.0.attn_norm.weight');
    expect(receipt.worker_summary).not.toContain('bootstrap noise line 0');
    expect(receipt.worker_summary).not.toContain('\u001b');
  }, 30000);

  it('leaves short stderr untouched', async () => {
    usePlan({ ops: [{ op: 'stderr', text: 'dsh: fatal: unable to load model\n' }, { op: 'exit', code: 1 }] });
    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'short stderr',
      task_spec: 'fail early',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });
    expect(receipt.status).toBe('failed');
    expect(receipt.worker_summary).toBe('dsh: fatal: unable to load model');
  }, 30000);
});

/* -------------------------------------------------------------------------- */
/* Rework context                                                              */
/* -------------------------------------------------------------------------- */

describe('rework task spec', () => {
  it('lists the previous touched_files, NEW markers and the timeout hint', async () => {
    const previous = previousReceipt({
      status: 'timeout',
      touched_files: [
        { path: 'src/app.ts', added: 12, deleted: 1, is_new: false, out_of_scope: false },
        { path: 'tests/fresh.test.ts', added: 30, deleted: 0, is_new: true, out_of_scope: false },
      ],
    });
    store.writeReceipt(previous.task_id, previous);
    usePlan({ ops: [{ op: 'print', text: 'retried' }] });

    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'rework after timeout',
      task_spec: 'finish the remaining pieces',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
      retry_from_task_id: previous.task_id,
    });

    const spec = fs.readFileSync(store.taskSpecPath(receipt.task_id), 'utf8');
    expect(spec).toContain(
      '- previous touched_files (already on disk; inspect/update instead of rewriting from scratch):',
    );
    expect(spec).toContain('`src/app.ts`');
    expect(spec).toContain('`tests/fresh.test.ts` [NEW]');
    expect(spec).toContain('The previous attempt timed out.');
    // V1.2 delivery rules
    expect(spec).toContain('Implement ONLY what the Specification asks for.');
    expect(spec).toContain('finish all file edits cleanly and exit so the gatekeeper can run verify_cmds');
  }, 30000);
});

/* -------------------------------------------------------------------------- */
/* Rework test-file allowance                                                  */
/* -------------------------------------------------------------------------- */

describe('rework test-file allowance', () => {
  it('still protects pre-existing tests but releases the previous run new tests', async () => {
    // Simulate a previous attempt that created tests/fresh.test.ts: it is on disk
    // (dirty/untracked) before this run snapshots the baseline.
    write(repo, 'tests/fresh.test.ts', "test('old', () => {});\n");
    const previous = previousReceipt({
      status: 'failed',
      touched_files: [
        { path: 'tests/fresh.test.ts', added: 1, deleted: 0, is_new: true, out_of_scope: false },
      ],
    });
    store.writeReceipt(previous.task_id, previous);

    // Control run without retry_from_task_id: the existing test is protected.
    usePlan({
      ops: [
        { op: 'write', path: 'tests/fresh.test.ts', content: "test('old', () => {});\ntest('new', () => {});\n" },
        { op: 'print', text: 'added a test' },
      ],
    });
    const control = await runExecute({
      workspace_dir: repo,
      title: 'control',
      task_spec: 'add a test',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });
    expect(control.receipt.status).toBe('warn');
    expect(control.receipt.out_of_scope_files).toContainEqual({
      path: 'tests/fresh.test.ts',
      reason: 'protected_existing_test',
    });

    // Rework run: the same file is this task's own new test, so it is allowed.
    usePlan({
      ops: [
        {
          op: 'write',
          path: 'tests/fresh.test.ts',
          content: "test('old', () => {});\ntest('new', () => {});\ntest('fixed', () => {});\n",
        },
        { op: 'print', text: 'fixed the failing gate' },
      ],
    });
    const rework = await runExecute({
      workspace_dir: repo,
      title: 'rework',
      task_spec: 'fix the failing gate',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
      retry_from_task_id: previous.task_id,
    });
    expect(rework.receipt.status).toBe('done');
    expect(rework.receipt.out_of_scope_files).toEqual([]);
    expect(rework.receipt.touched_files.find((file) => file.path === 'tests/fresh.test.ts')).toMatchObject({
      out_of_scope: false,
    });
  }, 40000);

  it('normalizes backslash paths in allowExistingTestPaths', () => {
    const previous = previousReceipt({
      touched_files: [
        { path: 'tests\\fresh.test.ts', added: 1, deleted: 0, is_new: true, out_of_scope: false },
      ],
    });
    write(repo, 'tests/fresh.test.ts', "test('a', () => {});\n");
    const baseline = snapshotBaseline(repo);
    write(repo, 'tests/fresh.test.ts', "test('a', () => {});\ntest('b', () => {});\n");
    const changes = computeChangeSet(repo, baseline);

    const strict = auditChanges(repo, changes, {
      allowedPaths: [],
      protectExistingTests: true,
      existingBefore: baseline.existingBefore,
    });
    expect(strict.outOfScopeFiles).toContainEqual({
      path: 'tests/fresh.test.ts',
      reason: 'protected_existing_test',
    });

    const audit = auditChanges(repo, changes, {
      allowedPaths: [],
      protectExistingTests: true,
      existingBefore: baseline.existingBefore,
      allowExistingTestPaths: previous.touched_files.filter((file) => file.is_new).map((file) => file.path),
    });
    expect(audit.outOfScopeFiles).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Lock verify budget                                                          */
/* -------------------------------------------------------------------------- */

describe('lock verify_budget_sec', () => {
  it('keeps a lock alive while verify_cmds run and still expires it afterwards', () => {
    const base = {
      task_id: 'budgeted',
      pid: process.pid,
      workspace_dir: repo,
      started_at: new Date(Date.now() - (180 + LOCK_GRACE_SEC + 60) * 1000).toISOString(),
      max_timeout_sec: 180,
    };
    expect(classifyLock(base)).toBe('expired');
    expect(classifyLock({ ...base, verify_budget_sec: 600 })).toBe('active');
    expect(classifyLock({ ...base, verify_budget_sec: 0 })).toBe('expired');
    expect(classifyLock({ ...base, verify_budget_sec: Number.NaN })).toBe('expired');
  });

  it('persists verify_budget_sec through lock.json', () => {
    expect(
      store.tryAcquire({
        task_id: 'persisted',
        pid: process.pid,
        workspace_dir: repo,
        started_at: new Date().toISOString(),
        max_timeout_sec: 420,
        verify_budget_sec: 240,
      }).acquired,
    ).toBe(true);
    expect(store.readLock()?.verify_budget_sec).toBe(240);
    expect(classifyLock(store.readLock())).toBe('active');
  });
});

/* -------------------------------------------------------------------------- */
/* Concurrent tracking: background dsh_execute + dsh_explore                   */
/* -------------------------------------------------------------------------- */

describe('concurrent child tracking', () => {
  it('lets a background dsh_execute and a concurrent dsh_explore run independently', async () => {
    const pidFile = path.join(tmpDir('dsh-worker-exec-pid-'), 'dsh.pid');
    cleanupDirs.push(path.dirname(pidFile));

    // 1. Background execute: announce its PID, stay alive, then answer for itself.
    usePlan({
      ops: [
        { op: 'write-pid', pidFile },
        { op: 'sleep', ms: 6000 },
        { op: 'print', text: 'EXECUTE finished its own work' },
      ],
    });
    const initial = await runExecute({
      workspace_dir: repo,
      title: 'background execute',
      task_spec: 'wait then answer',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
      wait_sec: 0,
    });
    expect(initial.receipt.status).toBe('running');
    expect(await waitFor(() => fs.existsSync(pidFile), 10000)).toBe(true);
    const executePid = readPidFile(pidFile);
    expect(executePid).not.toBeNull();

    // 2. While execute is still running, an explore run uses its own plan.
    usePlan({ ops: [{ op: 'print', text: 'EXPLORE answered the question' }] });
    const explored = await runExplore({
      workspace_dir: repo,
      question: 'what does src/app.ts export?',
      max_chars: 400,
      timeout_sec: 30,
    });
    expect(explored.text).toContain('EXPLORE answered the question');

    // The explore run must not have killed or forgotten the background child.
    expect(isProcessAlive(executePid!)).toBe(true);
    expect(store.readLock()?.task_id).toBe(initial.receipt.task_id);

    // 3. The background job still delivers its own receipt with its own summary.
    const final = await runWait({ task_id: initial.receipt.task_id, wait_sec: 30 });
    expect(final.receipt.status).toBe('done');
    expect(final.receipt.worker_summary).toContain('EXECUTE finished its own work');
    expect(final.receipt.worker_summary).not.toContain('EXPLORE');
  }, 60000);
});
