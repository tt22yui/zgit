// @vitest-environment jsdom
/**
 * 跨重启恢复标签组（v0.5 / v0.7）——「标签多也不能卡死」的核心断言在这里。
 *
 * 关键指标：**`ipc.open_repo` 的调用次数**。启动阶段必须恒为 1，与标签数量无关。
 *
 * v0.7 起会话存在 `prefs.json`（`get_tabs_session` / `set_tabs_session`），不再用 localStorage ——
 * 所以「上次留下的标签组」通过 mock 的 `tabsSession` 注入，落盘断言读 `mock.tabsSession()`。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { invoke, type InvokeArgs } from '@tauri-apps/api/core';

import { installMockGit, type MockGit } from './test/gitMock';
import { loadSession, type TabsSession } from './lib/session';
import { cloneDefaults } from './lib/prefs';
import { attachSessionPersistence, useAppStore } from './store';

let mock: MockGit;

function reset(): void {
  localStorage.clear();
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
    env: 'probing',
    git: null,
    dataDir: null,
    recentRepos: [],
    // 不走 bootstrap 的用例默认视为「已恢复」，否则落盘会被门禁挡住
    sessionRestored: true,
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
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
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    pendingStage: null,
    committing: false,
    toasts: [],
  });
}

const threeTabs: TabsSession = {
  v: 1,
  tabs: [
    { path: 'D:/tmp/repo-a', name: 'repo-a', alias: null, group: null, pin: null },
    { path: 'D:/tmp/repo-b', name: 'repo-b', alias: null, group: null, pin: null },
    { path: 'D:/tmp/repo-c', name: 'repo-c', alias: null, group: null, pin: null },
  ],
  active: 'D:/tmp/repo-b',
  groups: [],
};

/** 装一个「prefs.json 里已经存着这份会话」的假后端。 */
function seed(session: TabsSession): MockGit {
  mock = installMockGit({ tabsSession: session });
  return mock;
}

async function boot(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().bootstrap();
  });
}

/** 等 debounce / 异步 IPC 落定后取「磁盘上」的会话。 */
async function savedSession(): Promise<TabsSession> {
  return loadSession();
}

beforeEach(() => {
  reset();
});

