// @vitest-environment jsdom
/**
 * v0.3.20 · 变更列表与详情文件清单**共用同一颗行组件**。
 *
 * 前两版（v0.3.18 几何、v0.3.19 子元素样式）都是「把两处的 CSS 抄齐」，组件仍然只有
 * 一份是变更列表的、一份是详情面板的 —— 每改一次就有一条被落下。这一版把「一行」
 * 收成 `components/FileRow.tsx` 的 `FileRow` / `DirRow`，场景差异全部由 props 表达。
 *
 * 这条用例只钉「共用」本身与「合并最容易丢的行为」，逐条：
 * ① 两处渲染出的**子元素序列完全一致**（过滤掉可选件后逐项相等）—— 长相统一是结构
 *    层面的结论，不是「两边各抄一份、看起来一样」；
 * ② 详情树的目录行有**文件夹图标**，折叠标记是 `IconTri`（SVG）而不是 CSS 伪元素三角；
 * ③ 变更行的**双击开比对**与**右键带 `{path, isDir:false}`** —— 合组件时最容易被
 *    「顺手统一成详情那套（单击即开、右键只交坐标）」吃掉的两条；
 * ④ 详情行的 `is-scope` / `is-emph` / `tag-scope` 仍然生效。
 *
 * store / 假后端脚手架沿用 `RowAlign.v0318.test.tsx`。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ChangeList } from '../ChangeList';
import { DetailPanel } from '../DetailPanel';
import { TooltipLayer, hideTip } from '../Tooltip';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

/* -------------------------------------------------------------------- *
 * 脚手架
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

/** 造一个提交详情（`paths` 决定文件清单，第一个进 `fileScope`）。 */
function seedDetail(paths: readonly string[]): void {
  const hash = 'abc1234';
  useAppStore.setState({
    view: 'history',
    commit: hash,
    commitDetail: {
      commit: {
        hash,
        shortHash: 'abc1234',
        msg: 'feat: 两处共用同一颗行组件',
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
        add: 12,
        del: 3,
        binary: false,
        staged: false,
      })),
    },
    fileScope: paths[0] ?? null,
    activeFile: null,
  });
}

/** 切到详情树的树状视图并等一拍（按钮写的是偏好，下一次渲染才生效）。 */
async function detailToTree(): Promise<void> {
  fireEvent.click(document.querySelector('.d-files-title .d-tree-btn') as HTMLElement);
  await act(async () => {
    await Promise.resolve();
  });
}

/**
 * 一行的「结构指纹」：把**可选件**过滤掉之后，各子元素的类名序列。
 *
 * 过滤的两类都是场景专有的：
 * - `[data-guide]`（点线引导线）—— 只有变更树要，详情树没有根行可连；
 * - `.row-act`（行尾暂存按钮）—— 只有变更行有，详情行的出口在右键菜单与单击。
 *
 * 剩下的 `st is-badge` → `chg-ico` → `p` → `n` 是「一行文件」的最小公共结构，
 * 两处必须逐项相等 —— 这才叫同一个组件，而不是两份长得一样的实现。
 */
function structureOf(row: HTMLElement): string[] {
  return Array.from(row.children)
    .filter((node) => !node.hasAttribute('data-guide'))
    .filter((node) => !node.classList.contains('row-act'))
    .map((node) => node.className);
}

beforeEach(() => {
  resetStore();
});

/* ==================================================================== *
 * ① 两处是同一颗组件：渲染出的结构逐项相等
 * ==================================================================== */

