// @vitest-environment jsdom
/**
 * T03 · 标签动作与会话接线（别名 / 分组 / 固定 / 关闭族 / 空态 / 标签上限）。
 *
 * 这里断言的是**动作本身**（返回值、store 状态、落盘内容与顺序），不是 UI：
 * - CLS-05 的 busy 守卫按仓库隔离，四个关闭动作返回 false + toast；
 * - CLS-02/03 的批量关闭保留固定标签；CLS-04 的邻居按**视觉顺序**（不是 `openTabs`）；
 * - §1.7 的落盘通道：主动操作走 `flushSession()` 立即写，切标签仍走 200ms 防抖；
 * - §2.3 的空态迁移：`repo === null && !repoLoading`（Guard 才会渲染起始页）；
 * - T-04 / F-6 的标签上限（`MAX_SESSION_TABS`）；
 * - D-3 / PIN-01：跨重启恢复后别名 / 分组 / 固定必须还在（占位 meta 与懒加载都不能擦）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { loadSession, MAX_SESSION_TABS, type TabsSession } from './lib/session';
import { visualOrder, type TabMeta } from './lib/tabs';
import { attachSessionPersistence, flushSession, useAppStore } from './store';

let mock: MockGit;

/** 复用 `store.test.ts` 的复位口径，额外补 `groups` / `sessionRestored`。 */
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
    groups: [],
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

/** 一条「干净」的 TabMeta（测试里手摆状态时用）。 */
function meta(name: string, extra: Partial<TabMeta> = {}): TabMeta {
  return {
    name,
    dirty: false,
    changeCount: 0,
    loaded: true,
    loading: false,
    stale: false,
    alias: null,
    group: null,
    pin: null,
    ...extra,
  };
}

const A = 'D:/tmp/repo-a';
const B = 'D:/tmp/repo-b';
const C = 'D:/tmp/repo-c';
const D = 'D:/tmp/repo-d';

async function open(path: string): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo(path);
  });
}

async function savedSession(): Promise<TabsSession> {
  return loadSession();
}

/** 取出某个标签在磁盘会话里的那条（找不到返回 undefined）。 */
function savedTab(session: TabsSession, path: string): TabsSession['tabs'][number] | undefined {
  return session.tabs.find((tab) => tab.path === path);
}

beforeEach(() => {
  reset();
  mock = installMockGit({ files: [change('src/a.ts', false), change('src/b.ts', false)] });
});

/**
 * 收尾：等在途的 `refreshTab` 跑完（v0.3.17）。
 *
 * 为什么需要：`switchTab` 内部发起一次异步刷新，而不少用例是**同步** `act(() => switchTab(x))`
 * 之后就直接断言 —— 断言完测试就结束了，那一串 await 还在半路。环境拆除后
 * `ipc.probe` 已经被换掉，它回来时读到 `undefined.branch` 就是一条 Unhandled Rejection
 * （用例全绿、但 vitest 退出码是 1）。
 *
 * 修法是「让用例等它收尾」，**不是**在 `runRefresh` 里加 `?.` —— 那会把真实的空值错误吞掉。
 * 超时后静默放过：这只影响收尾卫生，不改变任何断言。
 */
afterEach(async () => {
  try {
    await vi.waitFor(
      () => {
        const state = useAppStore.getState();
        expect(state.logLoading || state.statusLoading).toBe(false);
      },
      { timeout: 2000 },
    );
  } catch {
    /* 有用例故意把 loading 停在 true（断言的就是那个状态），这里不追究 */
  }
});

/* ===================== T-04 · 标签上限（MAX_SESSION_TABS） ===================== */

