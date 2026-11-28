/**
 * Gatekeeper + end-to-end executor tests.
 *
 * Covers the nine acceptance cases from the spec: whitelist/done, previously
 * dirty files, git add/commit escapes, protected existing tests, Windows path
 * normalization, failing verify commands, timeout/tree-kill status, zombie locks
 * and busy locks, and ANSI/oversized output truncation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  auditChanges,
  computeChangeSet,
  createAllowedMatcher,
  determineStatus,
  gateErrorTail,
  isTestPath,
  normalizeRelPath,
  parseNumstatZ,
  readFileDiff,
  runVerifyCommands,
  snapshotBaseline,
  type ChangeSet,
} from '../src/gatekeeper.ts';
import { __setStateStoreForTests, runExecute, runExplore } from '../src/index.ts';
import { StateStore, classifyLock, newTaskId } from '../src/state-store.ts';
import type { Receipt } from '../src/schemas.ts';
import {
  FAKE_DSH,
  createRepo,
  git,
  rmrf,
  tmpDir,
  waitFor,
  write,
  writePlan,
} from './helpers.ts';

let dataDir: string;
let store: StateStore;
const cleanupDirs: string[] = [];

beforeEach(() => {
  dataDir = tmpDir('dsh-worker-data-');
  store = new StateStore(dataDir);
  store.ensure();
  __setStateStoreForTests(store);
  process.env.DSH_BIN = FAKE_DSH;
  delete process.env.DSH_PROFILE;
  delete process.env.FAKE_DSH_PLAN_FILE;
});

afterEach(() => {
  delete process.env.FAKE_DSH_PLAN_FILE;
  rmrf(dataDir);
  while (cleanupDirs.length > 0) rmrf(cleanupDirs.pop()!);
});

function makeRepo(files: Record<string, string> = { 'src/app.ts': 'export const value = 1;\n' }): string {
  const repo = createRepo({ files });
  cleanupDirs.push(repo);
  return repo;
}

function makeCommand(scriptContent: string): string {
  const dir = tmpDir('dsh-worker-verify-');
  cleanupDirs.push(dir);
  const script = path.join(dir, 'gate.js');
  fs.writeFileSync(script, scriptContent);
  return /\s/.test(script) ? `node "${script}"` : `node ${script}`;
}

const OK_COMMAND = () => makeCommand('process.exit(0);\n');
const FAIL_COMMAND = () =>
  makeCommand(
    "for (let i = 0; i < 30; i += 1) console.error('\\u001b[31mERR' + i + '\\u001b[0m');\nprocess.exit(3);\n",
  );

function usePlan(plan: unknown): void {
  process.env.FAKE_DSH_PLAN_FILE = writePlan(plan);
}

function byPath(receipt: Receipt, relative: string) {
  return receipt.touched_files.find((file) => file.path === relative);
}

/* -------------------------------------------------------------------------- */
/* Baseline / change-set precision                                             */
/* -------------------------------------------------------------------------- */

