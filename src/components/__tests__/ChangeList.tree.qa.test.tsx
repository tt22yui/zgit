// @vitest-environment jsdom
/**
 * QA 复核（v0.9 「参照同类客户端的变更树」这一轮的**增量**）：
 * 引导线几何、根节点行为、目录行干净度、状态徽标、无竖线（caret 接缝）。
 *
 * 为什么不并进 `ChangeList.tree.test.tsx`：那个文件是「树视图能按目录分组」的
 * 功能回归；本文件只钉**这一轮的观感契约**，而且是可证伪的那几条：
 *
 * 1. 引导线**位置**（不只是条数）：`depth = n` 的第 k 条必须落在 `depth = k` 的
 *    祖先行 caret 中心上 —— 用祖先行自己的 `padding-left` 反算，不抄常量；
 * 2. 点线的**连续性**：行高 30 / 点距 4 不是整数倍，用数学算出相邻行之间的最大
 *    断口，断言它 < 2px（用户口径：「不能出现 2px 以上的断口」）；
 * 3. 根节点：空列表不产生幽灵根行、`aria-expanded` / `title` / 不画引导线；
 * 4. 徽标：六种状态里真正可达的 5 种（`FileStatus = 'M'|'A'|'D'|'R'|'U'`，
 *    后端 `parse/porcelain_v2.rs` 的 `map_xy` 把 `T`→`M`、`C`→`R`、`?`→`A`）
 *    —— 包括 `.U` 的**级联生效值**（三个类的复合选择器才压得住遗留的 `.st.U`，
 *    见用例注释）；
 * 5. 长名截断的 CSS 契约（树 / 平铺共用同一条 `.chg-row .p`）；
 * 6. caret 上没有竖线：`::before` / `::after` / `border-*` / `box-shadow` /
 *    `background-image` 一条都不许有，同时 24px 宽与三处观感仍在。
 *
 * 全部不触网、不落盘写文件（只读 `styles.css`）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const virtualCalls: { count: number; enabled: boolean }[] = [];
vi.mock('../../hooks/useVirtualRows', () => ({
  useVirtualRows: (options: { count: number; enabled: boolean }) => {
    virtualCalls.push({ count: options.count, enabled: options.enabled });
    return { getVirtualItems: () => [], getTotalSize: () => 0 };
  },
}));

import { ChangeList } from '../ChangeList';
import { TooltipLayer } from '../Tooltip';
import { change, installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { FileChange } from '../../lib/types';

/* ==================================================================== *
 * styles.css 的最小解析（口径同 `Toolbar.dropdownTight.css.test.ts`）
 * ==================================================================== */

const cssPath = resolve(process.cwd(), 'src/styles.css');
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥注释：注释里出现的 `1px 4px` 是在解释历史，不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

interface Rule {
  selector: string;
  body: string;
  /** 字符位置：同权重靠先后决胜 */
  at: number;
  media: string | null;
}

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

