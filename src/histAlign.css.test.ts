/**
 * 历史列表「表头 / 行体同宽」的 **CSS 契约测试**（v0.2.4 列错位修复）。
 *
 * 对齐这件事 vitest 看不见（jsdom 没有布局），但「两边的宽度必须来自同一个读数」
 * 是纯文本约束，读源文件比对最可靠 —— 也正好挡住以后三类回退：
 * 1. 谁再给 `.hist-head` / `.hist-row` 单独写 `width`（于是又变成各自求解 `1fr`）；
 * 2. 有人把 `width: max-content` 加回来（docs/04 记着的那次 553px 事故）；
 * 3. `--list-w` 的名字在 TS 与 CSS 两边改岔了。
 *
 * 反向的「既有行为」也一并钉住：表头 sticky 吸顶、滚动容器可横向滚、
 * `desc=fixed` 时哈希列吃剩余宽度、≤1280 的四列布局。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { LIST_W_VAR } from './hooks/useListWidth';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
/** 统一换行符：仓库正经 git 的 `core.autocrlf` 会在检出时把 LF 换成 CRLF。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 比对前剥掉注释：注释里提到 `max-content` / `padding` 是在解释历史事故，不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * 取某个选择器**所有**出现的规则体（同名规则在文件里可能有多处，例如 `.hist-scroll`）。
 *
 * @param selector 选择器（要带上后面的大括号前的内容，如 `.hist-head {`）
 */
function allRuleBodies(selector: string): string[] {
  const bodies: string[] = [];
  let from = 0;
  for (;;) {
    const at = code.indexOf(selector, from);
    if (at === -1) {
      return bodies;
    }
    const open = code.indexOf('{', at);
    let depth = 0;
    let index = open;
    for (; index < code.length; index += 1) {
      if (code[index] === '{') {
        depth += 1;
      } else if (code[index] === '}') {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
    }
    bodies.push(code.slice(open + 1, index));
    from = index + 1;
  }
}

/** 取第一处规则体，找不到直接失败。 */
function ruleBody(selector: string): string {
  const bodies = allRuleBodies(selector);
  expect(bodies.length, `找不到规则：${selector}`).toBeGreaterThan(0);
  return bodies[0] as string;
}

/** 是否声明了某个属性（`width` 不能误命中 `min-width` / `max-width`）。 */
function declares(body: string, prop: string): boolean {
  return new RegExp(`(^|[^-\\w])${prop}\\s*:`, 'm').test(body);
}

/**
 * 取某个属性**第一处**声明的值（同名规则里只有一处会声明它，其余跳过）。
 *
 * @param bodies 若干规则体
 * @param prop 属性名
 */
function firstDecl(bodies: string[], prop: string): string | null {
  for (const body of bodies) {
    const match = new RegExp(`(?:^|\\n)\\s*${prop}\\s*:\\s*([^;]+);`).exec(body);
    if (match !== null) {
      return (match[1] as string).trim();
    }
  }
  return null;
}

/**
 * 找出所有「声明了栅格」的规则选择器（含 `@media` / `[data-desc]` 变体）。
 *
 * @returns 选择器文本数组（`@media` 包裹时会带上前缀，够用来判断作用对象）
 */
function gridSelectors(): string[] {
  const selectors: string[] = [];
  const marker = 'grid-template-columns';
  let from = 0;
  for (;;) {
    const at = code.indexOf(marker, from);
    if (at === -1) {
      return selectors;
    }
    const open = code.lastIndexOf('{', at);
    const close = code.indexOf('}', at);
    const previousEdge = Math.max(code.lastIndexOf('}', open - 1), code.lastIndexOf(';', open - 1));
    selectors.push(code.slice(previousEdge + 1, open).trim());
    from = close + 1;
  }
}

/** 一条样式规则（含它所在的 at-rule 前奏与出现位置）。 */
interface ParsedRule {
  selector: string;
  body: string;
  /** 在文件里的字符位置：特异性相同时，后出现者胜 */
  at: number;
  /** 所在 at-rule 的前奏（例如 `@media (max-width: 1280px)`）；不在任何 at-rule 里为 null */
  media: string | null;
}

/**
 * 顺序扫一遍样式表，把每条样式规则连同「它在不在 `@media` 里」一起收集出来。
 *
 * 本文件里只有 `@media` 与 `@keyframes`，字符串里也没有大括号，所以一个深度计数就够。
 */
function parseRules(source: string): ParsedRule[] {
  const rules: ParsedRule[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === '{') {
      const prelude = source.slice(start, i).trim();
      if (prelude.startsWith('@')) {
        stack.push(prelude);
        start = i + 1;
        continue;
      }
      let depth = 0;
      let close = i;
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
        body: source.slice(i + 1, close),
        at: i,
        media: stack.find((item) => item.startsWith('@media')) ?? null,
      });
      i = close;
      start = close + 1;
    } else if (char === '}') {
      stack.pop();
      start = i + 1;
    }
  }
  return rules;
}

