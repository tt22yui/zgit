/**
 * 标签弹窗勾选行的 **CSS 契约测试**（v0.3.17，计划第 22 条）。
 *
 * jsdom 不跑 CSS，组件测试只能验「勾了发哪条命令」，验不出这一行**看起来对不对**。
 * 而这次改动的两条硬要求都在样式里：
 *
 * 1. **置灰但可见**：远端没有同名标签时勾选框不许隐藏 —— 隐藏会让人以为应用没有
 *    「删远端」这个能力，所以这里钉住「没有 display:none / visibility:hidden / 整体降透明」；
 * 2. **勾上要看得出来**：用 accent 系（与 `.del-opt.is-on` 同一套配色），不是「和没勾一样」；
 * 3. 新段只用令牌（三套主题同一条规则），不许写字面色值；
 * 4. 不许用 `:has()`（旧 WebView2 不认，整条声明会被丢弃，见 ai/02-lessons.md）。
 *
 * v0.3.17 修断言边界：**按选择器挑规则，不再按位置切片**（原因见 `sectionRules`）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
/** `core.autocrlf` 检出时是 CRLF，统一换行符再匹配。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里会写反例（比如「不许整体降透明度」），那不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 一条「选择器 + 声明体」。 */
interface CssRule {
  selector: string;
  body: string;
}

/**
 * 把 CSS 切成「选择器 + 声明体」。
 *
 * 只认**不含嵌套**的规则：`@media` / `@keyframes` 里的花括号会让外层匹配不上，
 * 只会切出 `0% { … }` / `100% { … }` 这种内层块（选择器不带 `.tag-opt`，自然被滤掉）。
 * 这一段（`.tag-opt` 系）全是顶层规则，用不到嵌套，所以够用。
 */
function ruleBlocks(source: string): CssRule[] {
  const rules: CssRule[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let match = re.exec(source); match !== null; match = re.exec(source)) {
    const selector = (match[1] ?? '').trim();
    // 剩余的 `}` 会跟着下一个选择器一起被切出来（形如 `} .x`），归一化掉
    const normalized = selector.replace(/^\}+/, '').trim();
    if (normalized === '' || normalized.includes('{') || normalized.startsWith('@')) {
      continue;
    }
    rules.push({ selector: normalized, body: match[2] ?? '' });
  }
  return rules;
}

/**
 * 本次新增的那一段：**所有选择器以 `.tag-opt` 开头的规则**。
 *
 * 为什么不是「从 `.tag-opt {` 切到文件尾」（v0.3.14 那版写法）：
 * `styles.css` 是多个并行任务往同一个文件末尾追加的单文件。按位置切，等于把
 * 「谁在文件后面再加任何 CSS」都算进这一段的契约里 —— v0.3.17 第 20 条在尾部补了一个
 * `@keyframes`（`box-shadow: inset … rgba(76, 141, 255, .95)`），这条断言就天然红了。
 * 那不是样式写错了，是**断言写法**把两段不相干的样式绑在了一起。
 *
 * 换成按选择器挑之后，文件后面接什么（动画、新组件、另一个弹窗）都不再影响这段；
 * 而这一段自己新增的 `.tag-opt…` 规则会自动纳入扫描范围。
 *
 * 代价与守卫：若将来改用**非** `.tag-opt` 选择器写这一行的状态（例如 `.modal-check.is-off`），
 * 这里扫不到。所以「这一段确实被扫到了」那条用例同时钉住「规则条数下限 + `is-on` /
 * `is-off` 必须在」，选择器一改名测试会先红，不会静默放过。
 */
function sectionRules(): CssRule[] {
  return ruleBlocks(code).filter((rule) => rule.selector.startsWith('.tag-opt'));
}

/** 取某个**单一选择器**规则的声明体（只在本次新增的 `.tag-opt` 系里找）；找不到返回 null。 */
function block(selector: string): string | null {
  const rule = sectionRules().find((item) => item.selector === selector);
  return rule === undefined ? null : rule.body;
}