/** 某个声明体里 `prop` 的第一处值（`width` 不能误命中 `min-width`）。 */
function declaredValue(body: string, prop: string): string | null {
  const match = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`).exec(body);
  return match === null ? null : (match[1] as string).trim();
}

/** 取某条顶层规则的声明体（`@media` 里的同名覆盖不算）。 */
function ruleBody(selector: string): string {
  const rule = rules.find((item) => item.selector === selector && item.media === null);
  expect(rule, `找不到规则：${selector}`).not.toBeUndefined();
  return (rule as Rule).body;
}

/** 粗略特异性：`[id, 类/属性/伪类, 元素]`。 */
function specificity(selector: string): [number, number, number] {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0;
  const classes =
    (selector.match(/\.[\w-]+/g)?.length ?? 0) +
    (selector.match(/\[[^\]]+\]/g)?.length ?? 0) +
    (selector.match(/(?<!:):(?!:)[\w-]+/g)?.length ?? 0);
  const types = selector.match(/(?:^|[\s>+~])[a-zA-Z][\w-]*/g)?.length ?? 0;
  return [ids, classes, types];
}

/** 只由类名组成的复合选择器是否匹配这个元素。 */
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
 * 某元素上 `prop` **最终生效**的值（`!important` → 特异性 → 先后）。
 *
 * 「写了哪条规则」不等于「浏览器用了哪条」：`U` 徽标同时命中
 * `.st.is-badge.U`（三个类，(0,3,0)）和遗留的 `.st.U`（两个类，(0,2,0)），
 * 必须先算级联才知道谁赢 —— 光看「两处都写了 color」是会数错的（我第一遍就数错了）。
 */
function effective(classes: readonly string[], prop: string): string {
  let best: Rule | null = null;
  for (const rule of rules) {
    if (rule.media !== null || !classCompoundMatches(rule.selector, classes)) {
      continue;
    }
    if (declaredValue(rule.body, prop) === null) {
      continue;
    }
    if (best === null) {
      best = rule;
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
  expect(best, `${classes.map((name) => `.${name}`).join('')} 没有任何 ${prop} 声明`).not.toBeNull();
  return declaredValue((best as Rule).body, prop) as string;
}

/* --------------------- 主题令牌 + WCAG 对比度（P1-1 的护栏） --------------------- */

/** 取某个主题块（`[data-theme="dark"] { … }`）里某个自定义属性的字面值。 */
function themeToken(theme: 'dark' | 'light', token: string): string {
  const head = `[data-theme="${theme}"]`;
  const at = code.indexOf(head);
  expect(at, `样式表里找不到 ${head}`).toBeGreaterThanOrEqual(0);
  const open = code.indexOf('{', at);
  let depth = 0;
  let close = open;
  for (; close < code.length; close += 1) {
    if (code[close] === '{') {
      depth += 1;
    } else if (code[close] === '}') {
      depth -= 1;
      if (depth === 0) {
        break;
      }
    }
  }
  const body = code.slice(open + 1, close);
  const value = declaredValue(body, token);
  expect(value, `${head} 里没有 ${token}`).not.toBeNull();
  return value as string;
}

/** `#rrggbb` → WCAG 相对亮度。 */
function luminance(hex: string): number {
  const raw = hex.replace('#', '');
  expect(raw, `${hex} 不是 6 位十六进制`).toMatch(/^[0-9a-fA-F]{6}$/);
  const channels = [0, 2, 4]
    .map((offset) => parseInt(raw.slice(offset, offset + 2), 16) / 255)
    .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (channels[0] as number) + 0.7152 * (channels[1] as number) + 0.0722 * (channels[2] as number);
}

/** 两个颜色之间的 WCAG 对比度。 */
function contrast(foreground: string, background: string): number {
  const [high, low] = [luminance(foreground), luminance(background)].sort((left, right) => right - left);
  return ((high as number) + 0.05) / ((low as number) + 0.05);
}

/* ==================================================================== *
 * 渲染辅助
 * ==================================================================== */

function resetStore(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    sel: [],
    anchor: null,
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    view: 'changes',
    overlay: null,
    busy: null,
    bgSync: null,
    statusLoading: false,
    activeFile: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    toasts: [],
    pendingStage: null,
    committing: false,
  });
}

async function openChanges(files: FileChange[]): Promise<void> {
  installMockGit({ files });
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('changes');
  });
}

/** 打开树视图（只开未暂存框，已暂存框留平铺做对照）。 */
function useTree(): void {
  useAppStore.setState({
    prefs: { ...useAppStore.getState().prefs, changeTreeUnstaged: true },
  });
}

function row(container: HTMLElement, path: string): HTMLElement {
  const node = container.querySelector<HTMLElement>(`.chg-rows [data-path="${path}"]`);
  if (node === null) {
    throw new Error(`没找到行：${path}`);
  }
  return node;
}

/** 行上的引导线元素（按 `data-guide` 升序）。 */
function guides(node: HTMLElement): HTMLElement[] {
  return Array.from(node.querySelectorAll<HTMLElement>('[data-guide]')).sort(
    (left, right) => Number(left.dataset['guide']) - Number(right.dataset['guide']),
  );
}

/** 行自己的左内边距（缩进的唯一来源）。 */
function padLeft(node: HTMLElement): number {
  const match = /padding-left:\s*([\d.]+)px/.exec(node.getAttribute('style') ?? '');
  if (match === null) {
    throw new Error('行上没有 padding-left');
  }
  return Number(match[1]);
}

beforeEach(() => {
  resetStore();
  virtualCalls.length = 0;
});

/* ==================================================================== *
 * 1. 引导线：条数 + 位置（落在祖先行 caret 中心）
 * ==================================================================== */

