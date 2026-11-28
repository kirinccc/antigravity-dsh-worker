#!/usr/bin/env node
/**
 * build-ui.mjs — bundle each MCP App view into ONE self-contained HTML file.
 *
 * esbuild bundles the App SDK + view logic (format=iife), the result is inlined
 * into the template's <script> tag, and the output is checked to contain no
 * external http(s) script/link/image reference (the host CSP defaults to
 * `default-src 'none'`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const srcDir = path.join(root, 'src', 'ui');
const distDir = path.join(root, 'dist', 'ui');
const PLACEHOLDER = '/*__APP_SCRIPT__*/';
const MAX_APP_BYTES = 10 * 1024 * 1024;

const targets = [
  { entry: 'task-card.ts', template: 'task-card.template.html', out: 'task-card.html' },
  { entry: 'dashboard.ts', template: 'dashboard.template.html', out: 'dashboard.html' },
];

const EXTERNAL_REF = /<(?:script|link|img|iframe|source|video|audio)\b[^>]*\b(?:src|href)\s*=\s*["'][^"']*?(?:https?:)?\/\//i;

async function buildOne({ entry, template, out }) {
  const entryPath = path.join(srcDir, entry);
  const templatePath = path.join(srcDir, template);
  if (!fs.existsSync(entryPath)) throw new Error(`Missing UI entry: ${entryPath}`);
  const templateHtml = fs.readFileSync(templatePath, 'utf8');
  if (!templateHtml.includes(PLACEHOLDER)) {
    throw new Error(`Template ${templatePath} is missing the ${PLACEHOLDER} placeholder`);
  }

  const result = await build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    write: false,
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  const jsFile =
    result.outputFiles.find((file) => file.path.endsWith('.js')) ??
    (result.outputFiles.length === 1 ? result.outputFiles[0] : undefined);
  if (!jsFile) throw new Error(`esbuild produced no JS for ${entry}`);

  // A literal `</script>` inside bundled strings would terminate the inline tag.
  const safeJs = jsFile.text.replace(/<\/script/gi, '<\\/script');
  const html = templateHtml.split(PLACEHOLDER).join(`\n${safeJs}\n`);

  if (EXTERNAL_REF.test(html)) {
    throw new Error(`${out} contains an external script/link reference (CSP would block it)`);
  }
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > MAX_APP_BYTES) {
    throw new Error(`${out} is ${bytes} bytes, above the 10 MiB MCP App limit`);
  }

  fs.mkdirSync(distDir, { recursive: true });
  const outPath = path.join(distDir, out);
  fs.writeFileSync(outPath, html, 'utf8');
  console.log(`[build-ui] ${path.relative(root, outPath)}  ${(bytes / 1024).toFixed(1)} KiB`);
  return { outPath, bytes, jsBytes: Buffer.byteLength(safeJs, 'utf8') };
}

const built = [];
for (const target of targets) built.push(await buildOne(target));

for (const item of built) {
  const html = fs.readFileSync(item.outPath, 'utf8');
  if (!html.includes('<script>') || !html.includes('</script>')) {
    throw new Error(`${item.outPath} does not contain an inline script`);
  }
}
console.log(`[build-ui] ok: ${built.length} self-contained MCP App views`);
