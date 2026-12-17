/**
 * 搜索框「清空」按钮的 **CSS 契约测试**（v1.4）。
 *
 * jsdom 不跑 CSS，这颗按钮真正会回归的两件事都在样式里：
 * 1. **它必须是小、定宽、不吃增长**：`width/height` 写死 + `flex: none`。少了
 *    `flex: none`，`:focus-within` 或长文案会让它在 `.search`（flex 行）里被压扁 /
 *    放大，输入区的宽度就跟着抖；
 * 2. **放大镜那条 `.search svg { 14px }` 不能顺带把它撑大**：16px 的圆里塞 14px 的叉
 *    会顶到边，所以 `.search .search-clear svg` 要比 14px 小；
 * 3. 输入区仍是 `flex: 1 1 auto`（按钮出现时被挤的是「空串时本来就没内容」的那截），
 *    `.search` / `.search-grow` 的宽度链一个字没动 —— 后者的完整契约在
 *    `src/searchGrow.css.test.ts`，这里只确认这次改动没碰它。
 *
 * 只取「顶层规则的第一处声明」，不做完整 CSS 解析：这几个选择器全在文件里唯一。
 * 与 `searchGrow.css.test.ts` 同一族（同一个搜索框的两条契约，各占一个文件）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里写的 `16px` / `flex: none` 是在解释设计，不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某条规则第一个 `{ … }` 的声明体（选择器按字面匹配，含 `.` / `:` 都不转义）。 */
function block(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|[}\\s])${escaped}\\s*\\{([^}]*)\\}`).exec(code);
  expect(match, `找不到规则：${selector}`).not.toBeNull();
  return (match as RegExpExecArray)[1] as string;
}

/** 声明体里 `prop` 的第一处值。 */
function valueOf(body: string, prop: string): string | null {
  const match = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`).exec(`${body};`);
  return match === null ? null : (match[1] as string).trim();
}

describe('搜索框清空按钮 · CSS 契约', () => {
  it('定宽 16×16 且 `flex: none`（不吃增长、不被压扁）', () => {
    const body = block('.search-clear');
    expect(valueOf(body, 'width')).toBe('16px');
    expect(valueOf(body, 'height')).toBe('16px');
    expect(valueOf(body, 'flex')).toBe('none');
  });

  it('圆形描边留白：无边框 + 圆角 + 底色透明（不套第二层输入框）', () => {
    const body = block('.search-clear');
    expect(valueOf(body, 'border')).toBe('0');
    expect(valueOf(body, 'border-radius')).toBe('50%');
    expect(valueOf(body, 'background')).toBe('transparent');
  });

  it('前景继承设计语言（默认 --text-3，悬停提亮到 --text + --bg-hover）', () => {
    expect(valueOf(block('.search-clear'), 'color')).toBe('var(--text-3)');
    const hover = block('.search-clear:hover');
    expect(valueOf(hover, 'color')).toBe('var(--text)');
    expect(valueOf(hover, 'background')).toBe('var(--bg-hover)');
  });

  it('叉号比放大镜小（`.search svg` 的 14px 被这条压下去）', () => {
    expect(valueOf(block('.search svg'), 'width')).toBe('14px');
    const icon = block('.search .search-clear svg');
    expect(valueOf(icon, 'width')).toBe('10px');
    expect(valueOf(icon, 'height')).toBe('10px');
  });

  it('输入区仍是 `flex: 1 1 auto`（按钮出现只挤掉空串时那截宽度）', () => {
    const body = block('.search input');
    expect(valueOf(body, 'flex')).toBe('1 1 auto');
    expect(valueOf(body, 'min-width')).toBe('0');
  });

  it('`.search` / `.search-grow` 的宽度链没被这次改动碰', () => {
    expect(valueOf(block('.search'), 'width')).toBe('var(--search-w, 210px)');
    expect(valueOf(block('.search.is-grow'), 'width')).toBe('var(--search-w-grow, 223px)');
    // 预留槽仍然是「占住最大宽」那一层：清空按钮挂在里面，不改变槽的宽度口径
    expect(valueOf(block('.search-grow'), 'width')).toBe('var(--search-w-grow)');
    expect(valueOf(block('.search-grow'), 'flex')).toBe('none');
  });
});
