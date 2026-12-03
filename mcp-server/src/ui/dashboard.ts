/**
 * Dashboard view for `dsh_status` — openable from the side-pane "+" menu
 * (`aux_pane`) and from the left sidebar (`global`).
 *
 * Entrypoint launches call the tool with `{}`; the view therefore renders from
 * the tool result and can refresh itself through the app-only
 * `dsh_get_dashboard_data` tool without spending model tokens.
 */
import { App } from '@modelcontextprotocol/ext-apps';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { EnvironmentStatus, HistoryEntry } from '../schemas.js';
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

const app = new App({ name: 'dsh-worker-dashboard', version: '1.0.0' }, {});
const root = document.getElementById('app');
if (!root) throw new Error('#app container missing');

let refreshButton: HTMLButtonElement | null = null;
let gotToolResult = false;
let refreshing = false;
let logReqSeq = 0;

app.ontoolresult = (result) => {
  gotToolResult = true;
  renderResult(result);
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

function renderResult(result: CallToolResult): void {
  const status = result.structuredContent as unknown as EnvironmentStatus | undefined;
  if (!status || !status.dsh) {
    clear(root!);
    root!.appendChild(errorPanel('未收到看板数据。'));
    return;
  }
  renderDashboard(status);
}

function renderDashboard(status: EnvironmentStatus): void {
  clear(root!);
  const wrap = el('div', 'dash');

  const header = el('div', 'dash-header');
  const titles = el('div', 'dash-titles');
  titles.appendChild(el('div', 'dash-title', 'DSH Worker'));
  titles.appendChild(el('div', 'muted', '本地 DeepSeek Harness 外包与验收看板'));
  header.appendChild(titles);

  const actions = el('div', 'dash-actions');
  refreshButton = el('button', 'btn', '刷新');
  refreshButton.type = 'button';
  refreshButton.addEventListener('click', () => void refresh());
  actions.appendChild(refreshButton);
  header.appendChild(actions);
  wrap.appendChild(header);

  /* ------------------------------- environment ------------------------ */
  wrap.appendChild(el('div', 'section-title', '环境健康'));
  const env = el('div', 'panel');
  env.appendChild(
    envRow('dsh 可执行文件', status.dsh.found ? 'ok' : 'error', status.dsh.found ? `${status.dsh.version || 'unknown'} · ${status.dsh.source}` : '未找到', status.dsh.path || status.dsh.error),
  );
  env.appendChild(
    envRow(
      'Node.js',
      status.node.ok ? 'ok' : 'error',
      status.node.version,
      status.node.ok ? '' : `需要 ${status.node.required}`,
    ),
  );
  env.appendChild(
    envRow(
      'DEEPSEEK_API_KEY',
      status.api_key.status === 'set' ? 'ok' : 'warn',
      status.api_key.status === 'set' ? '已配置' : '缺失',
      status.api_key.status === 'set' ? `来源：${status.api_key.source}` : 'headless 运行需要该凭据',
    ),
  );
  env.appendChild(envRow('DEEPSEEK_BASE_URL', status.base_url.status === 'set' ? 'ok' : 'muted', status.base_url.status));
  if (status.permission_mode) {
    const mode = status.permission_mode;
    const hint =
      mode === 'danger-full-access'
        ? '可执行 pytest / gradlew 等自检命令（仍受门禁审计）'
        : mode === 'read-only'
          ? '只读：无法写文件或执行写命令'
          : '仅限工作区写入（Windows ACL 可能阻塞自检命令）';
    env.appendChild(
      envRow('权限模式 (permission_mode)', mode === 'danger-full-access' ? 'warn' : 'muted', mode, hint),
    );
  }
  const locks = status.locks ?? (status.lock.task_id ? [status.lock] : []);
  const activeLocks = locks.filter((l) => l.busy);
  const zombieLocks = locks.filter((l) => !l.busy && l.zombie);
  env.appendChild(
    envRow(
      '任务锁',
      activeLocks.length > 0 ? 'warn' : 'ok',
      activeLocks.length > 0 ? `BUSY · ${activeLocks.length} 个仓库运行中` : '空闲（支持多仓并发）',
      activeLocks.length > 0
        ? activeLocks.map((l) => `${l.task_id} (pid ${l.pid}) · ${l.workspace_dir}`)
        : zombieLocks.length > 0
          ? `存在 ${zombieLocks.length} 个僵尸锁，下次派单时自动清理`
          : '',
    ),
  );
  wrap.appendChild(env);

  /* --------------------------------- stats ---------------------------- */
  wrap.appendChild(el('div', 'section-title', '统计概览'));
  const stats = el('div', 'stat-grid');
  stats.appendChild(statCard('累计外包次数', String(status.stats.total), `${status.stats.done} 次 done`));
  const passRate =
    status.stats.gate_runs > 0
      ? `${Math.round((status.stats.gate_passed / status.stats.gate_runs) * 100)}%`
      : '—';
  stats.appendChild(
    statCard('门禁一次通过率', passRate, `${status.stats.gate_passed}/${status.stats.gate_runs} 条命令`),
  );
  stats.appendChild(statCard('累计释放耗时', fmtDuration(status.stats.total_duration_sec), '由 dsh 本地执行'));
  wrap.appendChild(stats);

  /* -------------------------------- recent ---------------------------- */
  wrap.appendChild(el('div', 'section-title', `最近派单（${status.recent.length}）`));
  const recent = el('div', 'panel recent');
  if (status.recent.length === 0) {
    recent.appendChild(el('div', 'muted', '还没有派单记录。在对话中让主模型调用 dsh_execute 即可。'));
  } else {
    for (const entry of status.recent) recent.appendChild(recentRow(entry));
  }
  wrap.appendChild(recent);

  const logPanel = el('div', 'log-panel');
  logPanel.style.display = 'none';
  wrap.appendChild(logPanel);

  wrap.appendChild(el('div', 'foot mono muted', status.data_dir));
  root!.appendChild(wrap);

  function showLog(entry: HistoryEntry): void {
    clear(logPanel);
    logPanel.style.display = '';
    logPanel.appendChild(el('div', 'section-title', `运行日志 · ${entry.task_id}`));
    const pre = el('pre', 'pre pre-log', '正在按需加载 full.log…');
    logPanel.appendChild(pre);
    const bar = el('div', 'drawer-bar');
    const close = el('button', 'btn btn-ghost', '关闭');
    close.type = 'button';
    close.addEventListener('click', () => {
      logPanel.style.display = 'none';
      clear(logPanel);
    });
    const copy = el('button', 'btn btn-ghost', '一键复制日志');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      const ok = await copyToClipboard(pre.textContent ?? '');
      copy.textContent = ok ? '已复制 ✓' : '复制失败';
      setTimeout(() => {
        copy.textContent = '一键复制日志';
      }, 2000);
    });
    bar.appendChild(close);
    bar.appendChild(copy);
    logPanel.insertBefore(bar, logPanel.firstChild);

    const seq = ++logReqSeq;
    void (async () => {
      try {
        if (!app.getHostCapabilities()?.serverTools) {
          if (seq === logReqSeq) pre.textContent = '宿主未提供 serverTools 能力，无法加载日志。';
          return;
        }
        const result = await app.callServerTool({
          name: 'dsh_get_run_log',
          arguments: { task_id: entry.task_id, tail_lines: 400 },
        });
        if (seq !== logReqSeq) return;
        const structured = result.structuredContent as
          | { log?: string; log_total_lines?: number; truncated?: boolean }
          | undefined;
        pre.textContent = structured?.log ?? '(empty log)';
        logPanel.appendChild(
          el(
            'div',
            'muted',
            `共 ${structured?.log_total_lines ?? '?'} 行${structured?.truncated ? '（仅尾部）' : ''}`,
          ),
        );
      } catch (error) {
        if (seq !== logReqSeq) return;
        pre.textContent = `日志加载失败：${(error as Error).message}`;
      }
    })();
  }

  function recentRow(entry: HistoryEntry): HTMLButtonElement {
    const button = el('button', 'recent-row');
    button.type = 'button';
    const st = statusTone(entry.status);
    const dotTone =
      st.tone === 'done'
        ? 'ok'
        : st.tone === 'warn'
          ? 'warn'
          : st.tone === 'danger'
            ? 'error'
            : 'muted';
    button.appendChild(dot(dotTone));
    const main = el('div', 'recent-main');
    main.appendChild(el('div', 'recent-title', entry.title || '(untitled)'));
    main.appendChild(el('div', 'mono muted', `${entry.task_id} · ${entry.finished_at.replace('T', ' ').slice(0, 19)}`));
    button.appendChild(main);
    const side = el('div', 'recent-side');
    side.appendChild(badge(st.label, st.tone));
    const gateText = entry.gate_total > 0 ? ` · 门禁 ${entry.gate_passed}/${entry.gate_total}` : '';
    side.appendChild(el('div', 'muted', `${fmtDuration(entry.duration_sec)} · ${entry.touched_count} 文件${gateText}`));
    button.appendChild(side);
    button.addEventListener('click', () => showLog(entry));
    return button;
  }
}