describe('引导线几何：第 k 条必须落在 depth=k 的祖先 caret 中心上', () => {
  it('三层目录：条数 == depth，left 逐层 +16，且与祖先行 caret 中心逐一重合', async () => {
    await openChanges([
      change('a/b/c/x.ts', false),
      change('a/b.md', false),
      change('top.md', false),
    ]);
    useTree();

    const { container } = render(<ChangeList />);

    // 行序：根(0) → a(1) → a/b/c(2) → a/b/c/x.ts(3) → a/b.md(2) → top.md(1)
    // 深度 k 的祖先 = ancestors[k]：根 → a → a/b/c
    const ancestors = ['', 'a', 'a/b/c'].map((path) => row(container, path));
    const file = row(container, 'a/b/c/x.ts');

    expect(guides(file)).toHaveLength(3);
    // data-guide 是层级序号，0..depth-1，不能跳号 / 不能重复
    expect(guides(file).map((node) => node.dataset['guide'])).toEqual(['0', '1', '2']);

    // 逐层位置：16, 32, 48（相对行左缘）
    expect(guides(file).map((node) => node.style.left)).toEqual(['16px', '32px', '48px']);

    /*
     * 关键断言（不是「有 3 条」而是「位置对得上」）：
     *   guide[k].left  ===  ancestor(depth k).paddingLeft + caretWidth / 2
     * 祖先行自己的 padding-left 是缩进的唯一来源，caret 是紧随其后的第一个
     * 非绝对定位子元素 —— 于是「线从祖先行三角底下穿过去」这件事是可以算出来的。
     */
    const caretWidth = Number(
      /^(\d+)px$/.exec(declaredValue(ruleBody('.chg-caret'), 'width') ?? '')?.[1],
    );
    expect(caretWidth).toBe(12);
    for (const [level, ancestor] of ancestors.entries()) {
      const centre = padLeft(ancestor) + caretWidth / 2;
      expect(guides(file)[level]?.style.left, `第 ${level} 条引导线偏离深度 ${level} 的 caret 中心`).toBe(
        `${centre}px`,
      );
    }
    // 祖先行自己的条数也对：根 0、a 1、a/b/c 2
    expect(guides(ancestors[0] as HTMLElement)).toHaveLength(0);
    expect(guides(ancestors[1] as HTMLElement)).toHaveLength(1);
    expect(guides(ancestors[2] as HTMLElement)).toHaveLength(2);
    // 根行 depth 0：一条都不该有
    expect(guides(row(container, ''))).toHaveLength(0);
  });

  it('同一 depth 的目录行与文件行缩进完全一致（差值是 16 的整数倍）', async () => {
    await openChanges([change('a/b/x.ts', false), change('a/y.ts', false), change('top.md', false)]);
    useTree();

    const { container } = render(<ChangeList />);
    // 行序：根(0) → a(1) → a/b(2) → a/b/x.ts(3) → a/y.ts(2) → top.md(1)
    const root = row(container, '');
    const dir = row(container, 'a');
    const fileSameDepth = row(container, 'top.md');
    // 同级：目录行（caret 12px）与文件行（徽标 14px）的 padding-left 必须相同
    expect(padLeft(dir)).toBe(padLeft(fileSameDepth));
    expect(padLeft(dir) - padLeft(root)).toBe(16);
    // 深一级：正好多一个 16 的步长（缩进只由 depth 决定，与行种类无关）
    expect(padLeft(row(container, 'a/y.ts')) - padLeft(dir)).toBe(16);
    expect(padLeft(row(container, 'a/b/x.ts')) - padLeft(row(container, 'a/b'))).toBe(16);
  });

  /**
   * v0.1.0：加了文件类型图标之后，「目录名与文件名落在同一条竖线」这件事从
   * **padding 相同**升级成**内容结构同构** —— jsdom 没有布局，量不到 left，
   * 所以锁结构 + 锁 CSS 里的固定宽度（caret 12 / 徽标占位 12 / 图标 14 / gap 9）。
   *
   * 两边的名字起点都算作 `12 + 9 + 14 + 9 = 44`，这条式子里的任何一个数字被改动，
   * 这里或 `.chg-caret` / `.chg-ico` 的宽度断言就会红。
   */
  it('目录行与文件行内容同构：类型图标都在名字前，状态徽标 / caret 都更靠前', async () => {
    await openChanges([change('a/x.ts', false), change('a/y.md', false)]);
    useTree();

    const { container } = render(<ChangeList />);
    const classesOf = (element: HTMLElement): string[] =>
      Array.from(element.children)
        .filter((node) => !node.hasAttribute('data-guide'))
        .map((node) => node.className);

    expect(classesOf(row(container, 'a'))).toEqual(['chg-caret', 'chg-ico is-dir', 'p']);
    expect(classesOf(row(container, 'a/x.ts'))).toEqual([
      'st is-badge M',
      'chg-ico',
      'p',
      'n',
      'row-act ico',
    ]);
  });
});

/* ==================================================================== *
 * 2. 点线连续 + 引导线可见度（P1-1 / P2-1 修复后的护栏）
 * ==================================================================== */

