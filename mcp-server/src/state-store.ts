/**
 * state-store.ts — persistent state under `${PLUGIN_DATA}`:
 *
 *   locks/<hash>.lock.json  per-workspace mutex with PID liveness + zombie self-heal
 *   history.jsonl           compact one-line index per run (dashboard + stats)
 *   runs/<task_id>/         task_spec.md, full.log, receipt.json
 *
 * Nothing here depends on Antigravity: it is plain Node.js + the filesystem.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import type { HistoryEntry, Receipt, RunStats } from './schemas.js';

export interface LockInfo {
  task_id: string;
  pid: number;
  workspace_dir: string;
  /** Normalized lock scope directory (Git root or workspace dir). */
  lock_scope_dir?: string;
  /** ISO-8601 timestamp. */
  started_at: string;
  max_timeout_sec: number;
  /** Reserved time for the gatekeeper's verify_cmds, in seconds. */
  verify_budget_sec?: number;
}

export type LockState = 'active' | 'dead' | 'expired';

/** extra grace on top of the task's own timeout before a lock is considered stale */
export const LOCK_GRACE_SEC = 600;

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PLUGIN_DATA?.trim() || env.DSH_WORKER_DATA_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'dsh-worker');
}

/**
 * Normalize a workspace path so symlinks, junctions, trailing slashes and
 * Windows case differences map to the exact same lock key.
 */
export function normalizeWorkspacePath(
  workspaceDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  let resolved = pathMod.resolve(workspaceDir);
  if (platform === process.platform) {
    try {
      resolved = fs.realpathSync.native(resolved);
    } catch {
      /* directory may not exist yet; keep resolved path */
    }
  }
  const rootLen = pathMod.parse(resolved).root.length;
  while (resolved.length > rootLen && (resolved.endsWith('\\') || resolved.endsWith('/'))) {
    resolved = resolved.slice(0, -1);
  }
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Resolve the lock scope directory for a workspace: the Git repository root
 * when inside a Git repo (so root and subdirectories share one mutex), or the
 * normalized workspace path otherwise.
 */
export function resolveLockScopeDir(
  workspaceDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = path.resolve(workspaceDir);
  if (fs.existsSync(resolved)) {
    const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: resolved,
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    if (result.status === 0) {
      const top = (result.stdout ?? '').trim();
      if (top) return normalizeWorkspacePath(top, platform);
    }
  }
  return normalizeWorkspacePath(workspaceDir, platform);
}

/** 16-char SHA-256 hex key derived from the normalized workspace path. */
export function workspaceLockKey(
  workspaceDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = normalizeWorkspacePath(workspaceDir, platform);
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Whether a PID is alive. `process.kill(pid, 0)` reports EPERM for a process we
 * cannot signal — that still means alive, so only ESRCH counts as dead.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    return false;
  }
}

export function classifyLock(lock: LockInfo | null, now = Date.now()): LockState {
  if (!lock) return 'dead';
  if (!isProcessAlive(lock.pid)) return 'dead';
  const started = Date.parse(lock.started_at);
  if (!Number.isFinite(started)) return 'expired';
  const extraBudget = Math.max(0, Number(lock.verify_budget_sec) || 0);
  const maxAgeMs = (Math.max(lock.max_timeout_sec, 30) + extraBudget + LOCK_GRACE_SEC) * 1000;
  if (now - started > maxAgeMs) return 'expired';
  return 'active';
}

export function newTaskId(now = new Date()): string {
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = crypto.randomBytes(3).toString('hex');
  return `${stamp}-${rand}`;
}

export interface AcquireResult {
  acquired: boolean;
  lock?: LockInfo;
  recovered?: LockInfo;
  limitReached?: boolean;
  activeLocks?: LockInfo[];
}

export class StateStore {
  readonly dataDir: string;
  readonly runsDir: string;
  readonly historyPath: string;
  readonly lockPath: string;
  readonly locksDir: string;

