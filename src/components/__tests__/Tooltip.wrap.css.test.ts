/**
 * 气泡的**换行契约**（2026-12-03）。
 *
 * 症状：历史行的 ref 徽标（`PEPS_Leapmotor_C10_…`）悬停时，气泡里的全名整条溢出 ——
 * 盒子被 `max-width: 300px` 限住了，但那一串带下划线、没有空格的「不可断词」不换行，
 * 后半截直接画在气泡外面的画布上，用户看到的是「tooltip 显示不全」。
 *
 * 这几条守的不是某个像素，而是三个前提，缺一个症状就回来：
 * 1. 气泡能断长词（`overflow-wrap: break-word`，且**不许**升级成 `break-all`：那会把
 *    正常句子也切碎）；
 * 2. 气泡**不写 `width`**（shrink-to-fit + `max-width`；`max-content` 被 histAlign 的
 *    全局契约禁掉 —— 见 `histAlign.css.test.ts`，docs/04 的 553px 错位）；
 * 3. 气泡**不许**写 `overflow: hidden`：小箭头是 `bottom/top: -5px` 探出盒外的。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('../../styles.css', import.meta.url));
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里出现 `break-all` / `overflow: hidden` 是在解释历史，不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器的声明块（支持逗号分组）。 */
function block(selector: string): string {
  const target = selector.replace(/\s+/g, '');
  for (const piece of code.split('}')) {
    const brace = piece.indexOf('{');
    if (brace < 0) {
      continue;
    }
    const selectors = piece
      .slice(0, brace)
      .split(',')
      .map((one) => one.trim().replace(/\s+/g, ''));
    if (selectors.includes(target)) {
      return piece.slice(brace + 1);
    }
  }
  return '';
}

describe('气泡 · 长名字必须折行', () => {
  const body = block('.tip');

  it('气泡能断长词', () => {
    expect(body).toContain('overflow-wrap: break-word');
  });

  it('不写 break-all（会把正常句子切碎）', () => {
    expect(body).not.toContain('break-all');
  });

  it('宽度靠 shrink-to-fit + max-width，不写 width（`max-content` 全仓禁用）', () => {
    expect(body).not.toMatch(/(^|\n)\s*width\s*:/);
    expect(body).toContain('max-width: 300px');
    expect(body).toContain('min(300px, calc(100vw - 16px))');
  });

  it('气泡不写 overflow: hidden（小箭头是探出盒外的）', () => {
    expect(body).not.toContain('overflow: hidden');
  });

  it('长文本变体 `[data-wide]` 只放宽上限（460px），仍然不写 width', () => {
    const wide = block('.tip[data-wide]');
    expect(wide).toContain('max-width: 460px');
    expect(wide).toContain('min(460px, calc(100vw - 16px))');
    expect(wide).not.toMatch(/(^|\n)\s*width\s*:/);
  });

  it('命令行仍保留换行（多条命令不能挤成一行）', () => {
    expect(block('.tip .ti-c')).toContain('white-space: pre-wrap');
  });

  it('说明行保留换行（标签气泡的路径 + 未提交 / 未推送个数各占一行）', () => {
    expect(block('.tip .ti-d')).toContain('white-space: pre-line');
  });
});