describe('① 变更行与详情行渲染出同一个结构', () => {
  it('过滤掉可选件后，两边的子元素序列逐项相等', async () => {
    installMockGit({ files: [change('src/app/a.ts', false)] });
    await openRepo();

    const list = render(<ChangeList />);
    const changeRow = list.container.querySelector<HTMLElement>('.chg-row[data-path="src/app/a.ts"]');
    expect(changeRow, '变更列表里没有这一行').not.toBeNull();
    // 变更行**有** `data-path`（右键菜单、折叠记忆、用例都按它找行）—— 与详情行相反
    expect(changeRow?.getAttribute('data-path')).toBe('src/app/a.ts');
    list.unmount();

    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    const detail = render(<DetailPanel />);
    const detailRow = detail.container.querySelector<HTMLElement>('.d-files .d-file');
    expect(detailRow, '详情面板里没有这一行').not.toBeNull();
    // 详情行**没有**这个属性（属性不存在，不是空串）
    expect((detailRow as HTMLElement).hasAttribute('data-path')).toBe(false);

    expect(structureOf(detailRow as HTMLElement)).toEqual(structureOf(changeRow as HTMLElement));
    // 也把「公共结构」这个结论钉死：将来谁往两边各加一个不同的包装层，这条会红
    expect(structureOf(detailRow as HTMLElement)).toEqual([
      'st is-badge M',
      'chg-ico',
      'p',
      'n',
    ]);
  });

  it('可选件确实只是「多一件」：变更行前面多引导线、后面多行尾按钮', async () => {
    installMockGit({ files: [change('src/app/a.ts', false)] });
    await openRepo();

    const list = render(<ChangeList />);
    const changeRow = list.container.querySelector<HTMLElement>(
      '.chg-row[data-path="src/app/a.ts"]',
    ) as HTMLElement;
    const all = Array.from(changeRow.children).map((node) => node.className);
    // 平铺模式 depth 0：不画引导线；树状才有 `chg-guide`
    expect(all.some((name) => name.includes('chg-guide'))).toBe(false);
    // 行尾按钮在最后（绝对定位盖在 `+N -M` 的槽上，DOM 顺序仍是「内容在前、动作在后」）
    expect(all[all.length - 1]).toBe('row-act ico');
    // 公共结构是它的前缀
    expect(all.slice(0, 4)).toEqual(structureOf(changeRow));
  });

  it('两处用的是同一个 `FileRow`：同一路径的徽标 / 图标 / 路径 / 统计逐项相同', async () => {
    installMockGit({ files: [change('src/app/a.ts', false)] });
    await openRepo();
    const list = render(<ChangeList />);
    const changeRow = list.container.querySelector<HTMLElement>(
      '.chg-row[data-path="src/app/a.ts"]',
    ) as HTMLElement;
    const pick = (row: HTMLElement, selector: string): string =>
      (row.querySelector(selector) as HTMLElement).innerHTML;
    const before = {
      badge: pick(changeRow, '.st'),
      icon: pick(changeRow, '.chg-ico'),
      path: pick(changeRow, '.p'),
      stat: pick(changeRow, '.n'),
    };
    list.unmount();

    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    const detail = render(<DetailPanel />);
    const rows = [...detail.container.querySelectorAll<HTMLElement>('.d-files .d-file')];
    /*
     * 按 `endsWith` 找：`fileScope` 那一行前面还挂着「本文件」角标，
     * 于是 `.p` 的 textContent 是 `本文件src/app/a.ts` —— 那不是路径本身的差异。
     */
    const detailRow = rows.find((row) =>
      row.querySelector('.p')?.textContent?.endsWith('src/app/a.ts'),
    );
    expect(detailRow, '详情里没找到同一个文件').toBeDefined();
    // `.p` 里多出来的那半截角标要先摘掉，才能比「路径长什么样」
    const pathHtml = (row: HTMLElement): string =>
      (row.querySelector('.p') as HTMLElement).innerHTML.replace(/<span class="tag-scope"[\s\S]*?<\/span>/, '');
    expect({
      badge: pick(detailRow as HTMLElement, '.st'),
      icon: pick(detailRow as HTMLElement, '.chg-ico'),
      path: pathHtml(detailRow as HTMLElement),
      stat: pick(detailRow as HTMLElement, '.n'),
    }).toEqual(before);
  });
});

/* ==================================================================== *
 * ② 详情树目录行：文件夹图标 + SVG 折叠标记
 * ==================================================================== */

