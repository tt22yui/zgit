/**
 * QA 独立复核（v0.3.20「克隆后直接放进分组」）：对抗用例。
 *
 * 与工程师的 `store.cloneGroup.test.ts` **不重叠**，这里只钉三条容易被实现细节弄坏的
 * 不变量 —— 每一条错了都是「用户看不见但状态已经歪了」的 bug：
 *
 * 1. **副本契约**：`normalizeTabGroup` 会就地 push，所以 `addTab` 必须在 `groups` 的
 *    **副本**上跑。跑在真数组上时，克隆失败 / 上限这些「本该什么也不发生」的路径也会
 *    把组名写进状态（而且是绕过 React 的隐式变更，订阅者收不到通知）。
 * 2. **数组身份**：只有真的登记了新组才换 `groups` 的引用。每次开标签都换引用 =
 *    标签条 / 克隆框下拉每次都白重渲染一遍。
 * 3. **上限**：满 24 组时新名字**不许硬塞归属**，标签必须落成「不分组」，
 *    否则会出现「指向不存在分组的标签」（色条取不到色、右键菜单里找不到它）。
 *
 * 外加老调用点（`openRepo` 不传第二个参数）的兼容性：不传时必须与改动前完全一致
 * （分组不登记、标签不分组）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { MAX_GROUPS } from './lib/tabs';
import { useAppStore } from './store';

let mock: MockGit;

const URL = 'https://github.com/tt22yui/hello-zgit.git';
const PARENT = 'D:/repo/qa';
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

describe('QA · 克隆进分组：副本契约', () => {
  it('登记新组时不许就地改原数组（必须先 copy 再 push）', async () => {
    reset(['工作']);
    const before = useAppStore.getState().groups;

    await useAppStore.getState().cloneRepo(URL, PARENT, { group: '实验' });

    // 原数组一个元素都不能多：就地 push 的话这里会是 ['工作','实验']
    expect(before).toEqual(['工作']);
    // 真登记了 → 换新引用
    expect(useAppStore.getState().groups).not.toBe(before);
    expect(useAppStore.getState().groups).toEqual(['工作', '实验']);
  });

  it('复用已有组时 groups 的引用必须原样保留（别每次都换）', async () => {
    reset(['工作', '存档']);
    const before = useAppStore.getState().groups;

    await useAppStore.getState().cloneRepo(URL, PARENT, { group: '存档' });

    expect(useAppStore.getState().groups).toBe(before);
    expect(useAppStore.getState().groups).toEqual(['工作', '存档']);
    expect(useAppStore.getState().tabMeta[PATH]?.group).toBe('存档');
  });

  it('完全不传分组时 groups 引用也不动（既有调用点零成本）', async () => {
    reset(['工作']);
    const before = useAppStore.getState().groups;

    await useAppStore.getState().cloneRepo(URL, PARENT);

    expect(useAppStore.getState().groups).toBe(before);
    expect(useAppStore.getState().tabMeta[PATH]?.group).toBeNull();
  });
});

describe('QA · 克隆进分组：上限 24', () => {
  it(`已有 ${MAX_GROUPS} 组时第 ${MAX_GROUPS + 1} 个名字不许硬塞归属`, async () => {
    reset(Array.from({ length: MAX_GROUPS }, (_, index) => `g${index}`));

    const error = await useAppStore.getState().cloneRepo(URL, PARENT, {
      group: `第${MAX_GROUPS + 1}组`,
    });

    expect(error).toBeNull();
    const state = useAppStore.getState();
    // 组数不动：不许为了「放进去」把自己撑到 25 组
    expect(state.groups).toHaveLength(MAX_GROUPS);
    expect(state.groups).not.toContain(`第${MAX_GROUPS + 1}组`);
    // 归属落成「不分组」，而不是指向一个不存在的分组
    expect(state.tabMeta[PATH]?.group).toBeNull();
    // 克隆本身仍然成功：只有「进组」这一件事被降级
    expect(state.openTabs).toEqual([PATH]);
    expect(state.toasts.map((toast) => toast.title)).toEqual(['已克隆 hello-zgit']);
  });
});

describe('QA · 克隆进分组：名字归一化', () => {
  it('17 个字截成前 16 个字再登记（按字符而不是字节）', async () => {
    reset([]);
    const long = '一二三四五六七八九十一二三四五六七';
    expect(Array.from(long)).toHaveLength(17);

    await useAppStore.getState().cloneRepo(URL, PARENT, { group: long });

    const expected = '一二三四五六七八九十一二三四五六';
    expect(useAppStore.getState().groups).toEqual([expected]);
    expect(useAppStore.getState().tabMeta[PATH]?.group).toBe(expected);
  });

  it('前后空格 / 大小写都落到登记的拼写，不新建第二个组', async () => {
    reset(['工作', 'API']);

    await useAppStore.getState().cloneRepo(URL, PARENT, { group: '  工作  ' });
    expect(useAppStore.getState().tabMeta[PATH]?.group).toBe('工作');

    await useAppStore.getState().cloneRepo('https://h/a/second.git', PARENT, { group: ' api ' });
    expect(useAppStore.getState().tabMeta[`${PARENT}/second`]?.group).toBe('API');

    expect(useAppStore.getState().groups).toEqual(['工作', 'API']);
  });

  it('空串 / 纯空格 / null 都等于「不分组」，并且不登记空组', async () => {
    reset(['工作']);

    await useAppStore.getState().cloneRepo(URL, PARENT, { group: '   ' });
    expect(useAppStore.getState().tabMeta[PATH]?.group).toBeNull();
    expect(useAppStore.getState().groups).toEqual(['工作']);

    await useAppStore.getState().cloneRepo('https://h/a/second.git', PARENT, { group: null });
    expect(useAppStore.getState().tabMeta[`${PARENT}/second`]?.group).toBeNull();
    expect(useAppStore.getState().groups).toEqual(['工作']);
  });
});

describe('QA · 克隆进分组：失败不留组', () => {
  it('clone_repo 失败时 groups / openTabs / tabMeta 三份状态全不变', async () => {
    reset(['工作']);
    mock.failOnce('clone_repo', 'TARGET_NOT_EMPTY');
    const groupsBefore = useAppStore.getState().groups;

    const error = await useAppStore.getState().cloneRepo(URL, PARENT, { group: '新组' });

    expect(error?.code).toBe('TARGET_NOT_EMPTY');
    const state = useAppStore.getState();
    expect(state.groups).toBe(groupsBefore);
    expect(state.groups).toEqual(['工作']);
    expect(state.openTabs).toEqual([]);
    expect(state.tabMeta).toEqual({});
    expect(state.toasts).toEqual([]);
  });
});

describe('QA · 既有调用点兼容', () => {
  it('openRepo 不传第二个参数：只开标签，不碰分组', async () => {
    reset(['工作']);
    const before = useAppStore.getState().groups;

    await useAppStore.getState().openRepo('D:/tmp/qa-repo');

    expect(useAppStore.getState().groups).toBe(before);
    expect(useAppStore.getState().groups).toEqual(['工作']);
    expect(useAppStore.getState().tabMeta['D:/tmp/qa-repo']?.group).toBeNull();
  });
});