describe('bootstrap · 会话恢复（懒加载）', () => {
  it('3 个标签只调 1 次 open_repo，标签条立刻有 3 个、只有激活那个已加载', async () => {
    seed(threeTabs);
    await boot();

    const state = useAppStore.getState();
    expect(mock.count('open_repo')).toBe(1); // ←「不卡死」的核心断言
    expect(state.openTabs).toEqual(['D:/tmp/repo-a', 'D:/tmp/repo-b', 'D:/tmp/repo-c']);
    expect(state.activeTab).toBe('D:/tmp/repo-b');
    expect(Object.keys(state.perRepo)).toEqual(['D:/tmp/repo-b']);
    // 元信息：三个都有名字，只有激活那个 loaded
    expect(state.tabMeta['D:/tmp/repo-a']).toMatchObject({ name: 'repo-a', loaded: false });
    expect(state.tabMeta['D:/tmp/repo-c']).toMatchObject({ name: 'repo-c', loaded: false });
    expect(state.tabMeta['D:/tmp/repo-b']).toMatchObject({ loaded: true });
    // 激活标签的数据片真的填好了（不是空壳）
    expect(state.repo?.path).toBe('D:/tmp/repo-b');
    expect(state.log.length).toBeGreaterThan(0);
  });

  it('点未加载标签 → 再 open_repo 一次（总计 2），并切换到它', async () => {
    seed(threeTabs);
    await boot();

    await act(async () => {
      useAppStore.getState().switchTab('D:/tmp/repo-a');
    });

    expect(mock.count('open_repo')).toBe(2);
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-a');
    expect(useAppStore.getState().repo?.path).toBe('D:/tmp/repo-a');
    expect(useAppStore.getState().tabMeta['D:/tmp/repo-a']).toMatchObject({ loaded: true });
    // 另外两个仍是未加载 / 已加载（b 已加载过，c 仍未加载）
    expect(useAppStore.getState().tabMeta['D:/tmp/repo-c']).toMatchObject({ loaded: false });
  });

  it('active 打不开 → 按 tabs 顺序试下一个，成功的成为激活标签', async () => {
    seed({ ...threeTabs, active: 'D:/tmp/repo-a' });
    mock.failOnce('open_repo', 'PATH_MISSING', 'repo-a 已被删除');

    await boot();

    const state = useAppStore.getState();
    // a 失败一次 + b 成功一次
    expect(mock.count('open_repo')).toBe(2);
    expect(state.openTabs).toEqual(['D:/tmp/repo-b', 'D:/tmp/repo-c']); // a 被移除
    expect(state.activeTab).toBe('D:/tmp/repo-b');
    expect(state.toasts.some((toast) => toast.title.includes('打不开'))).toBe(true);
    expect(state.toasts.at(-1)?.title).toBe('打不开 repo-a');
  });

  it('全部打不开 → 空态 + 保留其余标签（可点开重试）', async () => {
    seed({
      v: 1,
      tabs: [
        { path: 'D:/tmp/gone-1', name: 'gone-1', alias: null, group: null, pin: null },
        { path: 'D:/tmp/gone-2', name: 'gone-2', alias: null, group: null, pin: null },
      ],
      active: 'D:/tmp/gone-1',
      groups: [],
    });
    mock.failTimes('open_repo', 2, 'PATH_MISSING', '已被删除');

    await boot();

    const state = useAppStore.getState();
    // 两个都试过了（每次都失败 → 每次都从 openTabs 删掉）
    expect(mock.count('open_repo')).toBe(2);
    expect(state.openTabs).toEqual([]);
    expect(state.activeTab).toBeNull();
    expect(state.repo).toBeNull();
    // 守卫页要能说明原因；两条失败各一条 toast
    expect(state.repoError).not.toBeNull();
    expect(state.toasts.filter((toast) => toast.title.includes('打不开')).length).toBe(2);
    expect(state.toasts.map((toast) => toast.title)).toContain('打不开 gone-2');
  });

  it('关闭未加载标签：不触发任何 IPC，标签数减一', async () => {
    seed(threeTabs);
    await boot();
    const before = mock.calls.length;

    act(() => {
      useAppStore.getState().closeTab('D:/tmp/repo-c');
    });

    expect(mock.calls.length).toBe(before); // 没有任何新调用
    expect(useAppStore.getState().openTabs).toEqual(['D:/tmp/repo-a', 'D:/tmp/repo-b']);
    expect(useAppStore.getState().tabMeta['D:/tmp/repo-c']).toBeUndefined();
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-b'); // 关的不是当前标签
  });

  it('关闭「当前」标签且邻居未加载 → 懒加载邻居（此时才产生第 2 次 open_repo）', async () => {
    seed(threeTabs); // active = repo-b（中间），邻居是 repo-c
    await boot();
    expect(mock.count('open_repo')).toBe(1);

    await act(async () => {
      useAppStore.getState().closeTab('D:/tmp/repo-b');
    });

    // 邻居是懒加载的（异步）：轮询到「打开完成并激活」为止，不靠固定拍数（并发跑时会假红）
    await vi.waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-c');
      expect(useAppStore.getState().tabMeta['D:/tmp/repo-c']).toMatchObject({ loaded: true });
    });
    const state = useAppStore.getState();
    expect(state.openTabs).toEqual(['D:/tmp/repo-a', 'D:/tmp/repo-c']);
    expect(state.activeTab).toBe('D:/tmp/repo-c');
    expect(mock.count('open_repo')).toBe(2);
  });

  it('StrictMode 双调用 bootstrap 不会重复恢复', async () => {
    seed(threeTabs);
    await boot();
    await boot();
    expect(mock.count('open_repo')).toBe(1);
    expect(useAppStore.getState().openTabs).toHaveLength(3);
  });
});