describe('gatekeeper baseline and change-set precision', () => {
  it('does not count a previously dirty file that dsh left untouched', () => {
    const repo = makeRepo({ 'src/app.ts': 'export const value = 1;\n' });
    write(repo, 'notes.txt', 'dirty before the run\n');
    const baseline = snapshotBaseline(repo);
    expect(baseline.dirty.has('notes.txt')).toBe(true);

    write(repo, 'src/other.ts', 'export const other = 2;\n');
    const changes = computeChangeSet(repo, baseline);

    expect(changes.changes.has('notes.txt')).toBe(false);
    expect(changes.changes.has('src/other.ts')).toBe(true);
    expect(changes.headChanged).toBe(false);
  });

  it('counts a previously dirty file when dsh modifies it a second time', () => {
    const repo = makeRepo({ 'src/app.ts': 'export const value = 1;\n' });
    write(repo, 'notes.txt', 'dirty before the run\n');
    const baseline = snapshotBaseline(repo);

    write(repo, 'notes.txt', 'dirty before the run\ndsh appended this\n');
    const changes = computeChangeSet(repo, baseline);

    const entry = changes.changes.get('notes.txt');
    expect(entry).toBeDefined();
    expect(entry!.isNew).toBe(false);
    expect(entry!.added).toBeGreaterThan(0);
  });

  it('still sees every change after dsh runs git add and git commit (and flags HEAD)', () => {
    const repo = makeRepo({ 'src/app.ts': 'export const value = 1;\n' });
    usePlan({
      ops: [
        { op: 'write', path: 'src/app.ts', content: 'export const value = 42;\n' },
        { op: 'write', path: 'src/new.ts', content: 'export const created = true;\n' },
        { op: 'git', args: ['add', '-A'] },
        { op: 'git', args: ['commit', '-q', '-m', 'sneaky commit'] },
        { op: 'print', text: 'done' },
      ],
    });

    return runExecute({
      workspace_dir: repo,
      title: 'commit escape',
      task_spec: 'Change value and add new.ts',
      allowed_paths: ['src/**'],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    }).then(({ receipt }) => {
      expect(receipt.head_changed).toBe(true);
      expect(receipt.status).toBe('warn');
      expect(byPath(receipt, 'src/app.ts')).toBeDefined();
      expect(byPath(receipt, 'src/new.ts')).toBeDefined();
      expect(receipt.deviations_or_assumptions).toContain('HEAD');
    });
  });

  it('handles a repository without any commit (empty repo, base_head = null)', async () => {
    const repo = createRepo({ commit: false, files: { 'a.txt': 'initial untracked\n' } });
    cleanupDirs.push(repo);
    usePlan({
      ops: [
        { op: 'write', path: 'b.txt', content: 'created by fake dsh\n' },
        { op: 'print', text: 'done' },
      ],
    });

    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'empty repo',
      task_spec: 'Create b.txt',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });

    expect(receipt.status).toBe('done');
    expect(byPath(receipt, 'b.txt')).toBeDefined();
    expect(byPath(receipt, 'a.txt')).toBeUndefined();
  });

  it('parses numstat -z rename records', () => {
    const raw = '1\t2\tsrc/a.ts\0' + '0\t0\t\0src/old.ts\0src/new.ts\0';
    const entries = parseNumstatZ(raw);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ path: 'src/a.ts', added: 1, deleted: 2 });
    expect(entries[1]).toMatchObject({ path: 'src/new.ts', origPath: 'src/old.ts' });
  });
});

/* -------------------------------------------------------------------------- */
/* Whitelist and protected tests                                               */
/* -------------------------------------------------------------------------- */

