/**
 * 「进度填充铺满整颗分段按钮」那轮的 **CSS 契约测试**（v0.2.7）。
 *
 * jsdom 不跑 CSS 变量级联，浓度 28% 到底看不看得出来、圆角收口齐不齐，
 * 这些量不出来，只能真机核对。这里钉的是**改一处就会连带翻车**的结构关系：
 *
 * 1. `.tool-split` 必须是定位祖先（否则 `.btn-prog` 的 `inset: 0` 会跑去铺满
 *    工具栏甚至整个窗口）；
 * 2. 它**不许**顺手加 `overflow: hidden` 来收圆角 —— 那会把两个子按钮的
 *    `:focus-visible` 描边裁在圆角外（键盘用户直接看不到焦点）；
 * 3. `.btn-prog` 带 `z-index: 0` 自成层叠上下文，`.tool-caret` 原本是 static，
 *    静态元素画在定位元素**之下** —— 不给它提层，箭头会被填充块盖住；
 * 4. `data-done="1"` 必须真的能隐藏前沿亮线（跑满时那道直线压在 caret 圆角上）；
 * 5. 不确定态的关键帧**不许改**：宽 30% 是占比，`translateX` 的百分比按容器宽度算，
 *    层变宽后 334% × 30% ≈ 整宽这件事自动成立。
 *
 * 解析方式照抄 `Toolbar.dropdownTight.css.test.ts`（剥注释 → 顺序扫规则 → 记录位置）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('../../styles.css', import.meta.url));
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里写 `0.16` / `334%` 是在解释历史，不是样式。 */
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

/** 全部规则，**选择器组未拆开**（判断「同一条规则里同时写了两个选择器」要用它）。 */
const rawRules = parseRules(code);

/** 规则全集（选择器组按逗号拆开，便于精确匹配）。 */
const rules = rawRules.flatMap((rule) =>
  rule.selector.split(',').map((part) => ({ ...rule, selector: part.trim() })),
);

