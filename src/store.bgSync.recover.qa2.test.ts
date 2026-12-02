/**
 * QA 二轮增量复核（v0.3.1）：`bgSync` 挡下 `syncPull` 之后**会不会把自己卡死**。
 *
 * 起因：`store.ts:3456` 给「获取更新」也接上了 `bgBlocked()` —— 后台更新期间用户点
 * 「获取更新」会被 warn 挡回。而 `bgSync` 只在 `runBackgroundUpdateAll` 的 `finally`
 * （`store.ts:1518-1523`）里清空。只要那条 IPC **reject** 时也走到 `finally`，按钮就
 * 会自己恢复；一旦漏掉 `finally`，用户会永久停在一个「点了没用、只弹一句等几秒」的状态。
 *
 * 现有 `store.bgSync.test.ts` 的失败路径用例（第 121 行）只断言了两条 toast，
 * **没有断言 `bgSync` 归零**，也没有断言「之后的写操作真的恢复」—— 这里补上。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';

const REPO = 'D:/tmp/fake-repo';

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    view: 'history',
    overlay: null,
    menu: null,
    busy: null,
    bgSync: null,
    toasts: [],
    sel: [],
    anchor: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    pendingStage: null,
    committing: false,
  });
}

async function openRepo(): Promise<void> {
  await useAppStore.getState().openRepo(REPO);
}

let mock: MockGit;

beforeEach(() => {
  reset();
});

describe('bgSync 失败后的自愈：写操作不会永久被挡', () => {
  it('后台更新 reject → bgSync 归零，随后的提交/暂存真的发 IPC', async () => {
    mock = installMockGit({ files: [change('a.ts', false)] });
    await openRepo();
    mock.failOnce('update_all_branches', 'GIT_FAILED', 'fatal: boom');

    await useAppStore.getState().syncPull({ allBranches: true });

    // `finally` 里必须清掉，否则这条断言会挂在 `bgSync` 上
    await vi.waitFor(() => {
      expect(useAppStore.getState().bgSync).toBeNull();
    });

    // 恢复验证：同一仓库的写操作重新走得通（不是零调用）
    useAppStore.setState({ toasts: [] });
    await useAppStore.getState().stageAllFiles();

    expect(mock.count('stage_all')).toBe(1);
    const titles = useAppStore.getState().toasts.map((toast) => toast.title);
    expect(titles).not.toContain('其他分支正在后台更新');
  });

  it('后台更新 reject 之后「获取更新」还能再点（pull 会真的再发一次）', async () => {
    mock = installMockGit({});
    await openRepo();
    mock.failOnce('update_all_branches', 'GIT_FAILED', 'fatal: boom');

    await useAppStore.getState().syncPull({ allBranches: true });
    await vi.waitFor(() => {
      expect(useAppStore.getState().bgSync).toBeNull();
    });
    expect(mock.count('pull')).toBe(1);

    await useAppStore.getState().syncPull({ allBranches: true });

    expect(mock.count('pull')).toBe(2);
  });

  it('被挡那一下不写 busy：弹出的 warn 之后工具栏不会挂着「更新中」', async () => {
    mock = installMockGit({});
    await openRepo();
    // 直接把状态摆成「后台正在更新」，不必真的等一条挂住的 IPC
    useAppStore.setState({
      toasts: [],
      bgSync: { kind: 'updateAll', path: REPO, startedAt: Date.now() },
    });

    await useAppStore.getState().syncPull({ allBranches: true });

    expect(mock.count('pull')).toBe(0);
    expect(useAppStore.getState().busy).toBeNull();
    expect(useAppStore.getState().toasts.map((toast) => toast.title)).toContain(
      '其他分支正在后台更新',
    );
    // 挡下之后 `bgSync` 仍是那条后台任务（不能被这次点击顺手清掉）
    expect(useAppStore.getState().bgSync).not.toBeNull();
  });
});

/**
 * 贮藏全系（6 个入口）也接了同一道闸。
 *
 * `store.bgSync.test.ts` 的表里只放了 `stashSelected`（按路径贮藏），剩下 6 个
 * （新建 / 弹出 / 恢复 / 删除 / 清空 / 改名）只有代码上的 `bgBlocked()`，没有用例。
 * 这里补一张小表，断言口径与工程师那张一致：被挡时 **IPC 零调用** + 同一条 warn。
 */
describe('bgSync 覆盖贮藏全系', () => {
  type Case = { name: string; run: () => Promise<unknown>; cmd: string };

  const cases: Case[] = [
    { name: '新建贮藏', run: () => useAppStore.getState().stashCreate(), cmd: 'stash_push' },
    { name: '弹出贮藏', run: () => useAppStore.getState().stashPop(0), cmd: 'stash_pop' },
    { name: '恢复贮藏（apply）', run: () => useAppStore.getState().stashApply(0), cmd: 'stash_apply' },
    { name: '删除贮藏', run: () => useAppStore.getState().stashDrop(0), cmd: 'stash_drop' },
    { name: '清空贮藏', run: () => useAppStore.getState().stashClear(), cmd: 'stash_clear' },
    {
      name: '贮藏改名',
      run: () => useAppStore.getState().stashRename(0, '新名字'),
      cmd: 'stash_rename',
    },
  ];

  for (const item of cases) {
    it(`bgSync 期间「${item.name}」被挡下：IPC 零调用 + 同一条 warn`, async () => {
      mock = installMockGit({ files: [change('a.ts', false)] });
      await openRepo();
      useAppStore.setState({
        toasts: [],
        bgSync: { kind: 'updateAll', path: REPO, startedAt: Date.now() },
      });

      await item.run();

      expect(mock.count(item.cmd), `${item.name} 不该发出 ${item.cmd}`).toBe(0);
      expect(useAppStore.getState().toasts.map((toast) => toast.title)).toContain(
        '其他分支正在后台更新',
      );
    });
  }
});