/**
 * 粗略但够用的特异性：返回 `[id, 类/属性/伪类, 元素/伪元素]`。
 *
 * 只覆盖本仓库用到的选择器形态；`:has()` / `:not()` 的内容按内部计（本用途无所谓）。
 *
 * @param selector 选择器文本
 */
function specificityOf(selector: string): [number, number, number] {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0;
  const classes =
    (selector.match(/\.[\w-]+/g)?.length ?? 0) +
    (selector.match(/\[[^\]]+\]/g)?.length ?? 0) +
    (selector.match(/(?<!:):(?!:)[\w-]+/g)?.length ?? 0);
  const types =
    (selector.match(/(?:^|[\s>+~])[a-zA-Z][\w-]*/g)?.length ?? 0) +
    (selector.match(/::[\w-]+/g)?.length ?? 0);
  return [ids, classes, types];
}

/**
 * 把规则按逗号拆成多条：CSS 的选择器列表等于「一份声明 + 多个匹配机会」，
 * 每条各自参与特异性比较（合成一条算会把类名数量加起来，得出错误结论）。
 */
function explodeRules(rules: ParsedRule[]): ParsedRule[] {
  return rules.flatMap((rule) => rule.selector.split(',').map((part) => ({ ...rule, selector: part.trim() })));
}

/**
 * 按「`!important` → 特异性 → 先后顺序」比较两条规则，返回胜出的那条。
 *
 * 这就是浏览器判定 `display` 归属的那套规则（本用例要的正是它）。
 */
function winningRule(rules: ParsedRule[]): ParsedRule | null {
  let best: ParsedRule | null = null;
  for (const rule of rules) {
    if (best === null) {
      best = rule;
      continue;
    }
    const important = (item: ParsedRule): number => (/!\s*important/.test(item.body) ? 1 : 0);
    // `!important` 只比声明本身，这里两条同样都比 `display`，所以先比它再比特异性
    const byImportant = important(rule) - important(best);
    if (byImportant !== 0) {
      if (byImportant > 0) {
        best = rule;
      }
      continue;
    }
    const mine = specificityOf(rule.selector);
    const theirs = specificityOf(best.selector);
    let bySpecificity = 0;
    for (let index = 0; index < 3 && bySpecificity === 0; index += 1) {
      bySpecificity = (mine[index] as number) - (theirs[index] as number);
    }
    if (bySpecificity > 0 || (bySpecificity === 0 && rule.at > best.at)) {
      best = rule;
    }
  }
  return best;
}

/**
 * 选出「给历史列表某格写 `display`」的所有规则里的胜出者。
 *
 * @param scope `.hist-row`（行体）或 `.hist-head`（表头）
 * @param cell 格子的类名（`author`）
 */
function winningDisplayRule(scope: '.hist-row' | '.hist-head', cell: string): ParsedRule | null {
  const rules = explodeRules(parseRules(code)).filter(
    (rule) =>
      rule.selector.includes(scope) && new RegExp(`\\b${cell}\\b`).test(rule.selector) && declares(rule.body, 'display'),
  );
  return winningRule(rules);
}

