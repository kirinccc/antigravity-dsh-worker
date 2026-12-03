/**
 * v1_4_gatekeeper.test.ts — regression coverage for Batch 2 (D-02, D-05, D-06, D-07, D-08, D-14, D-15, D-22).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GatekeeperError,
  auditChanges,
  computeChangeSet,
  decodeProcessOutput,
  determineStatus,
  isTestPath,
  readFileDiff,
  snapshotBaseline,
} from '../src/gatekeeper.ts';
import { __setStateStoreForTests, runExecute } from '../src/index.ts';
import { StateStore } from '../src/state-store.ts';
import { FAKE_DSH, createRepo, git, rmrf, tmpDir, write, writePlan } from './helpers.ts';

let dataDir: string;
let store: StateStore;
const cleanupDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  dataDir = tmpDir('dsh-worker-v14-gk-');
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

describe('v1.4 monorepo subdirectory baseline & cross-package guard (D-02)', () => {
  it('aligns hashes, protected tests, sibling escapes, and readFileDiff under a subdirectory workspace', () => {
    const repo = createRepo({
      files: {
        'packages/app/src/index.ts': 'export const a = 1;\n',
        'packages/app/tests/existing.test.ts': 'test("a", () => {});\n',
        'packages/other/x.ts': 'export const x = 1;\n',
      },
    });
    cleanupDirs.push(repo);
    const appDir = path.join(repo, 'packages', 'app');

    // Pre-dirty file in subdirectory before baseline
    write(repo, 'packages/app/dirty.txt', 'v1\n');
    write(repo, 'packages/app/untouched-dirty.txt', 'keep\n');
    const baseline = snapshotBaseline(appDir);

    // Modify pre-dirty file, existing test, tracked file, and sibling package file
    write(repo, 'packages/app/dirty.txt', 'v1\nv2\n');
    write(repo, 'packages/app/tests/existing.test.ts', 'test("a", () => {});\ntest("b", () => {});\n');
    write(repo, 'packages/app/src/index.ts', 'export const a = 2;\n');
    write(repo, 'packages/other/x.ts', 'export const x = 2;\n');

    const changes = computeChangeSet(appDir, baseline);
    expect(changes.changes.has('untouched-dirty.txt')).toBe(false);
    expect(changes.changes.has('dirty.txt')).toBe(true);
    expect(changes.changes.has('tests/existing.test.ts')).toBe(true);
    expect(changes.changes.has('src/index.ts')).toBe(true);
    expect(changes.changes.has('../other/x.ts')).toBe(true);

    // Even with allowed_paths=[], sibling ../other/x.ts must be flagged outside_allowed_paths!
    const audit = auditChanges(appDir, changes, {
      allowedPaths: [],
      protectExistingTests: true,
      existingBefore: baseline.existingBefore,
    });
    expect(audit.outOfScopeFiles).toContainEqual({
      path: 'tests/existing.test.ts',
      reason: 'protected_existing_test',
    });
    expect(audit.outOfScopeFiles).toContainEqual({
      path: '../other/x.ts',
      reason: 'outside_allowed_paths',
    });

    const diff = readFileDiff(appDir, 'src/index.ts', 120);
    expect(diff.source).toBe('git_diff');
    expect(diff.diff).toContain('+export const a = 2;');
  });
});

describe('v1.4 exact test whitelist, multilingual globs & multi-hop retry chain (D-05, D-06, D-07)', () => {
  it('blocks modifying existing tests under directory globs unless exact file is allowed', () => {
    const repo = createRepo({
      files: {
        'tests/old.test.ts': 'test("old", () => {});\n',
      },
    });
    cleanupDirs.push(repo);
    const baseline = snapshotBaseline(repo);

    write(repo, 'tests/old.test.ts', 'test("old", () => {});\ntest("edited", () => {});\n');
    write(repo, 'tests/new.test.ts', 'test("new", () => {});\n');
    const changes = computeChangeSet(repo, baseline);

    const dirGlobAudit = auditChanges(repo, changes, {
      allowedPaths: ['tests/**'],
      protectExistingTests: true,
      existingBefore: baseline.existingBefore,
    });
    expect(dirGlobAudit.outOfScopeFiles).toContainEqual({
      path: 'tests/old.test.ts',
      reason: 'protected_existing_test',
    });
    expect(dirGlobAudit.touchedFiles.find((f) => f.path === 'tests/new.test.ts')?.out_of_scope).toBe(false);

    const exactAudit = auditChanges(repo, changes, {
      allowedPaths: ['tests/old.test.ts', 'tests/new.test.ts'],
      protectExistingTests: true,
      existingBefore: baseline.existingBefore,
    });
    expect(exactAudit.outOfScopeFiles).toEqual([]);
  });

  it('recognises Python, Go, Kotlin/Android and nested test paths', () => {
    for (const candidate of [
      'tests/test_foo.py',
      'pkg/bar_test.py',
      'internal/foo_test.go',
      'app/src/test/FooTest.kt',
      'app/src/androidTest/BarTest.kt',
      'services/api/tests/unit.ts',
      'services/api/__test__/unit.ts',
    ]) {
      expect(isTestPath(candidate), candidate).toBe(true);
    }
    expect(isTestPath('../other/tests/test_foo.py')).toBe(true);
    expect(isTestPath('src/service.py')).toBe(false);
  });

  it('inherits newly created tests across 3-hop retry_from_task_id chains', async () => {
    const repo = createRepo({ files: { 'src/app.ts': 'export const v = 1;\n' } });
    cleanupDirs.push(repo);

    // Round 1 creates tests/round1.test.ts (fails a verify gate)
    usePlan({
      ops: [
        { op: 'write', path: 'tests/round1.test.ts', content: 'test("r1", () => {});\n' },
        { op: 'print', text: 'round 1' },
      ],
    });
    const r1 = await runExecute({
      workspace_dir: repo,
      title: 'round 1',
      task_spec: 'create test',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: ['node -e "process.exit(1)"'],
      timeout_sec: 60,
    });
    expect(r1.receipt.status).toBe('failed');

    // Round 2 edits src/app.ts only (does not touch tests/round1.test.ts)
    usePlan({
      ops: [
        { op: 'write', path: 'src/app.ts', content: 'export const v = 2;\n' },
        { op: 'print', text: 'round 2' },
      ],
    });
    const r2 = await runExecute({
      workspace_dir: repo,
      title: 'round 2',
      task_spec: 'update src',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: ['node -e "process.exit(1)"'],
      timeout_sec: 60,
      retry_from_task_id: r1.receipt.task_id,
    });
    expect(r2.receipt.retry_from_task_id).toBe(r1.receipt.task_id);

    // Round 3 updates tests/round1.test.ts created in Round 1: must NOT be flagged!
    usePlan({
      ops: [
        { op: 'write', path: 'tests/round1.test.ts', content: 'test("r1", () => {});\ntest("r3", () => {});\n' },
        { op: 'print', text: 'round 3' },
      ],
    });
    const r3 = await runExecute({
      workspace_dir: repo,
      title: 'round 3',
      task_spec: 'update round 1 test',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
      retry_from_task_id: r2.receipt.task_id,
    });
    expect(r3.receipt.status).toBe('done');
    expect(r3.receipt.out_of_scope_files).toEqual([]);
  }, 45000);
});

describe('v1.4 empty-repo staging & timeout gate-recovery warn (D-08, D-14)', () => {
  it('detects git-added new files inside an empty repository without HEAD', () => {
    const repo = createRepo({ commit: false, files: { 'init.txt': 'seed\n' } });
    cleanupDirs.push(repo);
    const baseline = snapshotBaseline(repo);

    write(repo, 'staged.ts', 'export const ok = true;\n');
    git(repo, ['add', 'staged.ts']);
    const changes = computeChangeSet(repo, baseline);

    expect(changes.changes.has('staged.ts')).toBe(true);
    expect(changes.changes.get('staged.ts')?.isNew).toBe(true);
  });

  it('downgrades timeout to warn when verify_cmds all pass, touched>0, no out-of-scope, !blocked', async () => {
    const passing = [{ cmd: 'ok', passed: true, exit_code: 0, duration_ms: 1, error_tail: '' }];
    expect(
      determineStatus({
        timedOut: true,
        blocked: false,
        exitCode: null,
        gateResults: passing,
        outOfScopeCount: 0,
        headChanged: false,
        touchedCount: 2,
      }),
    ).toBe('warn');

    // Remains timeout when blocked, no gates, or zero touched files
    expect(
      determineStatus({
        timedOut: true,
        blocked: true,
        exitCode: null,
        gateResults: passing,
        outOfScopeCount: 0,
        headChanged: false,
        touchedCount: 2,
      }),
    ).toBe('timeout');
    expect(
      determineStatus({
        timedOut: true,
        blocked: false,
        exitCode: null,
        gateResults: [],
        outOfScopeCount: 0,
        headChanged: false,
        touchedCount: 2,
      }),
    ).toBe('timeout');

    // End-to-end execution: write a file, hang until timeout, verify_cmd passes -> warn + timed_out: true
    const repo = createRepo({ files: { 'src/a.ts': 'export const a = 1;\n' } });
    cleanupDirs.push(repo);
    usePlan({
      ops: [
        { op: 'write', path: 'src/a.ts', content: 'export const a = 2;\n' },
        { op: 'sleep', ms: 60000 },
      ],
    });
    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'timeout but gates pass',
      task_spec: 'update src/a.ts',
      allowed_paths: ['src/**'],
      protect_existing_tests: true,
      verify_cmds: ['node -e "process.exit(0)"'],
      timeout_sec: 2,
    });
    expect(receipt.status).toBe('warn');
    expect(receipt.timed_out).toBe(true);
    expect(receipt.deviations_or_assumptions).toContain('all verify_cmds passed');
  }, 30000);
});

describe('v1.4 readFileDiff security & Windows GBK decoding (D-15, D-22)', () => {
  it('blocks symlink escapes and refuses reading .gitignore-ignored sensitive files', () => {
    const repo = createRepo({
      files: {
        '.gitignore': '.env\n',
        'src/app.ts': 'export const a = 1;\n',
      },
    });
    cleanupDirs.push(repo);
    const outsideDir = tmpDir('dsh-worker-outside-');
    cleanupDirs.push(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET\n');

    const linkPath = path.join(repo, 'escape-link');
    fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

    expect(() => readFileDiff(repo, 'escape-link/secret.txt', 50)).toThrow(GatekeeperError);
    try {
      readFileDiff(repo, 'escape-link/secret.txt', 50);
    } catch (err) {
      expect((err as GatekeeperError).code).toBe('path_escape');
    }

    write(repo, '.env', 'DEEPSEEK_API_KEY=sk-secret\n');
    const envDiff = readFileDiff(repo, '.env', 50);
    expect(envDiff.source).toBe('none');
    expect(envDiff.diff).toContain('ignored by .gitignore');
    expect(envDiff.diff).not.toContain('sk-secret');
  });

  it('decodes GBK/CP936 bytes cleanly on win32 without replacement characters', () => {
    // GBK bytes for "中文报错" = D6 D0 CE C4 B1 A8 B4 ED
    const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xa8, 0xb4, 0xed]);
    const decoded = decodeProcessOutput([gbkBytes], 'win32');
    expect(decoded).toBe('中文报错');
    expect(decoded).not.toContain('\uFFFD');

    const utf8Bytes = Buffer.from('UTF-8 中文正常', 'utf8');
    expect(decodeProcessOutput([utf8Bytes], 'win32')).toBe('UTF-8 中文正常');
  });
});