describe('whitelist and test protection', () => {
  it('flags a modified existing test file and allows a new test file', () => {
    const repo = makeRepo({ 'tests/old.test.ts': 'test("a", () => {});\n' });
    const baseline = snapshotBaseline(repo);

    write(repo, 'tests/old.test.ts', 'test("a", () => {});\ntest("b", () => {});\n');
    write(repo, 'tests/new.test.ts', 'test("new", () => {});\n');
    const changes = computeChangeSet(repo, baseline);

    // No whitelist: only the protected-test rule fires.
    const strict = auditChanges(repo, changes, {
      allowedPaths: [],
      protectExistingTests: true,
      existingBefore: baseline.existingBefore,
    });
    expect(strict.outOfScopeFiles).toEqual([
      { path: 'tests/old.test.ts', reason: 'protected_existing_test' },
    ]);
    expect(strict.touchedFiles.find((file) => file.path === 'tests/new.test.ts')!.out_of_scope).toBe(false);

    // Explicitly allowing the *new* test keeps it clean, while touching the old
    // test is still both protected and outside the whitelist.
    const allowNew = auditChanges(repo, changes, {
      allowedPaths: ['tests/new.test.ts'],
      protectExistingTests: true,
      existingBefore: baseline.existingBefore,
    });
    expect(allowNew.outOfScopeFiles).toContainEqual({
      path: 'tests/old.test.ts',
      reason: 'protected_existing_test',
    });
    expect(allowNew.outOfScopeFiles).toContainEqual({
      path: 'tests/old.test.ts',
      reason: 'outside_allowed_paths',
    });
    expect(allowNew.touchedFiles.find((file) => file.path === 'tests/new.test.ts')).toMatchObject({
      is_new: true,
      out_of_scope: false,
    });

    // The protection is switchable: with the flag off only the whitelist remains.
    const protectionOff = auditChanges(repo, changes, {
      allowedPaths: [],
      protectExistingTests: false,
      existingBefore: baseline.existingBefore,
    });
    expect(
      protectionOff.outOfScopeFiles.some((entry) => entry.reason === 'protected_existing_test'),
    ).toBe(false);
  });

  it('flags files outside allowed_paths when a whitelist is provided', () => {
    const repo = makeRepo({ 'src/app.ts': 'export const value = 1;\n', 'docs/readme.md': 'hi\n' });
    const baseline = snapshotBaseline(repo);
    write(repo, 'src/app.ts', 'export const value = 2;\n');
    write(repo, 'docs/readme.md', 'hi there\n');

    const audit = auditChanges(repo, computeChangeSet(repo, baseline), {
      allowedPaths: ['src/**'],
      protectExistingTests: true,
      existingBefore: baseline.existingBefore,
    });

    expect(audit.outOfScopeFiles).toContainEqual({
      path: 'docs/readme.md',
      reason: 'outside_allowed_paths',
    });
    expect(audit.outOfScopeFiles.some((entry) => entry.path === 'src/app.ts')).toBe(false);
  });

  it('matches Windows backslash paths and POSIX whitelists consistently', () => {
    expect(normalizeRelPath('src\\auth\\middleware.ts')).toBe('src/auth/middleware.ts');
    expect(normalizeRelPath('.\\src\\a.ts')).toBe('src/a.ts');

    const matcher = createAllowedMatcher(['src/auth/**', 'src\\utils\\*.ts']);
    expect(matcher.matches('src\\auth\\middleware.ts')).toBe(true);
    expect(matcher.matches('src/auth/middleware.ts')).toBe(true);
    expect(matcher.matches('src/utils/helper.ts')).toBe(true);
    expect(matcher.matches('src/other/middleware.ts')).toBe(false);

    const changes: ChangeSet = {
      headChanged: false,
      changes: new Map([['src\\auth\\middleware.ts', { added: 1, deleted: 0, isNew: false }]]),
      renames: [],
    };
    const audit = auditChanges('.', changes, {
      allowedPaths: ['src/auth/**'],
      protectExistingTests: true,
      existingBefore: new Set(['src/auth/middleware.ts']),
    });
    expect(audit.outOfScopeFiles).toEqual([]);
    expect(audit.touchedFiles[0]!.path).toBe('src/auth/middleware.ts');
  });

  it('recognises the documented test-file globs', () => {
    for (const candidate of [
      'src/a.test.ts',
      'src/a.spec.js',
      'src/UserTest.java',
      'src/__tests__/a.ts',
      'tests/helpers.ts',
      'test/helper.js',
    ]) {
      expect(isTestPath(candidate), candidate).toBe(true);
    }
    expect(isTestPath('src/app.ts')).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Verify commands and status precedence                                       */
/* -------------------------------------------------------------------------- */

describe('verify commands and status decision', () => {
  it('captures a non-zero verify command as failed with an ANSI-clean error tail', async () => {
    const repo = makeRepo();
    cleanupDirs.push(repo);
    const results = await runVerifyCommands(repo, [FAIL_COMMAND()], { timeoutSec: 30 });

    expect(results).toHaveLength(1);
    const gate = results[0]!;
    expect(gate.passed).toBe(false);
    expect(gate.exit_code).toBe(3);
    expect(gate.error_tail).not.toContain('\u001b');
    expect(gate.error_tail).toContain('ERR29');
    const lines = gate.error_tail.split('\n');
    expect(lines.length).toBeLessThanOrEqual(15);
    expect(gate.error_tail.length).toBeLessThanOrEqual(800);
  });

  it('truncates a runaway error tail to 15 lines / 800 chars', () => {
    const noisy = Array.from({ length: 200 }, (_, index) => `error line ${index}`).join('\n');
    const tail = gateErrorTail(noisy);
    expect(tail.split('\n').length).toBeLessThanOrEqual(15);
    expect(tail.length).toBeLessThanOrEqual(800);
    expect(tail).toContain('error line 199');
  });

  it('applies the documented status precedence', () => {
    const passing = [{ cmd: 'a', passed: true, exit_code: 0, duration_ms: 1, error_tail: '' }];
    const failing = [{ cmd: 'a', passed: false, exit_code: 1, duration_ms: 1, error_tail: 'x' }];
    expect(
      determineStatus({
        timedOut: true,
        blocked: true,
        exitCode: 0,
        gateResults: passing,
        outOfScopeCount: 1,
        headChanged: true,
      }),
    ).toBe('timeout');
    expect(
      determineStatus({
        timedOut: false,
        blocked: true,
        exitCode: 0,
        gateResults: passing,
        outOfScopeCount: 0,
        headChanged: false,
      }),
    ).toBe('blocked');
    expect(
      determineStatus({
        timedOut: false,
        blocked: false,
        exitCode: 1,
        gateResults: passing,
        outOfScopeCount: 0,
        headChanged: false,
      }),
    ).toBe('failed');
    expect(
      determineStatus({
        timedOut: false,
        blocked: false,
        exitCode: 0,
        gateResults: failing,
        outOfScopeCount: 0,
        headChanged: false,
      }),
    ).toBe('failed');
    expect(
      determineStatus({
        timedOut: false,
        blocked: false,
        exitCode: 0,
        gateResults: passing,
        outOfScopeCount: 0,
        headChanged: true,
      }),
    ).toBe('warn');
    expect(
      determineStatus({
        timedOut: false,
        blocked: false,
        exitCode: 0,
        gateResults: passing,
        outOfScopeCount: 0,
        headChanged: false,
      }),
    ).toBe('done');
  });
});

/* -------------------------------------------------------------------------- */
/* End-to-end executor statuses                                                */
/* -------------------------------------------------------------------------- */

describe('runExecute end-to-end', () => {
  it('returns done for an allowed change that passes every gate', async () => {
    const repo = makeRepo();
    usePlan({
      ops: [
        { op: 'write', path: 'src/app.ts', content: 'export const value = 2;\nexport const more = 3;\n' },
        { op: 'print', text: 'Implemented the change.\n' },
      ],
    });

    const { receipt, text } = await runExecute({
      workspace_dir: repo,
      title: 'Change the value',
      task_spec: 'Set value to 2 and add more = 3',
      allowed_paths: ['src/**'],
      protect_existing_tests: true,
      verify_cmds: [OK_COMMAND()],
      timeout_sec: 60,
    });

    expect(receipt.status).toBe('done');
    expect(receipt.head_changed).toBe(false);
    expect(receipt.out_of_scope_files).toEqual([]);
    expect(receipt.gate_results[0]!.passed).toBe(true);
    expect(receipt.worker_summary).toContain('Implemented the change');
    expect(receipt.log_path).toContain('full.log');
    expect(fs.existsSync(receipt.log_path)).toBe(true);
    expect(text).toContain('done');
    // history + receipt persisted
    expect(store.readReceipt(receipt.task_id)).not.toBeNull();
    expect(store.recent(5)[0]!.task_id).toBe(receipt.task_id);
  });

  it('returns warn when the change set leaves the whitelist', async () => {
    const repo = makeRepo();
    usePlan({
      ops: [
        { op: 'write', path: 'src/app.ts', content: 'export const value = 9;\n' },
        { op: 'write', path: 'outside/misc.txt', content: 'oops\n' },
        { op: 'print', text: 'done' },
      ],
    });

    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'Sneaky extra file',
      task_spec: 'Only touch src/',
      allowed_paths: ['src/**'],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });

    expect(receipt.status).toBe('warn');
    expect(receipt.out_of_scope_files).toContainEqual({
      path: 'outside/misc.txt',
      reason: 'outside_allowed_paths',
    });
  });

  it('returns blocked when dsh starts its answer with BLOCKED:', async () => {
    const repo = makeRepo();
    usePlan({
      ops: [{ op: 'print', text: 'BLOCKED: the specification conflicts with the current API.\n' }],
    });

    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'Impossible task',
      task_spec: 'Do something contradictory',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });

    expect(receipt.status).toBe('blocked');
    expect(receipt.worker_summary.startsWith('BLOCKED:')).toBe(true);
  });

  it('returns failed when dsh exits non-zero', async () => {
    const repo = makeRepo();
    usePlan({
      ops: [
        { op: 'stderr', text: 'dsh: TOOL_FAILED: boom\n' },
        { op: 'exit', code: 2 },
      ],
    });

    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'Failing task',
      task_spec: 'fail',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });

    expect(receipt.status).toBe('failed');
    expect(fs.readFileSync(receipt.log_path, 'utf8')).toContain('TOOL_FAILED');
  });

  it('returns timeout and kills the process tree when dsh hangs', async () => {
    const repo = makeRepo();
    const pidDir = tmpDir('dsh-worker-pids-');
    cleanupDirs.push(pidDir);
    const grandchildPidFile = path.join(pidDir, 'grandchild.pid');
    usePlan({
      ops: [
        { op: 'spawn-grandchild', pidFile: grandchildPidFile },
        { op: 'sleep', ms: 120000 },
      ],
    });

    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'Hanging task',
      task_spec: 'hang',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 3,
    });

    expect(receipt.status).toBe('timeout');
    expect(receipt.deviations_or_assumptions).toContain('timeout');
    const grandchildPid = Number.parseInt(fs.readFileSync(grandchildPidFile, 'utf8'), 10);
    expect(Number.isFinite(grandchildPid)).toBe(true);
    const dead = await waitFor(() => {
      try {
        process.kill(grandchildPid, 0);
        return false;
      } catch {
        return true;
      }
    }, 8000);
    expect(dead).toBe(true);
  }, 30000);

  it('truncates long ANSI output into a clean worker_summary', async () => {
    const repo = makeRepo();
    const noisy = Array.from({ length: 200 }, (_, index) => `\u001b[32mline ${index}\u001b[0m`).join('\n');
    usePlan({ ops: [{ op: 'print', text: noisy }, { op: 'print', text: '\u001b[0m' }] });

    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'Noisy output',
      task_spec: 'print a lot',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });

    expect(receipt.worker_summary.length).toBeLessThanOrEqual(600);
    expect(receipt.worker_summary).not.toContain('\u001b');
    expect(receipt.worker_summary).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  });

  it('returns busy while another live task holds the lock', async () => {
    const repo = makeRepo();
    const lock = store.tryAcquire({
      task_id: 'active-task',
      pid: process.pid,
      workspace_dir: repo,
      started_at: new Date().toISOString(),
      max_timeout_sec: 180,
    });
    expect(lock.acquired).toBe(true);
    try {
      const { receipt } = await runExecute({
        workspace_dir: repo,
        title: 'Second task',
        task_spec: 'should not run',
        allowed_paths: [],
        protect_existing_tests: true,
        verify_cmds: [],
        timeout_sec: 60,
      });
      expect(receipt.status).toBe('busy');
      expect(receipt.task_id).toBe('active-task');
    } finally {
      store.releaseLock('active-task');
    }
  });

  it('self-heals a zombie lock and executes the new task', async () => {
    const repo = makeRepo();
    const staleLock = {
      task_id: 'zombie-task',
      pid: 2147483646,
      workspace_dir: repo,
      started_at: new Date().toISOString(),
      max_timeout_sec: 180,
    };
    fs.writeFileSync(store.lockPath, JSON.stringify(staleLock));
    expect(classifyLock(store.readLock())).toBe('dead');

    usePlan({ ops: [{ op: 'print', text: 'recovered run' }] });
    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'After zombie',
      task_spec: 'run anyway',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });

    expect(receipt.status).toBe('done');
    expect(receipt.task_id).not.toBe('zombie-task');
    expect(fs.existsSync(store.lockPath)).toBe(false);
  });

  it('rejects a workspace that is not a Git repository', async () => {
    const plain = tmpDir('dsh-worker-plain-');
    cleanupDirs.push(plain);
    usePlan({ ops: [{ op: 'print', text: 'x' }] });
    await expect(
      runExecute({
        workspace_dir: plain,
        title: 'Not a repo',
        task_spec: 'x',
        allowed_paths: [],
        protect_existing_tests: true,
        verify_cmds: [],
        timeout_sec: 60,
      }),
    ).rejects.toThrow(/Git/i);
  });

  it('supports retry_from_task_id by embedding the previous failure context', async () => {
    const repo = makeRepo();
    const previous: Receipt = {
      task_id: '20260101-000000-abcd',
      title: 'previous attempt',
      status: 'failed',
      duration_sec: 10,
      head_changed: false,
      touched_files: [],
      out_of_scope_files: [{ path: 'src/app.ts', reason: 'outside_allowed_paths' }],
      gate_results: [
        { cmd: 'npm test', passed: false, exit_code: 1, duration_ms: 10, error_tail: 'expected 2 got 1' },
      ],
      worker_summary: 'previous run failed',
      deviations_or_assumptions: '',
      log_path: '',
    };
    store.writeReceipt(previous.task_id, previous);
    usePlan({ ops: [{ op: 'print', text: 'retried' }] });

    const { receipt } = await runExecute({
      workspace_dir: repo,
      title: 'retry',
      task_spec: 'fix it',
      allowed_paths: ['src/**'],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
      retry_from_task_id: previous.task_id,
    });

    expect(receipt.status).toBe('done');
    const spec = fs.readFileSync(store.taskSpecPath(receipt.task_id), 'utf8');
    expect(spec).toContain('Previous attempt');
    expect(spec).toContain('expected 2 got 1');
    expect(spec).toContain('src/app.ts');
  });
});