describe('styles.css · 表头与行体同宽（单一宽度来源）', () => {
  it('CSS 与 TS 用的是同一个变量名', () => {
    expect(LIST_W_VAR).toBe('--list-w');
    expect(code).toContain(`width: var(${LIST_W_VAR}, 100%)`);
  });

  it('表头与行容器取 width: var(--list-w, 100%)（同一个读数，不是各自求解）', () => {
    const body = ruleBody('.hist-head,\n.hist-rows {');
    expect(declares(body, 'width')).toBe(true);
    expect(body).toContain(`width: var(${LIST_W_VAR}, 100%)`);
  });

  it('表头自己既不写 width 也不写 min-width（宽度只认 --list-w 那一处）', () => {
    const heads = allRuleBodies('.hist-head {');
    expect(heads.length).toBeGreaterThan(0);
    for (const body of heads) {
      expect(declares(body, 'width'), '`.hist-head` 里不要再写 width，宽度只认 --list-w').toBe(false);
      // 单边留 min-width 也会造出「表头被顶到容器宽、行体还是旧值」的那一帧
      expect(declares(body, 'min-width'), '`.hist-head` 里也不要写 min-width').toBe(false);
    }
  });

  it('行的宽度只来自父级（min-width: 100%），虚拟包装层也吃同一个变量', () => {
    const rowBody = ruleBody('.hist-row,\n.hist-rows > div {');
    expect(declares(rowBody, 'width')).toBe(false);
    expect(rowBody).toContain('min-width: 100%');
    expect(rowBody).toContain('box-sizing: border-box');

    const wrapperBody = ruleBody('.hist-rows.is-virtual > div {');
    expect(wrapperBody).toContain(`width: var(${LIST_W_VAR}, 100%)`);
  });

  it('没有 width: max-content（docs/04 记着的那次 553px 错位就是它）', () => {
    expect(code).not.toMatch(/width\s*:\s*max-content/);
  });

  it('凡是用在历史列表上的栅格声明，表头与行体必须写在同一条规则里', () => {
    // 只挑「选择器里出现历史列表」的栅格规则；一旦有人只给一边写栅格，就会落进来并被下面拦住
    const selectors = gridSelectors().filter(
      (selector) => selector.includes('.hist-head') || selector.includes('.hist-row'),
    );
    // 至少两组：宽屏 5 列 / 窄屏 4 列（v0.2.6 起角 desc=fixed 两套模板已合并成一套）
    expect(selectors.length).toBeGreaterThanOrEqual(2);
    for (const selector of selectors) {
      const where = `这条栅格只作用于一边：\n${selector}`;
      expect(selector, where).toContain('.hist-head');
      expect(selector, where).toContain('.hist-row');
    }
  });

  it('表头与行体的 padding / border-left 一致（那 2px 会把行内容整体推右）', () => {
    const heads = allRuleBodies('.hist-head {');
    const rows = allRuleBodies('.hist-row {');
    expect(firstDecl(heads, 'padding')).not.toBeNull();
    expect(firstDecl(heads, 'padding')).toBe(firstDecl(rows, 'padding'));
    expect(firstDecl(heads, 'border-left')).not.toBeNull();
    expect(firstDecl(heads, 'border-left')).toBe(firstDecl(rows, 'border-left'));
  });

  it('滚动容器不加 padding / border（--list-w 量的是它的 clientWidth）', () => {
    const bodies = allRuleBodies('.hist-scroll {');
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(declares(body, 'padding')).toBe(false);
      expect(declares(body, 'border')).toBe(false);
    }
  });
});