describe('点线连续性：行高与点距必须整除（相位不抖动）', () => {
  it('.chg-guide 的几何契约：绝对定位、上下贴边、1px 点 / 5px 周期 / 专用色令牌', () => {
    const guide = ruleBody('.chg-guide');
    expect(declaredValue(guide, 'position')).toBe('absolute');
    expect(declaredValue(guide, 'top')).toBe('0');
    expect(declaredValue(guide, 'bottom')).toBe('0');
    expect(declaredValue(guide, 'width')).toBe('1px');
    expect(declaredValue(guide, 'pointer-events')).toBe('none');
    // P2-1：周期 5px（30 ÷ 5 整除），不再是 4px
    expect(declaredValue(guide, 'background-size')).toBe('1px 5px');
    expect(declaredValue(guide, 'background-repeat')).toBe('repeat-y');
    // P1-1：颜色必须走专用令牌；`--border-strong` 浅色下只有 1.40:1，复用它等于没画
    const image = declaredValue(guide, 'background-image') ?? '';
    expect(image).toContain('var(--chg-guide)');
    expect(image).not.toContain('var(--border-strong)');

    // 行高（虚拟化也按它算）+ 定位上下文
    // v0.3.18：行高与内边距搬进共用的几何基类 `.list-row`（详情文件行也带它），
    // `.chg-row` 只剩 `gap` 与 `position` —— 所以两端分别读各自的来源。
    expect(declaredValue(ruleBody('.list-row'), 'height')).toBe('30px');
    expect(declaredValue(ruleBody('.chg-row'), 'position')).toBe('relative');
  });

  /**
   * 断口数学**从样式表里读**，不在测试里写死 30 / 5。
   *
   * 上一版这里把 `period = 4` 硬编码，结果工程师把 CSS 改成 5px 之后这条用例
   * 仍然「绿」——绿得毫无意义。现在改成一端读 `.list-row { height }`（v0.3.18：
   * 行高与其它列表行共用，`.chg-row` 本身不再声明它）、另一端读
   * `.chg-guide { background-size }`，于是**任何一侧单独变化都会红**：
   * 只要行高不是周期的整数倍，相位就会每行漂，边界断口必然 ≠ 行内点距。
   */
  it('从 CSS 读出行高与周期：整除 ⇒ 行末断口 == 行内点距（不存在相位抖动）', () => {
    const rowHeight = Number(/^([\d.]+)px$/.exec(declaredValue(ruleBody('.list-row'), 'height') ?? '')?.[1]);
    const size = (declaredValue(ruleBody('.chg-guide'), 'background-size') ?? '').split(/\s+/);
    const dots = size[1] as string | undefined;
    const period = Number(/^([\d.]+)px$/.exec(dots ?? '')?.[1]);

    expect(rowHeight).toBe(30);
    expect(period).toBeGreaterThan(0);
    // 核心不变量：行高必须被周期整除（这就是「相位不抖」的全部条件）
    expect(rowHeight % period, `行高 ${rowHeight} 不是周期 ${period} 的整数倍 → 相邻行相位会漂`).toBe(0);

    const dot = 1;
    const innerGap = period - dot;
    const last = rowHeight - period; // 行内最后一个点（背景从行首重复）
    const boundaryGap = rowHeight - last - dot; // 行末点 → 下一行首点

    expect(last).toBe(25); // 30 - 5
    expect(innerGap).toBe(4); // 1px 实 / 4px 停
    // 边界与行内**完全一致**：整条点线是均匀的 5px 节奏，没有「密一下」
    expect(boundaryGap).toBe(innerGap);
    // 占空比 20%：比 4px 时代（25%）略淡，靠 --chg-guide 提亮抵消（下面那条守）
    expect(dot / period).toBeCloseTo(0.2, 5);
  });
});

