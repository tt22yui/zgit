// @vitest-environment jsdom
/**
 * v0.3.18 · 两处「文件列表」的对齐（三件事，一条提交里做完）。
 *
 * ① **变更列表**：树 / 平铺切换按钮挪到组头**最左**（在组名之前）；
 *    **v0.4.4 已反转**：「全部展开 / 全部收起」随视图切换一起放左侧并图标化 ——
 *    v0.3.18 那条「批量动作留在右侧、别顺手搬走」的口径作废；右侧动作区此后只剩
 *    「整组进出暂存区」一颗。空框仍然不渲染切换按钮（也不渲染折叠按钮）。
 * ② **详情面板**：切换按钮从文字换成图标（`IconTree` / `IconFlat`，与变更列表同一对），
 *    位置**仍在标题行最右**；只有一个文件时不渲染。
 * ③ **行几何**：`.chg-row` / `.d-file` / `.d-dir-row` 共用基类 `.list-row` ——
 *    这一组钉住「共用」本身：基类里有几何，具体类里**一个都不许再写**（扫全表，
 *    含组合 / 后代 / `@media` 内层），否则以后只改一边照样能漂（这正是这次要修的
 *    bug 形态）。
 * ④ **树状层级 + 贮藏分支**（QA 复核补的）：详情的树状文件行按 16px/级右移一级
 *    （与变更树同一步长）；贮藏详情的标题行没有切换按钮，但文件行照样是同一套几何。
 *
 * jsdom 不跑 CSS，几何只能读样式表；解析骨架照抄
 * `DetailPanel.commitBox.css.test.ts`（剥注释 → 顺序扫规则 → 记录 at-rule）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ChangeList } from '../ChangeList';
import { TooltipLayer } from '../Tooltip';
import { DetailPanel } from '../DetailPanel';
import { change, installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

/* ==================================================================== *
 * styles.css 的最小解析（骨架同 `DetailPanel.commitBox.css.test.ts`）
 * ==================================================================== */

const cssPath = resolve(process.cwd(), 'src/styles.css');
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里写的 `30px` / `0 10px` 是在解释历史，不是样式。 */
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

/** 某选择器在**全部顶层规则**里的声明体拼起来（同一条规则可能补了第二遍，如 A6 的过渡）。 */
function bodies(selector: string): string {
  return rules
    .filter((item) => item.selector === selector && item.media === null)
    .map((item) => item.body)
    .join('\n');
}

/** 取某条**顶层**规则（`@media` 里的同名覆盖不算，避免拿到窄屏那套值）。 */
function ruleBody(selector: string): string {
  const rule = rules.find((item) => item.selector === selector && item.media === null);
  expect(rule, `找不到规则：${selector}`).not.toBeUndefined();
  return (rule as Rule).body;
}

/** 样式表里是否存在「选择器含这一段」的规则（`@media` 内层也算）。 */
function selectorMentions(fragment: string): boolean {
  return rules.some((rule) => rule.selector.includes(fragment));
}

/** 二维简写（`padding` / `margin`）的**左右**值：`0 10px` → `10px`。 */
function shorthandX(body: string, prop: string): string | null {
  const raw = declaredValue(body, prop);
  if (raw === null) {
    return null;
  }
  const parts = raw.split(/\s+/);
  return parts.length === 1 ? (parts[0] as string) : (parts[1] as string);
}

/** 去掉 `px` 后缀的数字（`10px` → 10）。 */
function px(value: string | null): number | null {
  const match = /^(-?[\d.]+)px$/.exec(value ?? '');
  return match === null ? null : Number(match[1]);
}

/* -------------------------------------------------------------------- *
 * store / mock 脚手架（沿用 `ChangeList.splitTree.test.tsx`）
 * -------------------------------------------------------------------- */

function resetStore(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    env: 'ready',
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    commitDetail: null,
    /* 贮藏分支（P-6 用）：不重置的话上一个用例开的贮藏会漏到下一个 */
    stash: null,
    stashList: [],
    stashDetail: null,
    view: 'changes',
    filter: null,
    sel: [],
    fold: {},
    chgCollapsed: { unstaged: [], staged: [] },
    busy: null,
    toasts: [],
    detailLoading: false,
    activeFile: null,
    fileScope: null,
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('changes');
  });
}

beforeEach(() => {
  resetStore();
});

/** 造一个提交详情（`paths` 决定文件清单，第一个进 `fileScope`）。 */
function seedDetail(paths: string[]): void {
  const hash = 'abc1234';
  useAppStore.setState({
    view: 'history',
    commit: hash,
    commitDetail: {
      commit: {
        hash,
        shortHash: 'abc1234',
        msg: 'feat: 两个文件',
        author: 'tester',
        authorEmail: 't@example.com',
        ts: '2026-11-20T09:00:00+08:00',
        parents: [],
        isMerge: false,
        unpushed: false,
      },
      body: '',
      files: paths.map((path) => ({
        path,
        origPath: null,
        status: 'M' as const,
        add: 3,
        del: 1,
        binary: false,
        staged: false,
      })),
    },
    fileScope: paths[0] ?? null,
    activeFile: null,
  });
}

/* ==================================================================== *
 * ① 变更列表：视图切换按钮在组头最左
 * ==================================================================== */

