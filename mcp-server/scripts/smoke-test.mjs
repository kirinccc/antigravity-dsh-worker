#!/usr/bin/env node
/**
 * smoke-test.mjs — real stdio JSON-RPC end-to-end check of the built MCP server.
 *
 *  1. tools/list exposes 4 model-visible + 2 App-only tools with the exact
 *     `_meta.ui` declarations (visibility / resourceUri / entrypoints).
 *  2. resources/list + resources/read return `text/html;profile=mcp-app`
 *     self-contained HTML for both MCP App views.
 *  3. dsh_status {} and dsh_read_diff return content + structuredContent.
 *
 * Usage: node scripts/smoke-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const serverPath = path.join(root, 'dist', 'index.js');
const fakeDsh = path.join(root, 'tests', 'fixtures', 'fake-dsh.mjs');
// Set SMOKE_DSH_BIN to test against the real dsh binary instead of the fixture.
const dshBin = process.env.SMOKE_DSH_BIN?.trim() || fakeDsh;
const expectRealDsh = Boolean(process.env.SMOKE_DSH_BIN?.trim());

const results = [];
let failures = 0;

function check(name, condition, detail = '') {
  if (condition) {
    results.push({ ok: true, name });
    console.log(`  PASS  ${name}`);
  } else {
    failures += 1;
    results.push({ ok: false, name, detail });
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n[${title}]`);
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-worker-smoke-repo-'));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'smoke@example.com']);
  git(dir, ['config', 'user.name', 'Smoke Test']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'line1\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'line1 changed\n');
  return dir;
}

const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([, value]) => typeof value === 'string'),
);

async function main() {
  if (!fs.existsSync(serverPath)) {
    throw new Error(`Server build missing: ${serverPath}. Run "npm run build" first.`);
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-worker-smoke-data-'));
  const repo = makeRepo();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: {
      ...cleanEnv,
      PLUGIN_DATA: dataDir,
      DSH_BIN: dshBin,
      DSH_PROFILE: 'headless',
      DSH_DEFAULT_TIMEOUT_SEC: '60',
      DSH_IDLE_TIMEOUT_SEC: '60',
    },
    stderr: 'pipe',
  });
  let serverStderr = '';
  transport.stderr?.on('data', (chunk) => {
    serverStderr += chunk.toString();
  });

  const client = new Client({ name: 'dsh-worker-smoke', version: '1.0.0' });

  try {
    await client.connect(transport);
    check('stdio handshake completes (initialize + initialized)', true);

    /* ------------------------------- tools/list ------------------------ */
    section('tools/list');
    const tools = (await client.listTools()).tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const expected = [
      'dsh_status',
      'dsh_explore',
      'dsh_execute',
      'dsh_wait',
      'dsh_read_diff',
      'dsh_get_run_log',
      'dsh_get_dashboard_data',
    ];
    check('exactly 7 tools registered', tools.length === 7, `got ${tools.length}`);
    for (const name of expected) check(`tool ${name} present`, byName.has(name));

    for (const hidden of ['dsh_get_run_log', 'dsh_get_dashboard_data']) {
      const meta = byName.get(hidden)?._meta;
      const visibility = meta?.ui?.visibility;
      check(
        `${hidden} is App-only (_meta.ui.visibility = ["app"])`,
        Array.isArray(visibility) && visibility.length === 1 && visibility[0] === 'app',
        JSON.stringify(visibility),
      );
    }

    const executeMeta = byName.get('dsh_execute')?._meta;
    check(
      'dsh_execute points at ui://dsh-worker/task-card',
      executeMeta?.ui?.resourceUri === 'ui://dsh-worker/task-card',
      JSON.stringify(executeMeta),
    );
    const waitMeta = byName.get('dsh_wait')?._meta;
    check(
      'dsh_wait points at ui://dsh-worker/task-card',
      waitMeta?.ui?.resourceUri === 'ui://dsh-worker/task-card',
      JSON.stringify(waitMeta),
    );

    const statusMeta = byName.get('dsh_status')?._meta;
    check(
      'dsh_status points at ui://dsh-worker/dashboard',
      statusMeta?.ui?.resourceUri === 'ui://dsh-worker/dashboard',
      JSON.stringify(statusMeta),
    );
    const entrypoints = statusMeta?.['com.google.antigravity/ui']?.entrypoints ?? [];
    check(
      'dsh_status declares aux_pane + global entrypoints',
      Array.isArray(entrypoints) &&
        entrypoints.some((entry) => entry.type === 'aux_pane') &&
        entrypoints.some((entry) => entry.type === 'global'),
      JSON.stringify(entrypoints),
    );

    const executeRequired = byName.get('dsh_execute')?.inputSchema?.required ?? [];
    for (const required of ['workspace_dir', 'title', 'task_spec']) {
      check(`dsh_execute inputSchema requires ${required}`, executeRequired.includes(required));
    }
    check(
      'dsh_read_diff has no UI binding',
      byName.get('dsh_read_diff')?._meta?.ui?.resourceUri === undefined,
    );

    /* ---------------------------- resources ---------------------------- */
    section('resources');
    const resources = (await client.listResources()).resources ?? [];
    check('2 UI resources listed', resources.length === 2, `got ${resources.length}`);
    const uris = resources.map((resource) => resource.uri).sort();
    check(
      'resource URIs are task-card + dashboard',
      uris[0] === 'ui://dsh-worker/dashboard' && uris[1] === 'ui://dsh-worker/task-card',
      uris.join(', '),
    );

    const EXTERNAL_REF_RE =
      /<(?:script|link|img|iframe|source|video|audio)\b[^>]*\b(?:src|href)\s*=\s*["'][^"']*?(?:https?:)?\/\//i;
    for (const resource of resources) {
      check(`${resource.uri} uses text/html;profile=mcp-app`, resource.mimeType === 'text/html;profile=mcp-app', resource.mimeType);
      const read = await client.readResource({ uri: resource.uri });
      const content = read.contents?.[0];
      const html = content && 'text' in content ? content.text : '';
      check(`${resource.uri} returns non-empty HTML`, typeof html === 'string' && html.length > 5000, `${html.length} chars`);
      check(`${resource.uri} has the MCP App MIME type`, content?.mimeType === 'text/html;profile=mcp-app', content?.mimeType);
      check(`${resource.uri} contains an inline script`, html.includes('<script>') && html.includes('</script>'));
      check(`${resource.uri} references no external http(s) asset`, !EXTERNAL_REF_RE.test(html));
      check(`${resource.uri} stays well below the 10 MiB limit`, html.length < 10 * 1024 * 1024, `${(html.length / 1024).toFixed(0)} KiB`);
    }

    /* ------------------------- model-visible tools --------------------- */
    section('tool calls');
    const status = await client.callTool({ name: 'dsh_status', arguments: {} });
    const statusStructured = status.structuredContent ?? {};
    check('dsh_status {} returns text content', typeof status.content?.[0]?.text === 'string' && status.content[0].text.length > 20);
    check('dsh_status reports node version', typeof statusStructured.node?.version === 'string');
    check('dsh_status never leaks the API key value', !JSON.stringify(statusStructured).includes('sk-'));
    check('dsh_status includes run statistics', typeof statusStructured.stats?.total === 'number');
    check('dsh_status includes a data dir', typeof statusStructured.data_dir === 'string' && statusStructured.data_dir.length > 0);

    if (expectRealDsh) {
      check(
        'real dsh binary is detected',
        statusStructured.dsh?.found === true,
        JSON.stringify(statusStructured.dsh),
      );
      check(
        'real dsh version is reported',
        typeof statusStructured.dsh?.version === 'string' && statusStructured.dsh.version.length > 0,
        String(statusStructured.dsh?.version),
      );
      check(
        'DeepSeek credential is available to the server',
        statusStructured.api_key?.status === 'set',
        JSON.stringify(statusStructured.api_key),
      );
    }

    const diff = await client.callTool({
      name: 'dsh_read_diff',
      arguments: { workspace_dir: repo, file_path: 'a.txt', max_lines: 40 },
    });
    const diffStructured = diff.structuredContent ?? {};
    check('dsh_read_diff returns text content', typeof diff.content?.[0]?.text === 'string' && diff.content[0].text.length > 0);
    check('dsh_read_diff returns the modified line', String(diffStructured.diff ?? '').includes('+line1 changed'));
    check('dsh_read_diff reports file_path', diffStructured.file_path === 'a.txt', String(diffStructured.file_path));

    const dashboard = await client.callTool({ name: 'dsh_get_dashboard_data', arguments: { limit: 5 } });
    check(
      'dsh_get_dashboard_data returns structured environment data',
      typeof dashboard.structuredContent?.dsh === 'object' &&
        Array.isArray(dashboard.structuredContent?.recent),
    );

    let unknownTaskRejected = false;
    try {
      await client.callTool({ name: 'dsh_get_run_log', arguments: { task_id: 'does-not-exist' } });
    } catch {
      unknownTaskRejected = true;
    }
    check('dsh_get_run_log rejects an unknown task_id', unknownTaskRejected);

    let unknownWaitRejected = false;
    try {
      await client.callTool({ name: 'dsh_wait', arguments: { task_id: 'does-not-exist', wait_sec: 0 } });
    } catch {
      unknownWaitRejected = true;
    }
    check('dsh_wait rejects an unknown task_id', unknownWaitRejected);

    let badToolRejected = false;
    try {
      await client.callTool({ name: 'nope_not_a_tool', arguments: {} });
    } catch {
      badToolRejected = true;
    }
    check('unknown tool names are rejected', badToolRejected);
  } finally {
    try {
      await client.close();
    } catch {
      /* ignore */
    }
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  section('summary');
  if (serverStderr.trim()) {
    console.log(`server stderr (tail):\n${serverStderr.split('\n').slice(-5).join('\n')}`);
  }
  if (failures > 0) {
    console.error(`\nSMOKE TEST FAILED: ${failures} check(s) failed out of ${results.length}.`);
    process.exitCode = 1;
  } else {
    console.log(`\nSMOKE TEST PASSED: ${results.length}/${results.length} checks.`);
  }
}

main().catch((error) => {
  console.error(`\nSMOKE TEST ERROR: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
