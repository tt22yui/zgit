// @vitest-environment jsdom
/**
 * 侧栏三个「新建」入口（v0.3.2）。
 *
 * 这轮用户提的三件事都落在同一处：分区头的 `+` 平时看不见，于是
 * 「新建分支 / 新建贮藏」等于不存在，标签更是连入口都没有。所以这里按**入口**分组钉：
 *
 * 1. 标签分区 0 条时也渲染标题 + `+`，点开是「在 HEAD 上打标签」弹窗；
 * 2. 新建分支弹窗给出「从哪个分支新建」，并把那个分支的 commitHash 交给 `create_branch`；
 *    历史右键入口（`newBranchAt`）不给选，基点只读；
 * 3. 新建贮藏必须先确认：点 `+` 时 `stash_push` **一次都不许发**，确认之后才发，
 *    而且发的是弹窗里那段（可改过的）消息。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { BranchPick } from '../BranchPick';
import { Sidebar } from '../Sidebar';
import { TooltipLayer } from '../Tooltip';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import type { BranchSet } from '../../lib/types';

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    env: 'ready',
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    commitDetail: null,
    stashDetail: null,
    view: 'history',
    commit: null,
    stash: null,
    filter: null,
    q: '',
    msg: '',
    pushAfter: true,
    overlay: null,
    busy: null,
    logLoading: false,
    moreLoading: false,
    statusLoading: false,
    detailLoading: false,
    repoError: null,
    activeFile: null,
    toasts: [],
    pendingStage: null,
    committing: false,
    switching: false,
    switchEpoch: 0,
    switchSeen: 0,
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/** 侧栏 + 弹窗宿主一起渲染（点 `+` 之后要看弹窗，也要看有没有真的发命令）。 */
function renderBoth(): HTMLElement {
  return render(
    <>
      <Sidebar />
      <ModalHost />
      {/* v0.5：三个 `+` / ⇅ 都是纯图标按钮，提示改自绘气泡 —— 用例要断言 .ti-d */}
      <TooltipLayer />
    </>,
  ).container;
}

/** 某个分区头上的 `+`。 */
/**
 * 分区头的「+」按钮。
 *
 * 计划第 14 条之后标题行右侧是**两颗**按钮（⇅ 排序 + `+`），两个共用 `.add-btn` 的
 * 视觉 —— 这里必须把 `.sort-btn` 排除掉，否则拿到的是排序按钮（它的 title 是
 * 「排序（当前：…）」，一断言文案就红得莫名其妙）。
 */
function addBtn(container: HTMLElement, section: string): HTMLButtonElement {
  const button = container.querySelector(`[data-section="${section}"] .add-btn:not(.sort-btn)`);
  expect(button, `${section} 分区头没有 + 按钮`).not.toBeNull();
  return button as HTMLButtonElement;
}

/** mock 的 HEAD：`get_log` 默认三条线性提交，最新那条是 `9b43b16aa`。 */
const HEAD_HASH = '9b43b16aa';
const HEAD_SHORT = '9b43b16';

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

/* ============================ 标签：0 条也有入口 ============================ */

describe('侧栏 · 标签分区常渲染 + 新建标签', () => {
  it('一个标签都没有时也渲染标题与 `+`，点开是「指向当前分支的 HEAD」', async () => {
    mock = installMockGit({ files: [], tags: [] });
    await openRepo();

    const container = renderBoth();
    expect(container.querySelector('[data-section="tags"]')).not.toBeNull();
    expect(screen.getByText('没有标签 · 点 + 在当前提交上打一个标签')).toBeInTheDocument();

    const button = addBtn(container, 'tags');
    expect(button.disabled).toBe(false);
    await userEvent.click(button);

    // 基点就是当前分支的 HEAD：完整 hash 交给 `create_tag`，短 hash 只用于展示
    expect(useAppStore.getState().overlay).toEqual({
      kind: 'newTag',
      rev: HEAD_HASH,
      shortHash: HEAD_SHORT,
      branch: 'main',
    });
    // 弹窗要把「打在哪儿」说清楚：分支名 + 短 hash
    // （`sub` 不再写死「轻量标签」—— 填了说明就是附注标签，那句会变错）
    expect(await screen.findByText(`指向 main 的 ${HEAD_SHORT}`)).toBeInTheDocument();
  });

  it('有标签时 `+` 同样在（不是只在空态才给）', async () => {
    mock = installMockGit({ files: [], tags: ['v1'] });
    await openRepo();

    const container = renderBoth();
    expect(container.querySelectorAll('.tag-row')).toHaveLength(1);
    expect(addBtn(container, 'tags').disabled).toBe(false);
  });

  it('仓库里还没有任何提交（headHash 空）→ `+` 禁用并说明原因', async () => {
    mock = installMockGit({ files: [], log: [], tags: [] });
    await openRepo();

    const container = renderBoth();
    const button = addBtn(container, 'tags');
    expect(button.disabled).toBe(true);
    // v0.5：可访问名是短名（`tipIcon` 给的 aria-label），原因退到气泡说明行
    expect(button.getAttribute('title')).toBeNull();
    expect(button.getAttribute('aria-label')).toBe('新建标签');
    fireEvent.mouseOver(button);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-d')).toHaveTextContent('无处打标签');
    });
  });
});