describe('① 变更列表 · 视图切换按钮在组头最左', () => {
  it('两个框的 `.chg-group-title` 第一个元素都是切换按钮，且含图标', async () => {
    installMockGit({ files: [change('src/app/a.ts', false), change('lib/b.ts', true)] });
    await openRepo();
    render(<ChangeList />);

    for (const pane of ['is-unstaged', 'is-staged']) {
      const title = document.querySelector(`.chg-pane.${pane} .chg-group-title`);
      expect(title, `${pane} 的组头`).not.toBeNull();
      const first = (title as HTMLElement).firstElementChild as HTMLElement | null;
      expect(first?.className, `${pane} 组头的第一个元素`).toContain('chg-view-btn');
      // 图标按钮：读屏名字 + 真有一颗 svg（不再是文字）
      expect(first?.getAttribute('aria-label')).toBe('切换为树视图');
      expect(first?.querySelector('svg')).not.toBeNull();
      expect(first?.textContent).toBe('');
    }
  });

  it('组名排在切换按钮之后（按钮在 g-name 之前，不是之后）', async () => {
    installMockGit({ files: [change('src/app/a.ts', false)] });
    await openRepo();
    render(<ChangeList />);

    const title = document.querySelector('.chg-pane.is-unstaged .chg-group-title') as HTMLElement;
    const order = [...title.children].map((node) => node.className);
    expect(order.indexOf('chg-view-btn')).toBe(0);
    expect(order.indexOf('g-name')).toBe(1);
  });

  /**
   * v0.4.4：这条用例是**有意的口径反转**（v0.3.18 时它断言的是「留在右侧」）。
   * 用户要求「『展开/收起』也放到左边去」+「也改成图标」：三颗按钮都是「这一列的
   * 呈现方式」，读成同一簇才连贯；右侧只剩「整组进出暂存区」那颗真·批量动作。
   * 所以这里改成钉住新位置（左侧 / 在 `.g-name` 之前 / 不在 `.chg-head-actions`）。
   */
  it('「展开 / 收起」在组头左侧、`.g-name` 之前，且不在右侧动作区（v0.4.4 反转）', async () => {
    installMockGit({ files: [change('src/app/a.ts', false), change('src/app/b.ts', false)] });
    await openRepo();
    render(<ChangeList />);

    // 先切到树视图（按钮现在是组头第一个元素）
    const toggle = document.querySelector<HTMLElement>('.chg-pane.is-unstaged .chg-view-btn');
    fireEvent.click(toggle as HTMLElement);

    const title = document.querySelector('.chg-pane.is-unstaged .chg-group-title') as HTMLElement;
    const expand = document.querySelector<HTMLElement>('[data-act="expand-all"]');
    const collapse = document.querySelector<HTMLElement>('[data-act="collapse-all"]');
    expect(expand).not.toBeNull();
    expect(collapse).not.toBeNull();

    // ① 不在右侧那一组里（这是 v0.3.18 那条契约的反面）
    expect(expand?.closest('.chg-head-actions')).toBeNull();
    expect(collapse?.closest('.chg-head-actions')).toBeNull();
    expect(document.querySelector('.chg-head-actions .chg-fold-btn')).toBeNull();
    expect(document.querySelector('.chg-head-actions .chg-view-btn')).toBeNull();

    // ② 在组头左侧、且在 `.g-name` 之前：整条顺序逐项对齐
    //    （视图切换 → 全部展开 → 全部收起 → 组名 → 计数 → 提示 → 右侧动作区）
    expect([...title.children].map((node) => node.className)).toEqual([
      'chg-view-btn',
      'chg-fold-btn',
      'chg-fold-btn',
      'g-name',
      'g-count',
      'g-hint',
      'chg-head-actions',
    ]);
    const nameIndex = [...title.children].indexOf(title.querySelector('.g-name') as Element);
    expect([...title.children].indexOf(expand as Element)).toBeLessThan(nameIndex);
    expect([...title.children].indexOf(collapse as Element)).toBeLessThan(nameIndex);

    // ③ 右侧那一组此后只剩一颗：整组进出暂存区
    const actions = [...(title.querySelector('.chg-head-actions') as HTMLElement).children];
    expect(actions).toHaveLength(1);
    expect(actions[0]?.getAttribute('aria-label')).toBe('全部暂存');
  });

  /**
   * 图标化（v0.4.4）：两颗按钮里**一个字都没有**，可读名字全在 `aria-label` / `title` 上，
   * 定位锚点 `data-act` / `data-pane` 保留（多个契约测试靠它们取节点）。
   */
  it('两颗折叠按钮是纯图标：无文字、有 svg、`aria-label` / 气泡说明 / `data-act` 齐全', async () => {
    installMockGit({ files: [change('src/app/a.ts', false), change('src/app/b.ts', false)] });
    await openRepo();
    // v0.3.18：原生 `title` 换成自绘 tooltip，要挂气泡宿主才读得到文案
    render(
      <>
        <ChangeList />
        <TooltipLayer />
      </>,
    );
    fireEvent.click(document.querySelector<HTMLElement>('.chg-pane.is-unstaged .chg-view-btn') as HTMLElement);

    const expand = document.querySelector<HTMLElement>('[data-act="expand-all"]') as HTMLElement;
    const collapse = document.querySelector<HTMLElement>('[data-act="collapse-all"]') as HTMLElement;
    expect(expand).not.toBeNull();
    expect(collapse).not.toBeNull();

    // 文字按钮 → 图标按钮：textContent 必须为空，形状靠内联 svg（不是字体图标）
    expect(expand.textContent).toBe('');
    expect(collapse.textContent).toBe('');
    expect(expand.querySelector('svg')).not.toBeNull();
    expect(collapse.querySelector('svg')).not.toBeNull();

    // 读屏 / 鼠标提示（图标按钮没有文字，这两个是唯一入口）
    expect(expand.getAttribute('aria-label')).toBe('全部展开未暂存的目录');
    expect(collapse.getAttribute('aria-label')).toBe('全部收起未暂存的目录');
    // 原生 title 已经不再挂（否则会和自绘气泡叠成两个），文案改由气泡承担
    expect(expand.getAttribute('title')).toBeNull();
    expect(collapse.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(expand);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('全部展开目录');
    });
    fireEvent.mouseOver(collapse);
    await waitFor(() => {
      const bubble = screen.getByRole('tooltip');
      expect(bubble.querySelector('.ti-t')).toHaveTextContent('全部收起目录');
      expect(bubble.querySelector('.ti-d')).toHaveTextContent('只留文件');
    });

    // 定位锚点保留
    expect(expand.getAttribute('data-pane')).toBe('unstaged');
    expect(collapse.getAttribute('data-pane')).toBe('unstaged');

    // 字形：两颗**方向相反**（`d` 不同即可，别写成「互为镜像」——两颗各自都关于 y=7
    // 对称，`mirror(Unfold) === Unfold`，那条判据恒不成立；方向由「①附」按尖端位置判），
    // 且都与右侧「三支箭头」不同 —— 同一行相距不到 30px，画成同一族就必然读混。
    const foldOut = expand.querySelector('svg path')?.getAttribute('d');
    const foldIn = collapse.querySelector('svg path')?.getAttribute('d');
    expect(foldOut).toBeTruthy();
    expect(foldIn).toBeTruthy();
    expect(foldIn).not.toBe(foldOut);
    const bulk = document
      .querySelector('.chg-pane.is-unstaged .chg-head-actions .chg-bulk svg path')
      ?.getAttribute('d');
    expect(bulk).toBeTruthy();
    expect([foldOut, foldIn]).not.toContain(bulk);
    // 只留折线、不画竖杆：三支批量箭头的关键是「长竖杆」，折叠图标里一条都没有
    expect((foldOut as string).match(/[vV]/) ?? []).toHaveLength(0);
    expect((foldIn as string).match(/[vV]/) ?? []).toHaveLength(0);
  });

  /**
   * 可访问名 / 键盘（QA v0.4.4 补的覆盖缺口）：图标按钮里一个字都没有，
   * `aria-label` 是读屏与自动化唯一的入口 —— 所以这里用 **role + name** 取节点
   * （上一条用例读的是属性，属性写错成装饰性文案也照样过），顺带钉住三条键盘前提：
   * 原生 `button`、没有 `tabindex="-1"`、没有开关态（`aria-pressed`）与 `disabled`。
   */
  it('折叠按钮可用 role + aria-label 取到，且是原生 button（可聚焦 / 无开关态 / 未禁用）', async () => {
    installMockGit({ files: [change('src/app/a.ts', false), change('src/app/b.ts', false)] });
    await openRepo();
    render(<ChangeList />);
    fireEvent.click(document.querySelector<HTMLElement>('.chg-pane.is-unstaged .chg-view-btn') as HTMLElement);

    const expand = screen.getByRole('button', { name: '全部展开未暂存的目录' });
    const collapse = screen.getByRole('button', { name: '全部收起未暂存的目录' });
    for (const btn of [expand, collapse]) {
      expect(btn.tagName).toBe('BUTTON');
      expect(btn.getAttribute('type')).toBe('button');
      expect(btn.hasAttribute('tabindex')).toBe(false);
      expect(btn.tabIndex).toBe(0);
      // 折叠按钮是**动作**不是开关：既没有按下态，也不该被赋予禁用语义
      expect(btn.hasAttribute('aria-pressed')).toBe(false);
      expect(btn.hasAttribute('disabled')).toBe(false);
    }

    // 键盘：原生 button 的隐式激活（Enter）必须能真的改到折叠集合
    const user = userEvent.setup();
    collapse.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(useAppStore.getState().chgCollapsed.unstaged.length).toBeGreaterThan(0);
    });
  });

  it('空框不渲染切换按钮（没有行可分组，切了也没变化）', async () => {
    // 全部暂存 → 未暂存框为空
    installMockGit({ files: [change('src/app/a.ts', true)] });
    await openRepo();
    render(<ChangeList />);

    const emptyTitle = document.querySelector('.chg-pane.is-empty .chg-group-title') as HTMLElement;
    expect(emptyTitle.querySelector('.chg-view-btn')).toBeNull();
    // 组头第一个元素退回组名
    expect((emptyTitle.firstElementChild as HTMLElement).className).toBe('g-name');
    // 另一个框（有内容）仍然有
    expect(document.querySelector('.chg-pane.is-staged .chg-view-btn')).not.toBeNull();
  });
});

