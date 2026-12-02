/**
 * 状态栏「合并中」入口（`.statusbar .sb-op`）的 **CSS 契约测试**（v0.1.0）。
 *
 * jsdom 不跑 CSS：组件测试只能验证「按钮出现了、点了会跳」，验不出它**长什么样**。
 * 而这个按钮的存在理由就是「一眼看得见、一看就知道要处理」—— 用中性灰画出来时，
 * 它就退化成状态栏里一条不起眼的文字，功能等于没有。
 *
 * 断言只锁结果：警告色、悬停有反馈、不新增颜色令牌（不写死颜色值）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
/** `core.autocrlf` 检出时是 CRLF，统一换行符再匹配。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里会写历史与理由，不是样式。 */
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

describe('状态栏「合并中」入口（v0.1.0）', () => {
  it('文字用警告色（--warn），不是默认的灰', () => {
    const body = block('.statusbar .sb-op');
    expect(body, '找不到 .statusbar .sb-op 规则').not.toBeNull();
    expect(declared(body as string, 'color')).toBe('var(--warn)');
  });

  it('悬停有底色反馈（可点 —— 它是回冲突视图的入口）', () => {
    const body = block('.statusbar .sb-op:hover');
    expect(body, '找不到 .statusbar .sb-op:hover 规则').not.toBeNull();
    expect(declared(body as string, 'background')).toBe('var(--bg-hover)');
  });

  it('不写死颜色（只能用既有令牌）', () => {
    const body = block('.statusbar .sb-op') ?? '';
    const hover = block('.statusbar .sb-op:hover') ?? '';
    // 出现 #rrggbb / rgb() / 具名颜色都算破坏令牌体系
    expect(`${body}${hover}`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(`${body}${hover}`).not.toMatch(/\brgba?\(/);
    // 也不该自己造一个 --sb-op-* 之类的新令牌
    expect(`${body}${hover}`).not.toMatch(/--sb-op-/);
  });

  it('做成按钮而不是文字：去掉默认按钮外观、带可点光标', () => {
    const body = block('.statusbar .sb-op') ?? '';
    expect(declared(body, 'border')).toBe('0');
    expect(declared(body, 'background')).toBe('none');
    expect(declared(body, 'cursor')).toBe('pointer');
    // 高度与圆角跟状态栏其它小徽标对齐
    expect(declared(body, 'height')).toBe('20px');
    expect(declared(body, 'border-radius')).toBe('4px');
  });
});
