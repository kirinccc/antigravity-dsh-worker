/**
 * dsh-adapter tests: Windows shim resolution, credential bridge, ANSI cleanup,
 * timeout / idle-timeout tree kill and heartbeat.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSpawnSpec,
  cleanAnsi,
  killProcessTree,
  parseWindowsCmdShim,
  probeWorkspaceSignature,
  resolveDeepSeekApiKey,
  resolveDshRuntime,
  resolveExecutablePath,
  runHeadless,
  truncate,
} from '../src/dsh-adapter.ts';
import { isProcessAlive } from '../src/state-store.ts';
import {
  FAKE_DSH,
  createRepo,
  readPidFile,
  rmrf,
  tmpDir,
  waitFor,
  write,
  writePlan,
} from './helpers.ts';

const dirs: string[] = [];
function dir(prefix = 'dsh-worker-adapter-'): string {
  const created = tmpDir(prefix);
  dirs.push(created);
  return created;
}

afterEach(() => {
  delete process.env.FAKE_DSH_PLAN_FILE;
  while (dirs.length > 0) rmrf(dirs.pop()!);
});

const isWindows = process.platform === 'win32';

/* -------------------------------------------------------------------------- */
/* Windows .cmd shim parsing                                                   */
/* -------------------------------------------------------------------------- */