/* ==================================================================== *
 * ①附 · 折叠图标的几何守卫（QA v0.4.4 round 2 补的，round 1 栽过一次）
 * ==================================================================== */

/**
 * 为什么要有这一组：v0.4.4 第一版的 `IconUnfoldAll` 把两个 chevron 的开口放到
 * 6.5 / 7.5（间距 g = 1.0）而线宽是 1.3 —— 中心线间距比线宽还窄，两条线的墨迹直接
 * 叠在一起，13px 下渲染成一颗闭合菱形。当时的复核是**放大 2× 看截图**：放大后抗锯齿
 * 把粘连糊成圆角，肉眼反而看不出来。所以这里不靠眼睛，直接从源码文本取 `d` 与
 * `strokeWidth` 算几何 —— **坐标不写进测试**，否则改源码时这条守卫不会红，等于没有。
 *
 * 判据（两条折线互不粘连的底线）：
 *   `两条折线的中心线最近距离 − strokeWidth ≥ 1.5 单位`
 * round cap/join 下，笔画外扩 `strokeWidth/2`，所以这个式子就是**墨迹净空**。
 * 1.5 单位在 13px 渲染下约 1.4px，正好是「隔着 1 个干净像素」的下限。
 */

const chgSource = readFileSync(resolve(process.cwd(), 'src/components/ChangeList.tsx'), 'utf8').replace(
  /\r\n/g,
  '\n',
);

