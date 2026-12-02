/**
 * state-store tests: mutex acquisition, zombie/expired lock self-heal, history
 * statistics and log reading (tail / full).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LOCK_GRACE_SEC,
  StateStore,
  classifyLock,
  isProcessAlive,
  newTaskId,
} from '../src/state-store.ts';
import type { HistoryEntry } from '../src/schemas.ts';
import { rmrf, tmpDir } from './helpers.ts';

let dataDir: string;
let store: StateStore;

beforeEach(() => {
  dataDir = tmpDir('dsh-worker-state-');
  store = new StateStore(dataDir);
  store.ensure();
});

afterEach(() => {
  rmrf(dataDir);
});

function lockFor(taskId: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    task_id: taskId,
    pid: process.pid,
    workspace_dir: 'D:\\work\\repo',
    started_at: new Date().toISOString(),
    max_timeout_sec: 180,
    ...overrides,
  };
}

describe('single-task mutex', () => {
  it('acquires when free and reports busy for a second live holder', () => {
    expect(store.tryAcquire(lockFor('task-1')).acquired).toBe(true);
    const second = store.tryAcquire(lockFor('task-2'));
    expect(second.acquired).toBe(false);
    expect(second.lock?.task_id).toBe('task-1');
    expect(classifyLock(store.readLock())).toBe('active');
  });

  it('releases the lock it owns and ignores foreign release attempts', () => {
    store.tryAcquire(lockFor('task-1'));
    store.releaseLock('someone-else');
    expect(store.readLock()).not.toBeNull();
    store.releaseLock('task-1');
    expect(store.readLock()).toBeNull();
  });

  it('self-heals a lock held by a dead PID', () => {
    expect(isProcessAlive(2147483646)).toBe(false);
    store.tryAcquire(lockFor('zombie', { pid: 2147483646 }));
    const recovered = store.tryAcquire(lockFor('fresh'));
    expect(recovered.acquired).toBe(true);
    expect(recovered.recovered?.task_id).toBe('zombie');
    expect(store.readLock()?.task_id).toBe('fresh');
  });

  it('self-heals an expired lock even when the PID still exists', () => {
    const startedAt = new Date(Date.now() - (180 + LOCK_GRACE_SEC + 60) * 1000).toISOString();
    store.tryAcquire(lockFor('expired', { started_at: startedAt, max_timeout_sec: 180 }));
    expect(classifyLock(store.readLock())).toBe('expired');
    const recovered = store.tryAcquire(lockFor('fresh'));
    expect(recovered.acquired).toBe(true);
    expect(store.readLock()?.task_id).toBe('fresh');
  });

  it('self-heals a corrupt lock file', () => {
    const target = store.lockPathFor('D:\\work\\repo');
    fs.writeFileSync(target, 'not-json{');
    expect(store.readLock('D:\\work\\repo')).toBeNull();
    expect(classifyLock(store.readLock('D:\\work\\repo'))).toBe('dead');
    const recovered = store.tryAcquire(lockFor('fresh'));
    expect(recovered.acquired).toBe(true);
  });

  it('ignores and cleans up a corrupt legacy global lock.json without blocking new locks', () => {
    fs.writeFileSync(store.lockPath, 'not-json{');
    const acquired = store.tryAcquire(lockFor('fresh'));
    expect(acquired.acquired).toBe(true);
    expect(fs.existsSync(store.lockPath)).toBe(false);
  });
});

describe('task ids', () => {
  it('uses the documented YYYYMMDD-HHmmss-<6 hex> format', () => {
    const id = newTaskId();
    expect(id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{6}$/);
  });

  it('creates unique ids', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newTaskId()));
    expect(ids.size).toBeGreaterThan(190);
  });
});

describe('history and statistics', () => {
  function entry(taskId: string, status: HistoryEntry['status'], gatePassed = 0, gateTotal = 0): HistoryEntry {
    return {
      task_id: taskId,
      title: `title ${taskId}`,
      status,
      duration_sec: 10,
      workspace_dir: 'D:\\work\\repo',
      finished_at: new Date().toISOString(),
      gate_passed: gatePassed,
      gate_total: gateTotal,
      touched_count: 1,
      out_of_scope_count: 0,
    };
  }

  it('appends, reads and aggregates history', () => {
    store.appendHistory(entry('a', 'done', 2, 2));
    store.appendHistory(entry('b', 'warn', 1, 2));
    store.appendHistory(entry('c', 'failed', 0, 2));

    expect(store.readHistory()).toHaveLength(3);
    expect(store.recent(2).map((item) => item.task_id)).toEqual(['c', 'b']);

    const stats = store.stats();
    expect(stats.total).toBe(3);
    expect(stats.done).toBe(1);
    expect(stats.warn).toBe(1);
    expect(stats.failed).toBe(1);
    expect(stats.gate_runs).toBe(6);
    expect(stats.gate_passed).toBe(3);
    expect(stats.total_duration_sec).toBe(30);
    expect(stats.last_run_at).not.toBeNull();
  });

  it('tolerates a corrupt history line', () => {
    store.appendHistory(entry('a', 'done'));
    fs.appendFileSync(store.historyPath, 'this is not json\n');
    store.appendHistory(entry('b', 'done'));
    expect(store.readHistory().map((item) => item.task_id)).toEqual(['a', 'b']);
  });

  it('returns empty history/stats before any run', () => {
    expect(store.readHistory()).toEqual([]);
    expect(store.stats().total).toBe(0);
    expect(store.recent(5)).toEqual([]);
  });
});

describe('run directory and log reading', () => {
  it('writes the task spec and receipt into the run directory', () => {
    const taskId = '20260101-000000-aaaa';
    const dir = store.ensureRunDir(taskId);
    const specPath = store.writeTaskSpec(taskId, '# Task\n');
    expect(specPath.startsWith(dir)).toBe(true);
    expect(fs.readFileSync(specPath, 'utf8')).toContain('# Task');

    const receipt = {
      task_id: taskId,
      title: 't',
      status: 'done' as const,
      duration_sec: 1,
      head_changed: false,
      touched_files: [],
      out_of_scope_files: [],
      gate_results: [],
      worker_summary: '',
      deviations_or_assumptions: '',
      log_path: '',
    };
    store.writeReceipt(taskId, receipt);
    expect(store.readReceipt(taskId)?.task_id).toBe(taskId);
    expect(store.readReceipt('missing-task')).toBeNull();
  });

  it('returns the tail of a log and its total line count', () => {
    const taskId = '20260101-000000-bbbb';
    store.ensureRunDir(taskId);
    const lines = Array.from({ length: 100 }, (_, index) => `line ${index}`);
    fs.writeFileSync(store.fullLogPath(taskId), lines.join('\n'));
    const tail = store.readLog(taskId, 10, false);
    expect(tail.text.split('\n')).toHaveLength(10);
    expect(tail.text).toContain('line 99');
    expect(tail.totalLines).toBe(100);
    expect(tail.truncated).toBe(true);

    const full = store.readLog(taskId, 10, true);
    expect(full.text).toContain('line 0');
    expect(full.truncated).toBe(false);
  });

  it('handles a large log without loading it all for tail requests', () => {
    const taskId = '20260101-000000-cccc';
    store.ensureRunDir(taskId);
    const chunks: string[] = [];
    for (let index = 0; index < 20000; index += 1) chunks.push(`log line ${index}`);
    fs.writeFileSync(store.fullLogPath(taskId), chunks.join('\n'));
    const tail = store.readLog(taskId, 50, false);
    expect(tail.text.split('\n').length).toBeLessThanOrEqual(50);
    expect(tail.totalLines).toBeGreaterThanOrEqual(20000);
  });
});
