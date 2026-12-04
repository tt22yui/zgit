/**
 * `store.cloneRepo` 的「克隆后直接进分组」契约（v0.3.20）。
 *
 * 三条，全部围绕同一件事：**分组的登记只发生在克隆成功之后**。
 *
 * 1. 带一个已登记的组名（大小写 / 前后空格不同）→ 落到**登记的拼写**上，`groups` 不新增；
 * 2. 带一个新组名 → 追加到 `groups` 末尾，标签归属等于它，且 toast 只有「已克隆 …」一条
 *    （绝不能走 `createGroupAndMove` / `moveToGroup` —— 它们要求已有标签 path，还会多弹
 *    一条「已移动到…」，克隆场景只该有一句结论）；
 * 3. 克隆失败 → `groups` 与 `openTabs` 都不动：用户不该在标签条上看到一个空分组。
 *
 * 不渲染任何组件，所以不需要 `act`：`cloneRepo` 是 async 的 store 动作，
 * `await` 它就等于等完整条链路（`addTab` → `activate` → `refreshTab`）跑完。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';

let mock: MockGit;

const URL = 'https://github.com/tt22yui/hello-zgit.git';
const PARENT = 'D:/repo/clone';
const PATH = `${PARENT}/hello-zgit`;

function reset(groups: string[] = []): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    groups,
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    hasMore: false,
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
    menu: null,
    busy: null,
    onboard: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    toasts: [],
    pendingStage: null,
    committing: false,
    recentRepos: [],
  });
}

beforeEach(() => {
  reset();
  mock = installMockGit();
});

describe('store.cloneRepo · 克隆后放入分组', () => {
  it('已登记的组名（带空格）→ 落到登记的拼写，groups 长度不变', async () => {
    reset(['工作', '存档']);

    const error = await useAppStore.getState().cloneRepo(URL, PARENT, { group: ' 工作 ' });

    expect(error).toBeNull();
    expect(mock.count('clone_repo')).toBe(1);
    expect(useAppStore.getState().openTabs).toEqual([PATH]);
    expect(useAppStore.getState().tabMeta[PATH]?.group).toBe('工作');
    expect(useAppStore.getState().groups).toEqual(['工作', '存档']);
  });

  it('忽略大小写命中已有组时也用登记的拼写（色标按 indexOf 取色）', async () => {
    reset(['API']);

    await useAppStore.getState().cloneRepo(URL, PARENT, { group: 'api' });

    expect(useAppStore.getState().tabMeta[PATH]?.group).toBe('API');
    expect(useAppStore.getState().groups).toEqual(['API']);
  });

  it('新组名 → 追加到 groups 末尾、标签归属等于它，toast 只有「已克隆 …」一条', async () => {
    reset([]);

    const error = await useAppStore.getState().cloneRepo(URL, PARENT, { group: '实验' });

    expect(error).toBeNull();
    const state = useAppStore.getState();
    expect(state.groups).toEqual(['实验']);
    expect(state.tabMeta[PATH]?.group).toBe('实验');
    // 只该有一条结论：多加的那条「已移动到…」说明走了 `createGroupAndMove`，属于错路
    expect(state.toasts.map((toast) => toast.title)).toEqual(['已克隆 hello-zgit']);
  });

  it('不传 group（打开 / 懒加载那条路）→ 标签不分组，groups 不动', async () => {
    reset(['工作']);

    await useAppStore.getState().cloneRepo(URL, PARENT);

    expect(useAppStore.getState().tabMeta[PATH]?.group).toBeNull();
    expect(useAppStore.getState().groups).toEqual(['工作']);
  });

  it('克隆失败 → groups 与 openTabs 都不变（不留空分组）', async () => {
    reset(['工作']);
    mock.failOnce('clone_repo', 'TARGET_NOT_EMPTY');

    const error = await useAppStore.getState().cloneRepo(URL, PARENT, { group: '没建成的组' });

    expect(error).not.toBeNull();
    expect(error?.code).toBe('TARGET_NOT_EMPTY');
    expect(useAppStore.getState().groups).toEqual(['工作']);
    expect(useAppStore.getState().openTabs).toEqual([]);
    expect(useAppStore.getState().tabMeta).toEqual({});
  });
});