describe('② 详情树的目录行按变更树的样子', () => {
  it('有文件夹图标（`.chg-ico.is-dir`），折叠标记是 SVG 而不是伪元素', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    const { container } = render(<DetailPanel />);
    await detailToTree();

    const dirRow = container.querySelector<HTMLElement>('.d-dir-row') as HTMLElement;
    expect(dirRow).not.toBeNull();

    // 文件夹图标：一颗、且是 `is-dir`（不是某个文件类型）
    const icon = dirRow.querySelector('.chg-ico');
    expect(icon?.classList.contains('is-dir')).toBe(true);
    expect(icon?.querySelectorAll('svg')).toHaveLength(1);

    // 折叠标记：`chg-caret` 里是一颗真 SVG（`IconTri`），不再是 `::before` 的 `▸/▾`
    const caret = dirRow.querySelector('.chg-caret');
    expect(caret).not.toBeNull();
    expect(caret?.querySelector('svg')).not.toBeNull();
    // 结构：caret → 图标 → 名字（+ 数量），与变更树同款
    const classes = Array.from(dirRow.children).map((node) => node.className);
    expect(classes).toEqual(['chg-caret', 'chg-ico is-dir', 'p', 'd-dir-count']);
  });

  it('目录名在 `.p > .dir` 里，数量仍是 `.d-dir-count`（详情独有）', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    const { container } = render(<DetailPanel />);
    await detailToTree();

    const dirRow = container.querySelector<HTMLElement>('.d-dir-row') as HTMLElement;
    expect(dirRow.querySelector('.p > .dir')?.textContent).toBe('src/app');
    // 名字只有共用的 `dir`（`.d-dir-name` 已撤掉：它会把详情的 `d-` 类串进左侧 DOM）
    expect(dirRow.querySelector('.d-dir-name')).toBeNull();
    // 数量是详情独有的信息，类名与位置都保留
    expect(dirRow.querySelector('.d-dir-count')?.textContent).toBe('2');
  });

  it('两棵树的目录名挂的是同一串类（左侧 DOM 里不出现详情侧的 `d-` 类）', async () => {
    installMockGit({ files: [change('src/app/a.ts', false), change('src/app/b.ts', false)] });
    await openRepo();
    const list = render(<ChangeList />);
    // 切到树视图（组头最左那颗按钮）
    fireEvent.click(
      list.container.querySelector<HTMLElement>('.chg-view-btn[data-pane="unstaged"]') as Element,
    );
    const changeDirName = list.container.querySelector<HTMLElement>('.chg-dir .p > span');
    expect(changeDirName, '变更树里没找到目录名').not.toBeNull();
    expect(changeDirName?.className).toBe('dir');
    list.unmount();

    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    const detail = render(<DetailPanel />);
    await detailToTree();
    const detailDirName = detail.container.querySelector<HTMLElement>('.d-dir-row .p > span');
    expect(detailDirName?.className).toBe('dir');
    // 逐字相等：目录名不分场景，只有这一个类
    expect(detailDirName?.className).toBe(changeDirName?.className);
  });

  it('折叠态仍然是 `is-folded`，点一下收起 / 再点展开（结构化后行为不变）', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    const { container } = render(<DetailPanel />);
    await detailToTree();

    expect(container.querySelector('.d-dir-row.is-folded')).toBeNull();
    await act(async () => {
      fireEvent.click(container.querySelector('.d-dir-row') as Element);
    });
    expect(container.querySelector('.d-dir-row.is-folded')).not.toBeNull();
    expect(container.querySelectorAll('.d-file')).toHaveLength(0);
    await act(async () => {
      fireEvent.click(container.querySelector('.d-dir-row') as Element);
    });
    expect(container.querySelector('.d-dir-row.is-folded')).toBeNull();
    expect(container.querySelectorAll('.d-file')).toHaveLength(2);
  });

  it('详情树目录行**不画引导线**、也**不内联缩进**（没有根行可连，线会悬空）', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    const { container } = render(<DetailPanel />);
    await detailToTree();

    const dirRow = container.querySelector<HTMLElement>('.d-dir-row') as HTMLElement;
    expect(dirRow.querySelectorAll('[data-guide]')).toHaveLength(0);
    // 缩进交给基类 `.list-row` 的 10px，JSX 里不重复写一遍
    expect(dirRow.style.paddingLeft).toBe('');
  });
});

/* ==================================================================== *
 * ③ 变更行：双击开比对、右键带 `{path, isDir:false}`（合组件最容易丢的两条）
 * ==================================================================== */