interface IconPath {
  d: string;
  strokeWidth: number;
  /** viewBox 的宽高（本组图标都是 `0 0 N N`） */
  size: number;
}

/** 从源码文本里抠出某个图标函数的 `<path d>` / `strokeWidth` / `viewBox`。 */
function readIconPath(name: string): IconPath {
  const start = chgSource.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`源码里找不到 ${name}，守卫失效（函数被改名或删了？）`);
  const body = chgSource.slice(start, chgSource.indexOf('\n}', start));
  const d = body.match(/d="([^"]+)"/)?.[1];
  const strokeWidth = body.match(/strokeWidth="([\d.]+)"/)?.[1];
  const viewBox = body.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
  if (!d || !strokeWidth || !viewBox) {
    throw new Error(`${name} 的 d / strokeWidth / viewBox 取不到，解析器要跟着改`);
  }
  const [, w, h] = viewBox;
  if (w !== h) throw new Error(`${name} 的 viewBox 不是正方形：${w}×${h}`);
  return { d, strokeWidth: Number(strokeWidth), size: Number(w) };
}

type Point = [number, number];

/**
 * 把 `d` 拆成折线。只认**绝对** `M` / `L`（本组图标只用这两种）——
 * 遇到 `C` / `a` / 相对命令直接抛错，免得解析器悄悄漏掉一段还判「通过」。
 */
function readPolyline(d: string): Point[][] {
  const tokens = d.match(/[A-Za-z]|-?\d*\.?\d+/g) ?? [];
  const subpaths: Point[][] = [];
  let current: Point[] | null = null;
  let command = '';
  for (let i = 0; i < tokens.length; ) {
    const token = tokens[i] as string;
    if (/[A-Za-z]/.test(token)) {
      command = token;
      if (command !== 'M' && command !== 'L') {
        throw new Error(`图标解析器只认绝对 M / L，遇到 ${command}（改字形时先扩解析器）`);
      }
      i += 1;
      continue;
    }
    const point: Point = [Number(tokens[i]), Number(tokens[i + 1])];
    i += 2;
    if (command === 'M') {
      current = [point];
      subpaths.push(current);
      command = 'L'; // 隐式后续坐标是 lineto
    } else if (current) {
      current.push(point);
    } else {
      throw new Error('lineto 出现在 moveto 之前');
    }
  }
  return subpaths;
}

function segmentsOf(subpath: Point[]): Array<[Point, Point]> {
  return subpath.slice(1).map((point, index) => [subpath[index] as Point, point]);
}