/* ========================= 新建分支：显示「从哪个分支」 ========================= */

describe('侧栏 · 新建分支要说明基点', () => {
  /** 造两个本地分支：main（当前）+ dev（另一个提交）。 */
  async function openWithTwoBranches(): Promise<void> {
    mock = installMockGit({ files: [] });
    await openRepo();
    const state = useAppStore.getState();
    const local: BranchSet['local'] = [
      {
        name: 'main',
        isRemote: false,
        commitHash: HEAD_HASH,
        upstream: 'origin/main',
        ahead: 0,
        behind: 0,
        isCurrent: true,
      },
      {
        name: 'dev',
        isRemote: false,
        commitHash: 'dev1234aa',
        upstream: null,
        ahead: 0,
        behind: 0,
        isCurrent: false,
      },
    ];
    useAppStore.setState({ branches: { ...state.branches, local } });
  }

  it('默认选中当前分支，sub 写出分支名', async () => {
    await openWithTwoBranches();
    const container = renderBoth();

    await userEvent.click(addBtn(container, 'local'));

    expect(await screen.findByText('基于 main 创建，并立即切换过去')).toBeInTheDocument();
    // 「从」那行的下拉默认就是当前分支（标签里带「当前」标记）
    expect(screen.getByRole('button', { name: '基于哪个分支创建' })).toHaveTextContent('main（当前）');
  });

  it('改选 dev → sub 跟着变，创建时把 dev 的 commitHash 作为 base 发下去', async () => {
    await openWithTwoBranches();
    const container = renderBoth();

    await userEvent.click(addBtn(container, 'local'));
    await userEvent.click(await screen.findByRole('button', { name: '基于哪个分支创建' }));
    /*
     * 选项要在**下拉面板里**找：侧栏的分支行自己也是 `role="button"` 且名字就是
     * `dev`，全局按名字取会同时命中两处。
     */
    const panel = document.querySelector('.menu-select') as HTMLElement;
    expect(panel).not.toBeNull();
    await userEvent.click(within(panel).getByRole('button', { name: 'dev' }));

    expect(await screen.findByText('基于 dev 创建，并立即切换过去')).toBeInTheDocument();

    await userEvent.type(screen.getByPlaceholderText('例如 feature/新功能'), 'feature/x');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(mock.count('create_branch')).toBe(1);
    });
    expect(mock.lastArgs('create_branch')).toEqual({
      path: 'D:/tmp/fake-repo',
      name: 'feature/x',
      base: 'dev1234aa',
    });
  });

  it('右键 dev → 「创建分支…」→ 基点默认 dev，且把 dev 的 commitHash 交给 create_branch', async () => {
    await openWithTwoBranches();
    const container = renderBoth();

    const rows = container.querySelectorAll('.branch-row');
    // 本地两组排在最前：0 = main（当前）、1 = dev
    const devRow = rows[1] as HTMLElement;
    expect(devRow.textContent).toContain('dev');
    fireEvent.contextMenu(devRow, { clientX: 100, clientY: 140 });
    await userEvent.click(await screen.findByText('创建分支…'));

    /*
     * 这条用例钉的就是那个 bug：右键 `dev` 却默认成当前分支 main，
     * 弹窗会理直气壮地写着「基于 main 创建」——展示了一个错误的来源。
     */
    expect(useAppStore.getState().overlay).toEqual({ kind: 'newBranchFrom', from: 'dev' });
    expect(await screen.findByText('基于 dev 创建，并立即切换过去')).toBeInTheDocument();
    expect(screen.queryByText('基于 main 创建，并立即切换过去')).toBeNull();

    await userEvent.type(screen.getByPlaceholderText('例如 feature/新功能'), 'feature/from-dev');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(mock.count('create_branch')).toBe(1);
    });
    // 关键：base 是 dev 的提交，不是 main 的（后者会是 9b43b16aa）
    expect(mock.lastArgs('create_branch')).toEqual({
      path: 'D:/tmp/fake-repo',
      name: 'feature/from-dev',
      base: 'dev1234aa',
    });
  });

  it('`from` 指向一个已经不存在的分支 → 静默回退当前分支，不报错', async () => {
    await openWithTwoBranches();
    act(() => {
      // 弹窗打开前那个分支刚被删掉 / 改名（菜单是旧的）
      useAppStore.getState().setOverlay({ kind: 'newBranchFrom', from: 'gone' });
    });

    render(<ModalHost />);
    expect(await screen.findByText('基于 main 创建，并立即切换过去')).toBeInTheDocument();
    // 此刻弹窗什么都没做，弹一句「分支不存在」只会让用户以为自己点错了
    expect(screen.queryByRole('alert')).toBeNull();
  });

  /**
   * 游离 HEAD（检出过标签 / 历史提交）。
   *
   * 这是被 QA 抓到的回归现场：没有任何分支是「当前分支」，早先的实现会顺手拿
   * `locals[0]`（main）当基点，于是新分支挂在 main 尖端，用户眼前那条游离提交依旧
   * 无人引用 —— 分支建出来了，却和他想接的那条线毫无关系，界面还写着「基于 main」。
   */
  async function openDetached(): Promise<void> {
    mock = installMockGit({ files: [], detached: true });
    await openRepo();
    const state = useAppStore.getState();
    useAppStore.setState({
      branches: {
        ...state.branches,
        local: [
          {
            name: 'main',
            isRemote: false,
            commitHash: 'aaaa1111main-tip',
            upstream: 'origin/main',
            ahead: 0,
            behind: 0,
            isCurrent: false,
          },
        ],
      },
      repo:
        state.repo === null
          ? null
          : // 游离提交不在任何分支上，`headHash` 就是用户当前检出的那一条
            { ...state.repo, detached: true, headHash: '9b43b16aa' },
    });
  }

  it('游离 HEAD：下拉默认「HEAD（当前游离提交）」，base 传 null 而不是 main 的 hash', async () => {
    await openDetached();
    const container = renderBoth();

    await userEvent.click(addBtn(container, 'local'));

    expect(await screen.findByText('基于当前 HEAD 创建，并立即切换过去')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '基于哪个分支创建' })).toHaveTextContent(
      'HEAD（当前游离提交）',
    );

    await userEvent.type(screen.getByPlaceholderText('例如 feature/新功能'), 'rescue');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(mock.count('create_branch')).toBe(1);
    });
    const args = mock.lastArgs('create_branch');
    // null = 让后端从 HEAD 拉（`git switch -c <name>`），新分支正好接在游离提交上
    expect(args?.['base']).toBeNull();
    // 反向钉住回归：绝不能悄悄换成 main 的尖端
    expect(args?.['base']).not.toBe('aaaa1111main-tip');
  });

  it('游离 HEAD 下显式选 main：sub 文案与 base 都跟着所选分支走', async () => {
    await openDetached();
    const container = renderBoth();

    await userEvent.click(addBtn(container, 'local'));
    await userEvent.click(await screen.findByRole('button', { name: '基于哪个分支创建' }));
    const panel = document.querySelector('.menu-select') as HTMLElement;
    await userEvent.click(within(panel).getByRole('button', { name: 'main' }));

    expect(await screen.findByText('基于 main 创建，并立即切换过去')).toBeInTheDocument();

    await userEvent.type(screen.getByPlaceholderText('例如 feature/新功能'), 'from-main');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(mock.count('create_branch')).toBe(1);
    });
    expect(mock.lastArgs('create_branch')?.['base']).toBe('aaaa1111main-tip');
  });

  it('工具栏分支下拉的「新建分支…」走同一条 HEAD 路径（BranchPick 用的也是 newBranch）', async () => {
    await openDetached();
    render(
      <>
        <BranchPick />
        <ModalHost />
      </>,
    );

    /*
     * v0.3.18：`title="切换分支"` 换成自绘 tooltip，原生属性没了 → 按类名取
     * （`.branch-pick` 是这颗按钮自己的稳定钩子，比 title 更接近「我要点哪个控件」）。
     */
    const pick = document.querySelector<HTMLElement>('.branch-pick');
    if (pick === null) {
      throw new Error('没有 .branch-pick');
    }
    await userEvent.click(pick);
    await userEvent.click(await screen.findByText('新建分支…'));

    expect(useAppStore.getState().overlay).toBe('newBranch');
    expect(await screen.findByText('基于当前 HEAD 创建，并立即切换过去')).toBeInTheDocument();
  });

  it('从历史右键打开（newBranchAt）时没有下拉，sub 明示提交号并原样传 base', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();
    act(() => {
      useAppStore.getState().setOverlay({ kind: 'newBranchAt', base: 'abcdef1234567890' });
    });

    render(<ModalHost />);
    expect(
      await screen.findByText('基于提交 abcdef1 创建，并立即切换过去'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '基于哪个分支创建' })).toBeNull();

    await userEvent.type(screen.getByPlaceholderText('例如 feature/新功能'), 'hotfix/y');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(mock.count('create_branch')).toBe(1);
    });
    expect(mock.lastArgs('create_branch')?.['base']).toBe('abcdef1234567890');
  });
});

