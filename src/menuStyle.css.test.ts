/**
 * 工具栏两个下拉「重做视觉」那轮的 **CSS 契约测试**（v0.2.0，QA 复核）。
 *
 * jsdom 不跑 CSS，布局对不对验不了；但这一轮真正危险的地方不是「好不好看」，
 * 而是 `.menu` / `.menu-item` 这两条**全站共用**的规则被顺手改了值 ——
 * 右键菜单、分支切换、分支筛选、下拉选择全都挂在它们身上。这类事故的症状
 * （文字参差、行高参差、面板宽度漂移）在单测里永远抓不到，只有把
 * 「谁的覆盖值必须赢」写死成断言才能挡住。
 *
 * 本文件做三件事：
 * 1. 全局 `.menu` / `.menu-item` / `.menu-item svg` / `.menu-item .mi-ico` 的定稿值；
 * 2. 用**级联语义**（`!important` → 特异性 → 先后）算出每个菜单作用域实际吃到的
 *    `padding` / `min-width`，逐个确认「自己的覆盖值仍然赢」；
 * 3. `.tool-split` / `.tool-caret` 的展开态链路（`data-open` / `aria-expanded`）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里写着 `260px` / `6px` 是在解释历史，不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 一条样式规则（含它所在的 `@media` 前奏与出现位置）。 */
interface Rule {
  selector: string;
  body: string;
  /** 字符位置：特异性相同时后出现者胜 */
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

/** 规则（含 `@media` 里的）全集。 */
const rules = parseRules(code).flatMap((rule) =>
  rule.selector.split(',').map((part) => ({ ...rule, selector: part.trim() })),
);

/** 粗略特异性：`[id, 类/属性/伪类, 元素]`。本仓库的选择器形态都在覆盖范围内。 */
function specificity(selector: string): [number, number, number] {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0;
  const classes =
    (selector.match(/\.[\w-]+/g)?.length ?? 0) +
    (selector.match(/\[[^\]]+\]/g)?.length ?? 0) +
    (selector.match(/(?<!:):(?!:)[\w-]+/g)?.length ?? 0);
  const types = selector.match(/(?:^|[\s>+~])[a-zA-Z][\w-]*/g)?.length ?? 0;
  return [ids, classes, types];
}

