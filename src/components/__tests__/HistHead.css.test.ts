/**
 * 历史表头「文字让开列手柄」的 **CSS 契约**（v0.4.11，需求 3）。
 *
 * jsdom 不跑布局，「文字压没压住竖线」量不出来；真正会回归的是**声明本身**：
 *
 * 1. 表头文字要有 `padding-left: 6px`。`.col-res` 是 `right:-5px; width:10px` 的透明热区，
 *    横跨列边界两边各 5px —— 不内缩的话每个标签的第一个字正好落在上一列手柄的热区里
 *    （视觉上贴着那根 1px 竖线，鼠标移上去还会变成 `col-resize`）。
 * 2. **必须排除 `.h-graph`**：泳道列内缩会把分隔线一起推右 6px，与行体的泳道错位。
 * 3. 行体（`.hist-row`）**不许**跟着内缩：一改就要连带改虚拟滚动的行几何与三套动效的落点测量。
 *
 * 只钉这三条，别在这里复制整张栅格 —— 栅格由 `histAlign.css.test.ts` 管。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('../../styles.css', import.meta.url));
const code = readFileSync(cssPath, 'utf8')
  .replace(/\r\n/g, '\n')
  // 注释里写的 `6px` / `:not(.h-graph)` 是在解释设计，不是样式
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某条选择器最后一条顶层规则的声明块（同选择器多次出现时以最后一条为准）。 */
function lastRuleBody(selector: string): string | null {
  let found: string | null = null;
  const needle = `${selector} {`;
  let index = code.indexOf(needle);
  while (index !== -1) {
    const end = code.indexOf('}', index);
    if (end === -1) {
      break;
    }
    found = code.slice(index + needle.length, end);
    index = code.indexOf(needle, end);
  }
  return found;
}

describe('历史表头 · 文字与列手柄之间的 6px', () => {
  it('表头单元格（除泳道）有 6px 左内缩', () => {
    const body = lastRuleBody('.hist-head > div:not(.h-graph)');
    expect(body, '缺少 `.hist-head > div:not(.h-graph)` 这条规则').not.toBeNull();
    expect(body).toMatch(/padding-left:\s*6px/);
  });

  it('泳道列被排除（内缩会推出横向错位）', () => {
    const body = lastRuleBody('.hist-head > div:not(.h-graph)');
    expect(body).not.toBeNull();
    // 选择器本身就是判据：`not(.h-graph)` 少掉就等于把泳道也内缩了
    expect(code).toContain('.hist-head > div:not(.h-graph)');
  });

  it('行体不跟着内缩（行几何与动效落点都按现在的值算）', () => {
    // 行体的左内边距仍是 `.hist-row` 自己那条：只允许 0 12px 0 14px 这一种写法
    const row = lastRuleBody('.hist-head,\n.hist-row');
    if (row !== null) {
      expect(row).not.toMatch(/padding-left:\s*6px/);
    }
    const rowRule = lastRuleBody('.hist-row');
    if (rowRule !== null) {
      expect(rowRule).not.toMatch(/padding-left:\s*6px/);
    }
  });
});

/**
 * 泳道列表头的蘑菇（2026-12-13；v1.2.9 起是「三杈小树」）。
 *
 * 这里三条都是「少一条就废」：
 * 1. `bottom: -1px` —— 必须压过表头那 1px 的 `border-bottom`。停在 `bottom: 0` 的话，
 *    柄的下端与首行桩子的上端之间会被分隔线切出一道横口；而「柄与泳道线接成一条」
 *    正是这个图形存在的全部理由。
 * 2. `pointer-events: none` —— 同一格里还挂着改列宽的 `.col-res` 热区（`right: -5px`），
 *    svg 铺满整格就会把热区盖住。拖不动泳道列，比多一个图形严重得多。
 * 3. `overflow: visible` —— 柄的描边有一半落在 viewBox 之外。
 */
describe('历史表头 · 泳道列的蘑菇', () => {
  it('图形压在表头底边那道 1px 分隔线之上', () => {
    const body = lastRuleBody('.hist-head .h-graph .tree');
    expect(body, '缺少 `.hist-head .h-graph .tree` 规则').not.toBeNull();
    expect(body).toMatch(/bottom:\s*-1px/);
    expect(body).toMatch(/overflow:\s*visible/);
  });

  it('不吃鼠标：不挡住 `.col-res` 改列宽的热区', () => {
    expect(lastRuleBody('.hist-head .h-graph .tree')).toMatch(/pointer-events:\s*none/);
  });

  it('柄走 --lane-0：和首行泳道线同一条线、同一个色，接缝不换色', () => {
    const ink = lastRuleBody('.hist-head .h-graph .tree .ink');
    expect(ink).toMatch(/stroke:\s*var\(--lane-0\)/);
  });

  it('柄是 1.5px 纯描边竖线，和泳道线同粗细 —— 接起来才不突兀', () => {
    const ink = lastRuleBody('.hist-head .h-graph .tree .ink');
    /* `fill: none` 不能丢：一旦退回填充块，柄会有 3~4 倍于泳道线的宽度，接缝鼓出来。 */
    expect(ink).toMatch(/fill:\s*none/);
    /* 1.5 = HistoryList.tsx 里泳道线的 `strokeWidth={1.5}`，两处必须相等。 */
    expect(ink).toMatch(/stroke-width:\s*1\.5\b/);
  });

  it('伞盖走主题强调色 --accent、斑点走主题底色 --bg：整颗蘑菇随主题变', () => {
    const cap = lastRuleBody('.hist-head .h-graph .tree .cap');
    expect(cap).toMatch(/fill:\s*var\(--accent\)/);
    expect(cap).toMatch(/stroke:\s*var\(--bg\)/);
    expect(lastRuleBody('.hist-head .h-graph .tree .leaf')).toMatch(/fill:\s*var\(--bg\)/);
  });

  it('不写死蘑菇色：三套主题块里没有 mushroom / mush 私有令牌', () => {
    expect(code).not.toMatch(/--mush-/);
    for (const theme of ['dark', 'light', 'warm']) {
      const start = code.indexOf(`[data-theme="${theme}"]`);
      expect(start, `缺少 [data-theme="${theme}"] 块`).toBeGreaterThan(-1);
    }
  });
});
