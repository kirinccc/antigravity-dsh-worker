/**
 * dsh-adapter.ts — cross-platform discovery, launching and supervision of a
 * local `dsh --profile headless` process.
 *
 * Hard requirements implemented here (spec §4.3 step 4):
 *  - Windows `.cmd` shims are resolved to their real Node.js/Electron entry point
 *    and spawned with `shell: false`; a quoted `cmd.exe /d /s /c` launch remains
 *    as a safe fallback.
 *  - stdout/stderr are streamed to `full.log` in labelled sections; the raw
 *    stdout is kept separately so the receipt can extract `worker_summary`.
 *  - total timeout and "silenced" idle timeout (no output **and** no workspace
 *    change) kill the whole process tree (`taskkill /T /F` on Windows, negative
 *    PGID signals on macOS/Linux).
 *  - 15s heartbeat callback so the MCP client can be kept alive through
 *    `notifications/progress`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/* -------------------------------------------------------------------------- */
/* Errors & constants                                                          */
/* -------------------------------------------------------------------------- */

export class DshNotFoundError extends Error {
  readonly hint: string;
  constructor(message: string, hint: string) {
    super(message);
    this.name = 'DshNotFoundError';
    this.hint = hint;
  }
}

export const DSH_HINT =
  'Install DeepSeek Harness so that `dsh` is on PATH, or point the plugin env `DSH_BIN` ' +
  'at the dsh executable (Windows: ...\\resources\\runtime\\cli\\bin\\dsh.cmd). ' +
  'Headless runs also need DEEPSEEK_API_KEY (or a DSH credentials file at $DSH_HOME/.credentials.yaml).';

/* -------------------------------------------------------------------------- */
/* Credentials bridge                                                          */
/* -------------------------------------------------------------------------- */

export interface ApiKeyResolution {
  key: string | null;
  source: 'env' | 'credentials_file' | 'none';
}

/**
 * Resolve the DeepSeek API key without ever logging or returning it to a model:
 * `DEEPSEEK_API_KEY` first, then the local DSH credential store
 * (`$DSH_HOME/.credentials.yaml`, `refs.DEEPSEEK_API_KEY`). The value only ever
 * flows into the child process environment.
 */