describe.runIf(isWindows)('Windows .cmd shim resolution', () => {
  it('resolves the DeepSeek Harness desktop-host shim to exe + cli.js', () => {
    const base = dir();
    const bin = path.join(base, 'bin with space');
    fs.mkdirSync(bin, { recursive: true });
    write(base, path.join('bin with space', 'fake-host.exe'), '');
    write(base, path.join('bin with space', 'fake-cli.js'), '');
    const shim = path.join(bin, 'dsh.cmd');
    fs.writeFileSync(
      shim,
      [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        'set "ELECTRON_RUN_AS_NODE=1"',
        '"%~dp0fake-host.exe" --expose-internals "%~dp0fake-cli.js" %*',
        'exit /b %errorlevel%',
        '',
      ].join('\r\n'),
    );

    const parsed = parseWindowsCmdShim(shim);
    expect(parsed).not.toBeNull();
    expect(parsed!.command).toBe(path.join(bin, 'fake-host.exe'));
    expect(parsed!.prefixArgs).toEqual(['--expose-internals', path.join(bin, 'fake-cli.js')]);
    expect(parsed!.envExtra.ELECTRON_RUN_AS_NODE).toBe('1');

    const spec = buildSpawnSpec(resolveExecutablePath(shim), ['--profile', 'headless', 'hi']);
    expect(spec.command).toBe(path.join(bin, 'fake-host.exe'));
    expect(spec.windowsVerbatimArguments).toBeUndefined();
    expect(spec.args.slice(-3)).toEqual(['--profile', 'headless', 'hi']);
  });

  it('resolves an npm-style shim through %_prog% to node + script', () => {
    const base = dir();
    const pkgDir = path.join(base, 'node_modules', 'dsh', 'bin');
    fs.mkdirSync(pkgDir, { recursive: true });
    write(base, path.join('node_modules', 'dsh', 'bin', 'dsh.js'), '');
    const shim = path.join(base, 'dsh.cmd');
    fs.writeFileSync(
      shim,
      [
        '@ECHO off',
        'SETLOCAL',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        ')',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\node_modules\\dsh\\bin\\dsh.js" %*',
        '',
      ].join('\r\n'),
    );

    const parsed = parseWindowsCmdShim(shim);
    expect(parsed).not.toBeNull();
    expect(parsed!.command).toBe(process.execPath);
    expect(parsed!.prefixArgs).toEqual([path.join(pkgDir, 'dsh.js')]);
  });

  it('accepts an Electron host shim whose entry lives inside app.asar', () => {
    const base = dir();
    write(base, 'host.exe', '');
    const shim = path.join(base, 'dsh.cmd');
    fs.writeFileSync(
      shim,
      [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        'set "ELECTRON_RUN_AS_NODE=1"',
        '"%~dp0host.exe" --expose-internals "%~dp0app.asar\\dsh\\cli.js" %*',
        '',
      ].join('\r\n'),
    );

    const parsed = parseWindowsCmdShim(shim);
    expect(parsed).not.toBeNull();
    expect(parsed!.command).toBe(path.join(base, 'host.exe'));
    expect(parsed!.prefixArgs).toHaveLength(2);
    expect(parsed!.prefixArgs[0]).toBe('--expose-internals');
    expect(parsed!.prefixArgs[1]).toContain('app.asar');
    expect(parsed!.envExtra.ELECTRON_RUN_AS_NODE).toBe('1');

    const spec = buildSpawnSpec(resolveExecutablePath(shim), ['--profile', 'headless']);
    expect(spec.windowsVerbatimArguments).toBeUndefined();
    expect(spec.args.slice(-2)).toEqual(['--profile', 'headless']);
  });

  it('falls back to a quoted cmd.exe launch when the shim is unparseable', () => {
    const base = dir();
    const shim = path.join(base, 'weird.cmd');
    fs.writeFileSync(shim, '@echo off\r\ncall "%~dp0other.bat" %*\r\n');
    const executable = resolveExecutablePath(shim);
    expect(executable.kind).toBe('cmd-shell');
    const spec = buildSpawnSpec(executable, ['--profile', 'headless', 'C:\\tmp\\spec.md']);
    expect(spec.command.toLowerCase()).toContain('cmd');
    expect(spec.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(spec.windowsVerbatimArguments).toBe(true);
    expect(spec.args[3]!.startsWith('"')).toBe(true);
    expect(spec.args[3]!.endsWith('"')).toBe(true);
    expect(spec.args[3]).toContain(shim);
  });
});

describe('executable resolution', () => {
  it('treats .mjs/.cjs files as node scripts', () => {
    const spec = resolveExecutablePath(FAKE_DSH);
    expect(spec.kind).toBe('node-script');
    expect(spec.command).toBe(process.execPath);
    expect(spec.prefixArgs).toEqual([FAKE_DSH]);
  });

  it('reports DSH_BIN pointing at a missing file', () => {
    expect(() =>
      resolveDshRuntime({ env: { DSH_BIN: path.join(dir(), 'missing-dsh.cmd') } }),
    ).toThrow(/missing file/i);
  });
});

/* -------------------------------------------------------------------------- */
/* Credential bridge                                                           */
/* -------------------------------------------------------------------------- */

describe('DeepSeek credential bridge', () => {
  it('prefers DEEPSEEK_API_KEY from the environment', () => {
    const resolved = resolveDeepSeekApiKey({ DEEPSEEK_API_KEY: 'env-key' }, dir());
    expect(resolved).toEqual({ key: 'env-key', source: 'env' });
  });

  it('reads refs.DEEPSEEK_API_KEY from the local DSH credentials file', () => {
    const home = dir();
    fs.mkdirSync(path.join(home, '.dsh'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.dsh', '.credentials.yaml'),
      ['version: 1', 'refs:', '  GEMINI_API_KEY: gemini-x', '  DEEPSEEK_API_KEY: sk-local-42', ''].join(
        '\n',
      ),
    );
    expect(resolveDeepSeekApiKey({}, home)).toEqual({ key: 'sk-local-42', source: 'credentials_file' });
  });

  it('honours DSH_HOME and reports missing credentials', () => {
    const customHome = dir();
    fs.mkdirSync(customHome, { recursive: true });
    fs.writeFileSync(
      path.join(customHome, '.credentials.yaml'),
      'refs:\n  DEEPSEEK_API_KEY: "quoted-key"\n',
    );
    expect(resolveDeepSeekApiKey({ DSH_HOME: customHome }, dir())).toEqual({
      key: 'quoted-key',
      source: 'credentials_file',
    });
    expect(resolveDeepSeekApiKey({}, dir())).toEqual({ key: null, source: 'none' });
  });
});

/* -------------------------------------------------------------------------- */
/* Text helpers                                                                */
/* -------------------------------------------------------------------------- */

describe('text helpers', () => {
  it('strips ANSI escapes and control characters', () => {
    expect(cleanAnsi('\u001b[31mred\u001b[0m plain')).toBe('red plain');
    expect(cleanAnsi('a\r\nb\rc')).toBe('a\nb\nc');
    expect(cleanAnsi('\u0007bell')).toBe('bell');
  });

  it('hard-truncates', () => {
    expect(truncate('abcdef', 3)).toBe('abc');
    expect(truncate('abc', 10)).toBe('abc');
  });

  it('recognises process liveness and tolerates killing dead pids', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(2147483646)).toBe(false);
    expect(() => killProcessTree(2147483646)).not.toThrow();
  });

  it('detects workspace changes through the activity probe', () => {
    const repo = createRepo({ 'src/app.ts': 'export const value = 1;\n' });
    dirs.push(repo);
    const before = probeWorkspaceSignature(repo);
    write(repo, 'src/other.ts', 'export const other = 1;\n');
    const after = probeWorkspaceSignature(repo);
    expect(after).not.toBe(before);
  });
});

/* -------------------------------------------------------------------------- */
/* Headless runner                                                             */
/* -------------------------------------------------------------------------- */

function runtimeFor(): ReturnType<typeof resolveDshRuntime> {
  return resolveDshRuntime({ env: { DSH_BIN: FAKE_DSH, DSH_PROFILE: 'headless' } });
}