/** 某个声明体里 `prop` 的**第一处**值（`width` 不能误命中 `min-width`）。 */
function declaredValue(body: string, prop: string): string | null {
  const match = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`).exec(body);
  return match === null ? null : (match[1] as string).trim();
}

/**
 * 只由类名组成的复合选择器是否匹配这个元素（`['.menu', '.menu-ctx']` + `'menu-ctx'`）。
 *
 * 子代 / 兄弟选择器一律不匹配 —— 本文件只关心「直接命中菜单根节点」的那些规则。
 */
function classCompoundMatches(part: string, classes: readonly string[]): boolean {
  if (!/^(?:\.[\w-]+)+$/.test(part)) {
    return false;
  }
  return part
    .split('.')
    .filter((item) => item !== '')
    .every((item) => classes.includes(item));
}

/**
 * 在给定的候选规则里按级联选出胜者：`!important` → 特异性 → 先后。
 *
 * 这就是浏览器判定归属的那套规则；候选怎么挑由调用方决定（见下面三个入口）。
 */
function bestOf(candidates: readonly Rule[]): Rule | null {
  let best: Rule | null = null;
  for (const rule of candidates) {
    if (best === null) {
      best = rule;
      continue;
    }
    const important = (item: Rule): number => (/!\s*important/.test(item.body) ? 1 : 0);
    const byImportant = important(rule) - important(best);
    if (byImportant !== 0) {
      if (byImportant > 0) {
        best = rule;
      }
      continue;
    }
    const mine = specificity(rule.selector);
    const theirs = specificity(best.selector);
    let delta = 0;
    for (let index = 0; index < 3 && delta === 0; index += 1) {
      delta = (mine[index] as number) - (theirs[index] as number);
    }
    if (delta > 0 || (delta === 0 && rule.at > best.at)) {
      best = rule;
    }
  }
  return best;
}

/**
 * 算出「作用在某元素上的某属性」最终生效的规则（`!important` → 特异性 → 先后）。
 *
 * @param classes 元素自身的类名列表（顺序无关）
 */
function winner(classes: readonly string[], prop: string, mediaAllowed = false): Rule | null {
  const candidates = rules.filter(
    (rule) =>
      (mediaAllowed || rule.media === null) &&
      classCompoundMatches(rule.selector, classes) &&
      declaredValue(rule.body, prop) !== null,
  );
  return bestOf(candidates);
}

/** 选择器最末一段（`'.menu-ctx .has-sub > .mi-ico'` → `'.mi-ico'`）。 */
function lastCompound(selector: string): string {
  const parts = selector.split(/\s+/);
  return (parts[parts.length - 1] ?? '').trim();
}

/**
 * 选择器是否落在**别的**菜单作用域里（`menu-ctx` / `menu-branch` / …）。
 *
 * 不能写成 `/\.menu-(?!tool)[\w-]+/`：那样 `.menu-` **item** 也会命中（`item` ≠ `tool`），
 * 把 `.menu-item .mi-ico` 这类全局规则一并排掉。这里显式枚举作用域类名。
 */
const OTHER_SCOPE = /\.menu-(?:ctx|branch|switch|select|tabctx)\b/;

/**
 * 挑出「可能作用在**危险项图标槽**上」的 `color` 声明候选。
 *
 * 判定放宽到「选择器最末一段是 `.mi-ico`」即可：具体写成 `inherit` 还是 `var(--warn)`、
 * 要不要再加 `.menu-item` 前缀，都算实现方式，用例不该替它选。
 */
function iconSlotColorCandidates(prop: string): Rule[] {
  return rules.filter(
    (rule) =>
      rule.media === null &&
      lastCompound(rule.selector) === '.mi-ico' &&
      !OTHER_SCOPE.test(rule.selector) &&
      // 本用例是「危险项」，所以带 `data-*` 的声明必须正好是 `="1"`
      !/\[data-[\w-]+="0"\]/.test(rule.selector) &&
      declaredValue(rule.body, prop) !== null,
  );
}

/** 「危险项里那个 svg」的 `color` 候选（判定口径同上，最末一段换成 `svg`）。 */
function iconSvgColorCandidates(prop: string): Rule[] {
  return rules.filter(
    (rule) =>
      rule.media === null &&
      lastCompound(rule.selector) === 'svg' &&
      !OTHER_SCOPE.test(rule.selector) &&
      !/\[data-[\w-]+="0"\]/.test(rule.selector) &&
      declaredValue(rule.body, prop) !== null,
  );
}

/** 某元素上 `prop` 的最终值（找不到规则直接失败，避免「断言了空气」）。 */
function effective(classes: readonly string[], prop: string): string {
  const rule = winner(classes, prop);
  expect(rule, `${classes.map((name) => `.${name}`).join('')} 没有任何 ${prop} 声明`).not.toBeNull();
  return declaredValue((rule as Rule).body, prop) as string;
}

/** 取某条规则体（多态命中时取第一处；不存在直接失败）。 */
function ruleBody(selectorPart: string): string {
  const rule = rules.find((item) => item.selector === selectorPart);
  expect(rule, `找不到规则：${selectorPart}`).not.toBeUndefined();
  return (rule as Rule).body;
}

/* ------------------------------ 全局定稿值 ------------------------------ */

describe('全局 .menu / .menu-item 的定稿值', () => {
  it('.menu：min-width 264px、padding 8px', () => {
    const body = ruleBody('.menu');
    expect(declaredValue(body, 'min-width')).toBe('264px');
    expect(declaredValue(body, 'padding')).toBe('8px');
  });

  it('.menu-item：padding 8px 10px、gap 9px（图标槽靠这个 gap 推开文字）', () => {
    const body = ruleBody('.menu-item');
    expect(declaredValue(body, 'padding')).toBe('8px 10px');
    expect(declaredValue(body, 'gap')).toBe('9px');
  });

  it('.menu-item svg 仍是 15px、flex: none（图标不被拉伸）', () => {
    const body = ruleBody('.menu-item svg');
    expect(declaredValue(body, 'width')).toBe('15px');
    expect(declaredValue(body, 'height')).toBe('15px');
    expect(declaredValue(body, 'flex')).toBe('none');
  });

  it('.menu-item .mi-ico：16px 定宽定高 + flex: none（同一层文字左缘才是一条线）', () => {
    const body = ruleBody('.menu-item .mi-ico');
    expect(declaredValue(body, 'width')).toBe('16px');
    expect(declaredValue(body, 'height')).toBe('16px');
    expect(declaredValue(body, 'flex')).toBe('none');
  });

  it('.menu-tool 作用域块排在 .menu-ctx 之后（同权重，靠顺序决胜）', () => {
    const ctxAt = rules.find((item) => item.selector === '.menu-ctx .menu-item')?.at ?? -1;
    const toolAt = rules.find((item) => item.selector === '.menu-tool .menu-item')?.at ?? -1;
    expect(ctxAt).toBeGreaterThan(-1);
    expect(toolAt).toBeGreaterThan(ctxAt ?? -1);
  });
});

/* --------------------------- 菜单项的实际内边距 --------------------------- */

describe('每个菜单作用域实际吃到的 .menu-item 内边距', () => {
  /**
   * 一级菜单项的选择器组（元素类名 + 祖先菜单类名）。
   *
   * 每一项 = `[祖先/自身链..., 菜单项]`：链上任意位置命中即算（本文件只处理
   * 「祖先类名 + `.menu-item`」这两段，够用且不会误判）。
   */
  const scopes: { name: string; selector: string; expect: string }[] = [
    { name: '工具栏 caret 菜单（menu-tool）', selector: '.menu-tool .menu-item', expect: '8px 10px' },
    { name: '右键菜单（menu-ctx）', selector: '.menu-ctx .menu-item', expect: '6px 9px' },
  ];

  it.each(scopes)('$name 的 padding 是 $expect', ({ selector, expect: value }) => {
    const rule = rules
      .filter((item) => item.selector === selector)
      .sort((left, right) => right.at - left.at)[0];
    expect(rule, `找不到规则 ${selector}`).not.toBeUndefined();
    expect(declaredValue((rule as Rule).body, 'padding')).toBe(value);
  });

  it('menu-tool 的条目比 menu-ctx 松一档（这是本轮唯一的「故意不同」）', () => {
    const tool = rules.find((item) => item.selector === '.menu-tool .menu-item') as Rule;
    const ctx = rules.find((item) => item.selector === '.menu-ctx .menu-item') as Rule;
    expect(declaredValue(tool.body, 'padding')).not.toBe(declaredValue(ctx.body, 'padding'));
    // 两者的特异性必须相同，否则「顺序取胜」这个前提不成立
    const [, toolClasses] = specificity(tool.selector);
    const [, ctxClasses] = specificity(ctx.selector);
    expect(toolClasses).toBe(ctxClasses);
  });
});

/* ------------------------- 其它菜单的尺寸覆盖是否还赢 ------------------------- */

describe('其它菜单「自己的尺寸覆盖」仍然生效（本轮波及面清单）', () => {
  it('右键菜单 menu-ctx：min-width 236px / padding 5px（不被全局 264px 顶到）', () => {
    expect(effective(['menu', 'menu-ctx'], 'min-width')).toBe('236px');
    expect(effective(['menu', 'menu-ctx'], 'padding')).toBe('5px');
  });

  it('标签右键菜单 menu-tabctx：min-width 248px 赢过 menu-ctx 的 236px（它排得更后）', () => {
    expect(effective(['menu', 'menu-ctx', 'menu-tabctx'], 'min-width')).toBe('248px');
  });

  it('分支筛选 menu-branch：width 240px / min-width 0 / padding 6px', () => {
    expect(effective(['menu', 'menu-branch'], 'width')).toBe('240px');
    expect(effective(['menu', 'menu-branch'], 'padding')).toBe('6px');
    /*
     * v0.2.8/0.29：300 → 260 → 240。240 比全局 `.menu` 的 `min-width: 264px` 还窄，
     * 所以必须显式写 `min-width: 0` —— 否则面板会被 264 顶回去，收窄等于没做。
     * 这条断言就是防「只改了 width」。
     */
    expect(effective(['menu', 'menu-branch'], 'min-width')).toBe('0');
    expect(Number.parseInt(effective(['menu', 'menu-branch'], 'width'), 10)).toBeLessThan(
      Number.parseInt(effective(['menu'], 'min-width'), 10),
    );
  });

  it('分支切换 menu-switch：padding 6px 生效；宽度由全局 min-width 决定（P2，见报告）', () => {
    expect(effective(['menu', 'menu-switch'], 'padding')).toBe('6px');
    // 它自己只写了 `width: 250px`，没有 min-width —— 所以「实际最小宽度」跟着全局走，
    // 本轮全局 260 → 264，这颗菜单因此宽了 4px。不写成 `expect('264px')` 是为了
    // 让这条断言只表达「耦合关系」；真要回到 250px，给它补一条 min-width 即可。
    expect(effective(['menu', 'menu-switch'], 'min-width')).toBe(effective(['menu'], 'min-width'));
    expect(winner(['menu', 'menu-switch'], 'min-width')?.selector).toBe('.menu');
  });

  it('下拉选择 menu-select：min-width 0 生效（面板跟按钮同宽，不被 264px 撑开）', () => {
    expect(effective(['menu', 'menu-select'], 'min-width')).toBe('0');
  });

  it('仓库列表（裸 .menu）：只有全局规则，没有额外覆盖（排版变化见报告）', () => {
    expect(winner(['menu'], 'min-width')?.selector).toBe('.menu');
    expect(winner(['menu'], 'padding')?.selector).toBe('.menu');
  });
});

/* ------------------------- 分裂按钮 / caret 的展开态 ------------------------- */

describe('.tool-split / .tool-caret 的展开态链路', () => {
  it('不可用态：整颗按钮撤掉底色，悬停 / 展开也不恢复', () => {
    /*
     * v0.2.6：不可用（通常是没配 remote）与可用态要拉开一个层级。
     * 底色是这颗按钮「存在」的主要凭据，撤掉它才是「不可用」而不是「字有点灰」。
     * 三条都要压住 —— 只写基态的话，鼠标一过（`.tool-split:hover` 权重相同但更靠后）
     * 按钮又会亮回来。
     */
    expect(declaredValue(ruleBody('.tool-split[data-disabled="1"]'), 'background')).toBe(
      'transparent',
    );
    expect(ruleBody('.tool-split[data-disabled="1"]:hover')).toContain('background: transparent');
    expect(ruleBody('.tool-split[data-disabled="1"][data-open="1"]')).toContain(
      'background: transparent',
    );
  });

  it('.tool-split 圆角用 var(--r-lg)，基态铺 --bg-split，hover / [data-open="1"] 抬到 --bg-hover', () => {
    const body = ruleBody('.tool-split');
    // v0.2.4（方案 B）：6 → 10，与下方菜单同一档圆角（按钮和菜单读成一套）
    expect(declaredValue(body, 'border-radius')).toBe('var(--r-lg)');
    /*
     * v0.2.2：基态从 `transparent` 改成 `--bg-split`。
     *
     * 原来「关闭态不能自己亮」是对的：用户要的是「能看出这是颗按钮」，
     * 而不是「鼠标不上也算激活」。所以基态用的是**比页面亮一档的中性面片**
     * （深色 `#24272d` / 浅色 `#f5f6f8`），和 hover 的 `--bg-hover` 仍是两级 ——
     * 悬停照样有变化，展开照样停在自己的那档底色上。
     */
    expect(declaredValue(body, 'background')).toBe('var(--bg-split)');

    const painted = rules.filter(
      (item) =>
        (item.selector.includes('.tool-split:hover') || item.selector.includes('[data-open="1"]')) &&
        // 不可用态那几条是「撤掉底色」，另一条用例单独钉，这里排除
        !item.selector.includes('[data-disabled="1"]'),
    );
    expect(painted.length).toBeGreaterThan(0);
    for (const rule of painted) {
      expect(rule.body, `「${rule.selector}」必须铺 --bg-hover`).toContain('background: var(--bg-hover)');
    }
  });

  it('--bg-split 在每套主题里都有定义（否则某一套会掉回 transparent）', () => {
    const declared = code.match(/--bg-split:\s*[^;]+;/g) ?? [];
    // 2026-11-10：主题从两套变三套（深色 / 石墨 / 暖沙），这条跟着从 2 改到 3。
    // 新增主题时必须同步加一条 —— 漏了那一套的分裂按钮就只剩两行字 + 一个箭头。
    expect(declared).toHaveLength(3);
    // 三套取值不能相同：深色要亮于 --bg，两套浅色都要暗于 --bg，撞值必有一边看不见
    expect(new Set(declared.map((decl) => decl.replace(/\s+/g, ' '))).size).toBe(3);
  });

  it('.tool-split 里的主按钮自己不铺底色（否则两层叠加会在接缝处露亮边）', () => {
    const body = ruleBody('.tool-split > .btn.tool-2l');
    expect(declaredValue(body, 'background')).toBe('transparent');
    const hover = ruleBody('.tool-split > .btn.tool-2l:hover:not(:disabled)');
    expect(declaredValue(hover, 'background')).toBe('transparent');
  });

  it('.tool-caret：32px 宽、高度跟随主按钮、右侧圆角，图标 14px（v0.2.4 方案 B）', () => {
    const body = ruleBody('.tool-caret');
    expect(declaredValue(body, 'width')).toBe('32px');
    /*
     * v0.2.3：`height: 40px` → `align-self: stretch`。
     * 写死的 40px 和主按钮的 40px 是「两个各自记住的数字」，任一方变化漏改就错位
     * （用户反馈的「下拉没和按钮对齐」）。stretch 由主按钮的实际高度决定。
     */
    expect(declaredValue(body, 'height')).toBeNull();
    expect(declaredValue(body, 'align-self')).toBe('stretch');
    expect(declaredValue(body, 'border-radius')).toBe('0 var(--r-lg) var(--r-lg) 0');
    // 底色始终透明：整颗按钮只有 `.tool-split` 一层底色
    expect(declaredValue(body, 'background')).toBe('transparent');

    const svg = ruleBody('.tool-caret svg');
    expect(declaredValue(svg, 'width')).toBe('14px');
    expect(declaredValue(svg, 'height')).toBe('14px');
    expect(declaredValue(svg, 'transform')).toBe('rotate(90deg)');
  });

  it('展开态：caret 翻到 -90°，但不铺独立底色（与按钮同一块底）', () => {
    const expanded = ruleBody('.tool-caret[aria-expanded="true"]');
    // v0.2.3：`--bg-active` 那块蓝底已删，展开只由「箭头朝上 + 变亮」表达
    expect(declaredValue(expanded, 'background')).toBeNull();
    expect(declaredValue(expanded, 'color')).toBe('var(--text)');

    const expandedSvg = ruleBody('.tool-caret[aria-expanded="true"] svg');
    expect(declaredValue(expandedSvg, 'transform')).toBe('rotate(-90deg)');
    // 基础态 90° / 展开态 -90°：两个值必须相反，否则箭头不会翻转
    expect(declaredValue(ruleBody('.tool-caret svg'), 'transform')).toBe('rotate(90deg)');
  });

  it('≤1000px 时 caret 不再单独缩高（stretch 自动跟随主按钮的 34px）', () => {
    const narrow = parseRules(code).filter(
      (rule) => rule.media !== null && rule.media.includes('max-width: 1000px'),
    );
    const button = narrow.find((rule) => rule.selector === '.btn.tool-2l');
    expect(button, '≤1000px 里没有 .btn.tool-2l 的高度覆盖').not.toBeUndefined();
    expect(declaredValue((button as Rule).body, 'height')).toBe('34px');

    /*
     * 这里原来要求 `.tool-caret` 在媒体查询里也写 `height: 34px`。
     * 现在 caret 没有固定高度，任何一处「忘记同步」都不可能发生 ——
     * 所以反过来钉住「不许再给它写固定高度」，否则又是两个数字要对齐。
     */
    const caretRules = narrow.filter((rule) => rule.selector === '.tool-caret');
    for (const rule of caretRules) {
      expect(declaredValue(rule.body, 'height')).toBeNull();
    }
  });

  it('.tool-caret 的展开态只有一个真相：`[aria-expanded="true"]`（不另造类名）', () => {
    // 「箭头翻上去」只认 aria-expanded 这一个属性，没有 `.is-open` 之类的第二套状态
    const flipped = rules.filter(
      (rule) => rule.selector.includes('.tool-caret') && /rotate\(-90deg\)/.test(rule.body),
    );
    expect(flipped).toHaveLength(1);
    expect(flipped[0]?.selector).toBe('.tool-caret[aria-expanded="true"] svg');
  });
});

