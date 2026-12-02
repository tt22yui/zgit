/**
 * `mod` 行词级高亮的 CSS 契约（v0.3.17 · 计划第 16 条）。
 *
 * jsdom 不跑 CSS，量不出「高亮到底看不看得出来」，只能把**一改就坏**的几条钉死：
 *
 * 1. `--del-strong` / `--add-strong` 必须在**三套主题**里都存在 —— 漏一个主题，
 *    那一套下 `.dw` 就没有底色（`var()` 未定义 → `background` 落到初值 transparent），
 *    看起来就是「这个词级高亮没做」；
 * 2. 深色给 28% 的 rgba（34% 会把 11px 代码字的对比度压到 2.83:1，见 `styles.css` 注释）；
 * 3. 不许用 `color-mix()` —— 旧 WebView2 不认，而且它写在自定义属性里时
 *    「前面一行 rgba 兜底」不生效（v0.3.17 第 3 条踩过，令牌直接变透明）；
 * 4. `.dw` **只染 background**：不许改 `color`（字色属于整行规则，再改会掉对比度）、
 *    不许有 `padding` / `margin`（双栏靠同字号对齐，撑开就错位）、必须是 `display: inline`
 *    （块级化会让高亮段独占一行）；
 * 5. 左右两栏各取各的令牌：左栏 `--del-strong`、右栏 `--add-strong`。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('./styles.css', import.meta.url)), 'utf8').replace(
  /\r\n/g,
  '\n',
);
/** 剥注释：注释里会写反例（「不许改字色」之类），那不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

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

/** 某个规则里有没有某条声明。 */
function has(selector: string, property: string, value: RegExp | string): boolean {
  const body = decls(selector);
  const pattern =
    typeof value === 'string'
      ? new RegExp(`(?:^|[;{\\s])${property}\\s*:\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*;`)
      : new RegExp(`(?:^|[;{\\s])${property}\\s*:\\s*${value.source}\\s*;`);
  return pattern.test(body);
}

/** 某套主题的令牌表（同 `theme.tokens.test.ts` 的口径：按主题名取块、后写覆盖先写）。 */
function themeToken(theme: 'dark' | 'light' | 'warm', token: string): string | null {
  const body = decls(`[data-theme="${theme}"]`);
  const match = new RegExp(`(?:^|[;{\\s])${token}\\s*:\\s*([^;]+);`).exec(body);
  return match === null ? null : (match[1] as string).trim();
}

describe('词级高亮 · 令牌三套主题齐全', () => {
  it('dark / light / warm 都给了 `--del-strong` 与 `--add-strong`', () => {
    for (const theme of ['dark', 'light', 'warm'] as const) {
      expect(themeToken(theme, '--del-strong'), `${theme} 缺 --del-strong`).not.toBeNull();
      expect(themeToken(theme, '--add-strong'), `${theme} 缺 --add-strong`).not.toBeNull();
    }
  });

  it('深色取 28%（34% 会把 11px 代码字的对比度压到 2.83:1）', () => {
    expect(themeToken('dark', '--del-strong')).toMatch(/^rgba\(240, 123, 123, 0\.28\)$/);
    expect(themeToken('dark', '--add-strong')).toMatch(/^rgba\(78, 201, 160, 0\.28\)$/);
  });

  it('石墨 / 暖沙用 C11 定下的不透明值', () => {
    expect(themeToken('light', '--del-strong')).toBe('#f0c2c6');
    expect(themeToken('light', '--add-strong')).toBe('#b7dfc7');
    expect(themeToken('warm', '--del-strong')).toBe('#f2cfcd');
    expect(themeToken('warm', '--add-strong')).toBe('#c2ddc9');
  });

  it('这两个令牌不许用 `color-mix()`（旧 WebView2 不认；自定义属性上的兜底也不生效）', () => {
    expect(code).not.toMatch(/--(?:del|add)-strong:\s*color-mix\(/);
    expect(themeToken('dark', '--del-strong')).not.toContain('color-mix');
    expect(themeToken('dark', '--add-strong')).not.toContain('color-mix');
  });
});

describe('词级高亮 · `.dw` 只染背景', () => {
  it('`display: inline`（块级化会让高亮段独占一行，折行位置全变）', () => {
    expect(has('.dw', 'display', 'inline')).toBe(true);
  });

  it('不改字色：`.dw` 里没有 `color:`', () => {
    expect(decls('.dw')).not.toMatch(/(?:^|[;{\s])color\s*:/);
  });

  it('不加 padding / margin（双栏靠同字号对齐，撑开就错位）', () => {
    expect(decls('.dw')).not.toMatch(/(?:^|[;{\s])(?:padding|margin)/);
  });

  it('左栏用 `--del-strong`、右栏用 `--add-strong`', () => {
    expect(has('.sbs-row.is-mod > .code:nth-child(2) .dw', 'background', /var\(--del-strong\)/)).toBe(
      true,
    );
    expect(has('.sbs-row.is-mod > .code:nth-child(4) .dw', 'background', /var\(--add-strong\)/)).toBe(
      true,
    );
  });
});