describe('runHeadless supervision', () => {
  it('streams stdout/stderr into full.log sections and captures both streams', async () => {
    const repo = createRepo();
    dirs.push(repo);
    const logDir = dir();
    const logPath = path.join(logDir, 'full.log');
    process.env.FAKE_DSH_PLAN_FILE = writePlan({
      ops: [
        { op: 'print', text: 'FINAL ANSWER\n' },
        { op: 'stderr', text: 'dsh: reasoning: thinking\n' },
      ],
    });

    const result = await runHeadless({
      runtime: runtimeFor(),
      workspaceDir: repo,
      prompt: 'Read the task specification file at C:\\tmp\\spec.md',
      timeoutSec: 30,
      idleTimeoutSec: 0,
      logPath,
    });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toContain('FINAL ANSWER');
    expect(result.stderr).toContain('dsh: reasoning');
    const log = fs.readFileSync(logPath, 'utf8');
    expect(log).toContain('=== dsh-worker run ===');
    expect(log).toContain('--- stdout ---');
    expect(log).toContain('--- stderr ---');
    expect(log).toContain('[meta] finished_at=');
  });

  it('kills the whole process tree (child + grandchild) on total timeout', async () => {
    const repo = createRepo();
    dirs.push(repo);
    const pidDir = dir();
    const grandchildPidFile = path.join(pidDir, 'grandchild.pid');
    const selfPidFile = path.join(pidDir, 'self.pid');
    process.env.FAKE_DSH_PLAN_FILE = writePlan({
      ops: [
        { op: 'spawn-grandchild', pidFile: grandchildPidFile },
        { op: 'write-pid', pidFile: selfPidFile },
        { op: 'sleep', ms: 120000 },
      ],
    });

    const startedAt = Date.now();
    const result = await runHeadless({
      runtime: runtimeFor(),
      workspaceDir: repo,
      prompt: 'hang',
      timeoutSec: 2,
      idleTimeoutSec: 0,
      logPath: path.join(dir(), 'full.log'),
    });
    const elapsed = Date.now() - startedAt;

    expect(result.timedOut).toBe(true);
    expect(result.killedTree).toBe(true);
    expect(elapsed).toBeLessThan(20000);

    const selfPid = readPidFile(selfPidFile);
    const grandchildPid = readPidFile(grandchildPidFile);
    expect(selfPid).not.toBeNull();
    expect(grandchildPid).not.toBeNull();
    expect(await waitFor(() => !isProcessAlive(selfPid!), 8000)).toBe(true);
    expect(await waitFor(() => !isProcessAlive(grandchildPid!), 8000)).toBe(true);
  }, 30000);

  it('kills a silent run through the idle timeout', async () => {
    const repo = createRepo();
    dirs.push(repo);
    process.env.FAKE_DSH_PLAN_FILE = writePlan({ ops: [{ op: 'sleep', ms: 30000 }] });

    const startedAt = Date.now();
    const result = await runHeadless({
      runtime: runtimeFor(),
      workspaceDir: repo,
      prompt: 'silent',
      timeoutSec: 60,
      idleTimeoutSec: 2,
      logPath: path.join(dir(), 'full.log'),
    });

    expect(result.idleTimedOut).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(25000);
  }, 40000);

  it('emits heartbeats while the child is running', async () => {
    const repo = createRepo();
    dirs.push(repo);
    process.env.FAKE_DSH_PLAN_FILE = writePlan({ ops: [{ op: 'sleep', ms: 2600 }] });
    const beats: number[] = [];

    const result = await runHeadless({
      runtime: runtimeFor(),
      workspaceDir: repo,
      prompt: 'heartbeat',
      timeoutSec: 30,
      idleTimeoutSec: 0,
      logPath: path.join(dir(), 'full.log'),
      heartbeatMs: 1000,
      onHeartbeat: ({ elapsedSec }) => beats.push(elapsedSec),
    });

    expect(result.exitCode).toBe(0);
    expect(beats.length).toBeGreaterThanOrEqual(1);
  }, 30000);

  it('starts the child in the workspace directory', async () => {
    const repo = createRepo();
    dirs.push(repo);
    process.env.FAKE_DSH_PLAN_FILE = writePlan({
      ops: [{ op: 'write', path: 'cwd.txt', content: `cwd=${process.cwd()}` }],
    });

    await runHeadless({
      runtime: runtimeFor(),
      workspaceDir: repo,
      prompt: 'write cwd',
      timeoutSec: 30,
      idleTimeoutSec: 0,
      logPath: path.join(dir(), 'full.log'),
    });

    expect(fs.existsSync(path.join(repo, 'cwd.txt'))).toBe(true);
  }, 30000);
});
