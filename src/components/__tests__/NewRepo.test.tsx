// @vitest-environment jsdom
/**
 * R-2 补充（第 31 条命令 `init_repo`）组件级测试。
 *
 * 覆盖：
 * 1. 仓库菜单「新建仓库（git init）…」：**先** `open_repo`，拿到 `NOT_A_REPO` 才弹确认，
 *    此时绝不提前调用 `init_repo`；
 * 2. 确认弹窗点「初始化仓库」→ 真的调用 `init_repo(path)`，并把仓库落到 store；
 * 3. 「没有仓库」页（`FirstRunScreen`）：三张动作卡与菜单同一套，
 *    `lastPickPath` 不再长出「在此处初始化仓库」那颗按钮；
 * 4. 本来就是仓库：直接打开 + toast「这个文件夹已经是 Git 仓库，已打开」，不弹确认、不 init；
 * 5. `NOT_A_REPO` 的说明指向「新建仓库（git init）…」，而不是那句已经不存在的旧文案。
 */
import { createRef, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));

import { open as openDialog } from '@tauri-apps/plugin-dialog';

import { FirstRunScreen } from '../Guard';
import { ModalHost } from '../Modal';
import { RepoMenu } from '../RepoMenu';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { AppError } from '../../lib/err';
import { useAppStore } from '../../store';

/** 测试里「选中的文件夹」 */
const PICKED = 'D:/tmp/empty-folder';

const anchorRef = createRef<HTMLButtonElement>();

let mock: MockGit;

function resetStore(): void {
  useAppStore.setState({
    // v0.3：多仓库会话字段也要清（否则上一个用例的标签会被「打开或激活」直接复用）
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
    lastPickPath: null,
    activeFile: null,
    toasts: [],
    pendingStage: null,
    committing: false,
    theme: 'dark',
    recentRepos: [],
  });
}

/**
 * 仓库菜单 + 弹窗宿主的最小宿主。
 *
 * 刻意复刻 `Titlebar` 的挂载条件（`overlay === 'repoMenu'` 才渲染菜单）：
 * 菜单自己在 document 上挂了「点外面就关」的监听，如果测试里让它一直挂着，
 * 点弹窗里的按钮会先把弹窗关掉（真实应用里菜单此时已经卸载了）。
 */
function MenuHarness(): ReactElement {
  const overlay = useAppStore((state) => state.overlay);
  return (
    <>
      <button type="button">anchor</button>
      {overlay === 'repoMenu' ? <RepoMenu anchor={anchorRef} /> : null}
      <ModalHost />
    </>
  );
}

/** 打开仓库菜单再渲染（等价于用户点了标题栏的仓库按钮）。 */
function renderMenu(): void {
  useAppStore.setState({ overlay: 'repoMenu' });
  render(<MenuHarness />);
}

/** 渲染「没有仓库」页 + 弹窗宿主。 */
function renderGuard(error: AppError | null): void {
  render(
    <>
      <FirstRunScreen error={error} />
      <ModalHost />
    </>,
  );
}

/** 当前所有 toast 标题（断言「弹了哪条提示」）。 */
function toastTitles(): string[] {
  return useAppStore.getState().toasts.map((item) => item.title);
}

beforeEach(() => {
  resetStore();
  mock = installMockGit({});
  vi.mocked(openDialog).mockReset();
  vi.mocked(openDialog).mockResolvedValue(PICKED);
});

describe('RepoMenu · 新建仓库（git init）', () => {
  /*
   * v0.1.5 重构后的契约：**只做新建这一件事**。
   *
   * 以前是「先 open_repo 试开，成功就切过去」，两个入口前半段完全重合。
   * 现在直接 init；已是仓库就提示 ALREADY_REPO，什么都不做。
   */
  it('选中空目录 → 直接 init_repo，不再先 open_repo 探测', async () => {
    renderMenu();

    await userEvent.click(screen.getByText('新建仓库（git init）…'));

    await waitFor(() => {
      expect(mock.count('init_repo')).toBe(1);
    });
    expect(mock.lastArgs('init_repo')?.['path']).toBe(PICKED);
    // 关键契约：不再先试开（省掉一次全量 open_repo：refs / log / status）
    expect(mock.count('open_repo')).toBe(0);

    await waitFor(() => {
      expect(useAppStore.getState().repo?.path).toBe(PICKED);
    });
    expect(useAppStore.getState().overlay).toBeNull();
    expect(toastTitles().some((title) => title.includes('已在此处创建 Git 仓库'))).toBe(true);
  });

  it('选中已经是仓库的目录 → 只提示，不打开、不建标签、不弹确认', async () => {
    mock.failOnce('init_repo', 'ALREADY_REPO');
    renderMenu();
    const tabsBefore = useAppStore.getState().openTabs.length;

    await userEvent.click(screen.getByText('新建仓库（git init）…'));

    await waitFor(() => {
      expect(toastTitles()).toContain('这个文件夹已经是 Git 仓库');
    });
    // 「只提示」的全部含义：没有打开、没有新标签、没有弹窗、没有再次探测
    expect(useAppStore.getState().repo).toBeNull();
    expect(useAppStore.getState().openTabs.length).toBe(tabsBefore);
    expect(useAppStore.getState().overlay).toBeNull();
    expect(mock.count('open_repo')).toBe(0);
  });
});

describe('Guard · 起始页三个入口', () => {
  it('不再有「在此处初始化仓库」—— 即使 lastPickPath 有值也不渲染', () => {
    // 保留 lastPickPath 是刻意的：这条用例锁的是「UI 不再拿它做入口」，
    // 而不是「字段必须删掉」—— 字段本身还可以用来显示上次选的路径。
    useAppStore.setState({ lastPickPath: PICKED, repo: null });
    renderGuard(new AppError('NOT_A_REPO', '这个文件夹不是 Git 仓库'));

    expect(screen.queryByRole('button', { name: /在此处初始化仓库/ })).toBeNull();
  });

  it('三个主操作的文案与顺序和加号菜单一致（克隆 → 打开 → 新建）', () => {
    renderGuard(null);

    const actions = Array.from(
      document.querySelectorAll<HTMLElement>('.first-run-card'),
    ).map((node) => node.textContent?.trim() ?? '');
    expect(actions).toHaveLength(3);
    expect(actions[0]).toContain('克隆仓库…');
    expect(actions[1]).toContain('打开仓库文件夹…');
    expect(actions[2]).toContain('新建仓库（git init）…');
  });

  it('NOT_A_REPO 的说明指向「新建仓库（git init）」这个入口', () => {
    renderGuard(new AppError('NOT_A_REPO', '这个文件夹不是 Git 仓库'));

    const desc = document.querySelector('.inline-notice')?.textContent ?? '';
    expect(desc).toContain('新建仓库（git init）');
    // 旧文案引导用户去点一个已经不存在的按钮，不能回归
    expect(desc).not.toContain('在此处初始化');
  });
});