describe('addTab · 运行时标签上限（T-04 / F-6）', () => {
  it('已满 → 下一个仓库被拒：toast + 不建标签 + 激活仓库不变', async () => {
    const paths = Array.from({ length: MAX_SESSION_TABS }, (_, index) => `D:/tmp/repo-${index}`);
    const tabMeta: Record<string, TabMeta> = {};
    for (const path of paths) {
      tabMeta[path] = meta(path.slice(-6));
    }
    useAppStore.setState({ openTabs: paths, tabMeta, activeTab: paths[0], repo: null, perRepo: {} });
    const before = useAppStore.getState();

    await open('D:/tmp/repo-new');

    const state = useAppStore.getState();
    expect(state.openTabs).toHaveLength(MAX_SESSION_TABS);
    expect(state.openTabs).not.toContain('D:/tmp/repo-new');
    // 不留残标签：meta / 数据片都没有它
    expect(state.tabMeta['D:/tmp/repo-new']).toBeUndefined();
    expect(state.perRepo['D:/tmp/repo-new']).toBeUndefined();
    // 当前激活仓库不变（被拒时不能顺手切走）
    expect(state.activeTab).toBe(before.activeTab);
    expect(
      state.toasts.some((toast) => toast.title === `最多同时打开 ${MAX_SESSION_TABS} 个仓库`),
    ).toBe(true);
  });

  it('未满时正常建标签（守卫只在「真的要新建」时生效）', async () => {
    await open(A);
    await open(B);
    expect(useAppStore.getState().openTabs).toEqual([A, B]);
  });

  it('满员时把标签移入分组 → 数量不变（分组不改变数量）', async () => {
    const paths = Array.from({ length: MAX_SESSION_TABS }, (_, index) => `D:/tmp/repo-${index}`);
    const tabMeta: Record<string, TabMeta> = {};
    for (const path of paths) {
      tabMeta[path] = meta(path.slice(-6));
    }
    useAppStore.setState({ openTabs: paths, tabMeta, activeTab: paths[0] });

    act(() => {
      useAppStore.getState().createGroupAndMove(paths[3] as string, '前端');
    });

    expect(useAppStore.getState().openTabs).toHaveLength(MAX_SESSION_TABS);
    expect(useAppStore.getState().tabMeta[paths[3] as string]?.group).toBe('前端');
  });

  /*
   * 下面三条钉的是「入口先拦」而不是「末端兜底」：
   * 用户不该先选完目录、甚至 `git init` / `git clone` 跑完，才被告知标签满了。
   */
  it('满员时 openRepo 连 `open_repo` 都不调（不是等到 addTab 才拒）', async () => {
    const paths = Array.from({ length: MAX_SESSION_TABS }, (_, index) => `D:/tmp/repo-${index}`);
    const tabMeta: Record<string, TabMeta> = {};
    for (const path of paths) {
      tabMeta[path] = meta(path.slice(-6));
    }
    useAppStore.setState({ openTabs: paths, tabMeta, activeTab: paths[0] });

    await open('D:/tmp/repo-new');

    // 一个 IPC 都没发出去：目录选择器 / 后端都不该为一次注定被拒的打开白跑
    expect(mock.count('open_repo')).toBe(0);
    expect(useAppStore.getState().openTabs).toHaveLength(MAX_SESSION_TABS);
  });

  it('满员时 initRepo 不跑 `init_repo`（不留下「变成仓库却没标签」的半成品）', async () => {
    const paths = Array.from({ length: MAX_SESSION_TABS }, (_, index) => `D:/tmp/repo-${index}`);
    const tabMeta: Record<string, TabMeta> = {};
    for (const path of paths) {
      tabMeta[path] = meta(path.slice(-6));
    }
    useAppStore.setState({ openTabs: paths, tabMeta, activeTab: paths[0] });

    let error: unknown = 'not-run';
    await act(async () => {
      error = await useAppStore.getState().initRepo('D:/tmp/repo-fresh');
    });

    expect(error).toBeNull();
    expect(mock.count('init_repo')).toBe(0);
  });

  it('满员时打开已经在标签里的仓库 → 正常切过去（切标签不算新增）', async () => {
    const paths = Array.from({ length: MAX_SESSION_TABS }, (_, index) => `D:/tmp/repo-${index}`);
    const tabMeta: Record<string, TabMeta> = {};
    for (const path of paths) {
      tabMeta[path] = meta(path.slice(-6));
    }
    useAppStore.setState({ openTabs: paths, tabMeta, activeTab: paths[1] });

    await open(paths[0] as string);

    expect(useAppStore.getState().activeTab).toBe(paths[0]);
    expect(useAppStore.getState().openTabs).toHaveLength(MAX_SESSION_TABS);
    // 关键：不能因为「满员」把这次切换也拒了（懒加载会自己补一次 open_repo，属正常）
    expect(
      useAppStore.getState().toasts.some((toast) => toast.title.includes('最多同时打开')),
    ).toBe(false);
  });
});

