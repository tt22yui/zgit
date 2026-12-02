/**
 * 工具行两个下拉「贴合按钮 + 加强按钮感」那轮的 **CSS 契约测试**（v0.2.1）。
 *
 * jsdom 不跑 CSS，「下拉感」本身量不出来；这一轮真正会回归的是**数值与耦合关系**：
 *
 * - 入场动效只收 `.menu-tool` 这一段，全局 `pop` 必须还是 4px（右键菜单 / 分支切换 /
 *   分支筛选 / 下拉选择都挂在 `pop` 上，跟着收到 2px 会让它们变得"粘手"）；
 * - `transform-origin` 必须**成对**：默认 `top left`、被窗口推左时 `top right` ——
 *   少了后者，窄窗口下菜单会从"离按钮最远的那条边"长出来，比不动画更别扭；
 * - caret 的「按钮感」全靠 hover / 展开底色（v0.9 去掉了原来那根 1px 接缝，
 *   于是本文件里关于 `::before` 的几条契约随之删除，改为断言它不再存在）。
 *
 * 解析方式照抄 `src/menuStyle.css.test.ts`（剥注释 → 顺序扫规则 → 记录位置），
 * 只是本文件不需要那套特异性计算：这里断言的都是「某条选择器自己写了什么」。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('../../styles.css', import.meta.url));
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里写 `4px` / `22px` 是在解释历史，不是样式。 */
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

/** 某个声明体里 `prop` 的**第一处**值（`width` 不能误命中 `min-width`）。 */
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