/** 某个声明体里 `prop` 的值（`width` 不会误命中 `min-width`）。 */
function declared(body: string, prop: string): string | null {
  const match = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`).exec(body);
  return match === null ? null : (match[1] as string).trim();
}

/** 这一段拼回成文本，供「整段不许出现字面色值 / `:has()`」这类否定断言使用。 */
function sectionText(rules: readonly CssRule[] = sectionRules()): string {
  return rules.map((rule) => `${rule.selector} {${rule.body}}`).join('\n');
}

describe('标签弹窗：勾选行的三态（v0.3.17）', () => {
  it('这一段确实被扫到了：规则条数有下限，`is-on` / `is-off` 都在', () => {
    const rules = sectionRules();
    // 下限而不是精确值：允许这一段以后长出新规则，但不允许「被改名/挪走后扫到 0 条」
    expect(rules.length).toBeGreaterThanOrEqual(8);
    const selectors = rules.map((rule) => rule.selector);
    expect(selectors).toContain('.tag-opt');
    expect(selectors).toContain('.tag-opt.is-on');
    expect(selectors).toContain('.tag-opt.is-off');
    expect(selectors).toContain('.tag-opt.is-off .chk-box');
  });

  it('切片与文件尾部无关：尾部再追加 `rgba()` / `#hex` / `!important` 都不改变这一段', () => {
    /*
     * 自证用例（就是老写法被逼红的那个形状）：往文件尾追加一段带字面色值的
     * `@keyframes` + 规则，这一段必须**逐字相同**，否定断言照样成立。
     */
    const tail = [
      '',
      '/* 位置条落点脉冲（另一条任务的样式） */',
      '@keyframes landRing {',
      '  0% { box-shadow: inset 0 0 0 2px rgba(76, 141, 255, .95); }',
      '  100% { box-shadow: inset 0 0 0 2px rgba(76, 141, 255, 0); }',
      '}',
      '.hist-row.is-landing { animation: landRing 430ms ease-out 2; color: #ff0000 !important; }',
      '.probe:has(.x) { display: none; }',
      '',
    ].join('\n');
    const withTail = ruleBlocks(`${code}${tail}`).filter((rule) => rule.selector.startsWith('.tag-opt'));
    expect(withTail).toEqual(sectionRules());
    expect(sectionText(withTail)).not.toMatch(/\brgba?\(/);
    expect(sectionText(withTail)).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(sectionText(withTail)).not.toContain(':has(');
  });

  it('勾上：accent 系描边 + 淡底（与「没勾」分得开）', () => {
    const body = block('.tag-opt.is-on');
    expect(body, '找不到 .tag-opt.is-on 规则').not.toBeNull();
    expect(declared(body as string, 'border-color')).toBe('var(--accent-line)');
    expect(declared(body as string, 'background')).toBe('var(--accent-weak)');
  });

  it('置灰：不许隐藏勾选框（display:none / visibility:hidden 都不行）', () => {
    const body = block('.tag-opt.is-off');
    expect(body, '找不到 .tag-opt.is-off 规则').not.toBeNull();
    const off = sectionText();
    expect(off).not.toMatch(/display\s*:\s*none/);
    expect(off).not.toMatch(/visibility\s*:\s*hidden/);
  });

  it('置灰：整段不靠整体降透明（描边会被一起压到看不见）', () => {
    // 「整体降透明」不是单看勾选框：这一段任何一条规则都不许写 `opacity:`
    expect(sectionText()).not.toMatch(/(?:^|[;{\s])opacity\s*:/);
  });

  it('置灰：描边留在 --border-strong（看得见「这里有个开关」），不靠整体降透明', () => {
    const body = block('.tag-opt.is-off .chk-box');
    expect(body, '找不到 .tag-opt.is-off .chk-box 规则').not.toBeNull();
    expect(declared(body as string, 'border-color')).toBe('var(--border-strong)');
    // 降透明会把描边一起压到看不见 —— 组件里靠文字退到 --text-3 表达「不可勾」
    expect(declared(body as string, 'opacity')).toBeNull();
  });

  it('置灰：文字退到 --text-3（仍是正文级别可读的灰）', () => {
    const body = block('.tag-opt.is-off .tag-opt-t');
    expect(body).not.toBeNull();
    expect(declared(body as string, 'color')).toBe('var(--text-3)');
  });

  it('说明句用 --text-3 + 缩进对齐勾选框（21px = 14px 框 + 7px 间距）', () => {
    const body = block('.tag-opt-hint');
    expect(body).not.toBeNull();
    expect(declared(body as string, 'color')).toBe('var(--text-3)');
    expect(declared(body as string, 'margin')).toContain('21px');
  });

  it('新段只用令牌：没有字面色值，也没有 :has()', () => {
    const off = sectionText();
    expect(off).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(off).not.toMatch(/\brgba?\(/);
    expect(off).not.toMatch(/\bhsla?\(/);
    expect(off).not.toContain(':has(');
  });
});
