/**
 * v1_4_timeout.test.ts — regression coverage for Batch 1 (D-01, D-03, D-09, D-14, D-16, D-20, D-21).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildSpawnSpec,
  probeWorkspaceSignature,
  probeWorkspaceSignatureAsync,
  resolveDeepSeekApiKey,
} from '../src/dsh-adapter.ts';
import {
  __setStateStoreForTests,
  resolveDefaultTimeoutSec,
  resolveDefaultWaitSec,
  resolveIdleTimeoutSec,
  resolveMaxRetainedRuns,
  resolveVerifyTimeoutSec,
  runExecute,
  runExplore,
  runWait,
} from '../src/index.ts';
import { StateStore } from '../src/state-store.ts';
import { FAKE_DSH, createRepo, rmrf, tmpDir, write, writePlan } from './helpers.ts';

let dataDir: string;
let store: StateStore;
let repo: string;
const cleanupDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

const MANAGED_ENV = [
  'DSH_BIN',
  'DSH_PROFILE',
  'DSH_DEFAULT_TIMEOUT_SEC',
  'DSH_DEFAULT_WAIT_SEC',
  'DSH_IDLE_TIMEOUT_SEC',
  'DSH_VERIFY_TIMEOUT_SEC',
  'DSH_MAX_RETAINED_RUNS',
  'FAKE_DSH_PLAN_FILE',
  'FAKE_DSH_CWD',
];

beforeEach(() => {
  dataDir = tmpDir('dsh-worker-v14-timeout-');
  store = new StateStore(dataDir);
  store.ensure();
  __setStateStoreForTests(store);
  repo = createRepo({ files: { 'src/app.ts': 'export const value = 1;\n' } });
  cleanupDirs.push(repo);
  for (const name of MANAGED_ENV) savedEnv[name] = process.env[name];
  process.env.DSH_BIN = FAKE_DSH;
  delete process.env.DSH_PROFILE;
  delete process.env.DSH_DEFAULT_TIMEOUT_SEC;
  delete process.env.DSH_DEFAULT_WAIT_SEC;
  delete process.env.DSH_IDLE_TIMEOUT_SEC;
  delete process.env.DSH_VERIFY_TIMEOUT_SEC;
  delete process.env.DSH_MAX_RETAINED_RUNS;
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
  const planFile = writePlan(plan);
  cleanupDirs.push(path.dirname(planFile));
  process.env.FAKE_DSH_PLAN_FILE = planFile;
}

describe('v1.4 idle timeout full pipeline (D-01)', () => {
  it('marks runExecute and runExplore as timeout with timed_out=true and idle timeout deviation', async () => {
    process.env.DSH_IDLE_TIMEOUT_SEC = '2';
    usePlan({ ops: [{ op: 'sleep', ms: 30000 }] });

    const execOutcome = await runExecute({
      workspace_dir: repo,
      title: 'idle timeout execute',
      task_spec: 'hang silently',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });

    expect(execOutcome.receipt.status).toBe('timeout');
    expect(execOutcome.receipt.timed_out).toBe(true);
    expect(execOutcome.receipt.deviations_or_assumptions).toContain('idle timeout');
    expect(execOutcome.receipt.deviations_or_assumptions).not.toContain('spawn error');

    usePlan({ ops: [{ op: 'sleep', ms: 30000 }] });
    const exploreOutcome = await runExplore({
      workspace_dir: repo,
      question: 'silent explore',
      timeout_sec: 60,
    });
    expect(exploreOutcome.structured.timed_out).toBe(true);
  }, 45000);
});

describe('v1.4 dynamic env configuration (D-03)', () => {
  it('resolves timeout, wait, idle, verify and retention dynamically from env', () => {
    expect(resolveDefaultTimeoutSec({})).toBe(420);
    expect(resolveDefaultTimeoutSec({ DSH_DEFAULT_TIMEOUT_SEC: '600' })).toBe(600);
    expect(resolveDefaultTimeoutSec({ DSH_DEFAULT_TIMEOUT_SEC: '10' })).toBe(30);
    expect(resolveDefaultTimeoutSec({ DSH_DEFAULT_TIMEOUT_SEC: '1200' })).toBe(900);

    expect(resolveDefaultWaitSec({})).toBe(140);
    expect(resolveDefaultWaitSec({ DSH_DEFAULT_WAIT_SEC: '200' })).toBe(165);
    expect(resolveDefaultWaitSec({ DSH_DEFAULT_WAIT_SEC: '-5' })).toBe(0);

    expect(resolveIdleTimeoutSec({})).toBe(360);
    expect(resolveIdleTimeoutSec({ DSH_IDLE_TIMEOUT_SEC: '-1' })).toBe(0);

    expect(resolveVerifyTimeoutSec({})).toBe(120);
    expect(resolveVerifyTimeoutSec({ DSH_VERIFY_TIMEOUT_SEC: '3' })).toBe(10);

    expect(resolveMaxRetainedRuns({})).toBe(200);
    expect(resolveMaxRetainedRuns({ DSH_MAX_RETAINED_RUNS: '-10' })).toBe(0);
  });

  it('uses DSH_DEFAULT_TIMEOUT_SEC=600 when timeout_sec is omitted in runExecute', async () => {
    process.env.DSH_DEFAULT_TIMEOUT_SEC = '600';
    usePlan({
      ops: [
        { op: 'sleep', ms: 1500 },
        { op: 'print', text: 'done with dynamic timeout' },
      ],
    });

    const initial = await runExecute({
      workspace_dir: repo,
      title: 'dynamic timeout',
      task_spec: 'check time budget',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      wait_sec: 0,
    });

    expect(initial.receipt.status).toBe('running');
    const lock = store.readLock();
    expect(lock?.max_timeout_sec).toBe(600);

    const spec = fs.readFileSync(store.taskSpecPath(initial.receipt.task_id), 'utf8');
    expect(spec).toContain('- time_budget: 600s');
    expect(spec).toContain('9. Self-check circuit breaker:');
    expect(spec).toContain('10. Stop-after-green budget discipline:');

    const done = await runWait({ task_id: initial.receipt.task_id, wait_sec: 20 });
    expect(done.receipt.status).toBe('done');
  }, 30000);
});

describe('v1.4 non-zero exit diagnostics & fast-fail gate skip (D-20)', () => {
  it('skips verify_cmds when dsh exits non-zero with zero touched files and reports exit code', async () => {
    usePlan({
      ops: [
        { op: 'stderr', text: 'QUOTA: Insufficient Balance\n' },
        { op: 'exit', code: 1 },
      ],
    });

    const outcome = await runExecute({
      workspace_dir: repo,
      title: 'quota failure',
      task_spec: 'do work',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: ['node -e "process.exit(2)"'],
      timeout_sec: 60,
    });

    expect(outcome.receipt.status).toBe('failed');
    expect(outcome.receipt.gate_results).toEqual([]);
    expect(outcome.receipt.deviations_or_assumptions).toContain('exit code 1');
    expect(outcome.receipt.deviations_or_assumptions).toContain('Skipped verify_cmds');
    expect(outcome.receipt.worker_summary).toContain('QUOTA: Insufficient Balance');
  }, 30000);
});

describe('v1.4 credential comment, cmd-shell sanitization, and async probe (D-09, D-16)', () => {
  it('strips inline # comments in .credentials.yaml', () => {
    const home = tmpDir('dsh-worker-cred-');
    cleanupDirs.push(home);
    fs.mkdirSync(path.join(home, '.dsh'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.dsh', '.credentials.yaml'),
      'refs:\n  DEEPSEEK_API_KEY: sk-abc # inline comment\n',
    );
    expect(resolveDeepSeekApiKey({}, home)).toEqual({ key: 'sk-abc', source: 'credentials_file' });

    fs.writeFileSync(
      path.join(home, '.dsh', '.credentials.yaml'),
      'refs:\n  DEEPSEEK_API_KEY: "sk-quoted" # inline comment\n',
    );
    expect(resolveDeepSeekApiKey({}, home)).toEqual({ key: 'sk-quoted', source: 'credentials_file' });
  });

  it('sanitizes control chars and % in cmd-shell args and rejects % in shimPath', () => {
    const spec = buildSpawnSpec(
      {
        kind: 'cmd-shell',
        command: 'cmd.exe',
        prefixArgs: [],
        envExtra: {},
        shimPath: 'C:\\tools\\dsh.cmd',
      },
      ['--profile', 'headless', 'line1\nline2 %PATH%'],
    );
    expect(spec.args[3]).not.toContain('\n');
    expect(spec.args[3]).not.toContain('%PATH%');

    expect(() =>
      buildSpawnSpec(
        {
          kind: 'cmd-shell',
          command: 'cmd.exe',
          prefixArgs: [],
          envExtra: {},
          shimPath: 'C:\\tools\\%BAD%\\dsh.cmd',
        },
        ['--version'],
      ),
    ).toThrow(/%/);
  });

  it('detects subdirectory changes via sync and async probes rooted at git toplevel', async () => {
    const subRepo = createRepo({ files: { 'packages/app/index.ts': 'export const a = 1;\n' } });
    cleanupDirs.push(subRepo);
    const pkgDir = path.join(subRepo, 'packages', 'app');

    const beforeSync = probeWorkspaceSignature(pkgDir);
    const beforeAsync = await probeWorkspaceSignatureAsync(pkgDir);
    expect(beforeAsync).toBe(beforeSync);

    write(subRepo, 'packages/app/new.ts', 'export const b = 2;\n');
    const afterSync = probeWorkspaceSignature(pkgDir);
    const afterAsync = await probeWorkspaceSignatureAsync(pkgDir);
    expect(afterAsync).toBe(afterSync);
    expect(afterAsync).not.toBe(beforeAsync);
  });
});
