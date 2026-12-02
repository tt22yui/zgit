// @vitest-environment jsdom
/**
 * v0.3.19 · 详情面板的文件行要**长得像**变更列表的文件行。
 *
 * v0.3.18 已经把两处的**几何**统一了（30px 行高 / 圆角 / 内边距 / 选中描边），但长相
 * 还差三件：
 * ① 没有**文件类型图标**（`FileIcon` 只挂在变更行上）；
 * ② 路径是一整条文本，没有「目录（次要色）+ 文件名」的分段；
 * ③ 字体族是 `--mono`（等宽），变更行是 `--font`（UI 字体）。
 *
 * 于是这条把三件都钉住，外加两件容易被「顺手改坏」的事：
 * - 改名行必须**信息完整**（旧路径 → 新路径，两侧各自分段），不能只剩新路径；
 * - 树状视图的文件行同样有图标，且缩进（26px）没被破坏。
 *
 * CSS 契约放在最后（③ 那组）：样式搬进 `.list-row` 之后，**具体类里不许再声明字体族 /
 * 定宽槽**，否则两处又会各自漂回去。解析骨架同 `RowAlign.v0318.test.tsx`。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ChangeList } from '../ChangeList';
import { DetailPanel } from '../DetailPanel';
import { change, installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

/* -------------------------------------------------------------------- *
 * store 脚手架（沿用 `RowAlign.v0318.test.tsx`）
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

/**
 * 造一个提交详情。
 *
 * `files` 每项只写必要字段：`origPath` 缺省为 `null`（不是改名行）。
 */
function seedDetail(files: Array<{ path: string; origPath?: string | null }>): void {
  const hash = 'abc1234';
  useAppStore.setState({
    view: 'history',
    commit: hash,
    commitDetail: {
      commit: {
        hash,
        shortHash: 'abc1234',
        msg: 'feat: 详情文件行',
        author: 'tester',
        authorEmail: 't@example.com',
        ts: '2026-11-20T09:00:00+08:00',
        parents: [],
        isMerge: false,
        unpushed: false,
      },
      body: '',
      files: files.map((file) => ({
        path: file.path,
        origPath: file.origPath ?? null,
        status: (file.origPath === undefined || file.origPath === null ? 'M' : 'R') as 'M' | 'R',
        add: 3,
        del: 1,
        binary: false,
        staged: false,
      })),
    },
    fileScope: null,
    activeFile: null,
  });
}

/** 切到树状视图并等一拍（按钮写的是偏好，React 下一次渲染才生效）。 */
async function toTree(): Promise<void> {
  fireEvent.click(document.querySelector('.d-files-title .d-tree-btn') as HTMLElement);
  await act(async () => {
    await Promise.resolve();
  });
}

/* ==================================================================== *
 * ① 文件类型图标
 * ==================================================================== */

describe('① 详情文件行有文件类型图标', () => {
  it('每一行都有 `.chg-ico`（含一颗 svg），且不是目录图标', async () => {
    installMockGit({});
    await openRepo();
    seedDetail([{ path: 'src/app/a.ts' }, { path: 'docs/readme.md' }]);

    const { container } = render(<DetailPanel />);
    const rows = [...container.querySelectorAll<HTMLElement>('.d-files .d-file')];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const icon = row.querySelector('.chg-ico');
      expect(icon, `${row.textContent} 没有文件图标`).not.toBeNull();
      expect(icon?.classList.contains('is-dir')).toBe(false);
      expect(icon?.querySelectorAll('svg')).toHaveLength(1);
    }
  });

  /**
   * 图标真的**按扩展名**分类：`FileIcon` 是同一颗组件，所以直接对比两处的 `innerHTML`
   * —— 刻意不断言具体 SVG 的 `d`（图形哪天微调，这条不该红）；不同扩展名之间必须
   * 不一样，才能证明「不是随手塞了一颗固定图标」。
   */
  it('图标随扩展名变化，且与变更列表里同一个文件的图标是同一颗', async () => {
    installMockGit({ files: [change('src/a.ts', false), change('src/a.png', false)] });
    await openRepo();
    const list = render(<ChangeList />);
    const iconOf = (root: HTMLElement, selector: string): string => {
      const row = root.querySelector(selector) as HTMLElement;
      return (row.querySelector('.chg-ico') as HTMLElement).innerHTML;
    };
    const tsInList = iconOf(list.container, '.chg-row[data-path="src/a.ts"]');
    const pngInList = iconOf(list.container, '.chg-row[data-path="src/a.png"]');
    expect(tsInList).not.toBe(pngInList);

    seedDetail([{ path: 'src/a.ts' }, { path: 'src/a.png' }]);
    const detail = render(<DetailPanel />);
    const rows = [...detail.container.querySelectorAll<HTMLElement>('.d-files .d-file')];
    const iconOfRow = (row: HTMLElement): string =>
      (row.querySelector('.chg-ico') as HTMLElement).innerHTML;
    const tsRow = rows.find((row) => row.textContent?.includes('a.ts')) as HTMLElement;
    const pngRow = rows.find((row) => row.textContent?.includes('a.png')) as HTMLElement;

    // 同一个路径在两边是同一颗（不是「详情自己画了一套」）
    expect(iconOfRow(tsRow)).toBe(tsInList);
    expect(iconOfRow(pngRow)).toBe(pngInList);
    // 图标在路径**之前**（位置与变更行一致：状态徽标 → 图标 → 路径 → 数字）
    const order = [...tsRow.children].map((node) => node.className);
    expect(order.indexOf('chg-ico')).toBe(1);
    expect(order.indexOf('p')).toBe(2);
    expect(order.indexOf('n')).toBe(3);
  });
});

