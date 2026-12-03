/**
 * 三栏宽度与分隔把手的 **CSS 契约**（v0.4.0 可拖动改宽）。
 *
 * 这一轮改动的危险点不是「好不好看」，而是**宽度有两个来源**：
 * 用户拖出来的内联变量（`.body` 上的 `--side-w` / `--detail-w`）与窄屏断点给的出厂值。
 * 两边只要有一处写回 `width: 220px` 这种绝对值，「拖过的宽度在窄屏上被静默改掉」
 * 或者「断点永远不生效」就会立刻回来，而这两件事在单测里都看不见 —— 只能钉源码。
 *
 * 另外钉住把手的两个几何事实：
 * 1. `10px` 热区 + `-5px` 外边距 = **布局净增 0**（把手不许把三栏挤窄半像素）；
 * 2. 焦点环内收（`outline-offset: -2px`）：把手只有 10px 宽，2px 环画在外面会压到
 *    两侧面板上，看着像凭空多出一条竖边（同标签条那次修复）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里会写「不许写 width: 220px」这类反例，那不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器的**所有**声明块（`.body` 既有基础规则也有三处断点）。 */
function blocks(selector: string): string[] {
  const target = selector.replace(/\s+/g, '');
  const bodies: string[] = [];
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
      bodies.push(piece.slice(brace + 1));
    }
  }
  return bodies;
}

/** 所有声明块拼起来（找「某一处写了什么」时用）。 */
function all(selector: string): string {
  return blocks(selector).join('\n');
}

describe('三栏宽度 · 只认 CSS 变量', () => {
  it('.sidebar / .detail 的宽度来自 --side-w / --detail-w', () => {
    expect(all('.sidebar')).toContain('width: var(--side-w, 220px)');
    expect(all('.sidebar')).toContain('flex: 0 0 var(--side-w, 220px)');
    expect(all('.detail')).toContain('width: var(--detail-w, 400px)');
    expect(all('.detail')).toContain('flex: 0 0 var(--detail-w, 400px)');
  });

  it('基础规则里没有写死的绝对值（写了就说明有人把变量改回去了）', () => {
    expect(all('.sidebar')).not.toContain('width: 220px');
    expect(all('.detail')).not.toContain('width: 400px');
  });

  it('三处窄屏断点改的是变量、不是 width（否则内联的拖动宽度会被断点盖掉）', () => {
    /*
     * 这里直接扫全文而不是走 `blocks('.body')`：三段都在 `@media` 里，
     * 按花括号切出来的选择器前奏会带上 `@media …`，匹配不到 `.body` 本体。
     * 只关心「这三组值是不是以变量形式存在」就够。
     */
    for (const [side, detail] of [
      ['196px', '340px'],
      ['180px', '300px'],
      ['152px', '260px'],
    ] as const) {
      expect(code).toMatch(new RegExp(`--side-w:\\s*${side}`));
      expect(code).toMatch(new RegExp(`--detail-w:\\s*${detail}`));
    }
    // 断点里不许再出现「直接给面板写 width」的老写法
    expect(code).not.toMatch(/\.sidebar\s*\{\s*width:\s*\d+px/);
    expect(code).not.toMatch(/\.detail\s*\{\s*width:\s*\d+px/);
  });

  it('面板留了窄屏安全网（max-width 随视口，不随拖动值）', () => {
    expect(all('.sidebar')).toContain('max-width: 34vw');
    expect(all('.detail')).toContain('max-width: 48vw');
  });
});

describe('分隔把手 .pane-res', () => {
  it('10px 热区 + -5px 外边距 = 布局净增 0', () => {
    const body = all('.pane-res');
    expect(body).toContain('width: 10px');
    expect(body).toContain('margin: 0 -5px');
    expect(body).toContain('flex: none');
  });

  it('压得住两侧面板的背景（z-index + position）', () => {
    const body = all('.pane-res');
    expect(body).toContain('position: relative');
    expect(body).toContain('z-index: 3');
  });

  it('焦点环内收，不压到面板上', () => {
    expect(all('.pane-res')).toContain('outline-offset: -2px');
  });

  it('拖动中整窗锁定光标与选择（同列宽拖动的 body.is-col-resizing）', () => {
    expect(code).toContain('body.is-pane-resizing');
    expect(all('body.is-pane-resizing')).toContain('cursor: col-resize');
  });
});