/* ======================== 本地分区 0 条也要有新建入口 ======================== */

describe('侧栏 · 本地分区常渲染 + 新建入口', () => {
  /** 把本地分支清空（刚 init 的仓库 / 只检出过标签的仓库）。 */
  function clearLocal(): void {
    useAppStore.setState({ branches: { local: [], remote: [], tags: [] } });
  }

  it('0 个本地分支 + 有提交 → 标题、空态文案与可点的「+」都在', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();
    clearLocal();

    const container = renderBoth();
    expect(container.querySelector('[data-section="local"]')).not.toBeNull();
    expect(screen.getByText('没有本地分支 · 点 + 建一个')).toBeInTheDocument();

    const button = addBtn(container, 'local');
    expect(button.disabled).toBe(false);

    // 点得开；没有本地分支可选时退化成「基于当前 HEAD」，不给空下拉
    await userEvent.click(button);
    expect(await screen.findByText('基于当前 HEAD 创建，并立即切换过去')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '基于哪个分支创建' })).toBeNull();
  });

  it('0 个本地分支 + 还没有任何提交 → 「+」禁用并说明原因', async () => {
    mock = installMockGit({ files: [], log: [] });
    await openRepo();
    clearLocal();

    const container = renderBoth();
    expect(screen.getByText('没有本地分支 · 点 + 建一个')).toBeInTheDocument();

    const button = addBtn(container, 'local');
    expect(button.disabled).toBe(true);
    // v0.5：`title` → 自绘气泡；纯图标按钮的可访问名由 `tipIcon` 补
    expect(button.getAttribute('title')).toBeNull();
    expect(button.getAttribute('aria-label')).toBe('新建分支');
    fireEvent.mouseOver(button);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-d')).toHaveTextContent(
        '还没有提交，建不了分支',
      );
    });
  });
});