/** 点到线段的距离。 */
function pointToSegment(p: Point, [a, b]: [Point, Point]): number {
  const [px, py] = p;
  const [ax, ay] = a;
  const [bx, by] = b;
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSq = dx * dx + dy * dy;
  const t =
    lengthSq === 0
      ? 0
      : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * 两条折线的**最小距离**（不是「最近顶点距离」——round 1 就是把顶点间距当成了
 * 平行线间距）。平面的两条线段之间的最短距离必在「某端点到对方线段」上取到，
 * 所以取四个「点→线段」距离的最小值即精确解。
 */
function distanceBetweenSubpaths(one: Point[], other: Point[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const a of segmentsOf(one)) {
    for (const b of segmentsOf(other)) {
      best = Math.min(
        best,
        pointToSegment(a[0], b),
        pointToSegment(a[1], b),
        pointToSegment(b[0], a),
        pointToSegment(b[1], a),
      );
    }
  }
  return best;
}

/** 墨迹包围盒（含线宽一半）。 */
function inkBox(subpaths: Point[][], strokeWidth: number): [number, number, number, number] {
  const half = strokeWidth / 2;
  const xs = subpaths.flat().map(([x]) => x);
  const ys = subpaths.flat().map(([, y]) => y);
  return [Math.min(...xs) - half, Math.min(...ys) - half, Math.max(...xs) + half, Math.max(...ys) + half];
}

/** 逐点比较两个折线集合是否同一组点（顺序无关）。 */
function samePoints(one: Point[][], other: Point[][]): boolean {
  const key = (subpaths: Point[][]) =>
    subpaths
      .flat()
      .map(([x, y]) => `${x.toFixed(3)},${y.toFixed(3)}`)
      .sort()
      .join(' ');
  return key(one) === key(other);
}

describe('①附 折叠图标的几何守卫（不靠截图，从源码文本算）', () => {
  const unfold = readIconPath('IconUnfoldAll');
  const fold = readIconPath('IconFoldAll');
  const unfoldLines = readPolyline(unfold.d);
  const foldLines = readPolyline(fold.d);

  it('解析器拿到的确是「两颗 × 两条 chevron」（共 4 段折线，各 2 个拐点）', () => {
    expect(unfoldLines).toHaveLength(2);
    expect(foldLines).toHaveLength(2);
    for (const line of [...unfoldLines, ...foldLines]) {
      expect(line).toHaveLength(3); // 起点 / 尖端 / 终点
    }
  });

  it('中心线净空 ≥ 1.5 单位（两颗都要过，两种拓扑：平行线段最近 / 顶点最近）', () => {
    for (const [icon, lines] of [
      ['IconUnfoldAll', unfoldLines],
      ['IconFoldAll', foldLines],
    ] as const) {
      const centerDistance = distanceBetweenSubpaths(lines[0] as Point[], lines[1] as Point[]);
      const clearance = centerDistance - (icon === 'IconUnfoldAll' ? unfold : fold).strokeWidth;
      // 13px / viewBox 14 → 1 单位 = 13/14 px，1.5 单位 ≈ 1.39px
      expect(
        clearance,
        `${icon}: 中心线最近距离 ${centerDistance.toFixed(2)} 减去线宽后只剩 ${clearance.toFixed(2)} 单位`,
      ).toBeGreaterThanOrEqual(1.5);
    }
  });

  it('每颗内部的两个 chevron 互为 y=7 镜像，且两颗方向相反（张开 / 收拢）', () => {
    const mirrored = (lines: Point[][]) => lines.map((line) => line.map(([x, y]) => [x, 14 - y] as Point));
    for (const [icon, lines] of [
      ['IconUnfoldAll', unfoldLines],
      ['IconFoldAll', foldLines],
    ] as const) {
      // 上 chevron 的镜像应当正好是下 chevron（顺序无关）：两颗都上下对称，各自居中
      const flipped = mirrored(lines);
      expect(
        samePoints([lines[0] as Point[]], [flipped[1] as Point[]]) &&
          samePoints([lines[1] as Point[]], [flipped[0] as Point[]]),
        `${icon} 的上下两个 chevron 不是 y=7 镜像`,
      ).toBe(true);
    }

    /**
     * ⚠️ 方向**只能**靠「尖端相对开口的位置」判，不能靠「一颗是不是另一颗的镜像」判：
     * 两个字形本身都是 y=7 对称的，所以 `mirror(Unfold) === Unfold`、`mirror(Fold) === Fold`
     * ——「互为镜像」这个判据对它俩恒不成立（真按它写，通过的形态恰恰是两颗同向）。
     */
    const apexPointsOutward = (lines: Point[][]) =>
      lines.every((line) => {
        const [start, apex, end] = line as [Point, Point, Point];
        const armsY = (start[1] + end[1]) / 2;
        // 上面的 chevron 尖端朝上、下面的尖端朝下
        return start[1] < 7 ? apex[1] < armsY : apex[1] > armsY;
      });

    expect(apexPointsOutward(unfoldLines), '「全部展开」的两撇应向外张开').toBe(true);
    expect(apexPointsOutward(foldLines), '「全部收起」的两撇应向内收拢').toBe(false);
    // 不是同一颗（同一颗 = 两个按钮画同一个动作，用户无从分辨）
    expect(fold.d).not.toBe(unfold.d);
  });

  it('墨迹（含线宽一半）落在 viewBox 内，且线宽没有细到「靠变淡换分离」', () => {
    for (const [icon, path, lines] of [
      ['IconUnfoldAll', unfold, unfoldLines],
      ['IconFoldAll', fold, foldLines],
    ] as const) {
      const [x0, y0, x1, y1] = inkBox(lines, path.strokeWidth);
      expect(x0, `${icon} 左溢`).toBeGreaterThanOrEqual(0);
      expect(y0, `${icon} 上溢`).toBeGreaterThanOrEqual(0);
      expect(x1, `${icon} 右溢`).toBeLessThanOrEqual(path.size);
      expect(y1, `${icon} 下溢`).toBeLessThanOrEqual(path.size);
      // 1.1 单位在 13px 下 ≈ 1.02px：再细就压不住抗锯齿（round 1 的线条已经够细了）
      expect(path.strokeWidth, `${icon} 线宽过细，会靠变淡换净空`).toBeGreaterThanOrEqual(1.1);
    }
    // 两颗同档线宽：并排成簇，一颗粗一颗细立刻看得出来
    expect(fold.strokeWidth).toBe(unfold.strokeWidth);
  });
});

/* ==================================================================== *
 * ② 详情面板：图标按钮，位置仍在最右
 * ==================================================================== */

describe('② 详情面板 · 切换按钮换成图标（仍在标题行右侧）', () => {
  it('按钮是 `.d-files-title` 的最后一个元素，内容是一颗 svg 而不是「树状 / 平铺」', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    render(<DetailPanel />);

    const title = document.querySelector('.d-files-title') as HTMLElement;
    const last = title.lastElementChild as HTMLElement;
    expect(last.className).toContain('d-tree-btn');
    expect(last.querySelector('svg')).not.toBeNull();
    // 文字按钮已经拿掉：按钮里一个字都没有（名字走 aria-label / title）
    expect(last.textContent).toBe('');
    expect(last.getAttribute('aria-label')).toBe('切换为树视图');
    // 与变更列表组头那颗是同一个外观类（共用规则，不各写一份）
    expect(last.className).toContain('chg-view-btn');
    expect(last.getAttribute('aria-pressed')).toBe('false');
  });

  it('点一下：图标换成另一颗、`aria-pressed` 同步、位置不动（还是最后一个）', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    render(<DetailPanel />);

    const before = document
      .querySelector('.d-files-title .d-tree-btn svg path')
      ?.getAttribute('d');
    fireEvent.click(screen.getByRole('button', { name: '切换为树视图' }));
    await act(async () => {
      await Promise.resolve();
    });

    const btn = document.querySelector('.d-files-title .d-tree-btn') as HTMLElement;
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(btn.getAttribute('aria-label')).toBe('切换为平铺视图');
    const after = btn.querySelector('svg path')?.getAttribute('d');
    expect(after).not.toBe(before);
    // 位置不变：切树之后它仍然是标题行最后一个元素
    expect((document.querySelector('.d-files-title') as HTMLElement).lastElementChild).toBe(btn);
  });

  it('两处用的是**同一对图形**（不是各画一份）：变更列表与详情面板的 `path` 完全一致', async () => {
    installMockGit({ files: [change('src/app/a.ts', false)] });
    await openRepo();
    render(<ChangeList />);
    const listIcon = document
      .querySelector('.chg-pane.is-unstaged .chg-view-btn svg path')
      ?.getAttribute('d');
    expect(listIcon).toBeTruthy();

    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    render(<DetailPanel />);
    const detailIcon = document
      .querySelector('.d-files-title .d-tree-btn svg path')
      ?.getAttribute('d');
    expect(detailIcon).toBe(listIcon);
  });

  it('只有一个文件时仍然不渲染这个按钮（沿用 v0.3.17）', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts']);
    render(<DetailPanel />);
    expect(document.querySelector('.d-files-title .d-tree-btn')).toBeNull();
  });
});

