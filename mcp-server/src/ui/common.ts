/**
 * Small shared helpers for both MCP Apps views. Bundled separately into each
 * single-file HTML (no external requests, default-src 'none' CSP compatible).
 */
import {
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

export interface HostContextLike {
  theme?: string;
  styles?: { variables?: Record<string, string> };
}

export function applyTheme(context: unknown): void {
  const ctx = context as HostContextLike | undefined;
  if (ctx?.theme) applyDocumentTheme(ctx.theme as 'light' | 'dark');
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function clear(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function fmtDuration(seconds: number): string {
  const value = Number(seconds) || 0;
  if (value < 60) return `${value.toFixed(1)} 秒`;
  const minutes = Math.floor(value / 60);
  return `${minutes} 分 ${Math.round(value - minutes * 60)} 秒`;
}

export type StatusTone = 'done' | 'warn' | 'danger' | 'muted';

export function statusTone(status: string): { tone: StatusTone; label: string } {
  switch (status) {
    case 'done':
      return { tone: 'done', label: 'DONE' };
    case 'warn':
      return { tone: 'warn', label: 'WARN' };
    case 'failed':
      return { tone: 'danger', label: 'FAILED' };
    case 'timeout':
      return { tone: 'danger', label: 'TIMEOUT' };
    case 'blocked':
      return { tone: 'muted', label: 'BLOCKED' };
    case 'busy':
      return { tone: 'muted', label: 'BUSY' };
    case 'running':
      return { tone: 'warn', label: 'RUNNING' };
    default:
      return { tone: 'muted', label: String(status || 'UNKNOWN').toUpperCase() };
  }
}

export function badge(text: string, tone: StatusTone): HTMLSpanElement {
  return el('span', `badge badge-${tone}`, text);
}

export function dot(tone: 'ok' | 'warn' | 'error' | 'muted'): HTMLSpanElement {
  return el('span', `dot dot-${tone}`);
}

export function row(label: string, value: string | Node, hint?: string): HTMLDivElement {
  const container = el('div', 'row');
  const labelNode = el('div', 'row-label', label);
  const valueNode = el('div', 'row-value');
  if (typeof value === 'string') valueNode.textContent = value;
  else valueNode.appendChild(value);
  container.appendChild(labelNode);
  container.appendChild(valueNode);
  if (hint) container.appendChild(el('div', 'row-hint', hint));
  return container;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', 'readonly');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

export function errorPanel(message: string): HTMLDivElement {
  const panel = el('div', 'banner banner-danger');
  panel.appendChild(el('strong', '', 'DSH Worker UI 错误'));
  panel.appendChild(el('div', '', message));
  return panel;
}