export function resolveDeepSeekApiKey(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): ApiKeyResolution {
  const fromEnv = env.DEEPSEEK_API_KEY?.trim();
  if (fromEnv) return { key: fromEnv, source: 'env' };

  const dshHome = env.DSH_HOME?.trim() || path.join(homeDir, '.dsh');
  const credentialsFile = path.join(dshHome, '.credentials.yaml');
  let raw: string;
  try {
    raw = fs.readFileSync(credentialsFile, 'utf8');
  } catch {
    return { key: null, source: 'none' };
  }
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*DEEPSEEK_API_KEY\s*:\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    let value = (match[1] ?? '').trim();
    const quotedWithComment = /^("([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(value);
    if (quotedWithComment) {
      value = quotedWithComment[2] ?? quotedWithComment[3] ?? '';
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    if (value.trim()) return { key: value.trim(), source: 'credentials_file' };
  }
  return { key: null, source: 'none' };
}

/* -------------------------------------------------------------------------- */
/* Windows `.cmd` shim parsing                                                 */
/* -------------------------------------------------------------------------- */

export interface ExecutableSpec {
  kind: 'direct' | 'node-script' | 'cmd-shim' | 'cmd-shell';
  /** Executable that is actually spawned. */
  command: string;
  /** Arguments that always precede the caller's arguments. */
  prefixArgs: string[];
  /** Extra environment required by the shim (e.g. ELECTRON_RUN_AS_NODE). */
  envExtra: Record<string, string>;
  /** For `cmd-shell`: the original shim path to be quoted into the command line. */
  shimPath?: string;
}

interface ParsedShim {
  command: string;
  prefixArgs: string[];
  envExtra: Record<string, string>;
}

function expandDp0(text: string, dir: string): string {
  const withSep = dir.endsWith(path.sep) ? dir : dir + path.sep;
  return text.replace(/%~dp0/gi, withSep).replace(/%dp0%/gi, withSep);
}

/** True when the path lives inside an `*.asar` archive (Electron-resolvable only). */
function isInsideAsar(candidate: string): boolean {
  return /\.asar[\\/]/i.test(candidate);
}

/**
 * Parse a Windows `.cmd`/`.bat` shim into the real process to spawn.
 *
 * Handles both shapes we care about:
 *  - DeepSeek Harness desktop host: `"<exe>" --expose-internals "<cli.js>" %*`
 *  - npm global shim (`typescript`/`dsh` style): `"%_prog%" "<node_modules>/....js" %*`
 *
 * Returns `null` when the shim cannot be understood — callers then fall back to a
 * carefully quoted `cmd.exe /d /s /c` invocation.
 */
export function parseWindowsCmdShim(cmdPath: string): ParsedShim | null {
  let text: string;
  try {
    text = fs.readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }
  const dir = path.dirname(path.resolve(cmdPath));
  const expanded = expandDp0(text, dir);
  const envExtra: Record<string, string> = {};
  if (/ELECTRON_RUN_AS_NODE/i.test(text)) envExtra.ELECTRON_RUN_AS_NODE = '1';

  const payloadLines = expanded
    .split(/\r?\n/)
    .filter((line) => line.includes('%*') && !/^\s*(rem|::|echo)/i.test(line.trim()));
  const payload = payloadLines[payloadLines.length - 1];
  if (!payload) return null;
  const body = payload.replace(/%\*/g, '');

  // --- npm-style shim: resolves node through %_prog% ----------------------
  if (/%_prog%/i.test(body) || /\b_prog\b/i.test(text)) {
    const scriptMatch = /"([^"]+\.(?:js|cjs|mjs))"/i.exec(body);
    if (!scriptMatch) return null;
    const script = path.resolve(scriptMatch[1]!);
    if (!fs.existsSync(script)) return null;
    const localNode = path.join(dir, 'node.exe');
    const command = fs.existsSync(localNode) ? localNode : process.execPath;
    return { command, prefixArgs: [script], envExtra };
  }

  // --- generic: first .exe + trailing script token -----------------------
  const tokenRe = /"([^"]*)"|(\S+)/g;
  const tokens: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(body)) !== null) {
    tokens.push(match[1] ?? match[2] ?? '');
  }
  if (tokens.length < 2) return null;

  let exeIndex = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (/\.exe$/i.test(token) || /^node(\.exe)?$/i.test(path.basename(token))) {
      exeIndex = i;
      break;
    }
  }
  if (exeIndex === -1) return null;

  let scriptIndex = -1;
  for (let i = tokens.length - 1; i > exeIndex; i -= 1) {
    if (/\.(?:js|cjs|mjs)$/i.test(tokens[i]!)) {
      scriptIndex = i;
      break;
    }
  }
  if (scriptIndex === -1) return null;

  let command = tokens[exeIndex]!;
  if (/^node(\.exe)?$/i.test(path.basename(command))) {
    command = process.execPath;
  } else {
    command = path.resolve(command);
    if (!fs.existsSync(command)) return null;
  }
  const script = path.resolve(tokens[scriptIndex]!);
  // Electron-based shims point at a script *inside* app.asar, which only the
  // Electron/asar-aware runtime can open — regular fs.existsSync() says no even
  // though the executable resolves it fine. Accept it in that one case.
  if (!fs.existsSync(script) && !isInsideAsar(script)) return null;

  const flags: string[] = [];
  for (let i = exeIndex + 1; i < scriptIndex; i += 1) {
    const token = tokens[i]!;
    if (token.startsWith('-')) flags.push(token);
  }
  return { command, prefixArgs: [...flags, script], envExtra };
}