/* ==================================================================== *
 * ② 路径分段：目录（次要色）+ 文件名
 * ==================================================================== */

describe('② 路径分成「目录 + 文件名」', () => {
  it('平铺行：`.p` 里既有 `.dir` 子元素也有文件名，`.dir` 以 `/` 结尾', async () => {
    installMockGit({});
    await openRepo();
    seedDetail([{ path: 'src/app/a.ts' }]);

    const { container } = render(<DetailPanel />);
    const path = container.querySelector('.d-file .p') as HTMLElement;
    const dir = path.querySelector('.dir') as HTMLElement;

    expect(dir).not.toBeNull();
    expect(dir.textContent).toBe('src/app/');
    // 文件名是 `.p` 的**直接文本节点**（不在 `.dir` 里，也不在新造的一层壳里）
    expect(path.textContent).toBe('src/app/a.ts');
    expect(dir.nextSibling?.textContent).toBe('a.ts');
  });

  it('根目录文件没有 `.dir` 段（不渲染空壳）', async () => {
    installMockGit({});
    await openRepo();
    seedDetail([{ path: 'README.md' }]);

    const { container } = render(<DetailPanel />);
    const path = container.querySelector('.d-file .p') as HTMLElement;
    expect(path.querySelector('.dir')).toBeNull();
    expect(path.textContent).toBe('README.md');
  });

  it('改名行：旧名、新名、箭头同时在（两侧各自分段，信息不许丢）', async () => {
    installMockGit({});
    await openRepo();
    seedDetail([{ path: 'new/new.txt', origPath: 'old/old.txt' }]);

    const { container } = render(<DetailPanel />);
    const path = container.querySelector('.d-file .p') as HTMLElement;

    expect(path.textContent).toContain('old.txt');
    expect(path.textContent).toContain('new.txt');
    expect(path.textContent).toContain('→');
    // 旧路径在前、新路径在后（用户读的是「从哪 → 到哪」）
    const text = path.textContent ?? '';
    expect(text.indexOf('old.txt')).toBeLessThan(text.indexOf('→'));
    expect(text.indexOf('→')).toBeLessThan(text.indexOf('new.txt'));

    // 两侧目录段都在，且各自以 `/` 结尾
    const dirs = [...path.querySelectorAll('.dir')].map((node) => node.textContent);
    expect(dirs).toEqual(['old/', 'new/']);
    // 箭头单独一段（不是粘在文件名上）
    expect(path.querySelector('.arrow')?.textContent?.trim()).toBe('→');
  });
});

/**
 * ③ 树状视图的文件行
 *
 * v0.3.20（本条用例的断言**反过来了**，不是放宽）：详情树的目录行原来「只有
 * caret + 目录名、不该长出文件图标」，这一版按用户口径「以变更列表的样子为准」
 * 统一成 `▸/▾ + 文件夹图标 + 目录名 + 数量` —— 也就是说它**必须**有那颗
 * `.chg-ico.is-dir`。断言因此从「应为 null」改成「必须是一颗目录图标」，
 * 强度没有下降：仍然钉住图标的有无、类型、数量。
 */
