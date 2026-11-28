/**
 * Test helpers: throwaway directories, real Git repositories and fake-dsh plans.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));

export const FAKE_DSH = path.resolve(here, 'fixtures', 'fake-dsh.mjs');

export function tmpDir(prefix = 'dsh-worker-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmrf(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    /* Windows may briefly lock files */
  }
}

export function write(cwd: string, relative: string, content: string): string {
  const absolute = path.resolve(cwd, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
  return absolute;
}

export function git(cwd: string, args: string[]): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export interface RepoOptions {
  files?: Record<string, string>;
  commit?: boolean;
}

/** Create a temp directory that is a real Git repo (optionally with one commit). */
export function createRepo(options: RepoOptions = {}): string {
  const dir = tmpDir('dsh-worker-repo-');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'DSH Worker Test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  for (const [relative, content] of Object.entries(options.files ?? {})) {
    write(dir, relative, content);
  }
  if (options.commit !== false) {
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'initial commit']);
  }
  return dir;
}

/** Write a fake-dsh plan into a temp dir and return the plan path. */
export function writePlan(plan: unknown): string {
  const dir = tmpDir('dsh-worker-plan-');
  const file = path.join(dir, 'plan.json');
  fs.writeFileSync(file, JSON.stringify(plan));
  return file;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 100,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

export function readPidFile(file: string): number | null {
  try {
    const value = Number.parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}