describe('③ 变更行的手势没有被「统一成详情那套」吃掉', () => {
  let mock: MockGit;

  it('双击仍开比对，且不改暂存状态', async () => {
    mock = installMockGit({ files: [change('src/app/a.ts', false)] });
    await openRepo();
    const { container } = render(<ChangeList />);

    fireEvent.doubleClick(container.querySelector('.chg-row[data-path="src/app/a.ts"]') as Element);
    await act(async () => {
      await Promise.resolve();
    });

    expect(mock.count('open_diff_window')).toBe(1);
    expect(mock.count('stage_file')).toBe(0);
    expect(mock.lastArgs('open_diff_window')).toMatchObject({
      req: expect.objectContaining({ path: 'src/app/a.ts', source: 'worktreeUnstaged' }),
    });
  });

  it('右键仍带 `{path, isDir:false}`（菜单靠自己自报家门，不靠坐标猜）', async () => {
    mock = installMockGit({ files: [change('src/app/a.ts', false)] });
    await openRepo();
    const { container } = render(<ChangeList />);

    fireEvent.contextMenu(container.querySelector('.chg-row[data-path="src/app/a.ts"]') as Element, {
      clientX: 30,
      clientY: 40,
    });

    const menu = useAppStore.getState().menu;
    expect(menu?.kind).toBe('changeCtx');
    expect(menu?.path).toBe('src/app/a.ts');
    expect(menu?.isDir).toBe(false);
    expect([menu?.x, menu?.y]).toEqual([30, 40]);
    // 右键即选中（原型行为）：不在选中集合里就先单选它
    expect(useAppStore.getState().sel).toEqual(['src/app/a.ts']);
    expect(mock.count('stage_file')).toBe(0);
  });

  it('单击只选中（带修饰键），键盘 Enter 等价于不带修饰键的单击', async () => {
    mock = installMockGit({
      files: [change('src/app/a.ts', false), change('src/app/b.ts', false)],
    });
    await openRepo();
    const { container } = render(<ChangeList />);
    const rowOf = (path: string): HTMLElement =>
      container.querySelector<HTMLElement>(`.chg-row[data-path="${path}"]`) as HTMLElement;

    fireEvent.click(rowOf('src/app/a.ts'));
    expect(useAppStore.getState().sel).toEqual(['src/app/a.ts']);
    expect(mock.count('open_diff_window')).toBe(0);

    // Ctrl + 单击 = 加减选
    fireEvent.click(rowOf('src/app/b.ts'), { ctrlKey: true });
    expect(useAppStore.getState().sel).toEqual(['src/app/a.ts', 'src/app/b.ts']);

    // 键盘：Enter / Space 走同一个 onPick（没有修饰键 → 单选）
    fireEvent.keyDown(rowOf('src/app/a.ts'), { key: 'Enter' });
    expect(useAppStore.getState().sel).toEqual(['src/app/a.ts']);
    expect(mock.count('open_diff_window')).toBe(0);
  });
});

/* ==================================================================== *
 * ⑤ 悬停提示挂在 `.p`（路径）上，不挂行根（v0.5）
 * ==================================================================== */

describe('⑤ 行内气泡挂在 `.p` 上 —— 行内禁用按钮的解释不会被顶掉', () => {
  let mock: MockGit;

  /** 悬停并读回气泡两段（`ai/02-lessons.md` 的坑 1 用 `mouseOver` 才覆盖 disabled）。 */
  async function hoverParts(el: Element): Promise<{ t: string; d: string }> {
    // 气泡是模块级单例：上一条用例/上一次悬停没收掉的会被 waitFor 立刻读到（假绿/假红）
    act(() => {
      hideTip();
    });
    fireEvent.mouseOver(el);
    const bubble = await waitFor(() => screen.getByRole('tooltip'));
    return {
      t: bubble.querySelector('.ti-t')?.textContent ?? '',
      d: bubble.querySelector('.ti-d')?.textContent ?? '',
    };
  }

  it('气泡在 `.p` 上：路径被省略号截断时能看到全文；行根自己没有 title', async () => {
    mock = installMockGit({ files: [change('src/app/a.ts', false)] });
    expect(mock).toBeDefined();
    await openRepo();
    const { container } = render(
      <>
        <ChangeList />
        <TooltipLayer />
      </>,
    );

    const row = container.querySelector('.chg-row[data-path="src/app/a.ts"]') as HTMLElement;
    // 行根**不再**挂 title（原生属性）—— 挂行根就会顶掉行内 disabled 按钮的说明
    expect(row.getAttribute('title')).toBeNull();

    const path = row.querySelector('.p') as HTMLElement;
    expect(path).not.toBeNull();
    const parts = await hoverParts(path);
    // `title` prop 由 `ChangeList` 传入：只放完整路径
    // （「单击选中 · 双击比对 · 右键更多」已从气泡撤掉 —— 每行都写一遍，且把路径挤成两三行）
    expect(parts.t).toContain('src/app/a.ts');
    expect(parts.t).not.toContain('双击比对');
  });

  it('行尾「暂存」按钮 disabled 时，悬停仍弹它自己的说明（不被行内路径气泡顶掉）', async () => {
    mock = installMockGit({ files: [change('src/app/a.ts', false)] });
    await openRepo();
    const { container } = render(
      <>
        <ChangeList />
        <TooltipLayer />
      </>,
    );

    const stageBtn = container.querySelector('.chg-row .row-act') as HTMLButtonElement;
    expect(stageBtn).not.toBeNull();
    // 造出「有别处的暂存正在跑」：`locked = pendingStage !== null` → 所有行尾按钮一起禁用
    await act(async () => {
      useAppStore.setState({ pendingStage: 'src/other.ts' });
    });
    expect(stageBtn.disabled).toBe(true);

    const parts = await hoverParts(stageBtn);
    // 红在这里 = 气泡又挂回行根了（`ai/02-lessons.md` 的坑 1 复发）
    expect(['暂存', '取消暂存']).toContain(parts.t);
  });
});