/** Resolve any executable path into a spawnable spec (best effort, never throws). */
export function resolveExecutablePath(
  target: string,
  platform: NodeJS.Platform = process.platform,
): ExecutableSpec {
  const resolved = path.resolve(target);
  if (platform !== 'win32') {
    if (/\.(?:js|mjs|cjs)$/i.test(resolved)) {
      return { kind: 'node-script', command: process.execPath, prefixArgs: [resolved], envExtra: {} };
    }
    return { kind: 'direct', command: resolved, prefixArgs: [], envExtra: {} };
  }

  const ext = path.extname(resolved).toLowerCase();
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return { kind: 'node-script', command: process.execPath, prefixArgs: [resolved], envExtra: {} };
  }
  if (ext === '.cmd' || ext === '.bat') {
    const parsed = parseWindowsCmdShim(resolved);
    if (parsed) {
      return {
        kind: 'cmd-shim',
        command: parsed.command,
        prefixArgs: parsed.prefixArgs,
        envExtra: parsed.envExtra,
      };
    }
    return {
      kind: 'cmd-shell',
      command: process.env.ComSpec || 'cmd.exe',
      prefixArgs: [],
      envExtra: {},
      shimPath: resolved,
    };
  }
  return { kind: 'direct', command: resolved, prefixArgs: [], envExtra: {} };
}

/* -------------------------------------------------------------------------- */
/* Command line building                                                       */
/* -------------------------------------------------------------------------- */

function sanitizeWinCmdArg(value: string, isShimPath = false): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ');
  if (cleaned.includes('%')) {
    if (isShimPath) {
      throw new Error(`Refusing cmd-shell launch for shim path containing '%': ${value}`);
    }
    return cleaned.replace(/%/g, ' ');
  }
  return cleaned;
}

function quoteWin(value: string, isShimPath = false): string {
  const safe = sanitizeWinCmdArg(value, isShimPath);
  if (safe.length > 0 && !/[\s"&|<>^()%!]/.test(safe)) return safe;
  return `"${safe.replace(/"/g, '""')}"`;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
  envExtra: Record<string, string>;
}

export function buildSpawnSpec(executable: ExecutableSpec, userArgs: string[]): SpawnSpec {
  if (executable.kind === 'cmd-shell') {
    const target = executable.shimPath ?? executable.command;
    const line = [quoteWin(target, true), ...userArgs.map((arg) => quoteWin(arg, false))].join(' ');
    return {
      command: executable.command,
      // `cmd /d /s /c ""<shim>" "arg""` — the outer quotes are stripped by /s.
      args: ['/d', '/s', '/c', `"${line}"`],
      windowsVerbatimArguments: true,
      envExtra: executable.envExtra,
    };
  }
  return {
    command: executable.command,
    args: [...executable.prefixArgs, ...userArgs],
    envExtra: executable.envExtra,
  };
}

/* -------------------------------------------------------------------------- */
/* PATH discovery                                                              */
/* -------------------------------------------------------------------------- */

export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathValue = env.PATH ?? env.Path ?? '';
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  const extensions =
    platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Runtime resolution                                                          */
/* -------------------------------------------------------------------------- */

export interface DshRuntime {
  source: 'DSH_BIN' | 'PATH' | 'NPX';
  /** Path of the thing the user configured (shim/shim target). */
  resolvedPath: string;
  executable: ExecutableSpec;
  /** Extra args inserted before dsh's own args (used for `npx pkg`). */
  packagePrefixArgs: string[];
  profile: string;
  display: string;
}

export interface ResolveDshOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export function resolveDshRuntime(options: ResolveDshOptions = {}): DshRuntime {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const profile = env.DSH_PROFILE?.trim() || 'headless';
  const configured = env.DSH_BIN?.trim();

  const looksLikePath = (value: string): boolean =>
    value.includes('/') || value.includes('\\') || /^[a-zA-Z]:/.test(value);

  let target: string | null = null;
  let source: DshRuntime['source'] = 'PATH';

  if (configured) {
    if (looksLikePath(configured)) {
      const resolved = path.resolve(configured);
      if (!fs.existsSync(resolved)) {
        throw new DshNotFoundError(
          `DSH_BIN points at a missing file: ${resolved}`,
          DSH_HINT,
        );
      }
      target = resolved;
      source = 'DSH_BIN';
    } else {
      target = findOnPath(configured, env, platform);
      if (!target) {
        throw new DshNotFoundError(
          `DSH_BIN="${configured}" was not found on PATH`,
          DSH_HINT,
        );
      }
      source = 'DSH_BIN';
    }
  }

  if (!target) {
    const fromPath = findOnPath('dsh', env, platform);
    if (fromPath) {
      target = fromPath;
      source = 'PATH';
    }
  }

  if (!target) {
    const npx = findOnPath('npx', env, platform);
    if (npx) {
      return {
        source: 'NPX',
        resolvedPath: npx,
        executable: resolveExecutablePath(npx, platform),
        packagePrefixArgs: ['--yes', '@deepseek-ai/dsh'],
        profile,
        display: `npx @deepseek-ai/dsh (${npx})`,
      };
    }
    throw new DshNotFoundError('Could not find `dsh` or `npx` on PATH', DSH_HINT);
  }

  return {
    source,
    resolvedPath: target,
    executable: resolveExecutablePath(target, platform),
    packagePrefixArgs: [],
    profile,
    display: `${target}`,
  };
}

/** `dsh --version` for dsh_status; never throws, returns null on failure. */
export function getDshVersion(runtime: DshRuntime, timeoutMs = 20000): string | null {
  try {
    const spec = buildSpawnSpec(runtime.executable, [...runtime.packagePrefixArgs, '--version']);
    const result = spawnSync(spec.command, spec.args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      env: { ...process.env, ...spec.envExtra },
    });
    if (result.error || result.status !== 0) return null;
    const first = (result.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => cleanAnsi(line).trim())
      .find((line) => line.length > 0);
    return first ?? null;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* ANSI cleanup & small text helpers                                           */
/* -------------------------------------------------------------------------- */

const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

export function cleanAnsi(text: string): string {
  return text
    .replace(ANSI_PATTERN, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

/* -------------------------------------------------------------------------- */
/* Process tree termination                                                    */
/* -------------------------------------------------------------------------- */

export function killProcessTree(
  pid: number | undefined,
  platform: NodeJS.Platform = process.platform,
  forceImmediate = false,
): void {
  if (!pid || pid <= 0) return;
  if (platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 15000,
      });
    } catch {
      /* the process may already be gone */
    }
    return;
  }
  if (forceImmediate) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already dead */
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already dead */
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already dead */
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already dead */
    }
  }, 3000).unref?.();
}

