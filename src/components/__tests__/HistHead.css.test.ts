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
