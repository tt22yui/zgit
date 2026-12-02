/**
 * E 区提交框的 **CSS 契约测试**（v0.2.1：提交框从 D 区底部搬到 E 区顶部）。
 *
 * jsdom 不跑 CSS，「400px 下不溢出」这件事量不出来；这一轮真正会回归的是**布局机制**，
 * 而机制全是声明式写死的：
 *
 * 1. **高度链路**：`.detail` 是 flex 列，提交框必须 `flex: none`（否则预览的
 *    `flex: 1 1 auto` 会把它压扁）；预览必须是 `flex: 1 1 auto` + `min-height: 0`
 *    （否则长文件把它顶开、面板出现第二条滚动条）。
 * 2. **两行不溢出**：`.commit-actions` 必须 `flex-wrap: wrap`，四件东西靠
 *    `order` 排成「开关 + Ctrl↵ + 提交」/「hint 整行」。少了 `flex-wrap`，
 *    375px 的可用宽度会把 hint 挤成 0 宽或把按钮顶出去。
 * 3. **hint 只截断不换行**：`flex: 1 1 100%` + `min-width: 0` + `nowrap` + `ellipsis`，
 *    四件缺一：缺 `min-width: 0` → 不收缩（撑破面板）；缺 `nowrap` → 换行（行高跳动）；
 *    缺 `ellipsis` → 文案被硬切。
 * 4. **只影响 E 区**：`.commit-box` 本体一个字不动 —— 覆盖全部挂在 `.detail` 作用域下，
 *    且全表没有任何一条**非 `.detail`** 的规则碰 `order`（`order` 是这次新引入的机制）。
 *
 * 解析方式照抄 `Toolbar.dropdownTight.css.test.ts`（剥注释 → 顺序扫规则 → 记录 at-rule），
 * 取「顶层规则」的写法保证不会误读 `@media (max-height: 700px)` 里那套窄屏值。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('../../styles.css', import.meta.url));
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里写的 `54px` / `order` 是在解释设计，不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

interface Rule {
  selector: string;
  body: string;
  /** 字符位置：同权重靠先后决胜 */
  at: number;
  media: string | null;
}

/** 顺序扫一遍样式表，收集规则并记住每条所在的 at-rule。 */
function parseRules(source: string): Rule[] {
  const rules: Rule[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') {
      const prelude = source.slice(start, index).trim();
      if (prelude.startsWith('@')) {
        stack.push(prelude);
        start = index + 1;
        continue;
      }
      let depth = 0;
      let close = index;
      for (; close < source.length; close += 1) {
        if (source[close] === '{') {
          depth += 1;
        } else if (source[close] === '}') {
          depth -= 1;
          if (depth === 0) {
            break;
          }
        }
      }
      rules.push({
        selector: prelude,
        body: source.slice(index + 1, close),
        at: index,
        media: stack.find((item) => item.startsWith('@media')) ?? null,
      });
      index = close;
      start = close + 1;
    } else if (char === '}') {
      stack.pop();
      start = index + 1;
    }
  }
  return rules;
}

/** 规则全集（选择器组按逗号拆开，便于精确匹配）。 */
const rules = parseRules(code).flatMap((rule) =>
  rule.selector.split(',').map((part) => ({ ...rule, selector: part.trim() })),
);