/* -------------------------------------------------------------------------- */
/* Workspace activity probe (idle-timeout guard)                               */
/* -------------------------------------------------------------------------- */

function resolveGitRootForProbe(workspaceDir: string): string {
  try {
    const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: workspaceDir,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (result.status === 0 && result.stdout) {
      const root = result.stdout.trim();
      if (root) return root;
    }
  } catch {
    /* fallback to workspaceDir */
  }
  return workspaceDir;
}

async function resolveGitRootForProbeAsync(workspaceDir: string, timeoutMs = 5000): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: workspaceDir,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    });
    const root = stdout.trim();
    if (root) return root;
  } catch {
    /* fallback to workspaceDir */
  }
  return workspaceDir;
}

function hashPorcelainEntriesSync(repoRoot: string, entries: PorcelainEntry[]): string {
  const pieces: string[] = [];
  for (const entry of entries) {
    for (const relative of [entry.path, entry.origPath].filter(Boolean) as string[]) {
      const absolute = path.join(repoRoot, relative);
      try {
        const stat = fs.statSync(absolute);
        pieces.push(`${relative}:${stat.mtimeMs}:${stat.size}`);
      } catch {
        pieces.push(`${relative}:missing`);
      }
    }
  }
  pieces.sort();
  return crypto.createHash('sha1').update(pieces.join('|')).digest('hex');
}

/**
 * Cheap signature of the workspace's *changes*: `git status --porcelain -uall -z`
 * plus the mtime/size of every reported path. Any new or modified file changes
 * the signature, which resets the idle timer — so long compiles/tests that do
 * touch the tree are never killed.
 */