describe('bootstrap · 没有会话时保持旧行为', () => {
  it('打开最近一个仍存在的仓库', async () => {
    mock = installMockGit({
      recentRepos: [
        { path: 'D:/tmp/recent-1', name: 'recent-1', exists: true, dirty: null, openedAt: '2026-10-30T10:00:00+08:00' },
      ],
    });
    await boot();

    expect(mock.count('open_repo')).toBe(1);
    expect(useAppStore.getState().openTabs).toEqual(['D:/tmp/recent-1']);
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/recent-1');
  });

  it('localStorage 里还有旧会话（v0.5 遗留）→ 一律忽略，不恢复也不搬', async () => {
    mock = installMockGit({ tabsSession: null, recentRepos: [] });
    localStorage.setItem('zgit.tabs.v1', JSON.stringify(threeTabs));

    await boot();

    // v0.3.5 起只剩 `prefs.json` 一个来源：删数据目录必须等于重置
    expect(useAppStore.getState().openTabs).toEqual([]);
    expect(mock.count('open_repo')).toBe(0);
    expect(mock.tabsSession()).toBeNull();
  });
});

describe('会话落盘（attachSessionPersistence）', () => {
  it('openTabs / activeTab 变化后 debounce 写一次', async () => {
    seed(threeTabs);
    await boot();

    const detach = attachSessionPersistence();
    expect((await savedSession()).tabs).toHaveLength(3); // 还没写新的（仍是上次那份）

    act(() => {
      useAppStore.getState().switchTab('D:/tmp/repo-a');
    });

    await vi.waitFor(async () => {
      const saved = await savedSession();
      expect(saved.tabs.map((tab) => tab.path)).toEqual(['D:/tmp/repo-a', 'D:/tmp/repo-b', 'D:/tmp/repo-c']);
      expect(saved.active).toBe('D:/tmp/repo-a');
    });

    detach();
  });

  it('清理函数在卸载时 flush（模拟关窗前的最后一次变化不丢）', async () => {
    mock = installMockGit({});
    await openAB();

    const detach = attachSessionPersistence();
    act(() => {
      useAppStore.getState().closeTab('D:/tmp/repo-b');
    });
    // closeTab 里切邻居是异步的：等 activeTab 真的落到 A 再 flush
    await vi.waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-a');
    });
    detach(); // 立即 flush

    await vi.waitFor(async () => {
      const saved = await savedSession();
      expect(saved.tabs.map((tab) => tab.path)).toEqual(['D:/tmp/repo-a']);
      expect(saved.active).toBe('D:/tmp/repo-a');
    });
    expect(mock.tabsSession()).not.toBeNull();
  });
});

/** 打开 A、B 两个仓库（B 为激活）。 */
async function openAB(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/repo-a');
    await useAppStore.getState().openRepo('D:/tmp/repo-b');
  });
}