/*
 * 危险项的图标颜色（原 P2-1，工程师已修，从 `it.fails` 翻正）。
 *
 * 要防的是「改回灰色」：`.menu-item .mi-ico`（`styles.css:1646`）把槽的颜色写死成
 * `var(--text-2)`，`.menu-item svg`（`styles.css:1614`）又把 svg 压成 `--text-2` ——
 * 只要漏掉槽或 svg 任一层，图标就会跟橙红的文字两头不靠。
 *
 * 现在的链路（`styles.css:3588-3589`）：
 *   button.menu-item[data-danger="1"]  color: var(--warn)   ← `:3569`
 *     span.mi-ico                     color: inherit        ← `:3588`
 *       svg                           color: currentColor   ← `:3589`
 *
 * 断言只锁**结果**：槽的胜出颜色不能是 `--text-2`，svg 要么跟随槽（`currentColor`/`inherit`）、
 * 要么自己就是 `--warn`。写成 `inherit` 还是 `var(--warn)` 属于实现细节，这里不替它选。
 */
describe('危险项的图标颜色（P2-1 已修，改成「不许回退成灰色」）', () => {
  it('图标槽的胜出颜色不是 --text-2（inherit 到按钮的 --warn，或直接给 --warn）', () => {
    const rule = bestOf(iconSlotColorCandidates('color'));
    expect(rule, '找不到任何给危险项图标槽上色的规则').not.toBeNull();
    const value = declaredValue((rule as Rule).body, 'color');
    // 兜底那条 `.menu-item .mi-ico { color: var(--text-2) }` 绝不能再赢
    expect(value, `胜出规则是「${(rule as Rule).selector}」，它把图标写回灰色了`).not.toBe(
      'var(--text-2)',
    );
    expect(['inherit', 'var(--warn)']).toContain(value);
  });

  it('svg 跟随槽（currentColor / inherit），不会被 `.menu-item svg` 的 --text-2 压住', () => {
    const rule = bestOf(iconSvgColorCandidates('color'));
    expect(rule, '找不到任何给危险项 svg 上色的规则，`.menu-item svg` 的灰会生效').not.toBeNull();
    const value = declaredValue((rule as Rule).body, 'color');
    expect(value, `胜出规则是「${(rule as Rule).selector}」`).not.toBe('var(--text-2)');
    expect(['currentColor', 'inherit', 'var(--warn)']).toContain(value);
  });

  it('链路两端都在：按钮是 --warn，`inherit` 才有东西可继承', () => {
    // `.menu .menu-item[data-danger="1"] { color: var(--warn) }` —— 危险项的底色来源
    const dangerItem = rules.find(
      (rule) =>
        rule.selector.includes('[data-danger="1"]') &&
        rule.selector.includes('.menu-item') &&
        !rule.selector.includes('svg') &&
        !rule.selector.includes('.mi-ico'),
    );
    expect(dangerItem, '找不到给危险项本身设 --warn 的规则').not.toBeUndefined();
    expect(declaredValue((dangerItem as Rule).body, 'color')).toBe('var(--warn)');
  });

  it('上色规则只作用于危险项（普通项仍然是 --text-2，不跟着变橙）', () => {
    /*
     * 普通项：`.menu-item .mi-ico` 打赢，值还是 --text-2。
     *
     * v0.3.1：把 `[disabled]` 那两条排除掉 —— 它们也是「不带 data-danger 的 .mi-ico
     * 颜色规则」，写在文件更后面，会被下面的「取最后一条」误当成基态规则。
     * 禁用项本就不是这条用例说的「普通项」，它单独由 `禁用条目` 那组用例守。
     */
    const plain = rules
      .filter(
        (rule) =>
          rule.media === null &&
          lastCompound(rule.selector) === '.mi-ico' &&
          !rule.selector.includes('[data-danger') &&
          !rule.selector.includes('[disabled]') &&
          declaredValue(rule.body, 'color') !== null,
      )
      .sort((left, right) => right.at - left.at);
    expect(plain.length).toBeGreaterThan(0);
    expect(declaredValue((plain[0] as Rule).body, 'color')).toBe('var(--text-2)');
  });
});