export function probeWorkspaceSignature(workspaceDir: string, timeoutMs = 15000): string {
  try {
    const repoRoot = resolveGitRootForProbe(workspaceDir);
    const result = spawnSync('git', ['status', '--porcelain', '-uall', '-z'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error || result.status !== 0 || !result.stdout) return '';
    return hashPorcelainEntriesSync(repoRoot, parsePorcelainZ(result.stdout));
  } catch {
    return '';
  }
}

export async function probeWorkspaceSignatureAsync(
  workspaceDir: string,
  timeoutMs = 15000,
): Promise<string> {
  try {
    const repoRoot = await resolveGitRootForProbeAsync(workspaceDir, Math.min(5000, timeoutMs));
    const { stdout } = await execFileAsync('git', ['status', '--porcelain', '-uall', '-z'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (!stdout) return '';
    const entries = parsePorcelainZ(stdout);
    const pieces: string[] = [];
    for (const entry of entries) {
      for (const relative of [entry.path, entry.origPath].filter(Boolean) as string[]) {
        const absolute = path.join(repoRoot, relative);
        try {
          const stat = await fs.promises.stat(absolute);
          pieces.push(`${relative}:${stat.mtimeMs}:${stat.size}`);
        } catch {
          pieces.push(`${relative}:missing`);
        }
      }
    }
    pieces.sort();
    return crypto.createHash('sha1').update(pieces.join('|')).digest('hex');
  } catch {
    return '';
  }
}

function parsePsTimeToMs(raw: string): number | null {
  const trimmed = raw.trim();
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(trimmed);
  if (!match) return null;
  const days = match[1] ? Number.parseInt(match[1], 10) : 0;
  const hours = match[2] ? Number.parseInt(match[2], 10) : 0;
  const minutes = Number.parseInt(match[3]!, 10);
  const seconds = Number.parseFloat(match[4]!);
  if ([days, hours, minutes, seconds].some((n) => !Number.isFinite(n))) return null;
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

function collectSubtreeCpuMs(
  rootPid: number,
  rows: Array<{ pid: number; ppid: number; cpuMs: number }>,
): number | null {
  const byPid = new Map<number, number>();
  const children = new Map<number, number[]>();
  for (const row of rows) {
    byPid.set(row.pid, row.cpuMs);
    const list = children.get(row.ppid);
    if (list) list.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  if (!byPid.has(rootPid)) return null;

  let total = 0;
  const visited = new Set<number>();
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    total += byPid.get(current) ?? 0;
    for (const childPid of children.get(current) ?? []) {
      if (!visited.has(childPid)) queue.push(childPid);
    }
  }
  return total;
}

/**
 * Sample cumulative CPU time (ms) of `pid` and its descendants.
 * Returns `null` when unavailable or when sampling fails/times out.
 */
export async function sampleProcessTreeCpuMs(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<number | null> {
  if (!pid || pid <= 0) return null;
  try {
    if (platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$($_.KernelModeTime),$($_.UserModeTime)" }',
        ],
        { encoding: 'utf8', timeout: 3000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      );
      const rows: Array<{ pid: number; ppid: number; cpuMs: number }> = [];
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.trim().split(',');
        if (parts.length < 4) continue;
        const rowPid = Number.parseInt(parts[0]!, 10);
        const rowPpid = Number.parseInt(parts[1]!, 10);
        const kernel = Number.parseFloat(parts[2]!);
        const user = Number.parseFloat(parts[3]!);
        if (!Number.isFinite(rowPid) || !Number.isFinite(rowPpid)) continue;
        const cpuMs = ((Number.isFinite(kernel) ? kernel : 0) + (Number.isFinite(user) ? user : 0)) / 10000;
        rows.push({ pid: rowPid, ppid: rowPpid, cpuMs });
      }
      return collectSubtreeCpuMs(pid, rows);
    }

    const { stdout } = await execFileAsync('ps', ['-o', 'pid=,ppid=,time=', '-A'], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const rows: Array<{ pid: number; ppid: number; cpuMs: number }> = [];
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
      if (!match) continue;
      const rowPid = Number.parseInt(match[1]!, 10);
      const rowPpid = Number.parseInt(match[2]!, 10);
      const cpuMs = parsePsTimeToMs(match[3]!);
      if (!Number.isFinite(rowPid) || !Number.isFinite(rowPpid) || cpuMs === null) continue;
      rows.push({ pid: rowPid, ppid: rowPpid, cpuMs });
    }
    return collectSubtreeCpuMs(pid, rows);
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Porcelain -z parser (shared with gatekeeper)                                */
/* -------------------------------------------------------------------------- */

export interface PorcelainEntry {
  status: string;
  path: string;
  origPath?: string;
}

export function parsePorcelainZ(raw: string): PorcelainEntry[] {
  const fields = raw.split('\0');
  const entries: PorcelainEntry[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (!field) continue;
    const match = /^(..) (.+)$/s.exec(field);
    if (!match) continue;
    const status = match[1]!;
    const entry: PorcelainEntry = { status, path: match[2]! };
    const isRenameOrCopy = status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C';
    if (isRenameOrCopy) {
      const original = fields[i + 1];
      if (original) {
        entry.origPath = original;
        i += 1;
      }
    }
    entries.push(entry);
  }
  return entries;
}

/* -------------------------------------------------------------------------- */
/* Headless run                                                                */
/* -------------------------------------------------------------------------- */

export interface HeadlessRunOptions {
  runtime: DshRuntime;
  workspaceDir: string;
  prompt: string;
  timeoutSec: number;
  /** 0 disables the idle timeout. */
  idleTimeoutSec: number;
  logPath: string;
  permissionMode?: string;
  approvalPolicy?: string;
  env?: NodeJS.ProcessEnv;
  heartbeatMs?: number;
  onHeartbeat?: (info: { elapsedSec: number; phase: 'running_dsh' }) => void;
  /** Called once the child process exists (used for signal-driven cleanup). */
  onSpawn?: (pid: number) => void;
}

export interface HeadlessRunResult {
  exitCode: number | null;
  timedOut: boolean;
  idleTimedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  logPath: string;
  killedTree: boolean;
  commandLine: string;
}

const STDOUT_KEEP_LIMIT = 4 * 1024 * 1024;
const STDERR_KEEP_LIMIT = 2 * 1024 * 1024;

export async function runHeadless(options: HeadlessRunOptions): Promise<HeadlessRunResult> {
  const {
    runtime,
    workspaceDir,
    prompt,
    timeoutSec,
    idleTimeoutSec,
    logPath,
    permissionMode = 'workspace-write',
    approvalPolicy = 'never',
    env = process.env,
    heartbeatMs = 15000,
    onHeartbeat,
    onSpawn,
  } = options;

  const dshArgs = [
    ...runtime.packagePrefixArgs,
    '--profile',
    runtime.profile,
    '--permission-mode',
    permissionMode,
    '--approval-policy',
    approvalPolicy,
    prompt,
  ];
  const spec = buildSpawnSpec(runtime.executable, dshArgs);

  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const startedAt = Date.now();
  const commandLine = [spec.command, ...spec.args].join(' ');

  logStream.write(
    `=== dsh-worker run ===\n` +
      `[meta] started_at=${new Date(startedAt).toISOString()}\n` +
      `[meta] workspace=${workspaceDir}\n` +
      `[meta] command=${commandLine}\n` +
      `[meta] timeout_sec=${timeoutSec} idle_timeout_sec=${idleTimeoutSec}\n`,
  );

  let workspaceSignature = idleTimeoutSec > 0 ? await probeWorkspaceSignatureAsync(workspaceDir) : '';

  const child: ChildProcess = spawn(spec.command, spec.args, {
    cwd: workspaceDir,
    env: { ...env, ...spec.envExtra },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    detached: process.platform !== 'win32',
  });

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  if (child.pid) onSpawn?.(child.pid);
  let stdoutKept = 0;
  let stderrKept = 0;
  let lastActivity = Date.now();
  let lastSection = '';
  let timedOut = false;
  let idleTimedOut = false;
  let killedTree = false;
  let finished = false;

  const appendLog = (section: 'stdout' | 'stderr', text: string): void => {
    if (lastSection !== section) {
      logStream.write(`\n--- ${section} ---\n`);
      lastSection = section;
    }
    logStream.write(text);
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    lastActivity = Date.now();
    const text = chunk.toString('utf8');
    appendLog('stdout', text);
    if (stdoutKept < STDOUT_KEEP_LIMIT) {
      stdoutChunks.push(text);
      stdoutKept += text.length;
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    lastActivity = Date.now();
    const text = chunk.toString('utf8');
    appendLog('stderr', text);
    if (stderrKept < STDERR_KEEP_LIMIT) {
      stderrChunks.push(text);
      stderrKept += text.length;
    }
  });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.on('error', (error) => {
        logStream.write(`\n[meta] spawn error: ${error.message}\n`);
        resolve({ code: null, signal: null });
      });
      child.on('close', (code, signal) => resolve({ code, signal }));
    },
  );

  const terminate = (reason: 'timeout' | 'idle'): void => {
    if (finished || killedTree) return;
    timedOut = true;
    if (reason === 'idle') idleTimedOut = true;
    killedTree = true;
    logStream.write(`\n[meta] killing process tree: ${reason}\n`);
    killProcessTree(child.pid, process.platform);
  };

  const totalTimer = setTimeout(() => terminate('timeout'), Math.max(1, timeoutSec) * 1000);
  const heartbeatTimer = onHeartbeat
    ? setInterval(() => {
        if (finished) return;
        onHeartbeat({
          elapsedSec: Math.round((Date.now() - startedAt) / 100) / 10,
          phase: 'running_dsh',
        });
      }, Math.max(1000, heartbeatMs))
    : null;

  let probeInFlight = false;
  let cpuGraceExtensions = 0;
  const idleTimer =
    idleTimeoutSec > 0
      ? setInterval(() => {
          if (finished || killedTree || probeInFlight) return;
          probeInFlight = true;
          void (async () => {
            try {
              const signature = await probeWorkspaceSignatureAsync(workspaceDir);
              if (finished || killedTree) return;
              const now = Date.now();
              if (signature !== workspaceSignature) {
                workspaceSignature = signature;
                lastActivity = now;
                return;
              }
              if (now - lastActivity > idleTimeoutSec * 1000) {
                if (cpuGraceExtensions < 2 && child.pid) {
                  const cpuBefore = await sampleProcessTreeCpuMs(child.pid, process.platform);
                  if (finished || killedTree) return;
                  if (cpuBefore !== null) {
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                    if (finished || killedTree) return;
                    const cpuAfter = await sampleProcessTreeCpuMs(child.pid, process.platform);
                    if (finished || killedTree) return;
                    if (cpuAfter !== null && cpuAfter > cpuBefore) {
                      cpuGraceExtensions += 1;
                      lastActivity = Date.now();
                      logStream.write(
                        `\n[meta] idle check deferred (${cpuGraceExtensions}/2): process tree CPU active (+${(cpuAfter - cpuBefore).toFixed(1)}ms)\n`,
                      );
                      return;
                    }
                  }
                }
                terminate('idle');
              }
            } finally {
              probeInFlight = false;
            }
          })();
        }, 5000)
      : null;

  const exit = await exitPromise;

  finished = true;
  clearTimeout(totalTimer);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (idleTimer) clearInterval(idleTimer);

  // If we killed the tree, make sure it is really gone before returning.
  if (killedTree) {
    killProcessTree(child.pid, process.platform);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  const durationMs = Date.now() - startedAt;
  const stdout = stdoutChunks.join('');
  const stderr = stderrChunks.join('');

  logStream.write(
    `\n[meta] finished_at=${new Date().toISOString()} exit_code=${exit.code} ` +
      `signal=${exit.signal ?? ''} duration_ms=${durationMs} timed_out=${timedOut} ` +
      `idle_timed_out=${idleTimedOut}\n`,
  );
  await new Promise<void>((resolve) => logStream.end(resolve));

  return {
    exitCode: exit.code,
    timedOut,
    idleTimedOut,
    durationMs,
    stdout,
    stderr,
    logPath,
    killedTree,
    commandLine,
  };
}
