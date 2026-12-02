/**
 * E 区提交框在**矮窗口**（`@media (max-height: 700px)`）下的右推契约（v0.2.1 / P2-1）。
 *
 * 背景：
 * - 基础态的「提交按钮在最右」完全靠 `.detail .commit-actions .kbd-hint { margin-left: auto }`
 *   —— kbd-hint 是那一行里唯一的 `auto` 锚点，它右边的按钮被顶到最右；
 * - 那段 media query 里有 `.kbd-hint { display: none }`（矮窗口把 `Ctrl ↵` 整颗藏掉），
 *   锚点一消失，提交按钮就贴到「提交后立即推送」右边，和 D 区旧版不一致；
 * - 修法是**只在该 media query 里**把 `margin-left: auto` 交给按钮，基础规则一个字不动
 *   （基础态两者同时 auto 会各分一半空隙，按钮反而到不了最右）。
 *
 * 为什么单独一个文件：`DetailPanel.commitBox.css.test.ts` 只读**顶层规则**（它刻意
 * 忽略 at-rule 里的覆盖），而这一条恰好只存在于 at-rule 里 —— 放进去会被它的解析口径
 * 排除掉，等于没测。这里反过来：只认 `@media (max-height: 700px)` 那段，并顺带钉住
 * 「基础态的 kbd-hint auto 没有被顺手改掉」。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('../../styles.css', import.meta.url));
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const raw = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里写的 `margin-left: auto` 是在解释设计，不是样式。 */
const code = raw.replace(/\/\*[\s\S]*?\*\//g, '');

/** 矮窗口那段 media query 在原文件里的起点（用于只取它**之前**的顶层规则）。 */
const mediaStart = code.indexOf('@media (max-height: 700px)');

/** `@media (max-height: 700px) { ... }` 的**声明体**（花括号内全部内容）。 */
function mediaBody(query: string): string {
  const open = code.indexOf(query);
  expect(open, `找不到 ${query}`).toBeGreaterThanOrEqual(0);
  const start = code.indexOf('{', open);
  expect(start, `${query} 后面没有 {`).toBeGreaterThan(open);
  let depth = 0;
  for (let index = start; index < code.length; index += 1) {
    if (code[index] === '{') {
      depth += 1;
    } else if (code[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return code.slice(start + 1, index);
      }
    }
  }
  throw new Error(`${query} 的花括号没有闭合`);
}

/** 某个声明体里 `prop` 的第一处值（避免 `margin` 误命中 `margin-left`）。 */
function declaredValue(body: string, prop: string): string | null {
  const match = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`).exec(body);
  return match === null ? null : (match[1] as string).trim();
}

/** 从声明体里取某条**规则**（选择器 → 花括号体）。 */
function ruleIn(body: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|[;}\\s])${escaped}\\s*\\{([^}]*)\\}`).exec(body);
  expect(match, `${selector} 不在这段 media query 里`).not.toBeNull();
  return (match as RegExpExecArray)[1] as string;
}

describe('E 区提交框 · 矮窗口（max-height: 700px）下提交按钮仍然右推', () => {
  const narrow = mediaBody('@media (max-height: 700px)');

  it('media query 里确实有 `.detail .commit-actions .btn.primary { margin-left: auto }`', () => {
    const body = ruleIn(narrow, '.detail .commit-actions .btn.primary');
    expect(declaredValue(body, 'margin-left')).toBe('auto');
  });

  it('前提还在：这段 media query 里 kbd-hint 仍是 display: none（否则那条修法没有理由）', () => {
    expect(declaredValue(ruleIn(narrow, '.kbd-hint'), 'display')).toBe('none');
  });

  it('基础态没被改：`.detail .commit-actions .kbd-hint` 仍是 margin-left: auto、`.btn` 仍是 0', () => {
    // 顶层规则（没有缩进包裹的那些）—— 用「选择器在 media 之外」的位置关系判断
    const nth = code.indexOf('@media (max-height: 700px)');
    const head = code.slice(0, nth);
    const kbd = /\.detail \.commit-actions \.kbd-hint\s*\{([^}]*)\}/.exec(head);
    expect(kbd, '基础态没找到 .detail .commit-actions .kbd-hint').not.toBeNull();
    expect(declaredValue((kbd as RegExpExecArray)[1] as string, 'margin-left')).toBe('auto');

    const btn = /\.detail \.commit-actions \.btn\s*\{([^}]*)\}/.exec(head);
    expect(btn, '基础态没找到 .detail .commit-actions .btn').not.toBeNull();
    expect(declaredValue((btn as RegExpExecArray)[1] as string, 'margin-left')).toBe('0');
  });

  /*
   * 提交框搬进 `.detail` 之后，顶层那三条 `.commit-box` / `.commit-box textarea` /
   * `.commit-actions` 的收缩值（特异性 0-1-x）会被 `.detail .commit-box` 那套 0-2-x
   * 稳压 —— media query 不加特异性，写在后面也没用。所以必须有一份同样挂在
   * `.detail` 下的收缩值，否则矮窗口下 E 区提交框一点不缩，76px 输入区把预览挤没。
   */
  it('矮窗口下 E 区提交框真的会缩：输入区比基础态矮、padding 与 actions 间距同步收紧', () => {
    const baseTextarea = /\.detail \.commit-box textarea\s*\{([^}]*)\}/.exec(
      code.slice(0, mediaStart),
    );
    expect(baseTextarea, '基础态没找到 .detail .commit-box textarea').not.toBeNull();
    const base = declaredValue((baseTextarea as RegExpExecArray)[1] as string, 'height');
    expect(base).toBe('76px');

    // media 里必须有同作用域的覆盖，且严格更矮（不是复制一份一样的值）
    const tight = declaredValue(ruleIn(narrow, '.detail .commit-box textarea'), 'height');
    expect(tight).toBe('52px');
    expect(Number.parseInt(tight as string, 10)).toBeLessThan(
      Number.parseInt(base as string, 10),
    );

    expect(declaredValue(ruleIn(narrow, '.detail .commit-box'), 'padding')).toBe(
      '8px 12px 10px',
    );
    expect(declaredValue(ruleIn(narrow, '.detail .commit-actions'), 'margin-top')).toBe('7px');
  });
});