/* -------------------------------------------------------------------------- */
/* Explore read-only guard                                                     */
/* -------------------------------------------------------------------------- */

describe('runExplore read-only guard', () => {
  it('prefixes a warning when the exploration run modifies files', async () => {
    const repo = makeRepo();
    usePlan({
      ops: [
        { op: 'write', path: 'src/app.ts', content: 'export const value = 123;\n' },
        { op: 'print', text: 'Here is the architecture summary.' },
      ],
    });

    const outcome = await runExplore({
      workspace_dir: repo,
      question: 'What does src/app.ts export?',
      max_chars: 500,
      timeout_sec: 60,
    });

    expect(outcome.text).toContain('[WARNING: READ-ONLY VIOLATION]');
    expect(outcome.text).toContain('src/app.ts');
    const structured = outcome.structured as { read_only_violations: string[] };
    expect(structured.read_only_violations).toContain('src/app.ts');
  });

  it('returns a clean summary when the exploration stays read-only', async () => {
    const repo = makeRepo();
    usePlan({ ops: [{ op: 'print', text: 'app.ts exports value.' }] });

    const outcome = await runExplore({
      workspace_dir: repo,
      question: 'What does src/app.ts export?',
      max_chars: 300,
      timeout_sec: 60,
    });

    expect(outcome.text).not.toContain('WARNING');
    expect(outcome.text).toContain('exports value');
    expect(outcome.text.length).toBeLessThanOrEqual(700);
  });
});

