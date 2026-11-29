/**
 * soft-wait.test.ts — verifies dsh_execute soft-wait (`status: "running"`)
 * and `dsh_wait` continuation / persisted receipt retrieval.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __setStateStoreForTests, runExecute, runWait } from '../src/index.ts';
import { StateStore } from '../src/state-store.ts';
import { FAKE_DSH, createRepo, rmrf, tmpDir, writePlan } from './helpers.ts';

let dataDir: string;
let repoDir: string;
let planDir: string | null = null;
let prevDshBin: string | undefined;
let prevPlanFile: string | undefined;
let prevCwd: string | undefined;

beforeEach(() => {
  dataDir = tmpDir('dsh-worker-softwait-data-');
  repoDir = createRepo({ files: { 'src/app.txt': 'v1\n' } });
  const store = new StateStore(dataDir);
  store.ensure();
  __setStateStoreForTests(store);
  prevDshBin = process.env.DSH_BIN;
  prevPlanFile = process.env.FAKE_DSH_PLAN_FILE;
  prevCwd = process.env.FAKE_DSH_CWD;
  process.env.DSH_BIN = FAKE_DSH;
});

afterEach(() => {
  if (prevDshBin === undefined) delete process.env.DSH_BIN;
  else process.env.DSH_BIN = prevDshBin;
  if (prevPlanFile === undefined) delete process.env.FAKE_DSH_PLAN_FILE;
  else process.env.FAKE_DSH_PLAN_FILE = prevPlanFile;
  if (prevCwd === undefined) delete process.env.FAKE_DSH_CWD;
  else process.env.FAKE_DSH_CWD = prevCwd;
  rmrf(dataDir);
  rmrf(repoDir);
  if (planDir) {
    rmrf(planDir);
    planDir = null;
  }
});

describe('soft-wait and dsh_wait', () => {
  it('returns status="running" on soft-wait and delivers final done receipt via runWait', async () => {
    const planFile = writePlan({
      ops: [
        { op: 'sleep', ms: 1200 },
        { op: 'write', path: 'src/app.txt', content: 'v2\n' },
        { op: 'print', text: 'Updated src/app.txt cleanly.' },
      ],
    });
    planDir = path.dirname(planFile);
    process.env.FAKE_DSH_PLAN_FILE = planFile;
    process.env.FAKE_DSH_CWD = repoDir;

    const initial = await runExecute({
      workspace_dir: repoDir,
      title: 'Slow task soft-wait test',
      task_spec: 'Update src/app.txt to v2.',
      allowed_paths: ['src/**'],
      protect_existing_tests: true,
      verify_cmds: ['node -e "process.exit(0)"'],
      timeout_sec: 30,
      wait_sec: 0,
    });

    expect(initial.receipt.status).toBe('running');
    expect(initial.receipt.task_id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect(initial.text).toContain('dsh_wait');

    // Wait for background execution + gates to finish.
    const final = await runWait({
      task_id: initial.receipt.task_id,
      wait_sec: 20,
    });

    expect(final.receipt.status).toBe('done');
    expect(final.receipt.task_id).toBe(initial.receipt.task_id);
    expect(final.receipt.touched_files.some((f) => f.path === 'src/app.txt')).toBe(true);
    expect(final.receipt.gate_results).toHaveLength(1);
    expect(final.receipt.gate_results[0]?.passed).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, 'src/app.txt'), 'utf8')).toBe('v2\n');

    // Subsequent non-blocking dsh_wait reads persisted receipt.json from disk.
    const persisted = await runWait({
      task_id: initial.receipt.task_id,
      wait_sec: 0,
    });
    expect(persisted.receipt.status).toBe('done');
    expect(persisted.receipt.task_id).toBe(initial.receipt.task_id);
  });

  it('rejects unknown task_id in runWait', async () => {
    await expect(
      runWait({ task_id: 'does-not-exist', wait_sec: 0 }),
    ).rejects.toThrow(/No active run or saved receipt found/i);
  });
});