describe('③ 树状视图的文件行', () => {
  it('树里的文件行也有 `.chg-ico`，缩进仍是 26px；目录行是文件夹图标（v0.3.20）', async () => {
    installMockGit({});
    await openRepo();
    seedDetail([{ path: 'src/app/a.ts' }, { path: 'src/app/b.ts' }]);

    const { container } = render(<DetailPanel />);
    await toTree();

    const dirRow = container.querySelector('.d-dir-row') as HTMLElement;
    expect(dirRow).not.toBeNull();
    /*
     * v0.3.20：目录行与变更树的目录行是同一颗组件（`./FileRow` 的 `DirRow`），
     * 所以它现在**有且只有一颗文件夹图标**（`is-dir`，不是某个文件类型的图标）。
     */
    const dirIcon = dirRow.querySelector('.chg-ico');
    expect(dirIcon, '详情树的目录行少了文件夹图标').not.toBeNull();
    expect(dirIcon?.classList.contains('is-dir')).toBe(true);
    expect(dirIcon?.querySelectorAll('svg')).toHaveLength(1);
    // 缩进仍交给基类（目录行不内联 padding-left）
    expect(dirRow.style.paddingLeft).toBe('');

    const rows = [...container.querySelectorAll<HTMLElement>('.d-file')];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.querySelector('.chg-ico')).not.toBeNull();
      // 10 + 1 * 16：与变更树同一步长，v0.3.18 的缩进没被这一版改坏
      expect(row.style.paddingLeft).toBe('26px');
    }
    // 树里也照样分段（只换写法、不减少信息）
    expect(rows[0]?.querySelector('.p .dir')?.textContent).toBe('src/app/');
  });
});

/* ==================================================================== *
 * ④ CSS 契约：这套「文件行」的规则住在 `.list-row` 里
 * ==================================================================== */

const cssPath = resolve(process.cwd(), 'src/styles.css');
const rawCss = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里出现的 `--mono` / `56px` 是在解释历史，不是样式。 */
const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

interface Rule {
  selector: string;
  body: string;
  media: string | null;
}

/** 顺序扫一遍样式表，收集规则并记住所在的 at-rule（骨架同 `RowAlign.v0318`）。 */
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

const rules = parseRules(css).flatMap((rule) =>
  rule.selector.split(',').map((part) => ({ ...rule, selector: part.trim() })),
);

/** 某选择器在全部顶层规则里的声明体（同一条规则可能补了两遍）。 */
function bodies(selector: string): string {
  return rules
    .filter((item) => item.selector === selector && item.media === null)
    .map((item) => item.body)
    .join('\n');
}

/** 声明体里 `prop` 的第一处值（避免 `width` 误命中 `min-width`）。 */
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

/**
 * 去掉 `px` 后缀（`10px` → 10，`-1px` → -1）。
 *
 * **允许无单位**：`margin` 简写里的 `0` 就是无单位的（`margin: 0 -1px`），严格只认
 * `px` 会把它读成 `null`，于是整条对齐账算不出来 —— 而那条账正是要抓的 2px。
 */
function px(value: string | null): number | null {
  const match = /^(-?[\d.]+)(?:px)?$/.exec(value ?? '');
  return match === null ? null : Number(match[1]);
}

/**
 * `margin` 简写 → 左右两边的值（`0 -1px` → `{ left: -1, right: -1 }`）。
 *
 * 对齐账要的是「盒子的**外侧**占位」，所以左右 margin 必须带上符号 —— 基础规则的
 * `-1px` 是**负**外边距，会把 14px 的方块缩成 12px 的占位，这正是 P1 那 2px 的来源。
 */
function marginSides(body: string): { left: number; right: number } | null {
  const raw = declaredValue(body, 'margin');
  if (raw === null) {
    return null;
  }
  const nums = raw.split(/\s+/).map((part) => px(part));
  if (nums.some((value) => value === null)) {
    return null;
  }
  const values = nums as number[];
  const first = values[0] as number;
  // 1 值：四边同；2 值：上下 / 左右；3 值：上 / 左右 / 下；4 值：上 / 右 / 下 / 左
  const horizontal = values.length >= 2 ? (values[1] as number) : first;
  const left = values.length >= 4 ? (values[3] as number) : horizontal;
  return { left, right: horizontal };
}