/* ==================================================================== *
 * ④ 详情行：is-scope / is-emph / tag-scope 仍生效
 * ==================================================================== */

describe('④ 详情行的标记类仍然生效', () => {
  it('`fileScope` 那一行同时是 `is-scope` + `is-emph` + `tag-scope`（多文件时）', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    const { container } = render(<DetailPanel />);

    const scoped = container.querySelector<HTMLElement>('.d-file.is-scope');
    expect(scoped).not.toBeNull();
    /*
     * 详情行**没有** `data-path`（`FileRow` 的 `dataPath` 是不传就没有的可选项）。
     *
     * 断言用 `hasAttribute` 而不是 `getAttribute(...) ?? ''`：后者把「属性不存在」
     * （`null`）与「属性存在但是空串」（`''`）混成同一个值，于是给详情行传
     * `dataPath=""` 也能过 —— 那就不是在钉「有没有这个属性」了
     * （v0.3.20 QA 复核：`dataPath=""` 注入后 13/13 全绿）。
     */
    expect(scoped?.hasAttribute('data-path')).toBe(false);
    // 整张表都不许有：不只是 `is-scope` 那一行
    for (const row of container.querySelectorAll('.d-file')) {
      expect(row.hasAttribute('data-path')).toBe(false);
    }
    // `is-emph` 是「这次改了多个文件」才给
    expect(scoped?.classList.contains('is-emph')).toBe(true);
    // 角标在 `.p` 里，且只在这一行
    expect(scoped?.querySelector('.p .tag-scope')?.textContent).toBe('本文件');
    expect(container.querySelectorAll('.tag-scope')).toHaveLength(1);
    // 其余行只有 `is-emph` 之外的普通态
    const plain = [...container.querySelectorAll<HTMLElement>('.d-file')].filter(
      (row) => !row.classList.contains('is-scope'),
    );
    expect(plain).toHaveLength(1);
    for (const row of plain) {
      expect(row.classList.contains('is-emph')).toBe(false);
      expect(row.querySelector('.tag-scope')).toBeNull();
    }
  });

  it('只有一个文件时仍是 `is-scope` 但不加重、不挂角标', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts']);
    const { container } = render(<DetailPanel />);

    const row = container.querySelector<HTMLElement>('.d-file') as HTMLElement;
    expect(row.classList.contains('is-scope')).toBe(true);
    expect(row.classList.contains('is-emph')).toBe(false);
    expect(row.querySelector('.tag-scope')).toBeNull();
  });

  it('详情行单击就开比对（与变更行的双击语义不同），右键只交坐标、不改选中', async () => {
    const mock = installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    const { container } = render(<DetailPanel />);

    const rows = [...container.querySelectorAll<HTMLElement>('.d-file')];
    expect(rows).toHaveLength(2);
    const [rowA, rowB] = rows as [HTMLElement, HTMLElement];

    fireEvent.click(rowA);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mock.count('open_diff_window')).toBe(1);

    /*
     * 选中态先挪到**另一行**（`b.ts`）—— 这一步是这条用例的关键，别为了省一次
     * 断言把它去掉：右键如果「顺手把被右键的那一行设为选中」，只有当前选中不是那一行
     * 才看得出来。右键同一行的话，`activeFile` 前后本来就相等，断不出任何东西
     * （v0.3.20 QA 复核：当时就是这么写的，往 `onContextMenu` 里注入
     * `setActiveFile(file.path)` 仍然全绿）。
     */
    fireEvent.keyDown(rowB, { key: 'Enter' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(useAppStore.getState().activeFile).toBe('src/app/b.ts');
    const openBefore = mock.count('open_diff_window');

    // 右键作用在 `a.ts` 上，而选中还是 `b.ts`
    fireEvent.contextMenu(rowA, { clientX: 70, clientY: 80 });
    const menu = useAppStore.getState().menu;
    expect(menu?.kind).toBe('detailFileCtx');
    expect(menu?.path).toBe('src/app/a.ts');
    expect([menu?.x, menu?.y]).toEqual([70, 80]);
    // 右键只开菜单：不开比对、**不**改选中（菜单作用于被右键那一行）
    expect(mock.count('open_diff_window')).toBe(openBefore);
    expect(useAppStore.getState().activeFile).toBe('src/app/b.ts');
  });
});
