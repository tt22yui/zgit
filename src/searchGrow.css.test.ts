/**
 * 搜索框变宽的 **CSS 契约**（v0.3.17 · 计划第 1 条 · C8 试点）。
 *
 * jsdom 量不出宽度，也跑不了 `:focus`，所以「会不会推挤邻居」这条只能靠源码结构钉：
 *
 * 1. 宽度变化必须发生在**外层预留槽**里：`.search-grow` 固定 `width: var(--search-w-grow)`
 *    + `flex: none` —— 父级 flex 行看到的永远是最大宽，所以右侧控件与左侧摘要都不会移动；
 * 2. `.search` 的基宽读 `--search-w`，聚焦态读 `--search-w-grow`，两者由同一条
 *    `calc(基宽 × 1.06)` 派生（原型默认比例）；
 * 3. 过渡只改 `width` / `background`，**不许 `transform: scale`** —— 缩放会把字形、
 *    1px 描边和圆角一起拉变形；
 * 4. `prefers-reduced-motion: reduce` 下不播过渡（直接到终态）；
 * 5. 过渡时长 / 曲线走 `--dur-*` / `--ease` 令牌，不写字面量。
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
  for (let match = re.exec(code); match !== null; match = re.exec(code)) {
    parts.push(match[1] ?? '');
  }
  return parts.join('\n');
}

describe('搜索框变宽 · 预留槽（不推挤邻居的机制）', () => {
  it('`.search-grow` 固定占住最大宽，且 `flex: none`（不吃也不让）', () => {
    const body = decls('.search-grow');
    expect(body).toMatch(/width:\s*var\(--search-w-grow\)/);
    expect(body).toMatch(/flex:\s*none/);
    // 内层贴右：多出来的宽度向左长，右缘与右侧控件的间距恒定
    expect(body).toMatch(/justify-content:\s*flex-end/);
  });

  it('两个宽度令牌由同一个比例派生：`--search-w` 210px × 1.06', () => {
    const body = decls('.search-grow');
    expect(body).toMatch(/--search-w:\s*210px/);
    expect(body).toMatch(/--search-w-grow:\s*calc\(var\(--search-w\)\s*\*\s*1\.06\)/);
  });

  it('`.search` 的基宽读令牌（不是写死 210px），聚焦态读最大宽', () => {
    expect(decls('.search')).toMatch(/width:\s*var\(--search-w/);
    expect(decls('.search.is-grow')).toMatch(/width:\s*var\(--search-w-grow/);
  });
});

describe('搜索框变宽 · 动效口径', () => {
  it('过渡只碰 width / background，时长与曲线走令牌', () => {
    const body = decls('.search');
    const transition = /transition:([^;]+);/.exec(body)?.[1] ?? '';
    // 与原型同款节奏：宽度用 `--dur-slow` + `--ease-out`（比底色那一档慢，读得出「放宽」）
    expect(transition).toMatch(/width\s+var\(--dur-slow\)\s+var\(--ease-out\)/);
    // 不写字面量时长（120ms / 0.2s 之类）
    expect(transition).not.toMatch(/\d+(?:\.\d+)?m?s/);
  });

  it('不靠 `transform: scale` 放大（字形与 1px 描边会被拉变形）', () => {
    expect(decls('.search')).not.toMatch(/transform\s*:/);
    expect(decls('.search.is-grow')).not.toMatch(/transform\s*:/);
  });

  it('`prefers-reduced-motion: reduce` 下关掉过渡（直接跳变）', () => {
    const at = code.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(at).toBeGreaterThan(-1);
    // 全局有多处 reduced-motion 块，逐个找「含 .search 且 transition: none」的那一段
    const blocks = code.match(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\n\}/g) ?? [];
    const hit = blocks.some((block) => /\.search\s*\{[^}]*transition:\s*none/.test(block));
    expect(hit, '缺少「.search 在 reduced-motion 下 transition: none」').toBe(true);
  });
});