/** 某个声明体里 `prop` 的**第一处**值（`width` 不能误命中 `min-width`）。 */
function declaredValue(body: string, prop: string): string | null {
  const match = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`).exec(body);
  return match === null ? null : (match[1] as string).trim();
}

/** 取某条**顶层**规则（`@media` 里的同名覆盖不算）。 */
function ruleBody(selector: string): string {
  const rule = rules.find((item) => item.selector === selector && item.media === null);
  expect(rule, `找不到规则：${selector}`).not.toBeUndefined();
  return (rule as Rule).body;
}

/** `{` 起始处的块内容（配平花括号）。 */
function blockAfter(source: string, openIndex: number): string {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIndex + 1, index);
      }
    }
  }
  return '';
}

/** `@keyframes <name>` 的声明体。 */
function keyframesBody(name: string): string {
  const head = `@keyframes ${name}`;
  const at = code.indexOf(head);
  expect(at, `找不到 ${head}`).toBeGreaterThanOrEqual(0);
  return blockAfter(code, code.indexOf('{', at));
}

/* ------------------- A. 定位祖先：进度层铺满的几何前提 ------------------- */

describe('A. .tool-split 是进度层的定位祖先', () => {
  it('.tool-split 声明了 position: relative（否则 inset:0 会跑出这颗按钮）', () => {
    expect(declaredValue(ruleBody('.tool-split'), 'position')).toBe('relative');
  });

  it('.tool-split 仍然不许写 border / box-shadow / background-image（v0.9 硬契约）', () => {
    const body = ruleBody('.tool-split');
    for (const prop of ['border', 'border-left', 'border-right', 'box-shadow', 'background-image']) {
      expect(declaredValue(body, prop), `.tool-split 不许写 ${prop}`).toBeNull();
    }
  });

  /*
   * 这条守的是「别为了收圆角顺手加 overflow: hidden」。
   * 主按钮和 caret 都有 `:focus-visible` 描边，描边画在盒子外侧；一旦外框裁溢出，
   * 键盘用户按 Tab 走一遍看不到焦点在哪。圆角收口交给 `.btn-prog` 自己裁填充层。
   */
  it('.tool-split 不写 overflow: hidden（会裁掉子按钮的 :focus-visible 描边）', () => {
    const offenders = rules
      .filter((rule) => rule.selector === '.tool-split' && rule.media === null)
      .filter((rule) => declaredValue(rule.body, 'overflow') !== null);
    expect(offenders.map((rule) => rule.selector)).toEqual([]);
  });

  it('.btn-prog 自己承担圆角收口：border-radius: inherit + overflow: hidden', () => {
    const body = ruleBody('.btn-prog');
    expect(declaredValue(body, 'position')).toBe('absolute');
    expect(declaredValue(body, 'inset')).toBe('0');
    expect(declaredValue(body, 'border-radius')).toBe('inherit');
    expect(declaredValue(body, 'overflow')).toBe('hidden');
  });
});

/* ------------------- B. 子控件压在填充之上（一条统一规则） ------------------- */

describe('B. 两个子控件都提到 z-index: 1（caret 原本是 static，会被盖住）', () => {
  it('存在一条同时命中主按钮与 caret 的规则，写 position: relative + z-index: 1', () => {
    /*
     * 必须是**同一组选择器**里的一条规则：散成两条时，以后只改一处就会出现
     * 「按钮压住了、箭头没有」这种半好半坏的状态，肉眼很难归因。
     *
     * 这里 check 的是**未拆开**的 selector 组（`rawRules`）：拆开之后单个 part
     * 不可能同时包含 `.btn.tool-2l` 与 `.tool-caret`，那会永远是空集（假绿）。
     */
    const grouped = rawRules.filter(
      (rule) =>
        rule.media === null &&
        declaredValue(rule.body, 'z-index') === '1' &&
        rule.selector.includes('.tool-split') &&
        rule.selector.includes('.btn.tool-2l') &&
        rule.selector.includes('.tool-caret'),
    );
    expect(grouped.length, '找不到「主按钮 + caret 同一条 z-index: 1」的规则').toBe(1);
    const only = grouped[0] as Rule;
    expect(declaredValue(only.body, 'position')).toBe('relative');
    // 拆开后的两个 part 都必须各自带 `.tool-split` 前缀（别写成裸 `.tool-caret`：
    // caret 主规则里「不写 position」是有用例守着的契约，不该去动那份文本）
    const parts = only.selector.split(',').map((part) => part.trim());
    expect(parts.length).toBe(2);
    for (const part of parts) {
      expect(part.startsWith('.tool-split')).toBe(true);
    }
  });

  it('进度层本身仍是 z-index: 0（填充不许盖住图标和文字）', () => {
    expect(declaredValue(ruleBody('.btn-prog'), 'z-index')).toBe('0');
  });
});

/* ------------------- C. 填充浓度：28% 令牌，不是 16% 的 --accent-weak ------------------- */

describe('C. .btn-prog-fill 用 --accent-prog（16% 的 --accent-weak 在按钮上看不见）', () => {
  it('确定态填充与不确定态滑条同色，都吃 --accent-prog', () => {
    expect(declaredValue(ruleBody('.btn-prog-fill'), 'background')).toBe('var(--accent-prog)');
    expect(declaredValue(ruleBody('.btn-prog-indet'), 'background')).toBe('var(--accent-prog)');
  });

  it('前沿亮线仍是 --accent（浓填充 + 亮前沿是「往右走」的同一套语言）', () => {
    expect(declaredValue(ruleBody('.btn-prog-fill::after'), 'background')).toBe('var(--accent)');
  });
});

/* ------------------------- D. 跑满时隐藏前沿亮线 ------------------------- */

describe('D. data-done="1" 隐藏前沿线（那条 2px 直线压不住 caret 的圆角）', () => {
  it('存在 `.btn-prog[data-done="1"] .btn-prog-fill::after { display: none }`', () => {
    const body = ruleBody('.btn-prog[data-done="1"] .btn-prog-fill::after');
    expect(declaredValue(body, 'display')).toBe('none');
  });

  it('这条规则排在 ::after 本体之后（同权重靠顺序，排前面会被 .85 不透明度那份盖回）', () => {
    const base = rules.find(
      (rule) => rule.selector === '.btn-prog-fill::after' && rule.media === null,
    );
    const done = rules.find(
      (rule) =>
        rule.selector === '.btn-prog[data-done="1"] .btn-prog-fill::after' && rule.media === null,
    );
    expect(base).not.toBeUndefined();
    expect(done).not.toBeUndefined();
    // 实际特异性已经更高（0,3,1 vs 0,1,1），顺序只是再加一层保险
    expect((done as Rule).at).toBeGreaterThan((base as Rule).at);
  });
});

/* --------------- E. 不确定态关键帧不动（层变宽自动适配） --------------- */

describe('E. 层变宽后不确定态关键帧一个字都不用改', () => {
  it('滑条仍宽 30%、关键帧仍是 -100% → 334%（334% × 30% ≈ 容器整宽）', () => {
    expect(declaredValue(ruleBody('.btn-prog-indet'), 'width')).toBe('30%');
    const frames = keyframesBody('btn-prog-slide');
    expect(frames).toContain('translateX(-100%)');
    expect(frames).toContain('translateX(334%)');
  });
});
