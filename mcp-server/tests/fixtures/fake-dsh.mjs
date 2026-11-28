/**
 * fake-dsh.mjs — a scriptable stand-in for `dsh --profile headless` used by the
 * unit tests. Behaviour is described by `$FAKE_DSH_PLAN_FILE`:
 *
 *   { "ops": [
 *       {"op":"print","text":"..."},
 *       {"op":"stderr","text":"..."},
 *       {"op":"write","path":"src/a.ts","content":"..."},
 *       {"op":"append","path":"a.txt","content":"..."},
 *       {"op":"remove","path":"a.txt"},
 *       {"op":"git","args":["add","-A"]},
 *       {"op":"spawn-grandchild","pidFile":"gc.pid"},
 *       {"op":"write-pid","pidFile":"self.pid"},
 *       {"op":"sleep","ms":120000},
 *       {"op":"exit","code":1}
 *   ] }
 *
 * Real dsh is spawned as `node <script> --profile headless ... "<prompt>"`; this
 * script ignores argv on purpose.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const cwd = process.env.FAKE_DSH_CWD
  ? path.resolve(process.env.FAKE_DSH_CWD)
  : process.cwd();
const planFile = process.env.FAKE_DSH_PLAN_FILE;
const plan =
  planFile && fs.existsSync(planFile)
    ? JSON.parse(fs.readFileSync(planFile, 'utf8'))
    : { ops: [{ op: 'print', text: 'fake dsh: nothing to do' }] };

const abs = (relative) => path.resolve(cwd, relative);

for (const op of plan.ops ?? []) {
  switch (op.op) {
    case 'print':
      process.stdout.write(String(op.text ?? ''));
      break;
    case 'stderr':
      process.stderr.write(String(op.text ?? ''));
      break;
    case 'write': {
      const target = abs(op.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(op.content ?? ''));
      break;
    }
    case 'append':
      fs.appendFileSync(abs(op.path), String(op.content ?? ''));
      break;
    case 'remove':
      fs.rmSync(abs(op.path), { force: true });
      break;
    case 'git': {
      const result = spawnSync('git', op.args ?? [], { cwd, encoding: 'utf8' });
      if (result.stderr) process.stderr.write(result.stderr);
      break;
    }
    case 'spawn-grandchild': {
      const pidFile = abs(op.pidFile ?? 'grandchild.pid');
      const script =
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));` +
        'setInterval(() => {}, 1000);';
      const child = spawn(process.execPath, ['-e', script], {
        cwd,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      break;
    }
    case 'write-pid':
      fs.writeFileSync(abs(op.pidFile ?? 'self.pid'), String(process.pid));
      break;
    case 'sleep':
      await new Promise((resolve) => setTimeout(resolve, Number(op.ms) || 1000));
      break;
    case 'exit':
      process.exit(Number(op.code) || 0);
      break;
    default:
      break;
  }
}
