// @vitest-environment jsdom
/**
 * 冷启动 `bootstrap` 的并发语义（StrictMode 双跑）。
 *
 * 背景（真机现象）：`npm run tauri dev` 首次启动后，界面壳子出来了、标签也在，
 * 但历史 / 变更一直转圈，点一下刷新立刻就好。生产包不会 —— 因为只有 React 在
 * **开发模式**下会把 `useEffect` 跑两遍。
 *
 * 两次 `bootstrap` 是**并发**的（不是先后）：两个都过了 `openTabs.length === 0`
 * 的判据，于是两次 `open_repo` + 两次 `addTab`。第二次 `addTab` 把刚建好的数据片
 * 重置成空、`activate` 又 +1 了 `activeEpoch`，第一次那批 `refreshTab('full')` 的
 * 结果被 `alive()` 全部丢弃，连 `finally` 里的清 loading 也被同一个判据跳过 ——
 * 于是 `logLoading` / `statusLoading` 永远停在 true。
 *
 * 这里钉的就是「两次并发启动 = 一次启动」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';
import type { RecentRepo } from './lib/types';

const REPO = 'D:/tmp/fake-repo';

const recent = (): RecentRepo[] => [
  { path: REPO, name: 'fake-repo', exists: true, dirty: false, openedAt: '2026-11-13T09:00:00+08:00' },
];

let mock: MockGit;

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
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
    commit: null,
    stash: null,
    commitDetail: null,
    stashDetail: null,
    activeFile: null,
    sel: [],
    anchor: null,
    filter: null,
    q: '',
    msg: '',
    overlay: null,
    menu: null,
    busy: null,
    bgSync: null,
    toasts: [],
    pendingStage: null,
    committing: false,
    recentRepos: [],
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    // 冷启动前的那几个开关，bootstrap 会改它们
    env: 'probing',
    git: null,
    sessionRestored: false,
    repoLoading: false,
    logLoading: false,
    statusLoading: false,
    detailLoading: false,
    repoError: null,
    lastPickPath: null,
    dataDir: null,
    remoteTags: null,
    remoteTagsAt: 0,
    activeEpoch: 0,
  });
}

beforeEach(() => {
  reset();
});

describe('bootstrap · StrictMode 双跑', () => {
  it('并发两次 bootstrap 只当一次：数据落地、两个 loading 都收掉', async () => {
    mock = installMockGit({ recentRepos: recent() });

    await Promise.all([useAppStore.getState().bootstrap(), useAppStore.getState().bootstrap()]);

    const state = useAppStore.getState();
    expect(state.sessionRestored).toBe(true);
    expect(state.repo?.path).toBe(REPO);
    expect(state.log.length).toBeGreaterThan(0);
    expect(state.status).not.toBeNull();
    // 关键：不能停在「转圈等数据」
    expect(state.logLoading).toBe(false);
    expect(state.statusLoading).toBe(false);
    // 只该有一张标签，且只跑过一条 `open_repo`（两次 = 白跑 git 进程 + 抢同一份现场）
    expect(state.openTabs).toEqual([REPO]);
    expect(mock.count('open_repo')).toBe(1);
  });
});