/*
 * 禁用条目的配色（v0.3.1，用户反馈「不可用的条目还是亮的橙色」）。
 *
 * 当时的两条病根：
 * 1. `[disabled]` 只把颜色降到 `--text-2` —— 只比正文低一级，读起来「能点、只是淡了」；
 * 2. `.menu .menu-item[data-danger="1"] { color: var(--warn) }` 与 `[disabled]` 那条
 *    **特异性相同、却写在后面**，于是危险项（「强制更新」/「撤销提交」）被禁用后
 *    仍然是橙色，只丢了 hover。
 *
 * jsdom 不解析 CSS 变量级联，颜色对不对单测看不到；所以这里只钉**源码事实**：
 * 该有的令牌引用在、该有的 `:not([disabled])` 在、图标的特异性压得住基态。
 */
describe('禁用条目的配色（`--text-disabled` + 危险色只在可用时生效）', () => {
  it('`.menu .menu-item[disabled]` 用 --text-disabled（不是 --text-2）', () => {
    const value = declaredValue(ruleBody('.menu .menu-item[disabled]'), 'color');
    expect(value).toBe('var(--text-disabled)');
    // 顺带钉住「别再退回 --text-2」：那是这轮要修的原始值
    expect(value).not.toBe('var(--text-2)');
  });

  it('`.menu-switch .menu-item[disabled]` 用同一个令牌（同特异性，靠先后决胜，值必须一致）', () => {
    const body = ruleBody('.menu-switch .menu-item[disabled]');
    expect(declaredValue(body, 'color')).toBe('var(--text-disabled)');
    /*
     * 两条的特异性**相同**（都是 `0,3,0`），实际赢的是文件更靠后的全局那条。
     * 所以这里要求「值一致」而不是「switch 那条更高」—— 只要有一处写成 `--text-2`，
     * 最终颜色就取决于两行的先后，挪一次代码换一个色。
     */
    const [, switchClasses] = specificity('.menu-switch .menu-item[disabled]');
    const [, globalClasses] = specificity('.menu .menu-item[disabled]');
    expect(switchClasses).toBe(globalClasses);
    expect(declaredValue(ruleBody('.menu .menu-item[disabled]'), 'color')).toBe(
      declaredValue(body, 'color'),
    );
  });

  it('危险色带 `:not([disabled])`：可用时是 --warn，禁用时不再参与', () => {
    const selector = '.menu .menu-item[data-danger="1"]:not([disabled])';
    const rule = rules.find((item) => item.selector === selector);
    expect(rule, `找不到 ${selector} —— 少了 :not([disabled]) 禁用条目会变回橙色`).not.toBeUndefined();
    expect(declaredValue((rule as Rule).body, 'color')).toBe('var(--warn)');
    // 去掉 `:not()` 的同名写法必须已经不存在（否则同特异性靠先后，禁用又会被染橙）
    expect(
      rules.some((item) => item.selector === '.menu .menu-item[data-danger="1"]'),
      '旧的 `.menu .menu-item[data-danger="1"]` 还在，它会盖掉禁用灰',
    ).toBe(false);
  });

  it('源码里**每一条** `[data-danger="1"]` 规则都带 `:not([disabled])`', () => {
    /*
     * 用正则扫，而不是只查上面那一条：危险色在 `menu-tool` 的图标链路上还有两条
     * （`.mi-ico` / `svg`），任何一处漏掉，禁用时那一层就会把橙色带回来。
     * 扫的是剥过注释的 `code`（注释里也会写 `[data-danger="1"]`，不能算）。
     */
    const dangerSelectors = rules
      .map((rule) => rule.selector)
      .filter((selector) => /\[data-danger=["']?1["']?\]/.test(selector));
    expect(dangerSelectors.length).toBeGreaterThan(0);
    const missing = dangerSelectors.filter((selector) => !selector.includes(':not([disabled])'));
    expect(missing, `这些 [data-danger] 规则没有 :not([disabled])：${missing.join(' / ')}`).toEqual([]);
  });

  it('禁用时图标跟文字同灰：两条规则都是 inherit / currentColor，且特异性压得住基态', () => {
    const slot = ruleBody('.menu .menu-item[disabled] .mi-ico');
    const svg = ruleBody('.menu .menu-item[disabled] svg');
    expect(['inherit', 'currentColor']).toContain(declaredValue(slot, 'color'));
    expect(['inherit', 'currentColor']).toContain(declaredValue(svg, 'color'));

    /*
     * 特异性对账：基态是 `.menu-item .mi-ico`(0,2,0) / `.menu-item svg`(0,1,1)。
     * 比的函数就是这个文件一直在用的那套「!important → 特异性 → 先后」里的特异性部分。
     */
    const compare = (a: string, b: string): number => {
      const left = specificity(a);
      const right = specificity(b);
      for (let index = 0; index < 3; index += 1) {
        const delta = (left[index] as number) - (right[index] as number);
        if (delta !== 0) {
          return delta;
        }
      }
      return 0;
    };
    expect(compare('.menu .menu-item[disabled] .mi-ico', '.menu-item .mi-ico')).toBeGreaterThan(0);
    expect(compare('.menu .menu-item[disabled] svg', '.menu-item svg')).toBeGreaterThan(0);
  });

  it('--text-disabled 在 styles.css 里至少三处声明（三套主题各一处，漏一套就掉回继承色）', () => {
    const declared = code.match(/--text-disabled:\s*[^;]+;/g) ?? [];
    expect(declared).toHaveLength(3);
    // 三套取值不能相同：深色往暗走、两套浅色往亮走，撞值必有一套看不见
    expect(new Set(declared.map((decl) => decl.replace(/\s+/g, ' '))).size).toBe(3);
  });
});

/*
 * P2-4（工程师已加兜底）：`.menu-ctx .has-sub > .mi-ico { margin-left: 9px }`。
 *
 * `.menu-ctx .has-sub` 自己 `padding: 0`，内边距全在 `> .mi-main` 上（`6px 9px`）。
 * 所以将来给带子菜单的右键项加 `icon` 时，槽会贴到 x=0、文字却在 9px。
 * 兜底规则把槽推到 9px，与文字原来的左缘对齐；同一层里没有图标的行由 `FloatingMenu`
 * 补 `.mi-ico.is-empty` 空气槽，因此「有图标 / 没图标」两类行文字左缘仍是一条线。
 */
describe('P2-4 兜底：menu-ctx 的 has-sub 行图标从 x=9 起，且不误伤 menu-tool', () => {
  it('`.has-sub` 自身 padding 为 0（内边距在 > .mi-main 上，所以槽必须自己让位）', () => {
    expect(declaredValue(ruleBody('.menu-ctx .has-sub'), 'padding')).toBe('0');
    expect(declaredValue(ruleBody('.menu-ctx .has-sub > .mi-main'), 'padding')).toBe('6px 9px');
  });

  it('槽的 margin-left = 9px → 图标左缘 = 0(父 padding) + 9 = 9px，与文字原左缘对齐', () => {
    const body = ruleBody('.menu-ctx .has-sub > .mi-ico');
    expect(declaredValue(body, 'margin-left')).toBe('9px');
    // 对齐算式：父 padding-left 0 + 槽 margin-left 9 = .mi-main 的 padding-left 9
    const parentPaddingLeft = Number.parseInt(declaredValue(ruleBody('.menu-ctx .has-sub'), 'padding') as string, 10);
    const iconOffset = Number.parseInt(declaredValue(body, 'margin-left') as string, 10);
    const textPaddingLeft = Number.parseInt(
      (declaredValue(ruleBody('.menu-ctx .has-sub > .mi-main'), 'padding') as string).split(' ')[1] as string,
      10,
    );
    expect(parentPaddingLeft + iconOffset).toBe(textPaddingLeft);
  });

  it('有槽之后文字左缘 = 9 + 16 + 9 = 34px（槽宽 16 + gap 9 由全局规则给）', () => {
    expect(declaredValue(ruleBody('.menu-item .mi-ico'), 'width')).toBe('16px');
    expect(declaredValue(ruleBody('.menu-item'), 'gap')).toBe('9px');
    expect(9 + 16 + 9).toBe(34);
  });

  it('不误伤 menu-tool：该作用域下 .mi-ico 没有任何 margin，条目内边距仍是 8px 10px', () => {
    const scope = '.menu-tool';
    const margins = rules.filter(
      (rule) =>
        rule.selector.includes(scope) &&
        lastCompound(rule.selector) === '.mi-ico' &&
        /margin/.test(rule.body),
    );
    expect(margins, `menu-tool 里给 .mi-ico 加 margin 会挤掉 264px 的宽度预算`).toHaveLength(0);
    expect(declaredValue(ruleBody('.menu-tool .menu-item'), 'padding')).toBe('8px 10px');
    // 兜底规则的选择器里必须带 `.menu-ctx`（否则就是全局改动）
    expect(ruleBody('.menu-ctx .has-sub > .mi-ico')).toContain('margin-left');
  });
});
