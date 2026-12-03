/**
 * Inline task-card view for `dsh_execute`.
 *
 * Lifecycle: handlers are registered before `connect()` (per MCP Apps spec), the
 * host then delivers tool input (loading state) and the tool result (receipt).
 * Full logs are fetched lazily through the app-only `dsh_get_run_log` tool, so a
 * 10k-line log never reaches the model context.
 */
import { App } from '@modelcontextprotocol/ext-apps';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { GateResult, Receipt, TouchedFile } from '../schemas.js';
import {
  applyTheme,
  badge,
  clear,
  copyToClipboard,
  dot,
  el,
  errorPanel,
  fmtDuration,
  statusTone,
} from './common.js';

const app = new App({ name: 'dsh-worker-task-card', version: '1.0.0' }, {});
const root = document.getElementById('app');
if (!root) throw new Error('#app container missing');

let logState: 'idle' | 'loading' | 'loaded' | 'error' = 'idle';
let logText = '';

app.ontoolinput = (params) => {
  renderLoading(
    (params.arguments ?? {}) as { title?: string; task_id?: string; workspace_dir?: string },
  );
};

app.ontoolresult = (result) => {
  renderResult(result);
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

function renderLoading(args: {
  title?: string;
  task_id?: string;
  workspace_dir?: string;
}): void {
  clear(root!);
  const card = el('div', 'card');
  const top = el('div', 'topbar');
  top.appendChild(badge('RUNNING', 'warn'));
  const label = args.title
    ? `DSH 正在后台执行：${args.title}`
    : args.task_id
      ? `正在等待后台任务：${args.task_id}`
      : 'DSH 正在后台执行';
  top.appendChild(el('div', 'title', label));
  card.appendChild(top);
  const body = el('div', 'loading');
  body.appendChild(el('div', 'spinner'));
  body.appendChild(el('div', 'muted', '本地 DeepSeek Harness 正在工作，完成后由独立门禁校验。'));
  if (args.workspace_dir) body.appendChild(el('div', 'mono muted', args.workspace_dir));
  card.appendChild(body);
  root!.appendChild(card);
}

function renderResult(result: CallToolResult): void {
  clear(root!);
  const receipt = result.structuredContent as unknown as Receipt | undefined;
  if (!receipt || !receipt.task_id) {
    const card = el('div', 'card');
    card.appendChild(errorPanel('未收到结构化回执。'));
    const pre = el('pre', 'pre', result.content?.map((block) => ('text' in block ? block.text : '')).join('\n') ?? '');
    card.appendChild(pre);
    root!.appendChild(card);
    return;
  }
  logState = 'idle';
  logText = '';

  const card = el('div', 'card');
  const tone = statusTone(receipt.status);

  const top = el('div', 'topbar');
  top.appendChild(badge(tone.label, tone.tone));
  top.appendChild(el('div', 'title', receipt.title || '(untitled)'));
  const meta = el('div', 'meta');
  meta.appendChild(el('span', 'mono', receipt.task_id));
  meta.appendChild(el('span', '', '·'));
  meta.appendChild(el('span', '', fmtDuration(receipt.duration_sec)));
  top.appendChild(meta);
  card.appendChild(top);

  if (receipt.out_of_scope_files.length > 0 || receipt.head_changed) {
    const banner = el('div', 'banner banner-warn');
    banner.appendChild(el('strong', '', '异常警告'));
    const items: string[] = [];
    if (receipt.head_changed) items.push('DSH 执行了未授权的 git commit（HEAD 已变更）。');
    for (const entry of receipt.out_of_scope_files) {
      const reason =
        entry.reason === 'protected_existing_test'
          ? '受保护的既有测试文件被修改'
          : entry.reason === 'renamed_away'
            ? '受保护文件被移出白名单'
            : '超出 allowed_paths 白名单';
      items.push(`${entry.path} — ${reason}`);
    }
    for (const item of items) banner.appendChild(el('div', '', `• ${item}`));
    card.appendChild(banner);
  }

  if (receipt.status === 'busy') {
    const banner = el('div', 'banner banner-muted');
    banner.appendChild(el('div', '', '当前仓库已有任务正在执行或已达最大并发上限，本次任务未启动。'));
    card.appendChild(banner);
  }

  if (receipt.status === 'running') {
    const banner = el('div', 'banner banner-warn');
    banner.appendChild(
      el(
        'div',
        '',
        'DSH 仍在后台执行中（为避免 MCP 超时已先行返回状态）。完成后将自动生成最终回执，也可点击下方查看实时日志。',
      ),
    );
    card.appendChild(banner);
  }

  if (receipt.touched_files.length > 0) {
    card.appendChild(el('div', 'section-title', `改动文件（${receipt.touched_files.length}）`));
    const list = el('div', 'file-list');
    for (const file of receipt.touched_files) list.appendChild(renderFile(file));
    card.appendChild(list);
  } else if (receipt.status !== 'running' && receipt.status !== 'busy') {
    card.appendChild(el('div', 'muted', '没有检测到文件改动。'));
  }

  if (receipt.gate_results.length > 0) {
    card.appendChild(el('div', 'section-title', '验收命令（服务端独立执行）'));
    const gates = el('div', 'gate-list');
    for (const gate of receipt.gate_results) gates.appendChild(renderGate(gate));
    card.appendChild(gates);
  }

  if (receipt.deviations_or_assumptions) {
    const banner = el('div', 'banner banner-muted');
    banner.appendChild(el('div', '', receipt.deviations_or_assumptions));
    card.appendChild(banner);
  }

  if (receipt.worker_summary) {
    const details = document.createElement('details');
    details.className = 'details';
    const summary = el('summary', '', 'DSH 最终回复摘要');
    details.appendChild(summary);
    details.appendChild(el('pre', 'pre', receipt.worker_summary));
    card.appendChild(details);
  }

  card.appendChild(renderLogDrawer(receipt));
  root!.appendChild(card);
}

function renderFile(file: TouchedFile): HTMLDivElement {
  const rowNode = el('div', 'file');
  const stats = el('span', 'file-stats');
  stats.appendChild(el('span', 'plus', `+${file.added}`));
  stats.appendChild(el('span', 'minus', `−${file.deleted}`));
  rowNode.appendChild(stats);
  const name = el('span', 'file-path', file.path);
  rowNode.appendChild(name);
  if (file.is_new) rowNode.appendChild(el('span', 'tag tag-new', 'NEW'));
  if (file.out_of_scope) rowNode.appendChild(el('span', 'tag tag-out', 'OUT OF SCOPE'));
  return rowNode;
}

function renderGate(gate: GateResult): HTMLDivElement {
  const wrapper = el('div', 'gate');
  const head = el('div', 'gate-head');
  head.appendChild(dot(gate.passed ? 'ok' : 'error'));
  head.appendChild(el('span', 'mono gate-cmd', gate.cmd));
  head.appendChild(el('span', 'muted', `${gate.duration_ms}ms · exit ${gate.exit_code}`));
  wrapper.appendChild(head);
  if (!gate.passed && gate.error_tail) {
    const details = document.createElement('details');
    details.className = 'details';
    details.appendChild(document.createElement('summary')).textContent = '错误输出（尾部）';
    details.appendChild(el('pre', 'pre pre-error', gate.error_tail));
    wrapper.appendChild(details);
  }
  return wrapper;
}

function renderLogDrawer(receipt: Receipt): HTMLDivElement {
  const container = el('div', 'drawer');
  const bar = el('div', 'drawer-bar');
  const toggle = el('button', 'btn', '查看完整 DSH 运行日志');
  toggle.type = 'button';
  const copy = el('button', 'btn btn-ghost', '一键复制日志');
  copy.type = 'button';
  copy.style.display = 'none';
  bar.appendChild(toggle);
  bar.appendChild(copy);
  container.appendChild(bar);

  const panel = el('div', 'drawer-panel');
  panel.style.display = 'none';
  container.appendChild(panel);

  const loadLog = async (force = false): Promise<void> => {
    if (logState === 'loading' || (!force && logState === 'loaded')) return;
    logState = 'loading';
    clear(panel);
    panel.appendChild(el('div', 'muted', '正在按需加载 full.log…'));
    try {
      const capabilities = app.getHostCapabilities();
      if (!capabilities?.serverTools) {
        throw new Error('宿主未提供 serverTools 能力');
      }
      const result = await app.callServerTool({
        name: 'dsh_get_run_log',
        arguments: { task_id: receipt.task_id, tail_lines: 400 },
      });
      const structured = result.structuredContent as
        | { log?: string; log_total_lines?: number; truncated?: boolean }
        | undefined;
      logText = structured?.log ?? '';
      const header = el(
        'div',
        'muted',
        `full.log${structured?.truncated ? '（尾部 400 行）' : ''} · 共 ${structured?.log_total_lines ?? '?'} 行`,
      );
      clear(panel);
      panel.appendChild(header);
      panel.appendChild(el('pre', 'pre pre-log', logText || '(empty log)'));
      copy.style.display = '';
      logState = 'loaded';
    } catch (error) {
      logState = 'error';
      clear(panel);
      panel.appendChild(el('div', 'banner banner-danger', `日志加载失败：${(error as Error).message}`));
    }
  };

  if (receipt.status === 'running') {
    const refreshLogBtn = el('button', 'btn btn-ghost', '刷新实时日志');
    refreshLogBtn.type = 'button';
    refreshLogBtn.addEventListener('click', () => {
      if (panel.style.display === 'none') {
        panel.style.display = '';
        toggle.textContent = '收起完整日志';
      }
      void loadLog(true);
    });
    bar.appendChild(refreshLogBtn);
  }

  toggle.addEventListener('click', () => {
    const hidden = panel.style.display === 'none';
    panel.style.display = hidden ? '' : 'none';
    toggle.textContent = hidden ? '收起完整日志' : '查看完整 DSH 运行日志';
    if (hidden) void loadLog();
  });

  copy.addEventListener('click', async () => {
    const ok = await copyToClipboard(logText);
    copy.textContent = ok ? '已复制 ✓' : '复制失败';
    setTimeout(() => {
      copy.textContent = '一键复制日志';
    }, 2000);
  });

  return container;
}

async function main(): Promise<void> {
  await app.connect();
  applyTheme(app.getHostContext());
}

void main().catch((error: unknown) => {
  clear(root!);
  root!.appendChild(errorPanel((error as Error).message));
});