/* ==================================================================== *
 * ③ 行几何共用 `.list-row`：基类里有，具体类里一个都不许再写
 * ==================================================================== */

describe('③ 行几何：`.list-row` 是唯一来源', () => {
  /** 几何属性：它们只该出现在基类里。 */
  const GEOMETRY = ['height', 'padding', 'padding-left', 'padding-right', 'margin', 'border-radius'];

  it('基类写死了 30px / `0 10px` / `0 4px` / 6px（与变更行原值一致）', () => {
    const base = bodies('.list-row');
    expect(declaredValue(base, 'height')).toBe('30px');
    expect(declaredValue(base, 'padding')).toBe('0 10px');
    expect(declaredValue(base, 'margin')).toBe('0 4px');
    expect(declaredValue(base, 'border-radius')).toBe('6px');
  });

  /**
   * QA P-4：原来这条只做**选择器全等**匹配 + 只扫顶层规则，于是
   * `.d-file.is-scope{height:27px}`、`.d-dir-group .d-file{padding-left:26px}`、
   * 或者 `@media` 里补一条，全都能溜过去 —— 守卫形同虚设。
   *
   * 现在改成「**主体**是这一行的任何规则都不许声明几何」，`@media` 内层照样扫。
   *
   * 为什么按「主体」（选择器最后一个复合选择器）而不是「选择器里出现过类名」：
   * 后者会把 `.chg-row .row-act { height: 20px }`（行内那颗暂存按钮）和
   * `.d-file .st.is-badge { margin: 0 1px 0 0 }`（状态槽补偿）也算成违规 ——
   * 它们画的是**行的子元素**，不是行的几何，按字面口径这条守卫会把正确的 CSS 判红。
   * 按主体判，`.d-dir-group .d-file { … }` 这种「靠后代选择器绕过」的写法一样抓得住
   * （主体就是 `.d-file`）；`::before` / `::after` 这类伪元素同理不算行本身。
   */
  it('主体是行的规则都不许声明几何（组合 / 后代 / @media 内层一并扫）', () => {
    const ROW = /\.(?:chg-row|d-file|d-dir-row)(?![\w-])/;
    /** 选择器主体：最后一个复合选择器（`a .d-file.is-scope:hover` → `.d-file.is-scope:hover`）。 */
    const subjectOf = (selector: string): string => {
      const parts = selector.split(/[\s>+~]+/).filter((part) => part !== '');
      return parts[parts.length - 1] ?? '';
    };

    const hits = rules.filter((rule) => {
      const subject = subjectOf(rule.selector);
      return ROW.test(subject) && !subject.includes('::');
    });

    /*
     * 自检：别因为正则写错而「零命中全绿」。
     *
     * v0.3.18（QA 复验）：这里原来只有一个**全局**计数 `hits.length > 5`。hits 里
     * `.d-dir-row` 只贡献 2 条 —— 哪天目录行改名或被合并进 `.d-file`，总数从 14 掉到 12
     * 仍然过得了 `> 5`，守卫就**静默地**不再覆盖目录行（红都不会红一下）。
     * 所以改成**三个类各自至少命中 1 条**：任何一个类的规则全丢了，这里立刻红。
     */
    const countOf = (className: string): number => {
      const single = new RegExp(`\\.${className}(?![\\w-])`);
      return hits.filter((rule) => single.test(subjectOf(rule.selector))).length;
    };
    const counts = {
      'chg-row': countOf('chg-row'),
      'd-file': countOf('d-file'),
      'd-dir-row': countOf('d-dir-row'),
    };
    expect(counts['chg-row'], '`.chg-row` 一条主体规则都没被扫到').toBeGreaterThan(0);
    expect(counts['d-file'], '`.d-file` 一条主体规则都没被扫到').toBeGreaterThan(0);
    expect(counts['d-dir-row'], '`.d-dir-row` 一条主体规则都没被扫到').toBeGreaterThan(0);
    // 总数下限保留（防「三个类各剩 1 条」这种极端塌缩）
    expect(hits.length).toBeGreaterThanOrEqual(13);

    const offenders: string[] = [];
    for (const rule of hits) {
      for (const prop of GEOMETRY) {
        if (declaredValue(rule.body, prop) !== null) {
          offenders.push(`${rule.selector} { ${prop} }${rule.media === null ? '' : `（${rule.media}）`}`);
        }
      }
    }
    expect(offenders, `这些规则把几何写回了具体类：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('悬停与选中也在基类里：两边同一套底色 + 1px 内描边', () => {
    expect(declaredValue(ruleBody('.list-row:hover'), 'background')).toBe('var(--bg-hover)');
    const selected = ruleBody('.list-row.is-sel');
    expect(declaredValue(selected, 'background')).toBe('var(--bg-active)');
    expect(declaredValue(selected, 'box-shadow')).toBe('inset 0 0 0 1px var(--accent-line)');
    // 具体类不许再各写一套悬停 / 选中底色
    for (const selector of ['.chg-row:hover', '.d-file:hover']) {
      expect(
        rules.some((rule) => rule.selector === selector && rule.media === null),
        `${selector} 不该再有单独一条`,
      ).toBe(false);
    }
  });

  it('`is-emph` 只加淡底与加粗，不再叠第二圈描边', () => {
    const emph = bodies('.d-file.is-scope.is-emph');
    expect(declaredValue(emph, 'background')).toBe('var(--accent-weak)');
    expect(declaredValue(emph, 'box-shadow')).toBeNull();
    expect(declaredValue(emph, 'border')).toBeNull();
    expect(declaredValue(bodies('.d-file.is-scope.is-emph .p'), 'font-weight')).toBe('600');
  });

  /**
   * QA P-5：上一版只断言 `border-radius` 的字面量是 `6px 0 0 6px`，而 P-1 的缺陷恰恰是
   * 「声明 6px、画出来只有 2px」—— 圆角被 2px 的盒宽钳制成 `f = min(L/S)`，字面量对、
   * 视觉是错的，断言空转。
   *
   * 现在断言的是**结果**：走 `inset` 阴影方案后，左条不再由伪元素画（没有盒子就没有
   * 钳制问题，阴影由规范裁在 border-radius 之内），所以
   * 1）`.d-file.is-scope` 不产生伪元素；2）它自己声明 `inset 2px 0 0`；
   * 3）同时选中时两条阴影**合并成一条**（1px 全周 + 2px 左条），不会互相覆盖。
   */
  it('`is-scope` 的 2px 左条用 `inset` 阴影（没有伪元素盒子，也就没有被钳制的圆角）', () => {
    // 1) 不许再有 `::before` 画左条（那正是露尖角的写法）
    expect(selectorMentions('.d-file.is-scope::before')).toBe(false);
    expect(selectorMentions('.d-file.is-scope::after')).toBe(false);

    // 2) 左条本身：2px、accent、inset（inset 阴影按规范被 border-radius 裁切）
    const bar = bodies('.d-file.is-scope');
    expect(declaredValue(bar, 'box-shadow')).toBe('inset 2px 0 0 var(--accent)');

    // 3) 与选中态同时命中：一条声明里两条阴影，左条不会把 1px 全周描边顶掉
    const both = ruleBody('.d-file.is-scope.is-sel');
    const shadow = declaredValue(both, 'box-shadow') ?? '';
    expect(shadow).toContain('inset 0 0 0 1px var(--accent-line)');
    expect(shadow).toContain('inset 2px 0 0 var(--accent)');
    expect(shadow.split(',').filter((part) => part.includes('inset'))).toHaveLength(2);

    // 底色仍由基类给（不要在这里又写一遍 --bg-active）
    expect(declaredValue(both, 'background')).toBeNull();
  });

  it('详情列路径左缘与 `.d-files-title` 对齐：`margin 4 + padding 10 == padding-left 14`', () => {
    const base = bodies('.list-row');
    const rowLeft = (px(shorthandX(base, 'margin')) ?? -1) + (px(shorthandX(base, 'padding')) ?? -1);
    expect(rowLeft).toBe(14);
    // 标题的左内边距是同一个数（两处都从 `.d-files` 的左缘算起）
    expect(px(shorthandX(ruleBody('.d-files-title'), 'padding'))).toBe(rowLeft);
  });

  it('渲染出来的行确实挂着基类（结构对得上样式，别看 CSS 全对、JSX 忘了加）', async () => {
    installMockGit({ files: [change('src/app/a.ts', false), change('src/app/b.ts', false)] });
    await openRepo();
    render(<ChangeList />);
    expect(document.querySelector('.chg-row')?.classList.contains('list-row')).toBe(true);

    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    render(<DetailPanel />);
    expect(document.querySelector('.d-file')?.classList.contains('list-row')).toBe(true);

    // 树状下的目录行同样带它（否则树里目录行会矮一截）
    // 注意：上面已经渲染了 `ChangeList`，这里必须按容器取按钮，`getByRole` 会撞名
    fireEvent.click(document.querySelector('.d-files-title .d-tree-btn') as HTMLElement);
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelector('.d-dir-row')?.classList.contains('list-row')).toBe(true);
  });
});

/* ==================================================================== *
 * ④ 详情树状视图的层级（QA P-3）+ 贮藏分支的覆盖盲区（QA P-6）
 * ==================================================================== */

describe('④ 详情树状的缩进与贮藏分支', () => {
  /**
   * QA P-3：行几何统一之后，目录行与文件行左缘齐平，「在哪个目录下」只剩 `▸/▾`
   * 与字号的 12px 文字错位。变更列表的树是 **16px/级**（`paddingLeft = 10 + depth*16`
   * 内联），详情照同一个做法补一级 —— 覆盖方式也一样：基类给 10px，树状时 JSX 内联覆盖。
   */
  it('树状下文件行右移一级（内联 26px），目录行停在基类的 10px', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    render(<DetailPanel />);

    // 平铺：内联 10px（= 基类值），于是 4px 外边距 + 10px = 14px，与标题左缘对齐
    const flat = document.querySelector('.d-file') as HTMLElement;
    expect(flat.style.paddingLeft).toBe('10px');

    fireEvent.click(document.querySelector('.d-files-title .d-tree-btn') as HTMLElement);
    await act(async () => {
      await Promise.resolve();
    });

    // 目录行不内联：交给 `.list-row` 的 10px
    const dirRow = document.querySelector('.d-dir-row') as HTMLElement;
    expect(dirRow).not.toBeNull();
    expect(dirRow.style.paddingLeft).toBe('');

    const nested = [...document.querySelectorAll<HTMLElement>('.d-file')];
    expect(nested).toHaveLength(2);
    for (const row of nested) {
      // 10 + 1 * 16，与 `ChangeList` 的 `CHG_PAD_X + depth * CHG_INDENT` 同一步长
      expect(row.style.paddingLeft).toBe('26px');
    }
  });

  /**
   * QA P-6：贮藏详情分支的 `.d-files` 用的是同一个 `FileRow`（样式必须跟着一起变），
   * 但它的标题行**没有**树状切换按钮（v0.3.17 起树视图只做在提交详情里）。
   * 这条把两件事一起钉住，免得以后有人「顺手」把按钮加过去、或把 `list-row` 漏掉。
   */
  it('贮藏详情：标题行不渲染切换按钮，但文件行照样挂 `list-row`（同一套几何）', async () => {
    installMockGit({});
    await openRepo();
    const stash = {
      index: 0,
      msg: 'WIP on main',
      branch: 'main',
      base: 'abc1234',
      ts: '2026-11-20T09:00:00+08:00',
      fileCount: 2,
    };
    useAppStore.setState({
      // 贮藏分支优先于提交详情（PRD §6.3），给个非 null 的 stash 就进去了
      stash: 0,
      stashList: [stash],
      stashDetail: {
        stash,
        files: ['src/app/a.ts', 'src/app/b.ts'].map((path) => ({
          path,
          origPath: null,
          status: 'M' as const,
          add: 3,
          del: 1,
          binary: false,
          staged: false,
        })),
      },
      fileScope: null,
      activeFile: null,
    });

    render(<DetailPanel />);

    const title = document.querySelector('.d-files-title') as HTMLElement;
    expect(title).not.toBeNull();
    expect(title.textContent).toContain('贮藏的文件');
    expect(title.querySelector('.d-tree-btn')).toBeNull();
    expect(title.querySelector('.chg-view-btn')).toBeNull();

    const rows = [...document.querySelectorAll<HTMLElement>('.d-file')];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.classList.contains('list-row')).toBe(true);
      // 贮藏分支恒为 depth 0
      expect(row.style.paddingLeft).toBe('10px');
    }
  });
});