describe('会话落盘 · 失败静默与写入顺序（QA 补充）', () => {
  it('落盘失败静默：不弹 toast、不产生 overlay，界面状态不回滚', async () => {
    mock = installMockGit({});
    await openAB();
    // 只看「落盘失败」这一次：清掉打开仓库过程中的 toast
    useAppStore.setState({ toasts: [], overlay: null });
    mock.failTimes('set_tabs_session', 5, 'GIT_FAILED', '磁盘只读：prefs.json 写不进去');

    const detach = attachSessionPersistence();
    act(() => {
      useAppStore.getState().switchTab('D:/tmp/repo-a');
    });
    await vi.waitFor(() => expect(mock.count('set_tabs_session')).toBe(1));
    // 让还没落定的 IPC reject 走完，再看界面
    await new Promise((resolve) => setTimeout(resolve, 30));

    const state = useAppStore.getState();
    expect(state.toasts).toEqual([]);
    expect(state.overlay).toBeNull();
    // 标签切换本身是成功的（写会话失败不影响当前操作）
    expect(state.activeTab).toBe('D:/tmp/repo-a');
    detach();
  });

  it('连续快速切标签 → debounce 只落一次，且落的是最新状态', async () => {
    seed(threeTabs); // 磁盘上这份的 active 是 repo-b
    await boot();
    const detach = attachSessionPersistence();

    act(() => {
      useAppStore.setState({ activeTab: 'D:/tmp/repo-a' });
    });
    act(() => {
      useAppStore.setState({ activeTab: 'D:/tmp/repo-b' });
    });
    act(() => {
      useAppStore.setState({ activeTab: 'D:/tmp/repo-c' });
    });

    await vi.waitFor(() => expect(mock.count('set_tabs_session')).toBe(1)); // 三次变化只写一次
    const saved = await savedSession();
    expect(saved.active).toBe('D:/tmp/repo-c');
    expect(saved.tabs.map((tab) => tab.path)).toEqual([
      'D:/tmp/repo-a',
      'D:/tmp/repo-b',
      'D:/tmp/repo-c',
    ]);
    detach();
  });

  it('后端写入乱序完成（第一次卡住 / 第二次快）→ 磁盘仍是新会话', async () => {
    mock = installMockGit({});
    await openAB();

    // 在 mock 之上再包一层：让第一条 set_tabs_session 卡在闸门上，
    // 直到第二条已经发出后才放行 —— 模拟「后端后写先完成」。
    const base = vi.mocked(invoke).getMockImplementation();
    expect(base).toBeDefined();
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const applied: Array<string | null> = [];
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: InvokeArgs) => {
      if (cmd !== 'set_tabs_session') {
        return base?.(cmd, args);
      }
      const session = ((args ?? {}) as { session?: TabsSession | null }).session ?? null;
      applied.push(session?.active ?? null);
      if (applied.length === 1) {
        await firstGate;
      }
      return base?.(cmd, args);
    });

    const detach = attachSessionPersistence();
    act(() => {
      useAppStore.setState({ activeTab: 'D:/tmp/repo-a' });
    });
    await vi.waitFor(() => expect(applied).toHaveLength(1));
    act(() => {
      useAppStore.setState({ activeTab: 'D:/tmp/repo-b' });
    });
    // 第二次 debounce（200ms）到期：串行队列把它排在第一次之后，还没发出去
    await new Promise((resolve) => setTimeout(resolve, 320));
    expect(applied).toHaveLength(1);

    releaseFirst();
    await vi.waitFor(() => expect(applied).toHaveLength(2));
    // 落地顺序 = 发起顺序，最后一条是新会话
    expect(applied).toEqual(['D:/tmp/repo-a', 'D:/tmp/repo-b']);
    await vi.waitFor(async () => {
      expect((await savedSession()).active).toBe('D:/tmp/repo-b');
    });
    detach();
  });

  it('没有标签时落盘的是空会话；下次启动回到「打开最近一个仓库」', async () => {
    mock = installMockGit({});
    await openAB();
    const detach = attachSessionPersistence();

    // 等价于「恢复上次会话时全部打不开」之后的状态。v0.9（T03）起 `closeTab` 允许关掉
    // 最后一张（关完进空态），这条路径现在 UI 上也走得到，语义必须与迁移前一致：
    // 空会话落盘 → 重启回落到「打开最近一个仓库」的兜底。
    act(() => {
      useAppStore.setState({
        openTabs: [],
        activeTab: null,
        tabMeta: {},
        perRepo: {},
        repo: null,
      });
    });
    await vi.waitFor(async () => {
      const saved = await savedSession();
      expect(saved.tabs).toEqual([]);
      expect(saved.active).toBeNull();
    });
    detach();

    // 模拟重启：磁盘上就是这份「空会话」（真实后端会归一化成 null，两者读起来等价）
    const disk = mock.tabsSession();
    reset();
    mock = installMockGit({
      tabsSession: disk,
      recentRepos: [
        {
          path: 'D:/tmp/recent-1',
          name: 'recent-1',
          exists: true,
          dirty: null,
          openedAt: '2026-10-30T10:00:00+08:00',
        },
      ],
    });
    await boot();

    expect(useAppStore.getState().openTabs).toEqual(['D:/tmp/recent-1']);
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/recent-1');
    expect(mock.count('open_repo')).toBe(1);
  });
});