describe('styles.css · 顺带钉住的既有行为（改宽度不能碰坏）', () => {
  it('表头仍然 sticky 吸顶', () => {
    const head = allRuleBodies('.hist-head {').join('\n');
    expect(head).toContain('position: sticky');
    expect(head).toMatch(/top:\s*0/);
  });

  it('滚动容器仍然 overflow: auto（列拖宽后横向滚动）', () => {
    expect(allRuleBodies('.hist-scroll {').join('\n')).toContain('overflow: auto');
  });

  it('两种状态都必须铺满容器：默认由提交信息列吃剩余，拖过之后由哈希列吃', () => {
    /* 五条轨道必须加满容器，**且必须始终存在一条 `1fr`**，否则余量没人吃，
       面板右边就会空出一条（拖得越小空得越大）。两个状态各有一条：
       - 默认（`data-desc="auto"`）：提交信息列 `1fr` —— 只有它能有内容填满；
       - 拖过之后（`fixed`）：`--c-desc` 变定宽，责任移交给最后一列（哈希）。
       这两条缺任何一条，都会退化成「拖完就空一块」。 */
    const flat = code.replace(/\s+/g, ' ');
    expect(code).toContain('--c-desc: minmax(160px, 1fr);');
    expect(flat).toContain(
      'var(--graph-w) var(--c-desc) var(--c-time) var(--c-author) var(--c-hash);',
    );
    expect(flat).toContain(
      'var(--graph-w) var(--c-desc) var(--c-time) var(--c-author) minmax(var(--c-hash), 1fr);',
    );
  });

  it('≤1280 的 4 列布局还在（泳道 / 提交信息 / 时间 / 哈希）', () => {
    expect(code).toContain(
      'grid-template-columns: var(--graph-w) var(--c-desc) var(--c-time) var(--c-hash);',
    );
  });

  /* ≤1280 的四列是「隐藏作者」换来的：格子数必须跟着轨道数一起减到 4。
     漏掉任何一边，5 个格子塞进 4 条轨道 —— grid 会补一条隐式轨道，
     「哈希」整格掉到第二行第一列（泳道下面）。前几列还能对上，作者 / 哈希全错位，
     比纯宽度漂移更难看出原因。这里按浏览器的判定规则（!important → 特异性 → 先后）
     重新算一次胜出的 `display` 归属，换实现方式也能过，只要语义对。 */
  it('≤1280 时行体的「作者」格必须真的被隐藏（css 级联要算赢，不是写上去就行）', () => {
    const winner = winningDisplayRule('.hist-row', 'author');
    expect(winner, '找不到任何给行体作者格写 display 的规则').not.toBeNull();
    expect(winner?.body ?? '', `胜出的规则是「${winner?.selector ?? '?'}」，它没把作者格藏掉`).toMatch(
      /display:\s*none/,
    );
    expect(winner?.media ?? '', '隐藏必须发生在 @media (max-width: 1280px) 里').toContain('max-width: 1280px');

    /* 结构上还得够硬：只「算赢」不够，要「不管文件顺序都不会输」。
       现在是 `.hist-rows .hist-row > .author`（(0,3,0)，三级类选择器），
       压得住 v0.1.5 图层块那条 (0,2,0) 的 `display: flex`；用 `!important` 也算。
       否则下次谁再往后追加一条 `display: flex`，格子数又静默变回 5 个 ——
       而这条 bug 的症状（哈希列掉第二行）肉眼看就是「越往右偏得越多」。 */
    const hides = explodeRules(parseRules(code)).filter(
      (rule) =>
        rule.selector.includes('.hist-row') && /\bauthor\b/.test(rule.selector) && /display:\s*none/.test(rule.body),
    );
    const hardEnough = hides.some((rule) => {
      const [, classes] = specificityOf(rule.selector);
      return classes >= 3 || /!\s*important/.test(rule.body);
    });
    expect(hardEnough, '隐藏行体作者格的规则特异性不足 (0,3,0)，会被后面追加的 display: flex 压掉').toBe(true);
  });

  it('≤1280 时表头的「作者」格同样被隐藏', () => {
    const winner = winningDisplayRule('.hist-head', 'author');
    expect(winner).not.toBeNull();
    expect(winner?.body ?? '', `胜出的规则是「${winner?.selector ?? '?'}」`).toMatch(/display:\s*none/);
    expect(winner?.media ?? '').toContain('max-width: 1280px');
  });
});