describe('引导线可见度：--chg-guide 在两套主题下都够亮（P1-1）', () => {
  it('深色 / 浅色各有一条专用令牌，且对 --bg 的对比度都 ≥ 2:1', () => {
    for (const theme of ['dark', 'light'] as const) {
      const guide = themeToken(theme, '--chg-guide');
      const bg = themeToken(theme, '--bg');
      const ratio = contrast(guide, bg);
      // 浅色旧值是 --border-strong #d8dae0 = 1.40:1（几乎不可见）；2:1 是这条线的下限
      expect(ratio, `${theme} 主题：${guide} 压 ${bg} 只有 ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(2);
    }
    // 浅色不能再退回描边那档灰（1.40:1）
    expect(themeToken('light', '--chg-guide')).not.toBe(themeToken('light', '--border-strong'));
  });

  /**
   * **hover 行才是这条线的最低亮度**，也是这次从 `#aab0bb` 换到 `#a4aab5` 的唯一理由。
   *
   * `#aab0bb` 压白底 2.18 是达标的，但压 `.chg-row:hover` 的 `--bg-hover` 只有 1.96 ——
   * 鼠标扫过列表时线会变淡，恰恰是最需要看清层级的时刻。所以门槛按 **hover 行** 定 2.1，
   * 白底那一档必然更高（2.34），只测白底等于没测到这条理由。
   */
  it('浅色 hover 行（--bg-hover）上的对比度 ≥ 2.1:1（换掉 #aab0bb 的理由）', () => {
    const ratio = contrast(themeToken('light', '--chg-guide'), themeToken('light', '--bg-hover'));
    expect(ratio, `hover 行只有 ${ratio.toFixed(2)}:1 —— 鼠标扫过时引导线会看不见`).toBeGreaterThanOrEqual(2.1);
  });

  /**
   * 反证：**描边灰不能当引导线用**。
   *
   * 这条钉的是「为什么必须单开一个令牌」而不是「某个具体颜色」：`--border-strong`
   * 是 1px 实线描边的合理值，但点线只有 20% 占空比、墨量再打两折 → 实际等于没画。
   * 哪天有人为了「少一个令牌」把它换回去，这条会红。
   *
   * 阈值取 2.1（引导线自己的门槛）而不是写死一个比值：2026-11-10 降亮后
   * `--border-strong` 压新画布从 1.40 升到 1.63，但离 2.1 仍差 0.47 —— 结论没变，
   * 变的是那个不该被钉死的数字。
   */
  it('浅色 --border-strong 够不上引导线（所以它不能复用）', () => {
    const border = contrast(themeToken('light', '--border-strong'), themeToken('light', '--bg'));
    expect(border, `--border-strong 已经亮到 ${border.toFixed(2)}:1，上面的理由不再成立`).toBeLessThan(2.1);
    // 与专用令牌的差距也要足够大，否则「单开令牌」就没意义了
    const guide = contrast(themeToken('light', '--chg-guide'), themeToken('light', '--bg'));
    expect(guide).toBeGreaterThan(border * 1.5);
  });
});

/* ==================================================================== *
 * 3. 根节点
 * ==================================================================== */

describe('根行（仓库文件夹名）', () => {
  it('空列表不产生幽灵根行（树模式 + 工作区干净）', async () => {
    await openChanges([]);
    useTree();

    const { container } = render(<ChangeList />);
    expect(container.querySelector('.chg-dir')).toBeNull();
    expect(container.querySelector('.chg-dir.is-root')).toBeNull();
    // 空态文案照旧
    expect(container.querySelector('.chg-empty')?.textContent).toContain('工作区干净');
  });

  it('根行的可访问性与文案：role=button / aria-expanded / 气泡带仓库名与统计', async () => {
    await openChanges([change('src/a.ts', false), change('b.md', false)]);
    useTree();

    // v0.5：目录行的原生 `title` 换成自绘气泡（在 memo 的 `DirRow` **内部**展开，
    // 父组件传的仍是字符串 prop —— 浅比较不受影响）
    const { container } = render(
      <>
        <ChangeList />
        <TooltipLayer />
      </>,
    );
    const root = row(container, '');
    expect(root.classList.contains('is-root')).toBe(true);
    expect(root.getAttribute('role')).toBe('button');
    expect(root.getAttribute('tabindex')).toBe('0');
    // 展开态 → true；折叠后必须翻成 false（读屏靠它播报状态）
    expect(root.getAttribute('aria-expanded')).toBe('true');
    expect(root.getAttribute('title')).toBeNull();

    fireEvent.mouseOver(root);
    const bubble = await waitFor(() => screen.getByRole('tooltip'));
    const text = `${bubble.querySelector('.ti-t')?.textContent ?? ''} ${
      bubble.querySelector('.ti-d')?.textContent ?? ''
    }`;
    expect(text).toContain('fake-repo'); // 不是空串 / 不是哨兵
    expect(text).toContain('2 个文件');
    expect(text).toContain('点击折叠');
  });

  it('根行不画引导线、不挂角标与行内按钮（目录行干净）', async () => {
    await openChanges([change('src/a.ts', false)]);
    useTree();

    const { container } = render(<ChangeList />);
    const root = row(container, '');

    // 需求 ⑤：目录行只剩「caret + 类型图标 + 名字」
    expect(root.querySelectorAll('[data-guide]')).toHaveLength(0);
    expect(root.querySelector('.g-count')).toBeNull();
    expect(root.querySelector('.n')).toBeNull();
    expect(root.querySelector('.row-act')).toBeNull();
    expect(root.querySelector('.st')).toBeNull();
    /*
     * 结构：caret + 类型图标 + .p 三个（元素层面）子节点。
     *
     * v0.1.0 加了 `chg-ico`（文件夹图标）：此前目录行和文件行在形状上没有任何区别，
     * 整片读起来像表格。图标是「这是一棵可展开的树」的唯一形状证据，属于结构契约
     * 的一部分 —— 所以这条断言要一起演进，而不是放宽成「子节点任意」。
     */
    const elementChildren = Array.from(root.children).filter(
      (node) => !node.hasAttribute('data-guide'),
    );
    expect(elementChildren.map((node) => node.className)).toEqual([
      'chg-caret',
      'chg-ico is-dir',
      'p',
    ]);
    expect(root.textContent).toBe('fake-repo');
  });

  /**
   * P2-5：哨兵折叠标记不能再是「粘性」的。
   *
   * `CHG_ROOT_PATH`（空串）只在树视图里有意义；平铺模式下用户既看不到也点不开它。
   * 如果切平铺时不清掉，切回树就只剩一行根节点 —— 第一反应是「树坏了」。
   * 这里走完整的用户路径：折根 → 切平铺 → 再切回树，必须看到展开的树；
   * 同时真实目录的折叠记忆**不能**被一起清掉（那是用户真点出来的）。
   */
  it('折叠根 → 切平铺 → 切回树：根自动展开，但真实目录的折叠记忆保留（P2-5）', async () => {
    await openChanges([change('src/a.ts', false), change('docs/b.md', false)]);
    useTree();

    const { container } = render(<ChangeList />);
    // 先真折叠一个子目录（这是"用户点出来的"，必须留住）
    await userEvent.click(row(container, 'src'));
    // 再折叠根：整棵树收起
    await userEvent.click(row(container, ''));
    expect(container.querySelectorAll('.chg-rows .chg-dir')).toHaveLength(1);
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual(['src', '']);

    const toggle = container.querySelector<HTMLElement>('.chg-view-btn[data-pane="unstaged"]');
    await userEvent.click(toggle as HTMLElement); // → 平铺
    await userEvent.click(toggle as HTMLElement); // → 树

    // 根已展开：两个目录行 + 文件行都回来了（docs/b.md 可见）
    expect(container.querySelector('[data-path="docs/b.md"]')).not.toBeNull();
    expect(row(container, '')).toHaveAttribute('aria-expanded', 'true');
    // 只清了哨兵，`src` 仍在折叠表里（它的文件依旧不显示）
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual(['src']);
    expect(container.querySelector('[data-path="src/a.ts"]')).toBeNull();
  });
});

/* ==================================================================== *
 * 4. 状态徽标
 * ==================================================================== */

describe('状态徽标（14×14 彩色方块）', () => {
  it('五种可达状态都有独立的 class，块里是图示；U 徽标出现在冲突置顶行', async () => {
    await openChanges([
      change('a.ts', false, 'A'),
      change('m.ts', false, 'M'),
      change('d.ts', false, 'D'),
      change('r.ts', false, 'R'),
      change('u.ts', false, 'U'),
    ]);

    const { container } = render(<ChangeList />);
    for (const [path, status, label] of [
      ['a.ts', 'A', '新增'],
      ['m.ts', 'M', '修改'],
      ['d.ts', 'D', '删除'],
      ['r.ts', 'R', '重命名'],
      ['u.ts', 'U', '冲突'],
    ] as const) {
      const badge = container.querySelector(`[data-path="${path}"] .st`);
      expect(badge?.classList.contains('is-badge'), `${path} 不是徽标`).toBe(true);
      expect(badge?.classList.contains(status), `${path} 缺状态类 ${status}`).toBe(true);
      // 字母已换成图示：不能再有文本节点
      expect(badge?.textContent, `${path} 徽标里仍有文本`).toBe('');
      expect(badge?.getAttribute('data-status'), `${path} 的 data-status 不对`).toBe(status);
      expect(badge?.getAttribute('aria-label'), `${path} 的 aria-label 不对`).toBe(label);
      expect(badge?.querySelector('svg'), `${path} 没有渲染图示`).not.toBeNull();
    }
    // 冲突行照旧置顶（不进树）
    expect(container.querySelector('.chg-pinned [data-path="u.ts"]')).not.toBeNull();
  });

  it('徽标尺寸：14×14 / 圆角 3 / 11px；`.st` 本体仍是 15px 宽（详情面板那两处没被撑开）', () => {
    const badge = ruleBody('.st.is-badge');
    expect(declaredValue(badge, 'width')).toBe('14px');
    expect(declaredValue(badge, 'height')).toBe('14px');
    expect(declaredValue(badge, 'border-radius')).toBe('3px');
    // 字号自 2026-11-06 起一律走令牌阶梯（--fs-xs = 11px），这里钉在「11px 那一档」
    expect(declaredValue(badge, 'font-size')).toBe('var(--fs-xs)');

    // `.st` 本体不改：它还被 DetailPanel 的两处复用
    const base = ruleBody('.st');
    expect(declaredValue(base, 'width')).toBe('15px');
    // `.st` 本体原为 10.5px；2026-11-06 收敛 0.5px 档位后与徽标同站 --fs-xs（11px）
    expect(declaredValue(base, 'font-size')).toBe('var(--fs-xs)');
    expect(declaredValue(base, 'height')).toBeNull();
    expect(declaredValue(base, 'border-radius')).toBeNull();
  });

  it('A / M / D / R 的生效配色与声明一致（级联胜者，不是「写了就算」）', () => {
    expect(effective(['st', 'is-badge', 'A'], 'background')).toBe('var(--add-bg)');
    expect(effective(['st', 'is-badge', 'A'], 'color')).toBe('var(--add)');
    expect(effective(['st', 'is-badge', 'M'], 'color')).toBe('var(--warn)');
    expect(effective(['st', 'is-badge', 'D'], 'background')).toBe('var(--del-bg)');
    expect(effective(['st', 'is-badge', 'D'], 'color')).toBe('var(--del)');
    expect(effective(['st', 'is-badge', 'R'], 'color')).toBe('var(--del)');
  });

  /**
   * P2-2：徽标 14px、目录行的 caret 只有 12px —— 同级下文件名会比目录名右移 2px。
   *
   * 修法是给徽标 `margin: 0 -1px`（左右各让 1px，**占位**回到 12），于是
   * 「caret 宽 + gap」== 「徽标占位 + gap」，两种行的文字左缘严格同起点。
   * 这里按盒模型算「占位宽度」，而不是断言某个具体写法：
   * 只要最终占位 == caret 宽度就算过，将来换成正负 padding 也一样成立。
   */
  it('同级下文件名与目录名同起点：徽标的占位宽度必须等于 caret 宽度（P2-2）', () => {
    const badge = ruleBody('.st.is-badge');
    const badgeWidth = Number(/^([\d.]+)px$/.exec(declaredValue(badge, 'width') ?? '')?.[1]);
    const margin = (declaredValue(badge, 'margin') ?? '').split(/\s+/);
    // `margin: 0 -1px` → ['0', '-1px']（两值语法：上下 / 左右）
    const horizontal = Math.abs(Number(/^(-?[\d.]+)px$/.exec(margin[1] ?? '')?.[1] ?? 'NaN'));
    expect(Number.isNaN(horizontal), `徽标没有可解析的水平 margin：${margin.join(' ')}`).toBe(false);

    const caretWidth = Number(/^([\d.]+)px$/.exec(declaredValue(ruleBody('.chg-caret'), 'width') ?? '')?.[1]);
    // 徽标是 border-box（全局 box-sizing），占位 = width + 左右 margin
    expect(badgeWidth - horizontal * 2).toBe(caretWidth);
    // gap 是同一个（.chg-row 上的一条），所以两边文字起点只差上面这一项
    expect(declaredValue(ruleBody('.chg-row'), 'gap')).toBe('9px');
  });

  /**
   * `U` 的生效字色必须是 `--del`（与 `D` / `R` 同一组「危险」语义）。
   *
   * 这条曾经是可疑点：后面还留着遗留的 `.st.U { color: var(--accent) }`，看起来
   * 会把它抢成蓝字。真正按级算过才发现不会 —— `.st.is-badge.U` 是**三个**类
   * (0,3,0)，`.st.U` 只有两个 (0,2,0)，权重高的赢，先后无关。用例保留在这里，
   * 是为了钉住「`.is-badge` 那三条必须继续写成三个类的复合选择器」：哪天有人
   * 为了去重把它简化成 `.is-badge.U`，U 徽标就会悄悄变蓝。
   */
  it('U 徽标的生效字色是 --del（三类的 .st.is-badge.U 压过后面的 .st.U）', () => {
    expect(effective(['st', 'is-badge', 'U'], 'background')).toBe('var(--del-bg)');
    expect(effective(['st', 'is-badge', 'U'], 'color')).toBe('var(--del)');
    // 与 D / R 同组：三种"危险"状态的字色必须一致
    const delColour = effective(['st', 'is-badge', 'D'], 'color');
    expect(effective(['st', 'is-badge', 'R'], 'color')).toBe(delColour);
    expect(effective(['st', 'is-badge', 'U'], 'color')).toBe(delColour);
  });
});

/* ==================================================================== *
 * 5. 长名截断（树 / 平铺共用同一套）
 * ==================================================================== */

describe('长文件名截断：两种模式都生效', () => {
  /**
   * v0.3.19：`.chg-row .p` 这条升进了共用的几何基类（`.list-row .p`）—— 详情面板的文件行
   * 也要同一套省略号，两处各写一份迟早会漂。断言本身一个字没改，只换了选择器。
   */
  it('.list-row .p 有 min-width:0 + ellipsis；目录行没有另起一套宽度规则', () => {
    const path = ruleBody('.list-row .p');
    expect(declaredValue(path, 'min-width')).toBe('0');
    expect(declaredValue(path, 'overflow')).toBe('hidden');
    expect(declaredValue(path, 'text-overflow')).toBe('ellipsis');
    expect(declaredValue(path, 'white-space')).toBe('nowrap');

    // 目录行的 `.p` 只改字体与配色，不许（再一次）写宽度/溢出，否则两套会漂
    const dirPath = ruleBody('.chg-row.chg-dir .p');
    for (const prop of ['min-width', 'width', 'overflow', 'text-overflow', 'white-space', 'flex']) {
      expect(declaredValue(dirPath, prop), `目录行 .p 不该再写 ${prop}`).toBeNull();
    }
  });

  it('树里是裸文件名、平铺带前缀（同一份文件，两种渲染）', async () => {
    await openChanges([change('src/deep/a-really-long-file-name-for-truncation.ts', false)]);

    const flat = render(<ChangeList />);
    const flatPath = flat.container.querySelector('[data-path="src/deep/a-really-long-file-name-for-truncation.ts"] .p');
    expect(flatPath?.querySelector('.dir')?.textContent).toBe('src/deep/');
    expect(flatPath?.textContent).toBe('src/deep/a-really-long-file-name-for-truncation.ts');
    flat.unmount();

    useTree();
    const tree = render(<ChangeList />);
    const treePath = tree.container.querySelector('.chg-rows [data-path="src/deep/a-really-long-file-name-for-truncation.ts"] .p');
    expect(treePath?.querySelector('.dir')).toBeNull();
    expect(treePath?.textContent).toBe('a-really-long-file-name-for-truncation.ts');
    // 目录名在目录行上（`src/deep` 单链压缩成一行）
    expect(tree.container.querySelector('.chg-dir[data-path="src/deep"]')?.textContent).toBe('src/deep');
  });
});

/* ==================================================================== *
 * 6. 竖线真的没了（反作弊：不许用别的属性补回来）
 * ==================================================================== */

describe('工具栏 caret 上的 1px 竖线已彻底删除', () => {
  it('样式表里没有任何 `.tool-caret` 的 ::before / ::after 规则', () => {
    const pseudo = rules
      .filter((rule) => rule.selector.includes('.tool-caret'))
      .filter((rule) => /::(?:before|after)/.test(rule.selector))
      .map((rule) => rule.selector);
    expect(pseudo).toEqual([]);
    // 连字符串都不许留（防止被注释掉一半的规则复活）
    expect(code).not.toContain('.tool-caret::before');
    expect(code).not.toContain('.tool-caret::after');
  });

  it('也没有靠 border / box-shadow / background-image / outline 变相补回那条线', () => {
    const body = ruleBody('.tool-caret');
    for (const prop of [
      'border-left',
      'border-right',
      'border-inline-start',
      'border-inline-end',
      'border-image',
      'box-shadow',
      'background-image',
      'outline',
    ]) {
      expect(declaredValue(body, prop), `.tool-caret 不许写 ${prop}`).toBeNull();
    }
    expect(declaredValue(body, 'border')).toBe('0');

    // 外层分裂容器同样不许画接缝
    const split = ruleBody('.tool-split');
    for (const prop of ['border', 'border-left', 'border-right', 'box-shadow', 'background-image']) {
      expect(declaredValue(split, prop), `.tool-split 不许写 ${prop}`).toBeNull();
    }
    // 主按钮右侧那条边也不许复活
    const main = ruleBody('.tool-split > .btn.tool-2l');
    expect(declaredValue(main, 'border-right')).toBeNull();
  });

  it('该保留的四件事还在：32px 宽 / 高度跟随 / 不铺独立底色 / 箭头翻转', () => {
    expect(declaredValue(ruleBody('.tool-caret'), 'width')).toBe('32px');
    // 不再需要定位上下文（没有装饰要定位了）
    expect(declaredValue(ruleBody('.tool-caret'), 'position')).toBeNull();
    /*
     * v0.2.3：原来这两条钉的是「hover 铺 --bg-hover」「展开铺 --bg-active」。
     * 现在整颗按钮由 `.tool-split` 统一铺底色（基态 --bg-split / 悬停 --bg-hover），
     * caret 再自己上色就会切出一块异色，看着像没和按钮对齐 —— 所以反过来钉「不铺」。
     */
    expect(declaredValue(ruleBody('.tool-caret'), 'background')).toBe('transparent');
    expect(
      declaredValue(ruleBody('.tool-caret[aria-expanded="true"]'), 'background'),
    ).toBeNull();
    expect(declaredValue(ruleBody('.tool-caret[aria-expanded="true"] svg'), 'transform')).toBe(
      'rotate(-90deg)',
    );
  });
});