describe('会话落盘 · 恢复完成前不许写（回归：重启后只剩一个标签）', () => {
  it('bootstrap 恢复前的状态变化不会把上次的会话覆盖成空', async () => {
    // 上次关窗时留下的 3 个标签（现在在 prefs.json 里）
    seed(threeTabs);
    useAppStore.setState({
      sessionRestored: false,
      openTabs: [],
      activeTab: null,
      tabMeta: {},
      perRepo: {},
    });

    // App 挂载时的顺序：先开始 bootstrap（异步），同时订阅持久化
    const detach = attachSessionPersistence();

    // bootstrap 还没走到「读会话」时，任意无关状态变化都会触发一次防抖写盘
    act(() => {
      useAppStore.setState({ env: 'ready' });
    });
    await new Promise((resolve) => setTimeout(resolve, 260));

    // 关键：上次的会话必须还在，而且**一次都没写过**
    expect(mock.count('set_tabs_session')).toBe(0);
    expect((await savedSession()).tabs).toHaveLength(3);

    await boot();

    const state = useAppStore.getState();
    expect(state.sessionRestored).toBe(true);
    expect(state.openTabs).toHaveLength(3);
    expect(state.activeTab).toBe('D:/tmp/repo-b');
    // 懒加载：只开激活的那一个
    expect(mock.count('open_repo')).toBe(1);

    detach();
  });

  it('恢复完成之后，关标签照常落盘', async () => {
    seed({
      v: 1,
      tabs: [
        { path: 'D:/tmp/repo-a', name: 'repo-a', alias: null, group: null, pin: null },
        { path: 'D:/tmp/repo-b', name: 'repo-b', alias: null, group: null, pin: null },
      ],
      active: 'D:/tmp/repo-a',
      groups: [],
    });
    useAppStore.setState({ sessionRestored: false, openTabs: [], activeTab: null, tabMeta: {}, perRepo: {} });

    await boot();
    const detach = attachSessionPersistence();

    await act(async () => {
      useAppStore.getState().closeTab('D:/tmp/repo-b');
    });

    await vi.waitFor(async () => {
      expect((await savedSession()).tabs.map((tab) => tab.path)).toEqual(['D:/tmp/repo-a']);
    });
    detach();
  });
});

describe('bootstrap · 兜底分支不覆盖已有标签（回归：重启后 active 漂移）', () => {
  it('后端会话为空但界面已有标签 → 不 openRepo、不切走 active', async () => {
    // 真机抽查时抓到过：重启后 active 从 demo-alpha 漂到 demo-beta / zgit（会话里的 active 被兜底
    // 分支的 `openRepo(recentRepos[0])` 覆盖）。这里把那一刻的状态固定下来。
    seed(threeTabs);
    await boot();
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-b');

    // 后端会话此时读出来是空（模拟 IPC 抖动 / 另一路 bootstrap 抢先跑完），
    // 但界面已经有 3 个标签、active = repo-b。
    mock = installMockGit({
      tabsSession: null,
      recentRepos: [
        {
          path: 'D:/tmp/recent-1',
          name: 'recent-1',
          exists: true,
          dirty: null,
          openedAt: '2026-10-30T10:00:00+08:00',
        },
      ],
    });
    useAppStore.setState({ sessionRestored: false });
    await boot();

    expect(mock.count('get_tabs_session')).toBe(1); // 兜底分支确实被走到了
    expect(mock.count('open_repo')).toBe(0); // 但绝不打开「最近仓库」
    expect(useAppStore.getState().openTabs).toEqual([
      'D:/tmp/repo-a',
      'D:/tmp/repo-b',
      'D:/tmp/repo-c',
    ]);
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-b');
  });
});

describe('会话落盘 · active 指向已不存在的仓库（边界 E）', () => {
  it('active 打不开 → 标签被移除，磁盘回写与界面一致', async () => {
    seed({ ...threeTabs, active: 'D:/tmp/repo-a' });
    mock.failOnce('open_repo', 'PATH_MISSING', 'repo-a 已被删除');
    useAppStore.setState({
      sessionRestored: false,
      openTabs: [],
      activeTab: null,
      tabMeta: {},
      perRepo: {},
    });

    const detach = attachSessionPersistence();
    await boot();

    // 界面上 a 被移除，回退到 b
    const state = useAppStore.getState();
    expect(state.openTabs).toEqual(['D:/tmp/repo-b', 'D:/tmp/repo-c']);
    expect(state.activeTab).toBe('D:/tmp/repo-b');

    // 磁盘上必须是同一份（active 也改成 b，没有留下指向已删除仓库的 active）
    await vi.waitFor(async () => {
      const saved = await savedSession();
      expect(saved.tabs.map((tab) => tab.path)).toEqual(['D:/tmp/repo-b', 'D:/tmp/repo-c']);
      expect(saved.active).toBe('D:/tmp/repo-b');
    });
    detach();
  });
});
