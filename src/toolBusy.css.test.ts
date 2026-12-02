/**
 * 忙碌文案「最多两行」的 CSS 契约（v0.3.17 散条）。
 *
 * jsdom 不跑样式、更量不出换行，所以这里钉的是**几条一改就坏的约束**：
 *
 * 1. 文案盒 `.tb-txt` 必须封在**两行**（`-webkit-line-clamp: 2`）—— 三行会顶破 40px 的
 *    主按钮高度；
 * 2. `line-height` 收紧到 1.15 左右（两行 ≈30px），且**不设 animation / transition**
 *    —— 换行是布局，不是动效，加了动画反而会让文案在进度跳动时反复抖；
 * 3. 左右让开图标与 caret 的 `padding` 仍在 `.tool-busy` 上、且**没有被这次改动动过**
 *    （`0 34px 0 30px`）；
 * 4. `text-wrap: balance` 只是锦上添花：旧 WebView2 不认就退化成普通换行，**不能是依赖**
 *    （所以它必须与 `white-space: normal` 同时存在，不能只靠 balance 才换行）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const code = readFileSync(fileURLToPath(new URL('./styles.css', import.meta.url)), 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器的全部声明。 */
function decls(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\}|,)\\s*${escaped}\\s*\\{([^{}]*)\\}`, 'g');
  const parts: string[] = [];
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    parts.push(m[1] ?? '');
  }
  return parts.join('\n');
}

describe('忙碌文案 · 最多两行', () => {
  it('封在两行（第三行起省略），且行高收紧到 1.15 量级', () => {
    const body = decls('.tb-txt');
    expect(body).toContain('-webkit-line-clamp: 2');
    expect(body).toContain('-webkit-box-orient: vertical');
    expect(body).toMatch(/overflow:\s*hidden/);
    const lineHeight = Number(/line-height:\s*([\d.]+)/.exec(body)?.[1] ?? 0);
    expect(lineHeight).toBeGreaterThan(1.05);
    expect(lineHeight).toBeLessThan(1.25);
  });

  it('允许折行：`white-space: normal`（不能只靠 `text-wrap: balance`，旧 WebView2 不认它）', () => {
    const body = decls('.tb-txt');
    expect(body).toContain('white-space: normal');
    // balance 是加分项而不是依赖：它存在，但换行本身靠上面那条
    expect(body).toContain('text-wrap: balance');
  });

  it('换行不是动效：文案盒上没有 animation / transition', () => {
    const body = decls('.tb-txt');
    expect(body).not.toMatch(/(?:^|[;{\s])animation\s*:/);
    expect(body).not.toMatch(/(?:^|[;{\s])transition\s*:/);
  });

  it('仍然让开图标与 caret：`.tool-busy` 的左右内边距没被改动', () => {
    const body = decls('.tool-busy');
    expect(body).toContain('padding: 0 34px 0 30px');
    // 外层不再自己 nowrap（那会把里层的折行锁死）
    expect(body).not.toMatch(/white-space:\s*nowrap/);
  });

  it('两行放得进 40px 的主按钮（13px × 1.15 × 2 ≈ 30px）', () => {
    const body = decls('.tb-txt');
    const lineHeight = Number(/line-height:\s*([\d.]+)/.exec(body)?.[1] ?? 0);
    const size = Number(/font-size:\s*var\(--fs-md\)/.test(body) ? 13 : 0);
    expect(size * lineHeight * 2).toBeLessThan(40);
  });
});