/* ============================ 新建贮藏：先确认 ============================ */

describe('侧栏 · 新建贮藏要先确认', () => {
  async function openStashModal(): Promise<HTMLElement> {
    mock = installMockGit({ files: [change('src/a.ts', false), change('src/b.ts', false)] });
    await openRepo();
    const container = renderBoth();
    await userEvent.click(screen.getByRole('button', { name: '新建贮藏' }));
    return container;
  }

  it('点 + 只出弹窗，`stash_push` 一次都不发，预填 git 原生 WIP 文案', async () => {
    await openStashModal();

    expect(await screen.findByText('新建贮藏')).toBeInTheDocument();
    expect(mock.count('stash_push')).toBe(0);
    expect(useAppStore.getState().overlay).toEqual({
      kind: 'newStash',
      message: 'WIP on main: 9b43b16 feat: ZGit 一期原型（可交互 HTML）',
    });
    // 代价必须写清楚：会清空工作区、但随时能恢复
    expect(screen.getByText(/贮藏后工作区会被清空/)).toBeInTheDocument();
    expect(screen.getByText(/随时恢复/)).toBeInTheDocument();
  });

  it('确认后才发 stash_push，并关掉弹窗', async () => {
    await openStashModal();

    await userEvent.click(screen.getByRole('button', { name: '贮藏' }));

    await waitFor(() => {
      expect(mock.count('stash_push')).toBe(1);
    });
    expect(mock.lastArgs('stash_push')?.['message']).toMatch(/^WIP on main: 9b43b16/);
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('取消 → 不发命令，弹窗关闭', async () => {
    await openStashModal();

    await userEvent.click(screen.getByRole('button', { name: '取消' }));

    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
    expect(mock.count('stash_push')).toBe(0);
  });

  it('改过的消息会生效（不再用默认 WIP 文案）', async () => {
    await openStashModal();

    const input = (await screen.findByDisplayValue(/^WIP on main/)) as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, 'fix: 收起临时改动');
    await userEvent.click(screen.getByRole('button', { name: '贮藏' }));

    await waitFor(() => {
      expect(mock.count('stash_push')).toBe(1);
    });
    expect(mock.lastArgs('stash_push')?.['message']).toBe('fix: 收起临时改动');
  });

  it('消息长度按字符裁到 72（与 store 里的口径一致）', async () => {
    await openStashModal();

    const input = (await screen.findByDisplayValue(/^WIP on main/)) as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, 'x'.repeat(80));

    expect(input.value).toHaveLength(72);
  });

  it('弹窗打开期间工作区被改空 → 禁止提交并说明原因', async () => {
    await openStashModal();

    act(() => {
      // 模拟后台 fetch 收尾 / 另一个窗口把改动处理掉
      useAppStore.setState({ status: null });
    });

    expect(screen.getByText('工作区没有改动了，没什么可贮藏')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '贮藏' })).toBeDisabled();
  });
});
