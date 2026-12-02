/**
 * 仓库标签条的 **CSS 契约测试**（A-06 / T-02 / PIN-02）。
 *
 * jsdom 不跑 CSS，溢出与滚动在单测里验不了；但这一条规则很容易被「顺手加个滚动条」
 * 改回去 —— 而它连着两个硬约束：
 *
 * 1. **不许出现可见滚动条**（A-06）：可见条要么参与布局，把 26px 的标签挤进 30px 的
 *    标题栏里；要么被 `.repotabs` 的 `overflow: hidden` 裁成半截。
 * 2. **标题栏高度锁 30px**：`.rt` 26px + 上下各 2px。这条一破，设置按钮与窗口三键
 *    的位置跟着位移。
 *
 * 所以这里把「横向可滚 + 滚动条不可见 + 高度不变」写死成断言。滚动本身怎么用
 * （滚轮映射、激活标签自动可见）在 `RepoTabs.test.tsx` 里验。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里的 `overflow` / `height` 是在解释历史，不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器的声明块（支持逗号分组：`.a, .b { … }` 两个选择器都能取到）。 */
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

describe('标签条 · A-06 横向溢出无可见滚动条', () => {
  it('滚动区横向可滚、纵向不滚', () => {
    const body = block('.rt-scroll');
    expect(body).toContain('overflow-x: auto');
    expect(body).toContain('overflow-y: hidden');
  });

  it('两条滚动区都不画原生滚动条（Firefox / Chromium 两套写法都要）', () => {
    expect(block('.rt-scroll')).toContain('scrollbar-width: none');
    expect(block('.rt-fixed')).toContain('scrollbar-width: none');
    expect(block('.rt-fixed::-webkit-scrollbar')).toContain('height: 0');
    expect(block('.rt-scroll::-webkit-scrollbar')).toContain('height: 0');
  });

  it('没有自绘的可见滚动条（`.rt-sb` 已删除，别再加回来）', () => {
    expect(code).not.toContain('.rt-sb');
  });
});

describe('标签条 · 标题栏高度锁 30px', () => {
  it('标签条 30px / 标签 26px', () => {
    expect(block('.titlebar .repotabs')).toContain('height: 30px');
    expect(block('.rt')).toContain('height: 26px');
  });
});
