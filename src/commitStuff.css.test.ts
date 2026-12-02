/**
 * 「提交入袋」动效的 CSS 契约（v0.3.17 · 计划第 26 条）。
 *
 * jsdom 量不出卡片飞得好不好看，但下面这些是「一改就坏」的结构关系：
 *
 * 1. 卡片层必须 `position: fixed; inset: 0; pointer-events: none`，且层级压在
 *    tooltip（190）与弹窗（200）之下 —— 提交失败时的错误弹窗要盖在还没收干净的卡片上；
 * 2. 卡片 / 捆的尺寸是原型定死的（200×28 / 132×32），飞行终态缩放依赖它们；
 * 3. `.hist-row.is-new` 的两条伪元素**必须绝对定位**：`.hist-row` 是 grid 容器，
 *    静态伪元素会被当成新网格项，把列挤歪；
 * 4. 皮肤只用令牌，不许写字面色值 / `color-mix()`（旧 WebView2 不认）；
 * 5. 降级态（`.no-anim`）一条动画都不许播。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const code = readFileSync(fileURLToPath(new URL('./styles.css', import.meta.url)), 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器的全部声明（同选择器出现多次时按顺序拼接）。 */
function decls(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\}|,)\\s*${escaped}\\s*\\{([^{}]*)\\}`, 'g');
  const parts: string[] = [];
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    parts.push(m[1] ?? '');
  }
  return parts.join('\n');
}

/** 只取这一段（从 `.commit-fx` 起、到 `.btn-dot` 之前）：别把别的动效算进来。 */
function section(): string {
  const start = code.indexOf('.commit-fx {');
  const end = code.indexOf('.btn-dot {');
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return code.slice(start, end);
}

describe('入袋动效 · 浮层与尺寸', () => {
  it('卡片层 fixed 全屏、不拦鼠标、层级低于 tooltip / 弹窗', () => {
    const body = decls('.commit-fx');
    expect(body).toContain('position: fixed');
    expect(body).toContain('inset: 0');
    expect(body).toContain('pointer-events: none');
    const z = Number(/z-index:\s*(\d+)/.exec(body)?.[1] ?? 0);
    expect(z).toBeGreaterThan(0);
    expect(z).toBeLessThan(190);
  });

  it('文件卡 200×28、捆 132×32（飞行终态缩放依赖这两个数）', () => {
    expect(decls('.cs-file')).toMatch(/width:\s*200px/);
    expect(decls('.cs-file')).toMatch(/height:\s*28px/);
    expect(decls('.cs-bundle')).toMatch(/width:\s*132px/);
    expect(decls('.cs-bundle')).toMatch(/height:\s*32px/);
  });

  it('卡片位移走 transform：`left/top` 只写一次布局位置，不参与动画', () => {
    const body = decls('.cs-card');
    expect(body).toContain('position: fixed');
    expect(body).toContain('transform-origin');
    // 不许有 transition: left / transition: top 那种「改布局位置」的写法
    expect(body).not.toMatch(/transition:[^;]*\b(?:left|top)\b/);
  });
});

describe('入袋动效 · 历史首行的落定', () => {
  it('两条伪元素绝对定位（`.hist-row` 是 grid，静态伪元素会挤列）', () => {
    expect(decls('.hist-row.is-new::before')).toContain('position: absolute');
    expect(decls('.hist-row.is-new::after')).toContain('position: absolute');
  });

  it('位置条与扫光都有各自的 keyframes', () => {
    expect(code).toContain('@keyframes csBarGrow');
    expect(code).toContain('@keyframes csRowSweep');
  });

  it('灰成占位只降不透明度 + 裁剪，高度收缩交给 hook 里的 WAAPI（失败要能 cancel 原位退回）', () => {
    const body = decls('.chg-row.is-out');
    expect(body).toMatch(/opacity:\s*0?\.\d+/);
    // 收缩必须能撤回：写成 CSS 的 height / transform 就没有句柄可 cancel 了
    expect(body).not.toMatch(/(?:^|[;{\s])(?:height|transform)\s*:/);
    expect(body).toContain('overflow: hidden');
  });

  it('降级态一条动画都不播', () => {
    // 三个选择器写在同一条规则里（逗号分隔），所以按**整段文本**断言，
    // 不走 `decls()` —— 那个 helper 按逗号切选择器，遇到并列会取不到。
    const rule = /\.hist-row\.no-anim[^{]*\{[^}]*\}/.exec(code)?.[0] ?? '';
    expect(rule, '找不到 .hist-row.no-anim 规则').not.toBe('');
    expect(rule).toContain('animation: none');
    // 三条都要覆盖：本体 + 两条伪元素（那条规则的选择器里必须都出现）
    for (const selector of ['.hist-row.no-anim', '::before', '::after']) {
      expect(rule).toContain(selector);
    }
  });
});

describe('入袋动效 · 皮肤只用令牌', () => {
  it('这一段里没有字面色值，也没有 color-mix', () => {
    const text = section();
    expect(text).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(text).not.toMatch(/\brgba?\(/);
    expect(text).not.toMatch(/\bhsla?\(/);
    expect(text).not.toContain('color-mix');
  });

  it('成功 / 失败用的是既有语义令牌', () => {
    expect(decls('.btn.primary.is-done')).toContain('var(--accent-weak)');
    expect(decls('.btn.primary.is-bad')).toContain('var(--del-bg)');
    // 按钮上不画线是仓库硬契约：这条只换底色与字色
    expect(decls('.cs-bundle')).toContain('var(--bg-raise)');
    expect(decls('.cs-card')).toContain('var(--bg-raise)');
  });

  it('忙碌态不许盖掉结果色（仪式占着按钮的那 2s 里，成功/失败仍然看得见）', () => {
    expect(decls('.btn.primary[disabled].is-busy.is-done')).toContain('var(--accent-weak)');
    expect(decls('.btn.primary[disabled].is-busy.is-bad')).toContain('var(--del-bg)');
  });
});