describe('④ CSS 契约：文件行的规则只在 `.list-row` 里', () => {
  it('`.list-row .p` 用 UI 字体、13px、省略号；目录段是次要色', () => {
    const path = bodies('.list-row .p');
    expect(declaredValue(path, 'font-family')).toBe('var(--font)');
    expect(declaredValue(path, 'font-size')).toBe('var(--fs-md)');
    expect(declaredValue(path, 'text-overflow')).toBe('ellipsis');
    expect(declaredValue(bodies('.list-row .p .dir'), 'color')).toBe('var(--text-3)');
  });

  /**
   * v0.3.19 的核心：`.d-file .p` / `.d-file .n` 里**不许再有一条声明**。
   *
   * 只要它还在，详情行就可能在字体族（`--mono`）或数字槽（不定宽）上飘回去 —— 而这
   * 正是用户这一轮指出的「详情那行不像文件行」。
   *
   * `.d-file .st.is-badge` 则是**反过来的要求**：那条必须留着，值必须是 `margin: 0`
   * （QA P2）。第一版把它删了，以为「删掉 = 无边距」，结果级联回落成基础规则的
   * `margin: 0 -1px`（占位 12px），详情行的路径整体左移 2px。
   */
  it('`.d-file .p` / `.d-file .n` 一条都不许留；`.d-file .st.is-badge` 必须留、值是 0', () => {
    for (const selector of ['.d-file .p', '.d-file .n']) {
      const left = rules.filter((rule) => rule.selector === selector);
      expect(left, `${selector} 还有 ${left.length} 条（应已升进 .list-row）`).toEqual([]);
    }
    const badgeMargin = declaredValue(bodies('.d-file .st.is-badge'), 'margin');
    expect(
      badgeMargin,
      '`.d-file .st.is-badge` 的 margin 丢了：会回落成基础规则的 `0 -1px`，路径左移 2px',
    ).toBe('0');

    // 字体族不许在别处又长出来（例如 `.d-file.is-scope .p`）；
    // 注意 `.d-files-title` 这类**父容器**的规则不算（`.d-file` 后面必须是边界）
    const DFILE = /\.d-file(?![\w-])/;
    const fonts = rules.filter(
      (rule) => DFILE.test(rule.selector) && declaredValue(rule.body, 'font-family') !== null,
    );
    expect(fonts.map((rule) => rule.selector)).toEqual([]);
  });

  /**
   * QA P3：**没有任何用例钉住「两处路径起点同一条线」**，那 2px 才溜过了门禁。
   *
   * 这里不靠浏览器：直接把两边到「路径文字」的推进量算出来比。
   * 盒子外侧占位 = `width + marginLeft + marginRight`（负 margin 会把它缩小，基础规则的
   * `.st.is-badge { margin: 0 -1px }` 就是 14 → 12），推进量 = 占位 + gap + icon + gap。
   *
   * 变更行：`12 + 9 + 14 + 9 = 44`；详情行：`14 + 8 + 14 + 8 = 44`。
   * 差距不为 0 时，失败信息里会把两边的四个数字都打出来 —— 谁改 gap 或改徽标占位，
   * 一眼就能看出差在哪。
   */
  it('两处「路径文字推进量」相等（当前都是 44px）', () => {
    const icon = px(declaredValue(ruleBody('.chg-ico'), 'width')) as number;
    const chgGap = px(declaredValue(ruleBody('.chg-row'), 'gap')) as number;
    const detailGap = px(declaredValue(ruleBody('.d-file'), 'gap')) as number;

    const base = ruleBody('.st.is-badge');
    const badgeWidth = px(declaredValue(base, 'width')) as number;
    const baseSides = marginSides(base) as { left: number; right: number };
    /*
     * 详情行的覆盖**必须**存在，所以这里先显式断言一次再取值（不兜底成基础规则的值）：
     * 兜底会让「覆盖被删」这种情况算出一个刚好相等的假绿 —— 而那正是 P1 那个 bug。
     * 先断言还能给出人话的错误，而不是 `outer(null)` 的 TypeError。
     */
    expect(
      declaredValue(bodies('.d-file .st.is-badge'), 'margin'),
      '`.d-file .st.is-badge` 的覆盖丢了：详情行会回落成 `0 -1px`，推进量只剩 42',
    ).toBe('0');
    const detailSides = marginSides(bodies('.d-file .st.is-badge')) as {
      left: number;
      right: number;
    };

    const outer = (sides: { left: number; right: number }): number =>
      badgeWidth + sides.left + sides.right;
    const advance = (badge: number, gap: number): number => badge + gap + icon + gap;

    const chgAdvance = advance(outer(baseSides), chgGap);
    const detailAdvance = advance(outer(detailSides), detailGap);
    const ledger =
      `变更行 ${chgAdvance}px（badge ${outer(baseSides)} + gap ${chgGap} + icon ${icon} + gap ${chgGap}）` +
      ` vs 详情行 ${detailAdvance}px（badge ${outer(detailSides)} + gap ${detailGap} + icon ${icon} + gap ${detailGap}）`;

    expect(chgAdvance, `两处的路径起点不在同一条竖线上：${ledger}`).toBe(detailAdvance);
    // 也把具体数字钉住：44 是这套数字的结论，两边一起变才算「没漂」
    expect([chgAdvance, detailAdvance], ledger).toEqual([44, 44]);
  });

  /**
   * v0.3.20：**目录行**同一个账（与上面那条并列）。
   *
   * 两棵树现在共用一颗 `DirRow`，目录名从哪儿开始只由三件事决定：
   * `caret` 12 + `gap` + 图标 14 + `gap`。详情侧原来是 `gap: 6px`（「这一行没有 `+N -M`
   * 那一列、可以挤一点」的旧理由），于是目录名的推进量是 38 而左侧是 44 —— 同一个
   * 「目录」在两栏里错开 6px。用户的口径是「都用图 1 的样子」，所以两侧统一成 9px。
   *
   * 这条用例不看渲染结果（jsdom 没有布局），仍按级联值算账；`gap` 用的是两个行类各自的
   * 顶层规则，`.d-dir-row` 找不到（被删/改名）会直接红在 `ruleBody` 里。
   * `.d-dir-count` 是 `margin-left: auto`，不吃 `gap`，因此不在这条账里。
   */
  it('两处「目录名推进量」相等（caret + gap + 图标 + gap = 44）', () => {
    const caret = px(declaredValue(ruleBody('.chg-caret'), 'width')) as number;
    const icon = px(declaredValue(ruleBody('.chg-ico'), 'width')) as number;
    const chgDirGap = px(declaredValue(ruleBody('.chg-row'), 'gap')) as number;
    const detailDirGap = px(declaredValue(ruleBody('.d-dir-row'), 'gap')) as number;

    const advance = (gap: number): number => caret + gap + icon + gap;
    const chgAdvance = advance(chgDirGap);
    const detailAdvance = advance(detailDirGap);
    const ledger =
      `变更树目录行 ${chgAdvance}px（caret ${caret} + gap ${chgDirGap} + icon ${icon} + gap ${chgDirGap}）` +
      ` vs 详情树目录行 ${detailAdvance}px（caret ${caret} + gap ${detailDirGap} + icon ${icon} + gap ${detailDirGap}）`;

    expect(chgAdvance, `两处目录名不在同一条竖线上：${ledger}`).toBe(detailAdvance);
    expect([chgAdvance, detailAdvance], ledger).toEqual([44, 44]);
    // 具体数字也钉住：9px 是这两个 gap 的共同值（44/44 是它的推论）
    expect([chgDirGap, detailDirGap]).toEqual([9, 9]);
  });

  it('`.list-row .n` 是 56px 定宽 + 右对齐 + 等宽；`+N -M` 间距 4px', () => {
    const stat = bodies('.list-row .n');
    expect(declaredValue(stat, 'width')).toBe('56px');
    expect(declaredValue(stat, 'justify-content')).toBe('flex-end');
    expect(declaredValue(stat, 'font-family')).toBe('var(--mono)');
    expect(declaredValue(stat, 'font-size')).toBe('var(--fs-xs)');
    expect(declaredValue(bodies('.list-row .n .a'), 'color')).toBe('var(--add)');
    expect(declaredValue(bodies('.list-row .n .d'), 'color')).toBe('var(--del)');
    expect(declaredValue(bodies('.list-row .n .d'), 'margin-left')).toBe('4px');
  });

  it('渲染出来的两处都真的挂上 `.list-row`（样式对了、JSX 忘了也一样白搭）', async () => {
    installMockGit({ files: [change('src/a.ts', false)] });
    await openRepo();
    const list = render(<ChangeList />);
    expect(list.container.querySelector('.chg-row .p')?.parentElement?.className).toContain(
      'list-row',
    );

    seedDetail([{ path: 'src/a.ts' }]);
    const detail = render(<DetailPanel />);
    const row = detail.container.querySelector('.d-file') as HTMLElement;
    expect(row.classList.contains('list-row')).toBe(true);
    expect(row.querySelector('.p')?.parentElement).toBe(row);
  });
});