  constructor(dataDir: string = defaultDataDir()) {
    this.dataDir = path.resolve(dataDir);
    this.runsDir = path.join(this.dataDir, 'runs');
    this.historyPath = path.join(this.dataDir, 'history.jsonl');
    this.lockPath = path.join(this.dataDir, 'lock.json');
    this.locksDir = path.join(this.dataDir, 'locks');
  }

  ensure(): void {
    fs.mkdirSync(this.runsDir, { recursive: true });
    fs.mkdirSync(this.locksDir, { recursive: true });
  }

  /* ---------------------------------------------------------------------- */
  /* Mutex (per-workspace)                                                   */
  /* ---------------------------------------------------------------------- */

  lockPathFor(scopeDir: string): string {
    return path.join(this.locksDir, `${workspaceLockKey(scopeDir)}.lock.json`);
  }

  private readLockFile(filePath: string): LockInfo | null {
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<LockInfo>;
      if (
        typeof parsed.task_id === 'string' &&
        typeof parsed.pid === 'number' &&
        typeof parsed.workspace_dir === 'string' &&
        typeof parsed.started_at === 'string'
      ) {
        return {
          task_id: parsed.task_id,
          pid: parsed.pid,
          workspace_dir: parsed.workspace_dir,
          ...(typeof parsed.lock_scope_dir === 'string'
            ? { lock_scope_dir: parsed.lock_scope_dir }
            : {}),
          started_at: parsed.started_at,
          max_timeout_sec:
            typeof parsed.max_timeout_sec === 'number' ? parsed.max_timeout_sec : 180,
          ...(typeof parsed.verify_budget_sec === 'number'
            ? { verify_budget_sec: parsed.verify_budget_sec }
            : {}),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  readAllLocks(): Array<{ lock: LockInfo; lockPath: string }> {
    const items: Array<{ lock: LockInfo; lockPath: string }> = [];
    if (fs.existsSync(this.locksDir)) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(this.locksDir);
      } catch {
        entries = [];
      }
      for (const name of entries) {
        if (!name.endsWith('.lock.json')) continue;
        const fullPath = path.join(this.locksDir, name);
        const lock = this.readLockFile(fullPath);
        if (lock) items.push({ lock, lockPath: fullPath });
      }
    }
    if (fs.existsSync(this.lockPath)) {
      const legacy = this.readLockFile(this.lockPath);
      if (legacy) items.push({ lock: legacy, lockPath: this.lockPath });
    }
    items.sort((a, b) => a.lock.started_at.localeCompare(b.lock.started_at));
    return items;
  }

  readLock(workspaceDir?: string): LockInfo | null {
    if (workspaceDir !== undefined) {
      return this.readLockFile(this.lockPathFor(workspaceDir));
    }
    const all = this.readAllLocks();
    const active = all.find((item) => classifyLock(item.lock) === 'active');
    return active?.lock ?? all[0]?.lock ?? null;
  }

  findLockByTaskId(taskId: string): { lock: LockInfo; lockPath: string } | null {
    return this.readAllLocks().find((item) => item.lock.task_id === taskId) ?? null;
  }

  /** Atomic create-or-fail lock acquisition, with zombie/liveness self-heal. */
  tryAcquire(info: LockInfo, options?: { maxConcurrent?: number }): AcquireResult {
    this.ensure();
    const scopeDir = normalizeWorkspacePath(info.lock_scope_dir ?? info.workspace_dir);
    const targetPath = this.lockPathFor(scopeDir);
    const payload = JSON.stringify({ ...info, lock_scope_dir: scopeDir });

    // Clean up legacy global lock.json when it is dead/expired/corrupt.
    if (fs.existsSync(this.lockPath)) {
      const legacy = this.readLockFile(this.lockPath);
      if (classifyLock(legacy) !== 'active') {
        try {
          fs.rmSync(this.lockPath, { force: true });
        } catch {
          /* ignore */
        }
      }
    }

    if (options?.maxConcurrent && options.maxConcurrent > 0) {
      const otherActive = this.readAllLocks()
        .filter((item) => item.lockPath !== targetPath && classifyLock(item.lock) === 'active')
        .map((item) => item.lock);
      if (otherActive.length >= options.maxConcurrent) {
        return {
          acquired: false,
          lock: otherActive[0],
          limitReached: true,
          activeLocks: otherActive,
        };
      }
    }

    const attempt = (): boolean => {
      const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmpPath, payload, 'utf8');
        fs.linkSync(tmpPath, targetPath);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') return false;
        if (code === 'ENOTSUP' || code === 'EPERM' || code === 'EXDEV') {
          try {
            const fd = fs.openSync(targetPath, 'wx');
            try {
              fs.writeSync(fd, payload);
            } finally {
              fs.closeSync(fd);
            }
            return true;
          } catch (fallbackErr) {
            if ((fallbackErr as NodeJS.ErrnoException).code === 'EEXIST') return false;
            throw fallbackErr;
          }
        }
        throw error;
      } finally {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          /* ignore */
        }
      }
    };

    if (attempt()) return { acquired: true };

    // Lock file exists: decide whether it is genuinely held or in a brief 0-byte creation window.
    const existing = this.readLockFile(targetPath);
    if (!existing) {
      try {
        const stat = fs.statSync(targetPath);
        if (stat.size === 0 && Date.now() - stat.mtimeMs < 2000) {
          return { acquired: false };
        }
      } catch {
        /* lock vanished */
      }
    }
    const state = classifyLock(existing);
    if (existing && state === 'active') {
      return { acquired: false, lock: existing };
    }

    // Corrupt, dead or expired: clear and retry once.
    if (existing) {
      this.releaseLock(existing.task_id, scopeDir);
    } else {
      try {
        fs.rmSync(targetPath, { force: true });
      } catch {
        /* ignore */
      }
    }
    if (attempt()) {
      return { acquired: true, recovered: existing ?? undefined };
    }
    const holder = this.readLockFile(targetPath);
    return { acquired: false, lock: holder ?? undefined };
  }

  releaseLock(taskId?: string, workspaceDir?: string): void {
    if (workspaceDir !== undefined) {
      const targetPath = this.lockPathFor(workspaceDir);
      const holder = this.readLockFile(targetPath);
      if (taskId && holder && holder.task_id !== taskId) return;
      try {
        fs.rmSync(targetPath, { force: true });
      } catch {
        /* ignore */
      }
      return;
    }
    if (taskId) {
      const found = this.findLockByTaskId(taskId);
      if (!found) return;
      try {
        fs.rmSync(found.lockPath, { force: true });
      } catch {
        /* ignore */
      }
      return;
    }
    // No arguments: only remove legacy global lock.json, never active per-workspace locks.
    try {
      fs.rmSync(this.lockPath, { force: true });
    } catch {
      /* ignore */
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Runs                                                                    */
  /* ---------------------------------------------------------------------- */

  runDir(taskId: string): string {
    return path.join(this.runsDir, taskId);
  }

  ensureRunDir(taskId: string): string {
    const dir = this.runDir(taskId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  taskSpecPath(taskId: string): string {
    return path.join(this.runDir(taskId), 'task_spec.md');
  }

  fullLogPath(taskId: string): string {
    return path.join(this.runDir(taskId), 'full.log');
  }

  receiptPath(taskId: string): string {
    return path.join(this.runDir(taskId), 'receipt.json');
  }

  writeTaskSpec(taskId: string, content: string): string {
    this.ensureRunDir(taskId);
    const file = this.taskSpecPath(taskId);
    fs.writeFileSync(file, content, 'utf8');
    return file;
  }

  writeReceipt(taskId: string, receipt: Receipt): void {
    this.ensureRunDir(taskId);
    fs.writeFileSync(this.receiptPath(taskId), JSON.stringify(receipt, null, 2), 'utf8');
  }

  readReceipt(taskId: string): Receipt | null {
    try {
      return JSON.parse(fs.readFileSync(this.receiptPath(taskId), 'utf8')) as Receipt;
    } catch {
      return null;
    }
  }

  appendHistory(entry: HistoryEntry): void {
    this.ensure();
    fs.appendFileSync(this.historyPath, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  readHistory(): HistoryEntry[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.historyPath, 'utf8');
    } catch {
      return [];
    }
    const entries: HistoryEntry[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(JSON.parse(trimmed) as HistoryEntry);
      } catch {
        /* skip corrupt line */
      }
    }
    return entries;
  }

  recent(limit = 10): HistoryEntry[] {
    const all = this.readHistory();
    return all.slice(-Math.max(1, limit)).reverse();
  }

  stats(): RunStats {
    const all = this.readHistory();
    const stats: RunStats = {
      total: all.length,
      done: 0,
      warn: 0,
      failed: 0,
      timeout: 0,
      blocked: 0,
      gate_runs: 0,
      gate_passed: 0,
      total_duration_sec: 0,
      last_run_at: null,
    };
    for (const entry of all) {
      switch (entry.status) {
        case 'done':
          stats.done += 1;
          break;
        case 'warn':
          stats.warn += 1;
          break;
        case 'failed':
          stats.failed += 1;
          break;
        case 'timeout':
          stats.timeout += 1;
          break;
        case 'blocked':
          stats.blocked += 1;
          break;
        default:
          break;
      }
      stats.gate_runs += Number(entry.gate_total) || 0;
      stats.gate_passed += Number(entry.gate_passed) || 0;
      stats.total_duration_sec += Number(entry.duration_sec) || 0;
      if (entry.finished_at) stats.last_run_at = entry.finished_at;
    }
    stats.total_duration_sec = Math.round(stats.total_duration_sec * 10) / 10;
    return stats;
  }

  /* ---------------------------------------------------------------------- */
  /* Retention & logs                                                        */
  /* ---------------------------------------------------------------------- */

  pruneOldRuns(maxRuns: number): number {
    if (maxRuns <= 0 || !fs.existsSync(this.runsDir)) return 0;
    const protectedIds = new Set(
      this.readAllLocks()
        .filter((item) => classifyLock(item.lock) === 'active')
        .map((item) => item.lock.task_id),
    );
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(this.runsDir, { withFileTypes: true });
    } catch {
      return 0;
    }
    const dirs = dirents
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const fullPath = path.join(this.runsDir, entry.name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(fullPath).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { name: entry.name, fullPath, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    let removed = 0;
    for (let i = maxRuns; i < dirs.length; i += 1) {
      const entry = dirs[i]!;
      if (protectedIds.has(entry.name)) continue;
      try {
        fs.rmSync(entry.fullPath, { recursive: true, force: true });
        removed += 1;
      } catch {
        /* ignore single-entry removal errors */
      }
    }
    return removed;
  }

  private countFileNewlinesStreamed(fd: number, size: number): number {
    if (size <= 0) return 0;
    const chunkSize = 64 * 1024;
    const buffer = Buffer.allocUnsafe(chunkSize);
    let position = 0;
    let newlines = 0;
    let lastByte = 0;
    while (position < size) {
      const read = fs.readSync(fd, buffer, 0, Math.min(chunkSize, size - position), position);
      if (read <= 0) break;
      for (let i = 0; i < read; i += 1) {
        if (buffer[i] === 10) newlines += 1;
      }
      lastByte = buffer[read - 1]!;
      position += read;
    }
    return lastByte === 10 ? newlines : newlines + 1;
  }

  private trimToMaxBytesTail(text: string, maxBytes: number): { text: string; trimmed: boolean } {
    if (maxBytes <= 0 || Buffer.byteLength(text, 'utf8') <= maxBytes) {
      return { text, trimmed: false };
    }
    const lines = text.split('\n');
    const picked: string[] = [];
    let used = 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i] ?? '';
      const cost = Buffer.byteLength(line, 'utf8') + (picked.length > 0 ? 1 : 0);
      if (used + cost > maxBytes) break;
      picked.unshift(line);
      used += cost;
    }
    if (picked.length > 0) {
      return { text: picked.join('\n'), trimmed: true };
    }
    const raw = Buffer.from(text, 'utf8');
    let sliced = raw.subarray(Math.max(0, raw.length - maxBytes)).toString('utf8');
    sliced = sliced.replace(/^\uFFFD+/, '');
    return { text: sliced, trimmed: true };
  }

  /** Read `full.log` entirely (`full`) or only its last `tailLines` lines, with optional byte ceiling. */
  readLog(
    taskId: string,
    tailLines: number,
    full = false,
    maxBytes?: number,
  ): { text: string; totalLines: number; truncated: boolean } {
    const file = this.fullLogPath(taskId);
    const stat = fs.statSync(file);
    const byteLimit = maxBytes !== undefined && maxBytes > 0 ? maxBytes : undefined;

    if (full) {
      if (byteLimit !== undefined && stat.size > byteLimit) {
        const fd = fs.openSync(file, 'r');
        try {
          const totalLines = this.countFileNewlinesStreamed(fd, stat.size);
          const startPos = stat.size - byteLimit;
          const buf = Buffer.allocUnsafe(byteLimit);
          let offset = 0;
          while (offset < byteLimit) {
            const read = fs.readSync(fd, buf, offset, byteLimit - offset, startPos + offset);
            if (read <= 0) break;
            offset += read;
          }
          let text = buf.subarray(0, offset).toString('utf8');
          const firstNl = text.indexOf('\n');
          if (firstNl !== -1 && firstNl + 1 < text.length) {
            text = text.slice(firstNl + 1);
          } else {
            text = text.replace(/^\uFFFD+/, '');
          }
          return { text, totalLines, truncated: true };
        } finally {
          fs.closeSync(fd);
        }
      }
      const text = fs.readFileSync(file, 'utf8');
      const totalLines =
        text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
      return { text, totalLines, truncated: false };
    }

    if (stat.size <= 1024 * 1024) {
      const text = fs.readFileSync(file, 'utf8');
      const totalLines =
        text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
      const lines = text.split('\n');
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      let tail = lines.slice(-Math.max(1, tailLines)).join('\n');
      let truncated = lines.length > tailLines;
      if (byteLimit !== undefined) {
        const capped = this.trimToMaxBytesTail(tail, byteLimit);
        tail = capped.text;
        if (capped.trimmed) truncated = true;
      }
      return { text: tail, totalLines, truncated };
    }

    // Large file: read backwards in 64 KiB chunks and stream-count newlines.
    const chunkSize = 64 * 1024;
    const fd = fs.openSync(file, 'r');
    try {
      const size = stat.size;
      let position = size;
      const chunks: Buffer[] = [];
      let collectedBytes = 0;
      let newlines = 0;
      const maxReadBytes = byteLimit !== undefined ? byteLimit + chunkSize : Number.POSITIVE_INFINITY;
      while (position > 0 && newlines <= tailLines && collectedBytes < maxReadBytes) {
        const readSize = Math.min(chunkSize, position);
        position -= readSize;
        const buffer = Buffer.allocUnsafe(readSize);
        fs.readSync(fd, buffer, 0, readSize, position);
        chunks.unshift(buffer);
        collectedBytes += readSize;
        for (let i = 0; i < readSize; i += 1) {
          if (buffer[i] === 10) newlines += 1;
        }
      }
      let collected = Buffer.concat(chunks).toString('utf8');
      if (position > 0) {
        const firstNl = collected.indexOf('\n');
        if (firstNl !== -1 && firstNl + 1 < collected.length) {
          collected = collected.slice(firstNl + 1);
        } else {
          collected = collected.replace(/^\uFFFD+/, '');
        }
      }
      const lines = collected.split('\n');
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      const totalLines = this.countFileNewlinesStreamed(fd, size);
      let tail = lines.slice(-Math.max(1, tailLines)).join('\n');
      let truncated = lines.length > tailLines || totalLines > tailLines;
      if (byteLimit !== undefined) {
        const capped = this.trimToMaxBytesTail(tail, byteLimit);
        tail = capped.text;
        if (capped.trimmed) truncated = true;
      }
      return { text: tail, totalLines, truncated };
    } finally {
      fs.closeSync(fd);
    }
  }
}