/** 某个声明体里 `prop` 的**第一处**值（避免 `width` 误命中 `min-width`）。 */
function declaredValue(body: string, prop: string): string | null {
  const match = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`).exec(body);
  return match === null ? null : (match[1] as string).trim();
}

/** 取某条**顶层**规则（`@media` 里的同名覆盖不算，避免拿到窄屏那套值）。 */
function ruleBody(selector: string): string {
  const rule = rules.find((item) => item.selector === selector && item.media === null);
  expect(rule, `找不到规则：${selector}`).not.toBeUndefined();
  return (rule as Rule).body;
}

/** 断言某条规则里 `prop` 的值。 */
function expectDecl(selector: string, prop: string, value: string): void {
  expect(declaredValue(ruleBody(selector), prop), `${selector} 的 ${prop}`).toBe(value);
}

/* ------------------------ A. 高度链路：提交框不参与伸缩 ------------------------ */

describe('A. 高度链路：`.detail` flex 列里提交框锁死、预览吃掉剩余', () => {
  it('.detail .commit-box 是 flex: none（不被预览的 flex: 1 1 auto 压扁）', () => {
    expectDecl('.detail .commit-box', 'flex', 'none');
  });

  it('预览容器仍是 flex: 1 1 auto + min-height: 0，并自己裁掉溢出（不出双滚动条）', () => {
    const body = ruleBody('.d-preview');
    expect(declaredValue(body, 'flex')).toBe('1 1 auto');
    expect(declaredValue(body, 'min-height')).toBe('0');
    // 滚动条只出现在预览内部（`.pv-text`），容器自己不滚
    expect(declaredValue(body, 'overflow')).toBe('hidden');
  });

  it('多选摘要行在 E 区同样 flex: none，并留出上边距（不贴着提交框的下边框）', () => {
    expectDecl('.detail .d-sel-file', 'flex', 'none');
    // 单选时预览的 8px 上边距来自 `.d-preview`；多选时这一行得自己补，否则两种状态
    // 一个贴边、一个留白，切换时会跳。
    expectDecl('.detail .d-sel-file', 'margin-top', '8px');
  });
});

/* ------------------------ B. 两行布局：wrap + order ------------------------ */

describe('B. `.commit-actions` 换成两行：wrap 是前提，order 决定行内位置', () => {
  it('允许换行（不 wrap 就会把 hint 挤成 0 宽或把按钮顶出 375px）', () => {
    expectDecl('.detail .commit-actions', 'flex-wrap', 'wrap');
  });

  /**
   * 行序：`switch(1) → kbd-hint(2) → btn(3)` 在同一行，`hint(4)` 独占第二行。
   * 断言**四个值各不相同且递增**，而不是逐个写死 —— 后者在有人把整组 order 平移
   * （比如改用 10/20/30/40）时会误报，前者只在真的变了行序时红。
   */
  it('四个子项用递增的 order 排成「开关 + Ctrl↵ + 提交」/「hint 整行」', () => {
    const orderOf = (selector: string): number => {
      const value = declaredValue(ruleBody(selector), 'order');
      expect(value, `${selector} 的 order`).not.toBeNull();
      return Number(value);
    };
    const switchOrder = orderOf('.detail .commit-actions .switch');
    const kbdOrder = orderOf('.detail .commit-actions .kbd-hint');
    const btnOrder = orderOf('.detail .commit-actions .btn');
    const hintOrder = orderOf('.detail .commit-actions .hint');

    expect(switchOrder).toBeLessThan(kbdOrder);
    expect(kbdOrder).toBeLessThan(btnOrder);
    expect(btnOrder).toBeLessThan(hintOrder);
    // 四个 order 必须互不相同，否则同 order 的两项会按源码顺序（switch / hint / kbd / btn）
    // 排 —— DOM 里 hint 在 kbd 之前，直接就会把 hint 排进第一行
    expect(new Set([switchOrder, kbdOrder, btnOrder, hintOrder]).size).toBe(4);
  });

  it('第一行靠 kbd-hint 的 margin-left: auto 右推（.btn 必须让出 auto）', () => {
    expectDecl('.detail .commit-actions .kbd-hint', 'margin-left', 'auto');
    expectDecl('.detail .commit-actions .btn', 'margin-left', '0');
  });
});

/* ------------------------ C. hint 只截断，不换行也不撑破 ------------------------ */

describe('C. hint 独占第二行：单行省略，绝不换行', () => {
  const hint = (): string => ruleBody('.detail .commit-actions .hint');

  it('flex-basis 100%：整行独占 → 一定落在第二行', () => {
    expect(declaredValue(hint(), 'flex')).toBe('1 1 100%');
  });

  it('min-width: 0 才允许收缩（缺了它长文案会把 375px 撑破）', () => {
    expect(declaredValue(hint(), 'min-width')).toBe('0');
  });

  it('nowrap + hidden + ellipsis 三件齐：单行截断，行高不随文案跳动', () => {
    expect(declaredValue(hint(), 'white-space')).toBe('nowrap');
    expect(declaredValue(hint(), 'overflow')).toBe('hidden');
    expect(declaredValue(hint(), 'text-overflow')).toBe('ellipsis');
  });
});

/* ------------------------ D. 作用域：只影响 E 区 ------------------------ */

describe('D. 覆盖只挂在 `.detail` 下，`.commit-box` 本体一个字不动', () => {
  /**
   * `.commit-box` 本体仍是「D 区底部那条横条」的写法（`flex: 0 0 auto` + 上边框）。
   * 保留它 = 组件本体可复用；E 区的差异全部由 `.detail .commit-box` 覆盖。
   */
  it('基础 .commit-box 仍是 flex: 0 0 auto + border-top（组件的默认形态没被改）', () => {
    const body = ruleBody('.commit-box');
    expect(declaredValue(body, 'flex')).toBe('0 0 auto');
    expect(declaredValue(body, 'border-top')).toBe('1px solid var(--border)');
    expect(declaredValue(body, 'padding')).toBe('10px 12px 12px');
  });

  it('E 区把上边框换成下边框（开头块 vs 收尾块的语义差别）', () => {
    const body = ruleBody('.detail .commit-box');
    expect(declaredValue(body, 'border-top')).toBe('0');
    expect(declaredValue(body, 'border-bottom')).toBe('1px solid var(--border)');
    expect(declaredValue(body, 'padding')).toBe('10px 12px 12px');
  });

  it('E 区 textarea 高度 76px（约 3 行，写多行信息不用频繁滚动）', () => {
    expectDecl('.detail .commit-box textarea', 'height', '76px');
  });

  /**
   * `order` 是这次**新引入**的排版机制。任何一条不带 `.detail` 前缀的规则碰它，
   * 都可能把别处（右键菜单 / 下拉 / 状态栏）的 flex 顺序搅乱 —— 这里把整表扫一遍。
   */
  it('全表没有任何非 `.detail` 规则声明 order（新机制不外溢）', () => {
    const offenders = rules
      .filter((rule) => rule.media === null && !rule.selector.startsWith('.detail '))
      .filter((rule) => declaredValue(rule.body, 'order') !== null)
      .map((rule) => rule.selector);
    expect(offenders).toEqual([]);
  });
});
