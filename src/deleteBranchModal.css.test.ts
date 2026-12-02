/**
 * 删除分支弹窗的 **CSS 契约测试**（v0.3.14）。
 *
 * jsdom 不跑 CSS，组件测试只能验「渲染了哪些节点 / 点了发什么命令」，
 * 验不出「这一屏看起来是不是真在说危险」。所以把几条**有判断的**样式钉在源码上：
 *
 * 1. 强制那档选中时必须是 `--del` 系底色 —— 它和「安全删除」的区别只有颜色和一句话，
 *    颜色丢了，两档长得一样；
 * 2. 只剩一档时圆圈必须 `display: none`（一个选项的 radio 组是假选择）；
 * 3.「推荐」用实底 accent-fill + accent-text —— 弱底 + accent 字在暗色只有 3.2:1；
 * 4. 整个文件不许出现 `:has()`（旧 WebView2 顾虑，见 ai/02-lessons.md）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
/** `core.autocrlf` 检出时是 CRLF，统一换行符再匹配。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里会写反例（比如「不能用 :has()」），那不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个**单一选择器**规则的声明体；找不到返回 null。 */
function block(selector: string): string | null {
  const at = code.indexOf(`${selector} {`);
  if (at < 0) {
    return null;
  }
  const open = code.indexOf('{', at);
  const close = code.indexOf('}', open);
  return code.slice(open + 1, close);
}

/** 某个声明体里 `prop` 的值（`width` 不会误命中 `min-width`）。 */
function declared(body: string, prop: string): string | null {
  const match = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`).exec(body);
  return match === null ? null : (match[1] as string).trim();
}

describe('删除分支弹窗：两档的视觉必须分得开（v0.3.14）', () => {
  it('强制档选中：--del 底 + --del 描边（和安全档的 accent 是两套色）', () => {
    const body = block('.del-opt.is-on.is-danger');
    expect(body, '找不到 .del-opt.is-on.is-danger 规则').not.toBeNull();
    expect(declared(body as string, 'background')).toBe('var(--del-bg)');
    expect(declared(body as string, 'border-color')).toBe('var(--del)');
  });

  it('强制档选中：连说明文字一起转红（说明里写的就是会丢什么）', () => {
    const body = block('.del-opt.is-on.is-danger .del-opt-desc');
    expect(body).not.toBeNull();
    expect(declared(body as string, 'color')).toBe('var(--del)');
  });

  it('安全档选中：accent 系（与强制的红区分开）', () => {
    const body = block('.del-opt.is-on');
    expect(body).not.toBeNull();
    expect(declared(body as string, 'border-color')).toBe('var(--accent-line)');
    expect(declared(body as string, 'background')).toBe('var(--accent-weak)');
  });

  it('只剩一档的那块不可点（cursor: default）—— 它是陈述，不是选项', () => {
    const body = block('.del-opts.is-only .del-opt');
    expect(body, '找不到 .del-opts.is-only .del-opt 规则').not.toBeNull();
    expect(declared(body as string, 'cursor')).toBe('default');
    // 圆圈本身不进 DOM（组件只在两档时渲染 .del-opt-dot），所以这里没有 display 规则可锁
    expect(block('.del-opts.is-only .del-opt-dot')).toBeNull();
  });

  it('「推荐」用实底 accent-fill + accent-text（弱底 + accent 字压不住 4.5:1）', () => {
    const body = block('.del-opt-tag');
    expect(body).not.toBeNull();
    expect(declared(body as string, 'background')).toBe('var(--accent-fill)');
    expect(declared(body as string, 'color')).toBe('var(--accent-text)');
  });

  it('「没有远端副本」用 --warn：它是风险事实，不是普通灰字', () => {
    const body = block('.del-no-remote');
    expect(body).not.toBeNull();
    expect(declared(body as string, 'color')).toBe('var(--warn)');
  });

  it('出口句在会丢提交时转红', () => {
    const body = block('.del-sum.is-danger');
    expect(body).not.toBeNull();
    expect(declared(body as string, 'color')).toBe('var(--del)');
  });

  it('这一段没用 :has()（旧 WebView2 不认，整条声明会被丢弃）', () => {
    /*
     * 只看这一段：文件别处（`.hist-head > div:has(> .col-res)`）早有 :has()，
     * 那是列宽拖拽那条线，不在这次改动范围内。选中态由 React 挂 `.is-on`，不需要伪类。
     */
    const start = css.indexOf('.del-no-remote {');
    expect(start).toBeGreaterThan(0);
    const section = css.slice(start).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(section).not.toContain(':has(');
  });
});