function envRow(
  label: string,
  tone: 'ok' | 'warn' | 'error' | 'muted',
  value: string,
  hint?: string | string[],
): HTMLDivElement {
  const node = el('div', 'row');
  node.appendChild(dot(tone));
  node.appendChild(el('div', 'row-label', label));
  const valueNode = el('div', 'row-value');
  valueNode.appendChild(el('span', tone === 'error' ? 'text-danger' : '', value));
  node.appendChild(valueNode);
  const hints = Array.isArray(hint) ? hint : hint ? [hint] : [];
  for (const item of hints) {
    if (!item) continue;
    const hintEl = el('div', 'row-hint', item);
    hintEl.title = item;
    node.appendChild(hintEl);
  }
  return node;
}

function statCard(label: string, value: string, hint: string): HTMLDivElement {
  const card = el('div', 'stat');
  card.appendChild(el('div', 'stat-value', value));
  card.appendChild(el('div', 'stat-label', label));
  card.appendChild(el('div', 'muted', hint));
  return card;
}

async function refresh(): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  const previous = refreshButton?.textContent ?? null;
  if (refreshButton) {
    refreshButton.disabled = true;
    refreshButton.textContent = '刷新中…';
  }
  try {
    if (!app.getHostCapabilities()?.serverTools) return;
    const result = await app.callServerTool({
      name: 'dsh_get_dashboard_data',
      arguments: { limit: 10 },
    });
    const status = result.structuredContent as unknown as EnvironmentStatus | undefined;
    if (status?.dsh) renderDashboard(status);
  } catch (error) {
    clear(root!);
    root!.appendChild(errorPanel((error as Error).message));
  } finally {
    refreshing = false;
    if (refreshButton) {
      refreshButton.disabled = false;
      refreshButton.textContent = previous ?? '刷新';
    }
  }
}

async function main(): Promise<void> {
  await app.connect();
  applyTheme(app.getHostContext());
  // The aux_pane/global entrypoint calls the tool with `{}`, so a result usually
  // arrives right after connect. If it does not, fetch the payload ourselves.
  setTimeout(() => {
    if (!gotToolResult) void refresh();
  }, 500);
}

void main().catch((error: unknown) => {
  clear(root!);
  root!.appendChild(errorPanel((error as Error).message));
});
