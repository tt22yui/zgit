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

describe('标签条 · 焦点环不许跑出盒子（2026-12-03）', () => {
  /*
   * 30px 的条里只有 26px 的标签：全局那条 `2px 环 + 1px offset` 需要上下各 3px，
   * 直接被 `.rt-scroll` 的 `overflow-y: hidden` 裁成左右两根竖条 —— 左边那根还压在
   * 组内邻标签上，看上去是「多余边框」。所以标签自己的环必须内收。
   */
  it('标签的焦点环内收 2px（画在边框盒里侧）', () => {
    const body = block('.repotabs .rt:focus-visible');
    expect(body).toContain('outline-offset: -2px');
    expect(body).not.toContain('outline-offset: 1px');
  });

  it('选择器提一级：与全局 `[tabindex]:focus-visible` 同分，不写 `.repotabs` 会被后出现的规则盖掉', () => {
    expect(block('.repotabs .rt:focus-visible')).not.toBe('');
  });

  it('分组选中标签聚焦时让掉 1px 组色内描边，避免双层蓝边', () => {
    expect(block('.rt-grp .rt.is-on:focus-visible')).toContain('box-shadow: none');
  });

  it('键盘可达性没被牺牲：全局焦点环规则仍在', () => {
    expect(block('[tabindex]:focus-visible')).toContain('outline: 2px solid var(--ring)');
  });
});

describe('标签条 · 溢出渐隐（v1.2.10 · 方案 C 动态双侧）', () => {
  it('渐隐做在 .rt-scroll 自己的 mask 上（不是盖一层同色块）', () => {
    const body = block('.rt-scroll');
    // 两套写法都要：WebView2 认 -webkit-mask-image，标准属性兜底
    expect(body).toContain('-webkit-mask-image: linear-gradient(');
    expect(body).toContain('mask-image: linear-gradient(');
    // 默认两侧都是 0：没溢出 / 滚到尽头时边缘保持锐利
    expect(body).toContain('--fl: 0px');
    expect(body).toContain('--fr: 0px');
    expect(body).toContain('var(--fl)');
    expect(body).toContain('calc(100% - var(--fr))');
  });

  it('can-left / can-right 分别给出左侧 / 右侧渐隐宽度（两个方向独立）', () => {
    const left = block('.rt-scroll.can-left');
    const right = block('.rt-scroll.can-right');
    expect(left).toMatch(/--fl:\s*(?!0px)\d+px/);
    expect(right).toMatch(/--fr:\s*(?!0px)\d+px/);
  });
});
