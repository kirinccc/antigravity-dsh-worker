/**
 * gatekeeper.ts — the deterministic verification layer. It never trusts what dsh
 * says: it takes a SHA-256 baseline before the run, then computes the real change
 * set afterwards (including staged/committed and previously-dirty files), audits
 * it against the whitelist and protected tests, and runs the caller's verification
 * commands itself.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import picomatch from 'picomatch';
import {
  cleanAnsi,
  killProcessTree,
  parsePorcelainZ,
  truncate,
} from './dsh-adapter.js';
import type {
  GateResult,
  OutOfScopeFile,
  OutOfScopeReason,
  TaskStatus,
  TouchedFile,
} from './schemas.js';
import {
  GATE_ERROR_TAIL_MAX_CHARS,
  GATE_ERROR_TAIL_MAX_LINES,
} from './schemas.js';

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

export class GatekeeperError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'GatekeeperError';
    this.code = code;
  }
}

/* -------------------------------------------------------------------------- */
/* Git plumbing                                                                */
/* -------------------------------------------------------------------------- */

export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function runGit(workspaceDir: string, args: string[]): GitResult {
  const result = spawnSync('git', args, {
    cwd: workspaceDir,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    code: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

export function isGitRepository(workspaceDir: string): boolean {
  if (!fs.existsSync(workspaceDir)) return false;
  const result = runGit(workspaceDir, ['rev-parse', '--is-inside-work-tree']);
  return result.code === 0 && result.stdout.trim() === 'true';
}

/** HEAD SHA, or null for a `git init`ed repository without commits. */
export function getHead(workspaceDir: string): string | null {
  const result = runGit(workspaceDir, ['rev-parse', '--verify', 'HEAD']);
  if (result.code !== 0) return null;
  const head = result.stdout.trim();
  return head.length > 0 ? head : null;
}

export function listTrackedFiles(workspaceDir: string): Set<string> {
  const result = runGit(workspaceDir, ['ls-files', '-z']);
  const files = new Set<string>();
  if (result.code !== 0) return files;
  for (const entry of result.stdout.split('\0')) {
    if (entry) files.add(normalizeRelPath(entry));
  }
  return files;
}

export function listUntrackedFiles(workspaceDir: string): string[] {
  const result = runGit(workspaceDir, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (result.code !== 0) return [];
  return result.stdout
    .split('\0')
    .filter(Boolean)
    .map((entry) => normalizeRelPath(entry));
}

export function normalizeRelPath(value: string): string {
  return value
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/');
}

function hashFile(workspaceDir: string, relative: string): string {
  const absolute = path.join(workspaceDir, relative);
  try {
    const stat = fs.statSync(absolute);
    if (stat.isDirectory()) return 'DIRECTORY';
    return crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'DELETED';
    return 'UNREADABLE';
  }
}

export function countTextLines(text: string): number {
  if (text.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  if (!text.endsWith('\n')) count += 1;
  return count;
}

function countFileLines(workspaceDir: string, relative: string): number {
  try {
    const buffer = fs.readFileSync(path.join(workspaceDir, relative));
    if (buffer.includes(0)) return 0; // binary: do not pretend to have lines
    return countTextLines(buffer.toString('utf8'));
  } catch {
    return 0;
  }
}

/* -------------------------------------------------------------------------- */
/* Baseline snapshot                                                           */
/* -------------------------------------------------------------------------- */

export interface BaselineEntry {
  hash: string;
  lines: number;
  isDeleted: boolean;
}

export interface Baseline {
  baseHead: string | null;
  dirty: Map<string, BaselineEntry>;
  tracked: Set<string>;
  /** Every path that already existed before the run (tracked or dirty). */
  existingBefore: Set<string>;
}

/**
 * Snapshot `git status --porcelain -uall -z` content hashes plus the tracked
 * file list. Dirty-before files get a hash so a second modification by dsh is
 * still detected precisely.
 */
export function snapshotBaseline(workspaceDir: string): Baseline {
  if (!isGitRepository(workspaceDir)) {
    throw new GatekeeperError(
      'not_a_git_repository',
      `workspace_dir is not inside a Git work tree: ${workspaceDir}`,
    );
  }
  const baseHead = getHead(workspaceDir);
  const dirty = new Map<string, BaselineEntry>();
  const status = runGit(workspaceDir, ['status', '--porcelain', '-uall', '-z']);
  if (status.code === 0) {
    for (const entry of parsePorcelainZ(status.stdout)) {
      for (const relative of [entry.path, entry.origPath].filter(Boolean) as string[]) {
        const normalized = normalizeRelPath(relative);
        if (dirty.has(normalized)) continue;
        const hash = hashFile(workspaceDir, normalized);
        dirty.set(normalized, {
          hash,
          lines: hash === 'DELETED' ? 0 : countFileLines(workspaceDir, normalized),
          isDeleted: hash === 'DELETED',
        });
      }
    }
  }
  const tracked = listTrackedFiles(workspaceDir);
  const existingBefore = new Set<string>([...tracked, ...dirty.keys()]);
  return { baseHead, dirty, tracked, existingBefore };
}

/* -------------------------------------------------------------------------- */
/* Change set computation                                                      */
/* -------------------------------------------------------------------------- */

export interface ChangeEntry {
  added: number;
  deleted: number;
  isNew: boolean;
  origPath?: string;
}

export interface ChangeSet {
  headChanged: boolean;
  changes: Map<string, ChangeEntry>;
  renames: Array<{ from: string; to: string }>;
}

interface NumstatEntry {
  added: number;
  deleted: number;
  path: string;
  origPath?: string;
}

export function parseNumstatZ(raw: string): NumstatEntry[] {
  const fields = raw.split('\0');
  const entries: NumstatEntry[] = [];
  let index = 0;
  while (index < fields.length) {
    const field = fields[index];
    if (!field) {
      index += 1;
      continue;
    }
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(field);
    if (!match) {
      index += 1;
      continue;
    }
    const added = match[1] === '-' || match[1] === undefined ? 0 : Number(match[1]);
    const deleted = match[2] === '-' || match[2] === undefined ? 0 : Number(match[2]);
    const remainingPath = match[3] ?? '';
    if (remainingPath === '') {
      const from = fields[index + 1] ?? '';
      const to = fields[index + 2] ?? '';
      if (from && to) {
        entries.push({ added, deleted, path: normalizeRelPath(to), origPath: normalizeRelPath(from) });
      }
      index += 3;
      continue;
    }
    entries.push({ added, deleted, path: normalizeRelPath(remainingPath) });
    index += 1;
  }
  return entries;
}

/**
 * Compute what really changed, regardless of git add / git commit attempts and
 * regardless of files that were already dirty before the run.
 */
export function computeChangeSet(workspaceDir: string, baseline: Baseline): ChangeSet {
  const afterHead = getHead(workspaceDir);
  const headChanged = afterHead !== baseline.baseHead;
  const changes = new Map<string, ChangeEntry>();
  const renames: Array<{ from: string; to: string }> = [];

  if (baseline.baseHead) {
    const numstat = runGit(workspaceDir, ['diff', baseline.baseHead, '--numstat', '-z']);
    if (numstat.code === 0) {
      for (const entry of parseNumstatZ(numstat.stdout)) {
        const currentHash = hashFile(workspaceDir, entry.path);
        const before = baseline.dirty.get(entry.path);
        if (before && before.hash === currentHash) continue; // untouched pre-existing dirty file
        const existing: ChangeEntry = {
          added: entry.added,
          deleted: entry.deleted,
          isNew: !baseline.existingBefore.has(entry.path),
        };
        if (entry.origPath) {
          existing.origPath = entry.origPath;
          renames.push({ from: entry.origPath, to: entry.path });
        }
        changes.set(entry.path, existing);
      }
    }
  }

  // Fallback for an empty repository (no HEAD) and safety net for pre-dirty files
  // that appear in neither diff nor untracked listings (e.g. staged after `git add`).
  for (const [relative, before] of baseline.dirty) {
    if (changes.has(relative)) continue;
    const currentHash = hashFile(workspaceDir, relative);
    if (currentHash === before.hash) continue;
    changes.set(relative, {
      added: currentHash === 'DELETED' ? 0 : countFileLines(workspaceDir, relative),
      deleted: before.isDeleted ? 0 : before.lines,
      isNew: !baseline.existingBefore.has(relative) && before.isDeleted,
    });
  }

  for (const relative of listUntrackedFiles(workspaceDir)) {
    if (changes.has(relative)) continue;
    const before = baseline.dirty.get(relative);
    const currentHash = hashFile(workspaceDir, relative);
    if (before && before.hash === currentHash) continue;
    changes.set(relative, {
      added: countFileLines(workspaceDir, relative),
      deleted: 0,
      isNew: !baseline.existingBefore.has(relative),
    });
  }

  return { headChanged, changes, renames };
}

/* -------------------------------------------------------------------------- */
/* Scope audit (whitelist + protected existing tests)                          */
/* -------------------------------------------------------------------------- */

const TEST_GLOBS = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/*Test.*',
  '**/__tests__/**',
  'tests/**',
  'test/**',
];

const isWindows = process.platform === 'win32';
const testMatcher = picomatch(TEST_GLOBS, { nocase: isWindows, dot: true });

export function isTestPath(relative: string): boolean {
  return testMatcher(normalizeRelPath(relative));
}

export interface AllowedMatcher {
  patterns: string[];
  matches(relative: string): boolean;
}

export function createAllowedMatcher(patterns: string[]): AllowedMatcher {
  const normalized = patterns
    .map((pattern) => normalizeRelPath(pattern.trim()))
    .filter((pattern) => pattern.length > 0);
  if (normalized.length === 0) {
    return { patterns: normalized, matches: () => false };
  }
  const globs = normalized.map((pattern) => (pattern.endsWith('/') ? `${pattern}**` : pattern));
  const matcher = picomatch(globs, { nocase: isWindows, dot: true });
  const prefixes = normalized.map((pattern) => pattern.replace(/\/+$/, '')).filter(Boolean);
  return {
    patterns: normalized,
    matches: (relative: string): boolean => {
      const target = normalizeRelPath(relative);
      if (matcher(target)) return true;
      return prefixes.some((prefix) => target === prefix || target.startsWith(`${prefix}/`));
    },
  };
}

export interface AuditOptions {
  allowedPaths: string[];
  protectExistingTests: boolean;
  existingBefore: Set<string>;
  /**
   * Test files created by a previous (reworked) attempt: they already existed
   * when this run snapshotted the baseline, but they are this task's own new
   * tests, so `protectExistingTests` must not flag them.
   */
  allowExistingTestPaths?: Set<string> | string[];
}

export interface AuditResult {
  touchedFiles: TouchedFile[];
  outOfScopeFiles: OutOfScopeFile[];
}

export function auditChanges(
  workspaceDir: string,
  changeSet: ChangeSet,
  options: AuditOptions,
): AuditResult {
  void workspaceDir;
  const allowed = createAllowedMatcher(options.allowedPaths);
  const restrictWhitelist = allowed.patterns.length > 0;
  const allowedRetryTests = new Set(
    (options.allowExistingTestPaths ? [...options.allowExistingTestPaths] : []).map(normalizeRelPath),
  );
  const touchedFiles: TouchedFile[] = [];
  const outOfScope = new Map<string, OutOfScopeFile>();

  const flag = (relative: string, reason: OutOfScopeReason): void => {
    const key = `${relative}\u0000${reason}`;
    if (!outOfScope.has(key)) outOfScope.set(key, { path: normalizeRelPath(relative), reason });
  };

  for (const relative of [...changeSet.changes.keys()].sort()) {
    const entry = changeSet.changes.get(relative)!;
    const reasons: OutOfScopeReason[] = [];
    if (restrictWhitelist && !allowed.matches(relative)) {
      reasons.push('outside_allowed_paths');
    }
    if (
      options.protectExistingTests &&
      options.existingBefore.has(relative) &&
      isTestPath(relative) &&
      !allowed.matches(relative) &&
      !allowedRetryTests.has(normalizeRelPath(relative))
    ) {
      reasons.push('protected_existing_test');
    }
    for (const reason of reasons) flag(relative, reason);
    const normalized = normalizeRelPath(relative);
    touchedFiles.push({
      path: normalized,
      added: entry.added,
      deleted: entry.deleted,
      is_new: entry.isNew,
      out_of_scope: reasons.length > 0,
    });
  }

  for (const rename of changeSet.renames) {
    const from = normalizeRelPath(rename.from);
    if (
      options.protectExistingTests &&
      options.existingBefore.has(from) &&
      isTestPath(from) &&
      !allowedRetryTests.has(from)
    ) {
      flag(from, 'protected_existing_test');
    }
    if (restrictWhitelist && !allowed.matches(from)) {
      flag(from, 'renamed_away');
    }
  }

  const outOfScopeFiles = [...outOfScope.values()].sort((a, b) =>
    a.path === b.path ? a.reason.localeCompare(b.reason) : a.path.localeCompare(b.path),
  );
  const outOfScopePaths = new Set(outOfScopeFiles.map((entry) => entry.path));
  for (const file of touchedFiles) {
    if (outOfScopePaths.has(file.path)) file.out_of_scope = true;
  }
  return { touchedFiles, outOfScopeFiles };
}

/* -------------------------------------------------------------------------- */
/* Verification commands                                                       */
/* -------------------------------------------------------------------------- */

export interface VerifyOptions {
  timeoutSec?: number;
  env?: NodeJS.ProcessEnv;
}

export function gateErrorTail(combinedOutput: string): string {
  const cleaned = cleanAnsi(combinedOutput).replace(/\r/g, '');
  const lines = cleaned.split('\n');
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
  const tail = lines.slice(-GATE_ERROR_TAIL_MAX_LINES).join('\n');
  return truncate(tail, GATE_ERROR_TAIL_MAX_CHARS);
}

function runOneVerifyCommand(
  workspaceDir: string,
  command: string,
  timeoutSec: number,
  env: NodeJS.ProcessEnv,
): Promise<GateResult> {
  return new Promise<GateResult>((resolve) => {
    const startedAt = Date.now();
    let combined = '';
    let timedOut = false;

    const child = spawn(command, {
      cwd: workspaceDir,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...env,
        CI: 'true',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (combined.length < 2 * 1024 * 1024) combined += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (combined.length < 2 * 1024 * 1024) combined += chunk.toString('utf8');
    });

    const settle = (exitCode: number | null): void => {
      const durationMs = Date.now() - startedAt;
      const code = timedOut ? -1 : exitCode === null ? -1 : exitCode;
      const passed = !timedOut && code === 0;
      resolve({
        cmd: command,
        passed,
        exit_code: code,
        duration_ms: durationMs,
        error_tail: passed ? '' : gateErrorTail(combined),
      });
    };

    let guard: NodeJS.Timeout | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
      guard = setTimeout(() => settle(child.exitCode ?? null), 5000);
      guard.unref?.();
    }, Math.max(1, timeoutSec) * 1000);

    child.on('error', () => {
      clearTimeout(timer);
      if (guard) clearTimeout(guard);
      settle(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (guard) clearTimeout(guard);
      settle(code);
    });
  });
}

export async function runVerifyCommands(
  workspaceDir: string,
  commands: string[],
  options: VerifyOptions = {},
): Promise<GateResult[]> {
  const timeoutSec = options.timeoutSec ?? 120;
  const results: GateResult[] = [];
  for (const command of commands) {
    results.push(
      await runOneVerifyCommand(workspaceDir, command, timeoutSec, options.env ?? {}),
    );
  }
  return results;
}

/* -------------------------------------------------------------------------- */
/* Status decision                                                             */
/* -------------------------------------------------------------------------- */

export interface StatusInput {
  timedOut: boolean;
  blocked: boolean;
  exitCode: number | null;
  gateResults: GateResult[];
  outOfScopeCount: number;
  headChanged: boolean;
  spawnError?: boolean;
}

/** Spec §4.3 step 6 precedence: timeout > blocked > failed > warn > done. */
export function determineStatus(input: StatusInput): TaskStatus {
  if (input.timedOut) return 'timeout';
  if (input.blocked) return 'blocked';
  if (input.spawnError) return 'failed';
  if (input.exitCode !== 0) return 'failed';
  if (input.gateResults.some((gate) => !gate.passed)) return 'failed';
  if (input.outOfScopeCount > 0 || input.headChanged) return 'warn';
  return 'done';
}

/* -------------------------------------------------------------------------- */
/* On-demand single-file diff                                                  */
/* -------------------------------------------------------------------------- */

export interface FileDiff {
  file_path: string;
  diff: string;
  total_lines: number;
  truncated: boolean;
  source: 'git_diff' | 'file_content' | 'none';
}

export function readFileDiff(
  workspaceDir: string,
  filePath: string,
  maxLines: number,
): FileDiff {
  const relative = normalizeRelPath(filePath);
  const absolute = path.resolve(workspaceDir, relative);
  const workspaceRoot = path.resolve(workspaceDir);
  if (!absolute.startsWith(workspaceRoot + path.sep) && absolute !== workspaceRoot) {
    throw new GatekeeperError('path_escape', `file_path escapes the workspace: ${filePath}`);
  }

  const head = getHead(workspaceDir);
  const diffArgs = head ? ['diff', head, '--', relative] : ['diff', '--', relative];
  const diffResult = runGit(workspaceDir, diffArgs);
  let text = diffResult.code === 0 ? diffResult.stdout : '';
  let source: FileDiff['source'] = 'git_diff';

  if (text.trim() === '') {
    if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) {
      const buffer = fs.readFileSync(absolute);
      const content = buffer.includes(0)
        ? '[binary file]'
        : buffer.toString('utf8').split(/\r?\n/).join('\n');
      text = content;
      source = 'file_content';
    } else {
      source = 'none';
    }
  }

  const totalLines = countTextLines(text);
  const lines = text.split('\n');
  const truncated = lines.length > maxLines;
  const selected = truncated ? lines.slice(0, maxLines).join('\n') : text;
  return {
    file_path: relative,
    diff: selected,
    total_lines: totalLines,
    truncated,
    source,
  };
}