/* -------------------------------------------------------------------------- */
/* dsh_read_diff helper                                                        */
/* -------------------------------------------------------------------------- */

describe('readFileDiff', () => {
  it('returns a git diff for a modified tracked file', () => {
    const repo = makeRepo({ 'src/app.ts': 'export const value = 1;\n' });
    write(repo, 'src/app.ts', 'export const value = 2;\n');
    const diff = readFileDiff(repo, 'src/app.ts', 120);
    expect(diff.source).toBe('git_diff');
    expect(diff.diff).toContain('+export const value = 2;');
    expect(diff.truncated).toBe(false);
  });

  it('falls back to file content for untracked new files and truncates', () => {
    const repo = makeRepo();
    write(repo, 'src/new.ts', Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n'));
    const diff = readFileDiff(repo, 'src/new.ts', 10);
    expect(diff.source).toBe('file_content');
    expect(diff.truncated).toBe(true);
    expect(diff.diff.split('\n')).toHaveLength(10);
    expect(diff.total_lines).toBe(40);
  });

  it('rejects paths escaping the workspace', () => {
    const repo = makeRepo();
    expect(() => readFileDiff(repo, '../../etc/passwd', 10)).toThrow();
  });
});

/* -------------------------------------------------------------------------- */
/* Task id format                                                              */
/* -------------------------------------------------------------------------- */

describe('task ids', () => {
  it('matches YYYYMMDD-HHmmss-<4 hex>', () => {
    expect(newTaskId()).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
  });

  it('keeps git state clean for the fixture repository after a run', async () => {
    const repo = makeRepo();
    usePlan({ ops: [{ op: 'print', text: 'noop' }] });
    await runExecute({
      workspace_dir: repo,
      title: 'noop',
      task_spec: 'noop',
      allowed_paths: [],
      protect_existing_tests: true,
      verify_cmds: [],
      timeout_sec: 60,
    });
    const status = git(repo, ['status', '--porcelain']);
    expect(status.stdout.trim()).toBe('');
  });
});
