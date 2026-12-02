/**
 * per-workspace-lock.test.ts — unit & integration coverage for v1.3.0
 * per-workspace locking, multi-repo concurrency, Git root normalization,
 * cross-process dsh_wait lookup, and DSH_MAX_CONCURRENT enforcement.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  __setStateStoreForTests,
  collectEnvironmentStatus,
  resolveMaxConcurrent,
  runExecute,
  runStatus,
  runWait,
} from '../src/index.ts';
import type { Receipt } from '../src/schemas.ts';
import {
  LOCK_GRACE_SEC,
  StateStore,
  classifyLock,
  normalizeWorkspacePath,
  resolveLockScopeDir,
  workspaceLockKey,
} from '../src/state-store.ts';
import { FAKE_DSH, createRepo, rmrf, tmpDir, writePlan } from './helpers.ts';

let dataDir: string;
let store: StateStore;
const cleanupDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

const MANAGED_ENV = [
  'DSH_BIN',
  'DSH_PROFILE',
  'DSH_PERMISSION_MODE',
  'DSH_MAX_CONCURRENT',
  'FAKE_DSH_PLAN_FILE',
  'FAKE_DSH_CWD',
];

beforeEach(() => {
  dataDir = tmpDir('dsh-worker-pwl-data-');
  store = new StateStore(dataDir);
  store.ensure();
  __setStateStoreForTests(store);
  for (const name of MANAGED_ENV) savedEnv[name] = process.env[name];
  process.env.DSH_BIN = FAKE_DSH;
  delete process.env.DSH_PROFILE;
  delete process.env.DSH_PERMISSION_MODE;
  delete process.env.DSH_MAX_CONCURRENT;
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
  const file = writePlan(plan);
  cleanupDirs.push(path.dirname(file));
  process.env.FAKE_DSH_PLAN_FILE = file;
}

function makeLock(taskId: string, workspaceDir: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    task_id: taskId,
    pid: process.pid,
    workspace_dir: workspaceDir,
    started_at: new Date().toISOString(),
    max_timeout_sec: 180,
    ...overrides,
  };
}

describe('per-workspace lock store', () => {
  it('allows two different workspaces to hold locks simultaneously and releases independently', () => {
    const repoA = 'D:\\work\\repo-a';
    const repoB = 'D:\\work\\repo-b';

    expect(store.tryAcquire(makeLock('task-a', repoA)).acquired).toBe(true);
    expect(store.tryAcquire(makeLock('task-b', repoB)).acquired).toBe(true);

    const all = store.readAllLocks();
    expect(all).toHaveLength(2);
    expect(all.map((item) => item.lock.task_id).sort()).toEqual(['task-a', 'task-b']);

    store.releaseLock('task-a', repoA);
    expect(store.readLock(repoA)).toBeNull();
    expect(store.readLock(repoB)?.task_id).toBe('task-b');
    expect(store.readAllLocks()).toHaveLength(1);
  });

  it('still blocks a second acquire on the same workspace and reports the holder', () => {
    const repoA = 'D:\\work\\repo-a';
    expect(store.tryAcquire(makeLock('task-a1', repoA)).acquired).toBe(true);

    const second = store.tryAcquire(makeLock('task-a2', repoA));
    expect(second.acquired).toBe(false);
    expect(second.limitReached).toBeUndefined();
    expect(second.lock?.task_id).toBe('task-a1');
  });

  it('normalizes Windows case and trailing slashes to the same lock key while preserving roots', () => {
    const p1 = normalizeWorkspacePath('D:\\Repo\\App\\', 'win32');
    const p2 = normalizeWorkspacePath('d:\\repo\\app', 'win32');
    expect(p1).toBe('d:\\repo\\app');
    expect(p1).toBe(p2);
    expect(workspaceLockKey('D:\\Repo\\App\\', 'win32')).toBe(
      workspaceLockKey('d:\\repo\\app', 'win32'),
    );

    expect(normalizeWorkspacePath('D:\\', 'win32')).toBe('d:\\');
    expect(normalizeWorkspacePath('/', 'linux')).toBe('/');
    expect(normalizeWorkspacePath('/tmp/repo///', 'linux')).toBe('/tmp/repo');
  });

  it('maps a Git repository root and its subdirectory to the same lock scope', async () => {
    const repo = createRepo({ files: { 'sub/dir/file.txt': 'hello\n' } });
    cleanupDirs.push(repo);
    const subDir = path.join(repo, 'sub', 'dir');

    const rootScope = resolveLockScopeDir(repo);
    const subScope = resolveLockScopeDir(subDir);
    expect(subScope).toBe(rootScope);

    expect(
      store.tryAcquire(makeLock('root-task', repo, { lock_scope_dir: rootScope })).acquired,
    ).toBe(true);

    const subAcquire = store.tryAcquire(
      makeLock('sub-task', subDir, { lock_scope_dir: subScope }),
    );
    expect(subAcquire.acquired).toBe(false);
    expect(subAcquire.lock?.task_id).toBe('root-task');

    const { receipt } = await runExecute({
      workspace_dir: subDir,
      title: 'Subdir blocked by root',
      task_spec: 'should be blocked by same-repo mutex',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });
    expect(receipt.status).toBe('busy');
    expect(receipt.task_id).toBe('root-task');
    expect(receipt.deviations_or_assumptions).toContain('同一仓库');
  });

  it('self-heals a dead or expired lock in one repo without disturbing another repo', () => {
    const repoA = 'D:\\work\\repo-a';
    const repoB = 'D:\\work\\repo-b';
    const expiredAt = new Date(Date.now() - (180 + LOCK_GRACE_SEC + 60) * 1000).toISOString();

    expect(store.tryAcquire(makeLock('dead-a', repoA, { pid: 2147483646 })).acquired).toBe(true);
    expect(store.tryAcquire(makeLock('live-b', repoB)).acquired).toBe(true);

    const recoveredA = store.tryAcquire(makeLock('fresh-a', repoA));
    expect(recoveredA.acquired).toBe(true);
    expect(recoveredA.recovered?.task_id).toBe('dead-a');
    expect(store.readLock(repoB)?.task_id).toBe('live-b');

    // Now test expired lock self-heal on repoA while repoB remains active.
    store.releaseLock('fresh-a', repoA);
    expect(
      store.tryAcquire(makeLock('expired-a', repoA, { started_at: expiredAt, max_timeout_sec: 180 }))
        .acquired,
    ).toBe(true);
    expect(classifyLock(store.readLock(repoA))).toBe('expired');

    const recoveredExpired = store.tryAcquire(makeLock('fresh-a2', repoA));
    expect(recoveredExpired.acquired).toBe(true);
    expect(recoveredExpired.recovered?.task_id).toBe('expired-a');
    expect(store.readLock(repoB)?.task_id).toBe('live-b');
  });

  it('looks up tasks across repos by task_id for cross-process runWait', async () => {
    const repoA = 'D:\\work\\repo-a';
    const repoB = 'D:\\work\\repo-b';

    expect(store.tryAcquire(makeLock('task-A', repoA)).acquired).toBe(true);
    expect(store.tryAcquire(makeLock('task-B', repoB)).acquired).toBe(true);

    const foundB = store.findLockByTaskId('task-B');
    expect(foundB).not.toBeNull();
    expect(foundB?.lock.workspace_dir).toBe(repoB);

    const running = await runWait({ task_id: 'task-B', wait_sec: 0 });
    expect(running.receipt.status).toBe('running');
    expect(running.receipt.task_id).toBe('task-B');

    const finalReceipt: Receipt = {
      task_id: 'task-B',
      title: 'Cross-process B',
      status: 'done',
      duration_sec: 2.5,
      head_changed: false,
      touched_files: [],
      out_of_scope_files: [],
      gate_results: [],
      worker_summary: 'completed B',
      deviations_or_assumptions: '',
      log_path: store.fullLogPath('task-B'),
    };
    store.writeReceipt('task-B', finalReceipt);

    const done = await runWait({ task_id: 'task-B', wait_sec: 0 });
    expect(done.receipt.status).toBe('done');
    expect(done.receipt.worker_summary).toBe('completed B');
  });

  it('enforces maxConcurrent when configured and allows acquisition once a slot frees', async () => {
    const repoA = 'D:\\work\\repo-a';
    const repoB = 'D:\\work\\repo-b';
    const repoC = 'D:\\work\\repo-c';

    expect(store.tryAcquire(makeLock('task-a', repoA), { maxConcurrent: 2 }).acquired).toBe(true);
    expect(store.tryAcquire(makeLock('task-b', repoB), { maxConcurrent: 2 }).acquired).toBe(true);

    const blocked = store.tryAcquire(makeLock('task-c', repoC), { maxConcurrent: 2 });
    expect(blocked.acquired).toBe(false);
    expect(blocked.limitReached).toBe(true);
    expect(blocked.activeLocks).toHaveLength(2);

    store.releaseLock('task-a', repoA);
    const retry = store.tryAcquire(makeLock('task-c', repoC), { maxConcurrent: 2 });
    expect(retry.acquired).toBe(true);

    // Verify DSH_MAX_CONCURRENT integration in runExecute.
    expect(resolveMaxConcurrent({})).toBe(0);
    expect(resolveMaxConcurrent({ DSH_MAX_CONCURRENT: '2' })).toBe(2);
    expect(resolveMaxConcurrent({ DSH_MAX_CONCURRENT: 'invalid' })).toBe(0);

    const realRepoA = createRepo({ files: { 'a.txt': '1\n' } });
    const realRepoB = createRepo({ files: { 'b.txt': '1\n' } });
    cleanupDirs.push(realRepoA, realRepoB);

    store.releaseLock('task-b', repoB);
    store.releaseLock('task-c', repoC);
    expect(store.tryAcquire(makeLock('holder-a', realRepoA)).acquired).toBe(true);

    process.env.DSH_MAX_CONCURRENT = '1';
    const { receipt } = await runExecute({
      workspace_dir: realRepoB,
      title: 'Blocked by max concurrent',
      task_spec: 'should hit limit',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });
    expect(receipt.status).toBe('busy');
    expect(receipt.deviations_or_assumptions).toContain('DSH_MAX_CONCURRENT=1');
    expect(receipt.deviations_or_assumptions).toContain('holder-a');
  });

  it('surfaces multiple active locks in collectEnvironmentStatus and runStatus', () => {
    const repoA = 'D:\\work\\repo-a';
    const repoB = 'D:\\work\\repo-b';
    store.tryAcquire(makeLock('task-a', repoA));
    store.tryAcquire(makeLock('task-b', repoB));

    const env = collectEnvironmentStatus(5);
    expect(env.locks).toHaveLength(2);
    expect(env.locks.every((entry) => entry.busy)).toBe(true);
    expect(env.lock.busy).toBe(true);

    const status = runStatus();
    expect(status.text).toContain('lock: BUSY (2 active)');
    expect(status.text).toContain('task-a');
    expect(status.text).toContain('task-b');
  });
});

describe('end-to-end concurrent runExecute across two repositories', () => {
  it('runs two repositories in parallel without blocking and writes both receipts and history cleanly', async () => {
    const repoA = createRepo({ files: { 'src/out.txt': 'initial\n' } });
    const repoB = createRepo({ files: { 'src/out.txt': 'initial\n' } });
    cleanupDirs.push(repoA, repoB);

    usePlan({
      ops: [
        { op: 'sleep', ms: 600 },
        { op: 'write', path: 'src/out.txt', content: 'updated concurrently\n' },
        { op: 'print', text: 'concurrent run done' },
      ],
    });

    const [resA, resB] = await Promise.all([
      runExecute({
        workspace_dir: repoA,
        title: 'Concurrent repo A',
        task_spec: 'update src/out.txt in repo A',
        allowed_paths: ['src/**'],
        protect_existing_tests: true,
        verify_cmds: [],
        timeout_sec: 60,
      }),
      runExecute({
        workspace_dir: repoB,
        title: 'Concurrent repo B',
        task_spec: 'update src/out.txt in repo B',
        allowed_paths: ['src/**'],
        protect_existing_tests: true,
        verify_cmds: [],
        timeout_sec: 60,
      }),
    ]);

    expect(resA.receipt.status).toBe('done');
    expect(resB.receipt.status).toBe('done');
    expect(resA.receipt.task_id).not.toBe(resB.receipt.task_id);

    expect(fs.readFileSync(path.join(repoA, 'src/out.txt'), 'utf8')).toBe('updated concurrently\n');
    expect(fs.readFileSync(path.join(repoB, 'src/out.txt'), 'utf8')).toBe('updated concurrently\n');

    expect(store.readReceipt(resA.receipt.task_id)?.status).toBe('done');
    expect(store.readReceipt(resB.receipt.task_id)?.status).toBe('done');

    const historyIds = store.readHistory().map((entry) => entry.task_id);
    expect(historyIds).toContain(resA.receipt.task_id);
    expect(historyIds).toContain(resB.receipt.task_id);
    expect(store.readAllLocks()).toHaveLength(0);
  }, 30000);
});
