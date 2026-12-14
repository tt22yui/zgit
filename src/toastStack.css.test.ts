/**
 * toast 层级的叠放契约（2026-12-14）。
 *
 * 起因是一张截图：设置弹窗里点「检查更新」失败后，toast 被压在半透明遮罩下面，
 * 变成「藏在设置后面」的一行灰字。原因是 `.toast-host` 的 z-index（120）
 * 低于 `.modal-host` 的 200。
 *
 * 定住两件事：
 * 1. `.toast-host` 的层级必须**严格高于** `.modal-host`（否则弹窗里的任何操作反馈都会被盖住）；
 * 2. 仍要低于 diff 浮窗（250 / 260）与区域标注（300）—— 那些是全屏接管场景。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('./styles.css', import.meta.url)), 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器的 z-index 数值（找不到规则/声明就抛，避免悄悄通过）。 */
function zIndexOf(selector: string): number {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\}|,)\\s*${escaped}\\s*\\{([^{}]*)\\}`, 'g');
  const parts: string[] = [];
  for (let m = re.exec(css); m !== null; m = re.exec(css)) {
    parts.push(m[1] ?? '');
  }
  const body = parts.join('\n');
  const value = /z-index\s*:\s*(\d+)/.exec(body)?.[1];
  if (value === undefined) {
    throw new Error(`${selector} 缺少 z-index 声明`);
  }
  return Number(value);
}

describe('toast 层级 · 必须浮在弹窗遮罩之上', () => {
  it('.toast-host 的 z-index 高于 .modal-host', () => {
    expect(zIndexOf('.toast-host')).toBeGreaterThan(zIndexOf('.modal-host'));
  });

  it('仍低于 diff 浮窗遮罩（250）', () => {
    expect(zIndexOf('.toast-host')).toBeLessThan(zIndexOf('.float-mask'));
  });
});