/* ======================= ALS · 别名写盘（§1.7 立即写） ======================= */

describe('setAlias · 立即落盘', () => {
  it('写别名 / 清空别名都同步进 tabMeta，并触发 setTabsSession（不等 200ms 防抖）', async () => {
    await open(A);
    const detach = attachSessionPersistence();
    try {
      const writesBefore = mock.count('set_tabs_session');

      act(() => {
        useAppStore.getState().setAlias(A, '  payment-api  ');
      });
      expect(useAppStore.getState().tabMeta[A]?.alias).toBe('payment-api');
      await vi.waitFor(async () => {
        expect(savedTab(await savedSession(), A)?.alias).toBe('payment-api');
      });
      expect(mock.count('set_tabs_session')).toBeGreaterThan(writesBefore);

      // 清空（纯空白）→ null，标签回落目录名（ALS-03），磁盘上也不留空串
      act(() => {
        useAppStore.getState().setAlias(A, '   ');
      });
      expect(useAppStore.getState().tabMeta[A]?.alias).toBeNull();
      await vi.waitFor(async () => {
        expect(savedTab(await savedSession(), A)?.alias).toBeNull();
      });

      // 传 null 等价于清空；21 字符截到 20
      act(() => {
        useAppStore.getState().setAlias(A, 'abcdefghijklmnopqrstu');
      });
      expect(useAppStore.getState().tabMeta[A]?.alias).toBe('abcdefghijklmnopqrst');
      act(() => {
        useAppStore.getState().setAlias(A, null);
      });
      expect(useAppStore.getState().tabMeta[A]?.alias).toBeNull();
    } finally {
      detach();
    }
  });

  it('别名只在激活标签上时才靠订阅触发写盘；主动操作那条路不依赖订阅键', async () => {
    // 非激活标签改别名：subscriber 的 keyOf 只看激活标签，能落盘完全靠 flushSession()
    await open(A);
    await open(B);
    const detach = attachSessionPersistence();
    try {
      act(() => {
        useAppStore.getState().setAlias(A, '非激活标签的别名');
      });
      await vi.waitFor(async () => {
        expect(savedTab(await savedSession(), A)?.alias).toBe('非激活标签的别名');
      });
    } finally {
      detach();
    }
  });

  it('flushSession 在 sessionRestored === false 时 no-op（不会用空标签冲掉上次会话）', async () => {
    await open(A);
    useAppStore.setState({ sessionRestored: false });
    const calls = mock.count('set_tabs_session');

    act(() => {
      flushSession();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(mock.count('set_tabs_session')).toBe(calls);
  });
});

/* ============================ PIN · 固定 ============================ */

describe('togglePin · 固定与取消固定', () => {
  it('固定取 max(pin)+1 → 1..n；取消写 null；openTabs 顺序永不重排', async () => {
    await open(A);
    await open(B);
    await open(C);
    useAppStore.setState({ activeTab: A });

    act(() => {
      useAppStore.getState().togglePin(B);
    });
    expect(useAppStore.getState().tabMeta[B]?.pin).toBe(1);
    act(() => {
      useAppStore.getState().togglePin(C);
    });
    expect(useAppStore.getState().tabMeta[C]?.pin).toBe(2);

    // 视觉顺序由 pin 派生：固定区 b,c → 未分组 a
    const state = useAppStore.getState();
    expect(state.openTabs).toEqual([A, B, C]);
    expect(visualOrder(state.openTabs, state.tabMeta, state.groups)).toEqual([B, C, A]);

    // 取消固定 b：回未分组区末尾（视觉顺序变 c,a,b）
    act(() => {
      useAppStore.getState().togglePin(B);
    });
    const after = useAppStore.getState();
    expect(after.tabMeta[B]?.pin).toBeNull();
    expect(visualOrder(after.openTabs, after.tabMeta, after.groups)).toEqual([C, A, B]);
  });

  it('固定状态立即落盘（pin 是 1..n 的序号，不是时间戳）', async () => {
    await open(A);
    await open(B);
    const detach = attachSessionPersistence();
    try {
      act(() => {
        useAppStore.getState().togglePin(B);
      });
      await vi.waitFor(async () => {
        expect(savedTab(await savedSession(), B)?.pin).toBe(1);
      });
    } finally {
      detach();
    }
  });
});

/* ============================ GRP · 分组 ============================ */

describe('分组动作', () => {
  it('createGroupAndMove：空名 toast 且不建分组；同名复用登记拼写；新组 append 到末尾', async () => {
    await open(A);
    await open(B);

    act(() => {
      useAppStore.getState().createGroupAndMove(A, '   ');
    });
    expect(useAppStore.getState().groups).toEqual([]);
    expect(useAppStore.getState().toasts.at(-1)?.title).toBe('请填写分组名');

    act(() => {
      useAppStore.getState().createGroupAndMove(A, '前端');
    });
    expect(useAppStore.getState().groups).toEqual(['前端']);
    expect(useAppStore.getState().tabMeta[A]?.group).toBe('前端');

    // 同名（忽略大小写）+ 首尾空格 → 不新建第二个，用登记的拼写
    act(() => {
      useAppStore.getState().createGroupAndMove(B, ' 前端 ');
    });
    expect(useAppStore.getState().groups).toEqual(['前端']);
    expect(useAppStore.getState().tabMeta[B]?.group).toBe('前端');

    // 新分组 append 到末尾（顺序 = 创建顺序，PRD 4.3）
    act(() => {
      useAppStore.getState().createGroupAndMove(B, '后端');
    });
    expect(useAppStore.getState().groups).toEqual(['前端', '后端']);
    expect(useAppStore.getState().tabMeta[B]?.group).toBe('后端');
  });

  it('moveToGroup：已存在的分组直接移入；不存在按「新建并移入」处理', async () => {
    await open(A);
    act(() => {
      useAppStore.getState().createGroupAndMove(A, '前端');
    });
    act(() => {
      useAppStore.getState().removeFromGroup(A);
    });
    expect(useAppStore.getState().tabMeta[A]?.group).toBeNull();
    // 空分组仍保留（GRP-02②）：移出标签不会删掉分组
    expect(useAppStore.getState().groups).toEqual(['前端']);

    act(() => {
      useAppStore.getState().moveToGroup(A, '前端');
    });
    expect(useAppStore.getState().tabMeta[A]?.group).toBe('前端');

    act(() => {
      useAppStore.getState().moveToGroup(A, '文档');
    });
    expect(useAppStore.getState().groups).toEqual(['前端', '文档']);
    expect(useAppStore.getState().tabMeta[A]?.group).toBe('文档');
  });

  it('分组与归属都落盘（重启后子菜单能列出来）', async () => {
    await open(A);
    const detach = attachSessionPersistence();
    try {
      act(() => {
        useAppStore.getState().createGroupAndMove(A, '前端');
      });
      await vi.waitFor(async () => {
        const disk = await savedSession();
        expect(disk.groups).toEqual(['前端']);
        expect(savedTab(disk, A)?.group).toBe('前端');
      });
    } finally {
      detach();
    }
  });

  it('renameGroup：组名与整组标签一起改，分组顺序（色号）不变、不重排标签', async () => {
    await open(A);
    await open(B);
    await open(C);
    act(() => {
      useAppStore.getState().createGroupAndMove(A, '前端');
      useAppStore.getState().createGroupAndMove(B, '前端');
      useAppStore.getState().createGroupAndMove(C, '后端');
    });

    act(() => {
      useAppStore.getState().renameGroup('前端', '  前端组  ');
    });

    const state = useAppStore.getState();
    // 位置不变 = 色号不变（色号是 groups 下标 % 6）
    expect(state.groups).toEqual(['前端组', '后端']);
    expect(state.tabMeta[A]?.group).toBe('前端组');
    expect(state.tabMeta[B]?.group).toBe('前端组');
    expect(state.tabMeta[C]?.group).toBe('后端');
    // 视觉顺序是派生量：openTabs 不该被重排
    expect(state.openTabs).toEqual([A, B, C]);
    expect(state.toasts.at(-1)?.title).toBe('已重命名为「前端组」');
  });

  it('renameGroup：空名 toast 不改；撞名合并（源分组消失、标签用目标拼写）', async () => {
    await open(A);
    await open(B);
    act(() => {
      useAppStore.getState().createGroupAndMove(A, '前端');
      useAppStore.getState().createGroupAndMove(B, '后端');
    });

    act(() => {
      useAppStore.getState().renameGroup('前端', '   ');
    });
    expect(useAppStore.getState().groups).toEqual(['前端', '后端']);
    expect(useAppStore.getState().toasts.at(-1)?.title).toBe('请填写分组名');

    // 撞名（忽略大小写）→ 合并，不新建第二个
    act(() => {
      useAppStore.getState().renameGroup('前端', '后端');
    });
    const state = useAppStore.getState();
    expect(state.groups).toEqual(['后端']);
    expect(state.tabMeta[A]?.group).toBe('后端');
    expect(state.toasts.at(-1)?.title).toBe('已并入「后端」');
  });

  it('deleteGroup：解散——标签回到未分组，标签不会被关闭', async () => {
    await open(A);
    await open(B);
    act(() => {
      useAppStore.getState().createGroupAndMove(A, '前端');
      useAppStore.getState().createGroupAndMove(B, '前端');
    });

    act(() => {
      useAppStore.getState().deleteGroup('前端');
    });

    const state = useAppStore.getState();
    expect(state.groups).toEqual([]);
    expect(state.tabMeta[A]?.group).toBeNull();
    expect(state.tabMeta[B]?.group).toBeNull();
    // **不关标签**：这正是「删除分组」与「关闭标签」的分界
    expect(state.openTabs).toEqual([A, B]);
    expect(state.toasts.at(-1)?.title).toBe('已删除分组「前端」');
    expect(state.toasts.at(-1)?.sub).toBe('2 个标签回到未分组');
  });

  it('deleteGroup：空分组也能删，不改任何标签', async () => {
    await open(A);
    act(() => {
      useAppStore.getState().createGroupAndMove(A, '前端');
      useAppStore.getState().removeFromGroup(A);
    });
    expect(useAppStore.getState().groups).toEqual(['前端']);

    act(() => {
      useAppStore.getState().deleteGroup('前端');
    });

    expect(useAppStore.getState().groups).toEqual([]);
    expect(useAppStore.getState().openTabs).toEqual([A]);
    expect(useAppStore.getState().toasts.at(-1)?.sub).toBe('这个分组本来是空的');
  });
});

/* ========================== CLS · 关闭族 ========================== */

describe('closeOthers · 关闭其他标签页（CLS-02）', () => {
  it('保留被右键的那张 + 所有固定标签，toast 计数', async () => {
    await open(A);
    await open(B);
    await open(C);
    await open(D);
    act(() => {
      useAppStore.getState().togglePin(C);
    });

    let closed = false;
    act(() => {
      closed = useAppStore.getState().closeOthers(A);
    });

    expect(closed).toBe(true);
    // 目标 a + 固定的 c 保留，b/d 关掉
    expect(useAppStore.getState().openTabs).toEqual([A, C]);
    expect(useAppStore.getState().toasts.at(-1)?.title).toBe('已关闭 2 个标签');
  });

  it('当前标签被关掉时激活被右键的那张（CLS-04③）', async () => {
    await open(A);
    await open(B);
    await open(C);
    // 激活 c，在 a 上右键「关闭其他」：c 会被关掉 → 按规则激活 a
    expect(useAppStore.getState().activeTab).toBe(C);
    act(() => {
      useAppStore.getState().closeOthers(A);
    });
    const state = useAppStore.getState();
    expect(state.openTabs).toEqual([A]);
    expect(state.activeTab).toBe(A);
  });

  it('没有可关的标签（只剩目标与固定标签）→ 返回 false、不 toast', async () => {
    await open(A);
    await open(B);
    act(() => {
      useAppStore.getState().togglePin(B);
    });
    const toastsBefore = useAppStore.getState().toasts.length;
    let closed = true;
    act(() => {
      closed = useAppStore.getState().closeOthers(A);
    });
    expect(closed).toBe(false);
    expect(useAppStore.getState().toasts.length).toBe(toastsBefore);
  });
});

describe('closeToRight · 关闭右侧标签页（CLS-03）', () => {
  it('按视觉顺序取右侧，且排除固定标签', async () => {
    await open(A);
    await open(B);
    await open(C);
    useAppStore.setState({ activeTab: A });
    // a,b,c 全未分组；固定 b(1)、c(2) → 视觉 b,c,a
    act(() => {
      useAppStore.getState().togglePin(B);
      useAppStore.getState().togglePin(C);
    });
    const state = useAppStore.getState();
    expect(visualOrder(state.openTabs, state.tabMeta, state.groups)).toEqual([B, C, A]);

    // 在 b 上「关闭右侧」：视觉右侧是 c(固定) 与 a → 只有 a 该关
    let closed = false;
    act(() => {
      closed = useAppStore.getState().closeToRight(B);
    });
    expect(closed).toBe(true);
    expect(useAppStore.getState().openTabs).toEqual([B, C]);
    expect(useAppStore.getState().toasts.at(-1)?.title).toBe('已关闭 1 个标签');
  });

  it('右侧只有固定标签 / 最右一张 → 返回 false（UI 据此禁用）', async () => {
    await open(A);
    await open(B);
    act(() => {
      useAppStore.getState().togglePin(B);
    });
    // 视觉 b(固定),a：a 是最右 → 没得关
    let closed = true;
    act(() => {
      closed = useAppStore.getState().closeToRight(A);
    });
    expect(closed).toBe(false);

    act(() => {
      useAppStore.getState().togglePin(A);
    });
    // 现在两张都固定：视觉 b(1), a(2) → a 在最右，右侧没有标签 → 也不关
    act(() => {
      closed = useAppStore.getState().closeToRight(A);
    });
    expect(closed).toBe(false);
    expect(useAppStore.getState().openTabs).toEqual([A, B]);
  });
});

describe('closeTab · 邻居按视觉顺序（CLS-04 / PRD C-3）', () => {
  it('关掉固定区中间那张 → 激活视觉右邻居（不是 openTabs 的右邻居）', async () => {
    await open(A);
    await open(B);
    await open(C);
    // 固定 b → 视觉 b,a,c；激活 b
    act(() => {
      useAppStore.getState().togglePin(B);
    });
    act(() => {
      useAppStore.getState().switchTab(B);
    });
    expect(useAppStore.getState().activeTab).toBe(B);

    act(() => {
      useAppStore.getState().closeTab(B);
    });
    const state = useAppStore.getState();
    expect(state.openTabs).toEqual([A, C]);
    // 视觉右邻居是 a（`openTabs` 里 b 的右邻居是 c —— 那会跳错）
    expect(state.activeTab).toBe(A);
  });

  it('关掉分组区中间那张 → 激活视觉右邻居', async () => {
    await open(A);
    await open(B);
    await open(C);
    // a 与 c 同组「前端」，b 未分组 → 视觉 b, a, c
    act(() => {
      useAppStore.getState().createGroupAndMove(A, '前端');
      useAppStore.getState().createGroupAndMove(C, '前端');
    });
    act(() => {
      useAppStore.getState().switchTab(A);
    });

    act(() => {
      useAppStore.getState().closeTab(A);
    });
    const state = useAppStore.getState();
    expect(state.openTabs).toEqual([B, C]);
    expect(state.activeTab).toBe(C); // 视觉里 a 的右邻居是 c（同组）
  });

  it('关掉非激活标签 → 当前标签不变', async () => {
    await open(A);
    await open(B);
    await open(C);
    expect(useAppStore.getState().activeTab).toBe(C);
    act(() => {
      useAppStore.getState().closeTab(A);
    });
    expect(useAppStore.getState().activeTab).toBe(C);
  });
});

/* ============================ 空态迁移（§2.3） ============================ */

describe('enterEmptyState · 关掉最后一张（CLS-04④）', () => {
  it('清标签 / 数据片 / 现场 / 分组，repo=null 且 repoLoading=false', async () => {
    await open(A);
    act(() => {
      const state = useAppStore.getState();
      state.createGroupAndMove(A, '前端');
      state.setAlias(A, '唯一标签');
      state.switchTab(A);
    });
    expect(useAppStore.getState().tabMeta[A]?.alias).toBe('唯一标签');

    act(() => {
      useAppStore.getState().closeTab(A);
    });

    const state = useAppStore.getState();
    expect(state.openTabs).toEqual([]);
    expect(state.tabMeta).toEqual({});
    expect(state.perRepo).toEqual({});
    expect(state.groups).toEqual([]);
    expect(state.activeTab).toBeNull();
    expect(state.repo).toBeNull();
    // Guard 只有在 `!repoLoading` 时才渲染起始页
    expect(state.repoLoading).toBe(false);
    expect(state.logLoading).toBe(false);
    expect(state.statusLoading).toBe(false);
    expect(state.detailLoading).toBe(false);
    expect(state.repoError).toBeNull();
    // `busy` / `sessionRestored` 不动（§2.3 的两条例外）
    expect(state.sessionRestored).toBe(true);
  });

  it('空态会话落盘为「空标签」（后端归一化成 null；最近仓库不受影响）', async () => {
    await open(A);
    const detach = attachSessionPersistence();
    try {
      act(() => {
        useAppStore.getState().closeTab(A);
      });
      await vi.waitFor(async () => {
        const disk = await savedSession();
        expect(disk.tabs).toEqual([]);
        expect(disk.active).toBeNull();
        expect(disk.groups).toEqual([]);
      });
    } finally {
      detach();
    }
  });
});

/* ============================ RMV · 移除（§1.8） ============================ */

describe('removeTab · 先 forget 后落盘', () => {
  it('调用顺序：forget_recent_repo → set_tabs_session；标签消失 + toast 说明副作用', async () => {
    await open(A);
    await open(B);
    const detach = attachSessionPersistence();
    try {
      let removed = false;
      await act(async () => {
        removed = await useAppStore.getState().removeTab(A);
      });
      expect(removed).toBe(true);
      expect(useAppStore.getState().openTabs).toEqual([B]);

      await vi.waitFor(async () => {
        expect((await savedSession()).tabs.map((tab) => tab.path)).toEqual([B]);
      });

      const cmds = mock.calls.map((call) => call.cmd);
      const forgetAt = cmds.indexOf('forget_recent_repo');
      const sessionAt = cmds.lastIndexOf('set_tabs_session');
      expect(forgetAt).toBeGreaterThan(-1);
      // 顺序硬要求：forget 先落定，才允许写会话
      expect(forgetAt).toBeLessThan(sessionAt);

      const toast = useAppStore.getState().toasts.at(-1);
      expect(toast?.title).toBe('已移除「repo-a」');
      expect(toast?.sub).toContain('磁盘文件未改动');
    } finally {
      detach();
    }
  });

  it('forget 失败 → 界面一个像素都不动（标签还在、不写会话）', async () => {
    await open(A);
    await open(B);
    mock.failOnce('forget_recent_repo', 'GIT_FAILED', '磁盘只读');
    const sessionWrites = mock.count('set_tabs_session');

    let removed = true;
    await act(async () => {
      removed = await useAppStore.getState().removeTab(A);
    });

    expect(removed).toBe(false);
    expect(useAppStore.getState().openTabs).toEqual([A, B]);
    expect(mock.count('set_tabs_session')).toBe(sessionWrites);
    expect(useAppStore.getState().toasts.at(-1)?.kind).toBe('error');
  });

  it('只剩 1 张也能移除 → 空态', async () => {
    await open(A);
    let removed = false;
    await act(async () => {
      removed = await useAppStore.getState().removeTab(A);
    });
    expect(removed).toBe(true);
    const state = useAppStore.getState();
    expect(state.openTabs).toEqual([]);
    expect(state.activeTab).toBeNull();
    expect(state.repo).toBeNull();
    expect(state.repoLoading).toBe(false);
  });
});

/* ========================= CLS-05 · busy 禁区 ========================= */

describe('CLS-05 · 写操作中的仓库禁用四个关闭动作', () => {
  it('四个动作都返回 false + toast，其它仓库照常可用', async () => {
    await open(A);
    await open(B);
    await open(C);
    useAppStore.setState({ busy: { kind: 'pull', label: '拉取中', path: B } });

    let closeTabResult = true;
    act(() => {
      closeTabResult = useAppStore.getState().closeTab(B);
    });
    expect(closeTabResult).toBe(false);

    let othersResult = true;
    act(() => {
      othersResult = useAppStore.getState().closeOthers(B);
    });
    expect(othersResult).toBe(false);

    let rightResult = true;
    act(() => {
      rightResult = useAppStore.getState().closeToRight(B);
    });
    expect(rightResult).toBe(false);

    let removed = true;
    await act(async () => {
      removed = await useAppStore.getState().removeTab(B);
    });
    expect(removed).toBe(false);
    // 移除被拦时连 forget 都不该发出去
    expect(mock.count('forget_recent_repo')).toBe(0);

    expect(useAppStore.getState().openTabs).toEqual([A, B, C]);
    // 文案带上在做什么
    expect(
      useAppStore.getState().toasts.some((toast) => toast.title === '这个仓库正在拉取，完成后再关闭'),
    ).toBe(true);

    // 其它仓库（没有写操作）完全不受影响
    let otherClosed = false;
    act(() => {
      otherClosed = useAppStore.getState().closeTab(A);
    });
    expect(otherClosed).toBe(true);
    expect(useAppStore.getState().openTabs).toEqual([B, C]);
  });

  it('写操作结束后四个动作恢复可用', async () => {
    await open(A);
    await open(B);
    useAppStore.setState({ busy: { kind: 'fetch', label: '获取中…', path: B } });
    act(() => {
      useAppStore.getState().closeTab(B);
    });
    expect(useAppStore.getState().openTabs).toEqual([A, B]);

    act(() => {
      useAppStore.setState({ busy: null });
    });
    let closed = false;
    act(() => {
      closed = useAppStore.getState().closeTab(B);
    });
    expect(closed).toBe(true);
    expect(useAppStore.getState().openTabs).toEqual([A]);
  });
});

/* ===================== D-3 / PIN-01 · 跨重启保留元数据 ===================== */

describe('restoreSession · 元数据跟着会话回来', () => {
  const session: TabsSession = {
    v: 1,
    tabs: [
      { path: A, name: 'repo-a', alias: 'payment-api', group: '前端', pin: 1 },
      { path: B, name: 'repo-b', alias: null, group: '前端', pin: null },
    ],
    active: B,
    groups: ['前端'],
  };

  it('占位 meta 带上 alias/group/pin 与 groups（否则重启就丢）', async () => {
    mock = installMockGit({ tabsSession: session });
    useAppStore.setState({
      sessionRestored: false,
      openTabs: [],
      activeTab: null,
      tabMeta: {},
      perRepo: {},
      groups: [],
    });

    await act(async () => {
      await useAppStore.getState().bootstrap();
    });

    const state = useAppStore.getState();
    expect(state.groups).toEqual(['前端']);
    expect(state.tabMeta[A]).toMatchObject({
      name: 'repo-a',
      alias: 'payment-api',
      group: '前端',
      pin: 1,
      loaded: false,
    });
    expect(state.tabMeta[B]).toMatchObject({ alias: null, group: '前端', pin: null, loaded: true });
  });

  it('懒加载回来（addTab）不擦掉占位 meta 里的元数据', async () => {
    mock = installMockGit({ tabsSession: session });
    useAppStore.setState({
      sessionRestored: false,
      openTabs: [],
      activeTab: null,
      tabMeta: {},
      perRepo: {},
      groups: [],
    });
    await act(async () => {
      await useAppStore.getState().bootstrap();
    });

    await act(async () => {
      useAppStore.getState().switchTab(A);
    });
    await vi.waitFor(() => {
      expect(useAppStore.getState().tabMeta[A]?.loaded).toBe(true);
    });

    expect(useAppStore.getState().tabMeta[A]).toMatchObject({
      alias: 'payment-api',
      group: '前端',
      pin: 1,
      loaded: true,
    });
    // 懒加载后仍然是「固定区第一张」
    const state = useAppStore.getState();
    expect(visualOrder(state.openTabs, state.tabMeta, state.groups)).toEqual([A, B]);
  });

  it('关掉再重新打开同一仓库 → 元数据清空（PIN-03③：不会突然又跑回固定区）', async () => {
    mock = installMockGit({ tabsSession: session });
    useAppStore.setState({
      sessionRestored: false,
      openTabs: [],
      activeTab: null,
      tabMeta: {},
      perRepo: {},
      groups: [],
    });
    await act(async () => {
      await useAppStore.getState().bootstrap();
    });

    act(() => {
      useAppStore.getState().closeTab(A);
    });
    await open(A);

    expect(useAppStore.getState().tabMeta[A]).toMatchObject({ alias: null, group: null, pin: null });
  });
});