/** 取某条规则的字符位置（判断先后顺序）。 */
function ruleAt(selector: string): number {
  const rule = rules.find((item) => item.selector === selector && item.media === null);
  expect(rule, `找不到规则：${selector}`).not.toBeUndefined();
  return (rule as Rule).at;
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

/* ------------------------ A. 入场动效只收紧 menu-tool ------------------------ */

describe('A. 「从按钮里长出来」：只换 .menu-tool 的动画名，全局 pop 不动', () => {
  it('.menu-tool 只声明 animation-name: popTight（时长/曲线继续吃 .menu 的简写）', () => {
    const body = ruleBody('.menu-tool');
    expect(declaredValue(body, 'animation-name')).toBe('popTight');
    // 不重写 `animation` 简写：否则 --dur / --ease-out 会被复制一份，改 tokens 时只改到一半
    expect(declaredValue(body, 'animation')).toBeNull();
  });

  it('@keyframes popTight 的入场位移是 2px（比全局的 4px 收一半）', () => {
    const body = keyframesBody('popTight');
    expect(body).toContain('translateY(-2px)');
    expect(body).not.toContain('translateY(-4px)');
    // 终点回到原位：动画结束后不能留下偏移
    expect(body).toContain('transform: none');
  });

  it('全局 pop 仍是 4px（其它菜单的观感一个字没变）', () => {
    expect(keyframesBody('pop')).toContain('translateY(-4px)');
    expect(declaredValue(ruleBody('.menu'), 'animation')).toContain('pop');
  });

  it('.menu-tool 的宽度改为跟按钮走：下限归零、内容自适应，padding 不变', () => {
    const body = ruleBody('.menu-tool');
    /*
     * v0.2.4（方案 B）：`.menu-tool` 不再钉死 264。
     * 真实宽度由 `Toolbar` 传下来的内联 `min-width`（= 触发按钮宽度）决定，
     * 所以这里必须把 CSS 的 264 下限放开，否则内联值会被顶回 264。
     */
    expect(declaredValue(body, 'min-width')).toBe('0');
    // 不写死 width：定位元素默认 shrink-to-fit（`max-content` 被 histAlign 测试全局禁掉）
    expect(declaredValue(body, 'width')).toBeNull();
    // 8px 内边距不变：宽度预算仍然要把它算进去
    expect(declaredValue(body, 'padding')).toBe('8px');
    // 全局 `.menu` 的 264 仍然服务没有触发器可比宽的菜单（右键 / 仓库列表）
    expect(declaredValue(ruleBody('.menu'), 'min-width')).toBe('264px');
  });

  it('.menu-tool 的菜单项不折行（宽度收窄后最怕文案被挤成两行）', () => {
    expect(declaredValue(ruleBody('.menu-tool .mi-main'), 'white-space')).toBe('nowrap');
  });
});

/* --------------------------- A2. 原点成对 --------------------------- */

describe('A2. transform-origin 随 data-align / data-side 成对切换', () => {
  it('默认（左对齐、菜单在按钮下方）→ top left', () => {
    expect(declaredValue(ruleBody('.menu-tool'), 'transform-origin')).toBe('top left');
  });

  it('被窗口推左（data-align="right"）→ top right', () => {
    expect(declaredValue(ruleBody('.menu-tool[data-align="right"]'), 'transform-origin')).toBe(
      'top right',
    );
  });

  it('两条成对：纵向都是 top，横向互为镜像', () => {
    const base = (declaredValue(ruleBody('.menu-tool'), 'transform-origin') as string).split(' ');
    const pushed = (
      declaredValue(ruleBody('.menu-tool[data-align="right"]'), 'transform-origin') as string
    ).split(' ');
    expect(base[0]).toBe(pushed[0]);
    expect(base[1]).toBe('left');
    expect(pushed[1]).toBe('right');
  });

  it('被顶到按钮上方（data-side="above"）→ 原点在底边，左右同理', () => {
    expect(declaredValue(ruleBody('.menu-tool[data-side="above"]'), 'transform-origin')).toBe(
      'bottom left',
    );
    expect(
      declaredValue(
        ruleBody('.menu-tool[data-side="above"][data-align="right"]'),
        'transform-origin',
      ),
    ).toBe('bottom right');
  });

  it('四条规则的先后顺序保证级联正确（同权重靠顺序决胜）', () => {
    // `[data-align="right"]` 与 `[data-side="above"]` 权重相同（0,2,0），
    // 组合规则（0,3,0）必须排在最后，否则「上方 + 右对齐」会被前两条任一条盖掉
    const alignRight = ruleAt('.menu-tool[data-align="right"]');
    const above = ruleAt('.menu-tool[data-side="above"]');
    const combo = ruleAt('.menu-tool[data-side="above"][data-align="right"]');
    expect(above).toBeGreaterThan(alignRight);
    expect(combo).toBeGreaterThan(above);
  });

  it('没有对菜单/按钮用 :has()（WebView2 旧版本顾虑）', () => {
    const usingHas = rules.filter(
      (rule) =>
        rule.media === null &&
        /:has\(/.test(rule.selector) &&
        /\.(?:menu|tool-caret|tool-split)/.test(rule.selector),
    );
    expect(usingHas.map((rule) => rule.selector)).toEqual([]);
  });
});

/* ------------------ A3. clamp 的宽度估算 = 实际渲染宽度 ------------------ */

describe('A3. clamp 的宽度估算 = 实际渲染宽度', () => {
  it('.menu 是 border-box → min-width 264 就是渲染宽度（含 8px 内边距与 1px 描边）', () => {
    expect(declaredValue(ruleBody('*'), 'box-sizing')).toBe('border-box');
    expect(declaredValue(ruleBody('.menu'), 'min-width')).toBe('264px');
    expect(declaredValue(ruleBody('.menu'), 'padding')).toBe('8px');
  });

  it('Toolbar 的菜单宽度来自锚点（不是写死的 264），且传了 anchorOffset=4', () => {
    const toolbar = readFileSync(fileURLToPath(new URL('../Toolbar.tsx', import.meta.url)), 'utf8');
    /*
     * v0.2.4（方案 B）：宽度不再是常量 —— clamp 的估算值取 `menu.rect.width`，
     * 兜底才是 264。少一处对齐，菜单贴右缘时 clamp 会算错 → 右缘压出窗口。
     */
    expect(toolbar).toContain('width={Math.round(menu.rect.width) || 264}');
    expect(toolbar).toContain('style={{ minWidth: menu.rect.width }}');
    expect(toolbar).toContain('anchorOffset={4}');
  });
});

/* --------------------------- B. caret 的按钮感 --------------------------- */

describe('B. caret：32px、与主按钮同一块底色、无接缝', () => {
  it('尺寸与形状：32px 宽 / 高度跟随主按钮（不写死）/ 右侧圆角', () => {
    const body = ruleBody('.tool-caret');
    // v0.2.4（方案 B）：24 → 32，热区明显宽于图标本身，点起来不再像戳一个小点
    expect(declaredValue(body, 'width')).toBe('32px');
    /*
     * v0.2.3：`height: 40px` 删掉了，换成 `align-self: stretch`。
     *
     * 两个各自写死的 40px 是「同步靠自觉」：媒体查询 / 字号 / padding 任一处改动
     * 漏改另一边，箭头块就会比按钮高或矮半截 —— 这正是用户反馈的「下拉没和按钮对齐」。
     * stretch 让 caret 的盒子由主按钮的实际高度决定，任何高度变化都自动跟随。
     */
    expect(declaredValue(body, 'height')).toBeNull();
    expect(declaredValue(body, 'align-self')).toBe('stretch');
    // 与 `.tool-split` 的 10px 对齐：按钮和菜单现在同一档圆角
    expect(declaredValue(body, 'border-radius')).toBe('0 var(--r-lg) var(--r-lg) 0');
    // v0.9 起 caret 身上没有任何绝对定位装饰 → 不再需要 `position: relative`
    expect(declaredValue(body, 'position')).toBeNull();
  });

  it('箭头 14px，未展开色提到 --text-2（不是 --text-3）', () => {
    const svg = ruleBody('.tool-caret svg');
    expect(declaredValue(svg, 'width')).toBe('14px');
    expect(declaredValue(svg, 'height')).toBe('14px');
    expect(declaredValue(ruleBody('.tool-caret'), 'color')).toBe('var(--text-2)');
  });

  /**
   * v0.9：「把按钮上的竖线去掉」。
   *
   * 原来这里断言 `.tool-caret::before` 是那根 1px 接缝（绝对定位 / 上下各留 8px /
   * `--border-strong`）。功能取消后整条规则删除，用例翻成「一条 `::before` 都不许有」，
   * 免得以后有人手滑补回去。
   */
  it('caret 上没有任何 ::before 伪元素（左缘接缝已删除）', () => {
    const beforeRules = rules
      .filter((rule) => rule.media === null && rule.selector.startsWith('.tool-caret'))
      .filter((rule) => rule.selector.includes('::before'))
      .map((rule) => rule.selector);
    expect(beforeRules).toEqual([]);
  });

  it('展开态：箭头朝上 + 变亮，但不铺独立底色（底色统一由 .tool-split 负责）', () => {
    expect(declaredValue(ruleBody('.tool-caret[aria-expanded="true"]'), 'background')).toBeNull();
    expect(declaredValue(ruleBody('.tool-caret[aria-expanded="true"]'), 'color')).toBe(
      'var(--text)',
    );
    expect(declaredValue(ruleBody('.tool-caret[aria-expanded="true"] svg'), 'transform')).toBe(
      'rotate(-90deg)',
    );
  });

  /**
   * v0.2.3 翻转：caret **不再**有自己的 hover 底色。
   *
   * 原契约是「不能只靠 .tool-split 整块亮」—— 那是在按钮**没有底色**的年代，
   * 箭头块自己亮一下才能让人发现「这里还能点」。现在整颗按钮基态就有实底、
   * hover 时整块到 `--bg-hover`，caret 再叠一层同色毫无意义；叠 `--bg-active` 蓝
   * 则会把按钮劈成两块（用户看到的就是「下拉和按钮没对齐」）。
   *
   * 所以这里翻过来钉：**caret 的任何状态都不许写 background**，
   * 悬停反馈只允许换箭头颜色。这样「一颗按钮一种底色」是结构性的，不靠肉眼核对。
   */
  it('caret 的任何状态都不自己铺底色（悬停只换箭头颜色）', () => {
    const painted = rules
      .filter((rule) => rule.media === null && rule.selector.includes('.tool-caret'))
      .filter((rule) => declaredValue(rule.body, 'background') !== null)
      .filter((rule) => declaredValue(rule.body, 'background') !== 'transparent');
    expect(painted.map((rule) => rule.selector)).toEqual([]);

    // 悬停/展开仍然要有反馈，只是落在文字色上
    expect(declaredValue(ruleBody('.tool-caret:hover:not(:disabled)'), 'color')).toBe(
      'var(--text)',
    );
  });

  /**
   * P2-1 的旧契约在这里正式退休（v0.2.3）。
   *
   * 那一轮的问题是「hover 的 `--bg-hover` 压过展开态的 `--bg-active`」，修法是给
   * hover 加 `:not([aria-expanded="true"])` 守卫。现在 caret 两个状态都不铺底色，
   * 守卫和补丁都没有对象了 —— 与其留一条遍历空集合、永远为真的断言（假绿），
   * 不如把它换成结构性断言（见下一条）。
   */

  it('底色的唯一来源是 .tool-split（主按钮与 caret 都不参与）', () => {
    // 主按钮恒为 transparent：两层底色叠在圆角处会露出一道亮边
    expect(declaredValue(ruleBody('.tool-split > .btn.tool-2l'), 'background')).toBe(
      'transparent',
    );
    // caret 基态也是 transparent；上面那条「任何状态都不许铺底色」已经堵死其它口子
    expect(declaredValue(ruleBody('.tool-caret'), 'background')).toBe('transparent');
    // 展开态不再吃 --bg-active ➜ 与 `.tool-split[data-open="1"]` 是同一块 --bg-hover
    expect(declaredValue(ruleBody('.tool-caret[aria-expanded="true"]'), 'background')).toBeNull();
  });

  /**
   * 这一节原来守着「两处淡出并存且不打架」和「接缝的 transition 覆盖 opacity」。
   * v0.9 接缝整条删除，那两条契约没有对象了 —— 保留的是「别偷偷换个伪元素补回来」：
   * caret 的 `::after` 同样不许出现（用户说的是「把按钮上的竖线去掉」，不是换一根）。
   */
  it('没有用 ::after 之类的位置补画那根竖线', () => {
    const pseudo = rules
      .filter((rule) => rule.media === null && rule.selector.startsWith('.tool-caret'))
      .filter((rule) => /::(?:before|after)/.test(rule.selector))
      .map((rule) => rule.selector);
    expect(pseudo).toEqual([]);
  });

  it('caret 上没有 outline / border-left 之类的描边装饰（换种画法把竖线请回来也不行）', () => {
    const offenders = rules
      .filter((rule) => rule.selector.includes('.tool-caret'))
      .filter((rule) => {
        const outline = declaredValue(rule.body, 'outline');
        const borderLeft = declaredValue(rule.body, 'border-left');
        return outline !== null || borderLeft !== null;
      });
    expect(offenders.map((rule) => rule.selector)).toEqual([]);
  });

  it('展开态仍然只认 [aria-expanded="true"]（没有新造 .is-open 之类的第二套状态）', () => {
    const stateful = rules.filter(
      (rule) => rule.selector.includes('.tool-caret') && /\.is-[\w-]+/.test(rule.selector),
    );
    expect(stateful.map((rule) => rule.selector)).toEqual([]);
  });
});
