/**
 * v1_4_runtime.test.ts — regression coverage for Batch 3 (D-09, D-10, D-11, D-12, D-17, D-19).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __setStateStoreForTests, runExecute, runExplore, runGetRunLog, runWait } from '../src/index.ts';
import { StateStore } from '../src/state-store.ts';
import { FAKE_DSH, createRepo, rmrf, tmpDir, writePlan } from './helpers.ts';

let dataDir: string;
let store: StateStore;
const cleanupDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  dataDir = tmpDir('dsh-worker-v14-rt-');
  store = new StateStore(dataDir);
  store.ensure();
  __setStateStoreForTests(store);
  savedEnv.DSH_BIN = process.env.DSH_BIN;
  savedEnv.FAKE_DSH_PLAN_FILE = process.env.FAKE_DSH_PLAN_FILE;
  process.env.DSH_BIN = FAKE_DSH;
  delete process.env.FAKE_DSH_PLAN_FILE;
});

afterEach(() => {
  if (savedEnv.DSH_BIN === undefined) delete process.env.DSH_BIN;
  else process.env.DSH_BIN = savedEnv.DSH_BIN;
  if (savedEnv.FAKE_DSH_PLAN_FILE === undefined) delete process.env.FAKE_DSH_PLAN_FILE;
  else process.env.FAKE_DSH_PLAN_FILE = savedEnv.FAKE_DSH_PLAN_FILE;
  rmrf(dataDir);
  while (cleanupDirs.length > 0) rmrf(cleanupDirs.pop()!);
});

function usePlan(plan: unknown): void {
  const planFile = writePlan(plan);
  cleanupDirs.push(path.dirname(planFile));
  process.env.FAKE_DSH_PLAN_FILE = planFile;
}

describe('v1.4 atomic lock & 0-byte window protection (D-10)', () => {
  it('respects a fresh 0-byte lock file without force-deleting it', () => {
    const scopeDir = path.join(tmpDir('dsh-worker-scope-'), 'repo');
    cleanupDirs.push(path.dirname(scopeDir));
    const target = store.lockPathFor(scopeDir);
    fs.writeFileSync(target, '');

    const res = store.tryAcquire({
      task_id: 'new-task',
      pid: process.pid,
      workspace_dir: scopeDir,
      started_at: new Date().toISOString(),
      max_timeout_sec: 120,
    });
    expect(res.acquired).toBe(false);
    expect(fs.existsSync(target)).toBe(true);
  });
});

describe('v1.4 streamed readLog, byte cap & pruneOldRuns (D-09, D-17, D-19)', () => {
  it('handles >2 MiB UTF-8 Chinese logs accurately and keeps runGetRunLog JSON < 900 KiB', () => {
    const taskId = '20260101-120000-biglog';
    store.ensureRunDir(taskId);
    const line = '日志行内容_中文测试_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ\n';
    const repeat = Math.ceil((2.2 * 1024 * 1024) / Buffer.byteLength(line, 'utf8'));
    fs.writeFileSync(store.fullLogPath(taskId), line.repeat(repeat), 'utf8');

    const tail = store.readLog(taskId, 50, false);
    expect(tail.totalLines).toBe(repeat);
    expect(tail.text.split('\n')).toHaveLength(50);
    expect(tail.truncated).toBe(true);

    const payload = runGetRunLog({ task_id: taskId, full: true });
    const serializedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    expect(serializedBytes).toBeLessThan(900 * 1024);
    expect(payload.structured.truncated).toBe(true);
    expect(payload.structured.log_total_lines).toBe(repeat);
    expect(payload.text.length).toBeLessThan(10_000);
  });

  it('prunes old run directories while preserving newest maxRuns and active lock runs', () => {
    const now = Date.now();
    const ids = ['run-1', 'run-2', 'run-3', 'run-4', 'run-5'];
    ids.forEach((id, idx) => {
      const dir = store.ensureRunDir(id);
      const t = new Date(now - (ids.length - idx) * 60_000);
      fs.utimesSync(dir, t, t);
    });

    // Put an active lock on the oldest run (run-1)
    const repo = createRepo();
    cleanupDirs.push(repo);
    expect(
      store.tryAcquire({
        task_id: 'run-1',
        pid: process.pid,
        workspace_dir: repo,
        started_at: new Date().toISOString(),
        max_timeout_sec: 120,
      }).acquired,
    ).toBe(true);

    const removed = store.pruneOldRuns(2);
    expect(removed).toBe(2); // run-2 and run-3 removed
    expect(fs.existsSync(store.runDir('run-1'))).toBe(true); // active lock preserved
    expect(fs.existsSync(store.runDir('run-4'))).toBe(true); // newest 2
    expect(fs.existsSync(store.runDir('run-5'))).toBe(true); // newest 1
    expect(fs.existsSync(store.runDir('run-2'))).toBe(false);
    expect(fs.existsSync(store.runDir('run-3'))).toBe(false);
  });
});

describe('v1.4 cross-process crash detection, concurrent explore & real progress total (D-11, D-12, D-17)', () => {
  it('returns status=failed from runWait when cross-process lock disappears without receipt.json', async () => {
    const repo = createRepo();
    cleanupDirs.push(repo);
    const taskId = '20260101-120001-crash0';
    store.ensureRunDir(taskId);
    store.tryAcquire({
      task_id: taskId,
      pid: process.pid,
      workspace_dir: repo,
      started_at: new Date().toISOString(),
      max_timeout_sec: 180,
    });

    // Release the lock mid-poll without writing receipt.json
    setTimeout(() => {
      store.releaseLock(taskId, repo);
    }, 350);

    const outcome = await runWait({ task_id: taskId, wait_sec: 5 });
    expect(outcome.receipt.status).toBe('failed');
    expect(outcome.receipt.deviations_or_assumptions).toContain('exited unexpectedly');
  });

  it('downgrades read-only violation to NOTE in runExplore when concurrent dsh_execute holds the repo lock', async () => {
    const repo = createRepo({ files: { 'src/app.ts': 'export const a = 1;\n' } });
    cleanupDirs.push(repo);

    store.tryAcquire({
      task_id: 'exec-active-1',
      pid: process.pid,
      workspace_dir: repo,
      started_at: new Date().toISOString(),
      max_timeout_sec: 300,
    });

    usePlan({
      ops: [
        { op: 'write', path: 'src/app.ts', content: 'export const a = 2;\n' },
        { op: 'print', text: 'exploration summary' },
      ],
    });
    const outcome = await runExplore({
      workspace_dir: repo,
      question: 'inspect src/app.ts',
      timeout_sec: 45,
    });

    expect(outcome.text).toContain('[NOTE: concurrent dsh_execute (exec-active-1)');
    expect(outcome.text).not.toContain('READ-ONLY VIOLATION');
    expect(outcome.structured.concurrent_execute_task_id).toBe('exec-active-1');
  });

  it('passes real timeout_sec as progress total instead of hardcoded 100', async () => {
    const repo = createRepo();
    cleanupDirs.push(repo);
    usePlan({ ops: [{ op: 'print', text: 'ok' }] });
    const events: Array<{ progress: number; total?: number; message: string }> = [];

    await runExecute(
      {
        workspace_dir: repo,
        title: 'progress total test',
        task_spec: 'noop',
        allowed_paths: [],
        protect_existing_tests: true,
        verify_cmds: ['node -e "process.exit(0)"'],
        timeout_sec: 345,
      },
      { onProgress: (evt) => events.push(evt) },
    );

    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events.every((e) => e.total === 345)).toBe(true);
  });
});
