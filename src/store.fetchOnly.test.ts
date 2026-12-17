// @vitest-environment jsdom
/**
 * 「获取更新」遇 `NO_UPSTREAM` 时的**安全降级**（v1.2.11）。
 *
 * 用户反馈：「点获取更新 → 弹出『远端分支已经不在了』要求我关联或重建，理论上获取更新
 * 是安全的啊」。语义上他是对的：「获取更新」= `fetch` 远端最新 + 快进本分支 / 顺带快进
 * 其他分支，**只读**；而 `NO_UPSTREAM` 拦下的只是「拉当前分支」这一步。原实现一遇到它
 * 就整条链路停住（`pullBlockedOf` → 决策框），连 `fetch --all --prune` 和旁支快进都没跑。
 *
 * 这一组钉住降级后的四条契约：
 * 1. **不弹决策框**（overlay 不动），也**不阻塞**；
 * 2. **安全的部分照做**：`update_all_branches`（= fetch --all --prune + 快进旁支）真的发了；
 * 3. **文案诚实**：说清「这次只获取了远端最新、没有拉当前分支」，不谎报已拉取；
 * 4. **主按钮「拉取」不受影响**：非 `allBranches` 遇同一错误仍走决策框（防回归）。
 *
 * 外加一条：fetch 自己失败（网络 / 认证）时**不静默成功**，照既有错误路径报出来。
 *
 * 两处**必须在正确时刻采样**才有效的断言（QA 变异测试的教训，见各用例注释）：
 * - 「降级期间仍占着 busy」只能在 `update_all_branches` 这次 IPC **尚未 resolve** 时采样
 *   （旧写法在 `pull` reject 之前取样，量到的是入口自己那道 busy，等于空转）；
 * - 「降级后数据片真的刷新了」要靠 `branchesAfterFetch` / `repoAfterFetch` 造出「fetch 前 /
 *   fetch 后」两个时刻，否则 `applyRepo` / `reloadRefs` 被删光也观测不到。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, type MockGit } from './test/gitMock';
import type { Branch } from './lib/types';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';

const REPO = 'D:/tmp/fake-repo';

/** 无旁支需要快进的回包：让降级路径只出一条 toast，断言不被第二条干扰 */
const NO_SIDE_BRANCH: Parameters<typeof installMockGit>[0] = {
  updateAll: { branches: [], updatedCount: 0, commitCount: 0, skipped: 2 },
};

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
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
    bgSync: null,
    progress: null,
    toasts: [],
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    pendingStage: null,
    committing: false,
    pushCtx: null,
    pushCtxPath: '',
  });
}

/** 本地 master：upstream 还指着 `origin/master`，但远端那条已经没了（`gone` → behind 归零） */
const goneLocal = (): Branch => ({
  name: 'master',
  isRemote: false,
  commitHash: '9b43b16aa',
  upstream: 'origin/master',
  ahead: 0,
  behind: 0,
  isCurrent: true,
});

/** 从来没有建立过上游的当前分支 */
const noUpstreamLocal = (): Branch => ({
  name: 'master',
  isRemote: false,
  commitHash: '9b43b16aa',
  upstream: null,
  ahead: 0,
  behind: 0,
  isCurrent: true,
});

const originBranch = (name: string): Branch => ({
  name,
  isRemote: true,
  commitHash: '21f0e08aa',
  upstream: null,
  ahead: 0,
  behind: 0,
  isCurrent: false,
});

let mock: MockGit;

beforeEach(() => {
  reset();
});

async function openRepo(): Promise<void> {
  await useAppStore.getState().openRepo(REPO);
}

/** 所有 toast 的标题（按产生顺序） */
function toastTitles(): string[] {
  return useAppStore.getState().toasts.map((item) => item.title);
}

/**
 * 当前浮层若正是「拉取受阻」决策框，返回它的 `info`，否则 null。
 *
 * `overlay` 是「字符串字面量 | 对象」的联合（`'newBranch'` 这类浮层就是一个字符串），
 * 直接取 `.kind` 过不了类型；这里一次收敛，断言也更好读。
 */
function pullBlockedOf(): { reason: string; upstream?: string; branch?: string } | null {
  const overlay = useAppStore.getState().overlay;
  if (overlay === null || typeof overlay !== 'object' || overlay.kind !== 'pullBlocked') {
    return null;
  }
  return overlay.info;
}

describe('获取更新 · 上游已失效（upstream gone）', () => {
  it('不弹决策框：overlay 保持为空，且 update_all_branches 真的发出了', async () => {
    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      branches: { local: [goneLocal()], remote: [originBranch('origin/main')] },
    });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');

    await useAppStore.getState().syncPull({ allBranches: true });

    // 1. 一个决策框都没弹（这正是用户报的那个 bug）
    expect(useAppStore.getState().overlay).toBeNull();
    // 2. 安全的部分照做：fetch --all --prune + 快进旁支都在这条 IPC 里
    expect(mock.count('update_all_branches')).toBe(1);
    expect(mock.lastArgs('update_all_branches')).toEqual({ path: REPO });
    // 3. 当前分支那次 pull 确实试过，只是被 NO_UPSTREAM 拒了
    expect(mock.count('pull')).toBe(1);
  });

  it('toast 说清「上游已失效 + 这次已获取远端最新」，并给出远端现有分支与下一步入口', async () => {
    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      branches: { local: [goneLocal()], remote: [originBranch('origin/main')] },
    });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');

    await useAppStore.getState().syncPull({ allBranches: true });

    const toasts = useAppStore.getState().toasts;
    const last = toasts[toasts.length - 1];
    expect(last?.kind).toBe('warn');
    expect(last?.title).toBe('当前分支 master 的上游 origin/master 已失效，这次已获取远端最新');
    expect(last?.sub).toContain('没有拉取 master');
    expect(last?.sub).toContain('远端现有 origin/main');
    expect(last?.sub).toContain('推送按钮');
  });

  it('不谎报：既不出现「没有需要推送的提交」，也不说当前分支已经拉过了', async () => {
    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      branches: { local: [goneLocal()], remote: [originBranch('origin/main')] },
    });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');

    await useAppStore.getState().syncPull({ allBranches: true });

    const texts = useAppStore
      .getState()
      .toasts.map((item) => `${item.title} ${item.sub ?? ''}`)
      .join(' | ');
    expect(texts).not.toContain('没有需要推送的提交');
    // 成功路径的两句会让人以为当前分支已经快进过了，一条都不许出现
    expect(texts).not.toContain('已经是最新的');
    expect(texts).not.toContain('远端没有新提交');
    expect(texts).not.toContain('已更新');
  });

  it('远端一条分支都不剩时：文案里不出现空的「远端现有」，仍给出推送按钮这条路', async () => {
    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      branches: { local: [goneLocal()], remote: [] },
    });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');

    await useAppStore.getState().syncPull({ allBranches: true });

    const toasts = useAppStore.getState().toasts;
    const last = toasts[toasts.length - 1];
    expect(last?.sub).toBe('没有拉取 master、本地提交没动；恢复跟踪可点推送按钮');
    expect(last?.sub).not.toContain('远端现有');
  });

  it('busy / progress 收干净，返回码是 skip（没拉当前分支，不该演「N 个分支被更新」）', async () => {
    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      branches: { local: [goneLocal()], remote: [originBranch('origin/main')] },
    });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');

    const outcome = await useAppStore.getState().syncPull({ allBranches: true });

    expect(outcome).toBe('skip');
    expect(useAppStore.getState().busy).toBeNull();
    expect(useAppStore.getState().progress).toBeNull();
    expect(useAppStore.getState().bgSync).toBeNull();
  });

  /**
   * 「降级期间仍占着 busy」——**必须在降级窗口内采样**，否则是空转断言。
   *
   * 原版把第二次 `syncPull` 写在 `await first` 之前：那一刻 `pull` 还没 reject，第二次调用
   * 被 `syncPull` 入口自己的 `busy !== null` 拦下，**根本没走到降级路径**。QA 的变异 M5
   * （在 `runFetchOnlyUpdate` 开头就 `set({ busy: null })` 提前清掉 busy）因此 12/12 全绿。
   *
   * 现在把采样放进 `update_all_branches` 的 mock 钩子里：钩子在 handler 算完结果、`invoke`
   * 返回之前同步执行，此刻这次 IPC 对 store 而言**还挂着**，`syncPull` 的 `await` 尚未恢复
   * —— 这才是真正的「降级窗口」。窗口里同时验证：
   * 1. `busy` 非空且还是拉取那一种（`kind === 'pull'`，label「更新中」）→ 按钮仍写着更新中；
   * 2. `progress` 已清（不让上一轮的满格进度条留在屏幕上）；
   * 3. 此刻再点一次「获取更新」被入口挡下 → 不会发出第二条 fetch。
   */
  it('降级窗口内：busy 仍占着、progress 已清、再点一次被挡下（否则连点就是两条并发 fetch）', async () => {
    /** 钩子里采到的现场（窗口内的快照） */
    const seen: Array<{ busy: unknown; progress: unknown }> = [];
    /** 窗口内发出的第二次「获取更新」（钩子是同步的，只能先存 promise 再在外面等） */
    let second: Promise<unknown> | null = null;

    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      branches: { local: [goneLocal()], remote: [originBranch('origin/main')] },
      hooks: {
        update_all_branches: () => {
          const state = useAppStore.getState();
          seen.push({ busy: state.busy, progress: state.progress });
          // 用户在这几百毫秒里又点了一次「获取更新」
          second = useAppStore.getState().syncPull({ allBranches: true });
        },
      },
    });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');

    const first = await useAppStore.getState().syncPull({ allBranches: true });

    // 采样确实发生在降级窗口内（钩子被调过 = 那次 update_all_branches 真的走了降级路径）
    expect(seen[0]?.busy).toEqual({ kind: 'pull', label: '更新中', path: REPO });
    expect(seen[0]?.progress).toBeNull();
    // 窗口内的第二次点击被挡下（返回 skip），没有第二条 pull / update_all_branches
    expect(await second).toBe('skip');
    expect(first).toBe('skip');
    expect(mock.count('pull')).toBe(1);
    expect(mock.count('update_all_branches')).toBe(1);
    // 只进过一次降级窗口：窗口里那次点击没有重新开一条链路
    expect(seen).toHaveLength(1);
    // 收尾：窗口之后 busy / progress 都清干净了
    expect(useAppStore.getState().busy).toBeNull();
    expect(useAppStore.getState().progress).toBeNull();
  });
});

describe('获取更新 · 从来没有建立过上游', () => {
  it('同样降级不弹窗，文案是「还没有上游分支」（info，不是坏消息）', async () => {
    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      branches: { local: [noUpstreamLocal()], remote: [originBranch('origin/main')] },
    });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');

    const outcome = await useAppStore.getState().syncPull({ allBranches: true });

    expect(outcome).toBe('skip');
    expect(useAppStore.getState().overlay).toBeNull();
    expect(mock.count('update_all_branches')).toBe(1);
    const toasts = useAppStore.getState().toasts;
    const last = toasts[toasts.length - 1];
    expect(last?.kind).toBe('info');
    expect(last?.title).toBe('当前分支 master 还没有上游分支，这次已获取远端最新');
    expect(last?.sub).toBe('没有拉取 master、本地提交没动；建立跟踪可点推送按钮');
  });
});

describe('获取更新 · 旁支也被快进了', () => {
  it('先给「已失效 + 已获取」那条 warn，再补一条「已顺带更新 N 个其他分支」（不互相打架）', async () => {
    mock = installMockGit({
      updateAll: {
        branches: [{ name: 'side', kind: 'updated', commitCount: 2, detail: null }],
        updatedCount: 1,
        commitCount: 2,
        skipped: 1,
      },
      branches: { local: [goneLocal()], remote: [originBranch('origin/main')] },
    });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');

    await useAppStore.getState().syncPull({ allBranches: true });

    expect(toastTitles()).toEqual([
      '当前分支 master 的上游 origin/master 已失效，这次已获取远端最新',
      '已顺带更新 1 个其他分支',
    ]);
    const toasts = useAppStore.getState().toasts;
    expect(toasts[1]?.sub).toBe('side');
  });
});

/**
 * 降级之后「数据片有没有真的刷新」—— 此前一条断言都没有。
 *
 * QA 的变异 M8 把降级路径里的 `applyRepo` + `reloadRefs` 删掉，12 条用例照样全绿：
 * 因为 `branches()` 的 mock 读的是**安装时**捕获的 `options.branches`，「fetch 之后界面
 * 变了」这件事在旧 mock 里根本无从观测。于是这类回归（fetch 了但界面看不见、
 * refs / log / status 一样没落）会静默溜过去 —— 而「origin/main 要出现在界面上」
 * 恰恰是这条降级路径存在的**首要目的**。
 *
 * 现在用 `branchesAfterFetch`（`update_all_branches` 跑过之后 `get_refs` 才改答这一份）
 * 把「fetch 前 / fetch 后」两个时刻造出来，再逐个断言四条刷新线：
 * refs（新远端分支落进数据片）、log、status、push_context。
 */
describe('获取更新 · 降级后数据片真的刷新了（fetch 回来的新引用要落进界面）', () => {
  it('fetch 多出来的 origin/main 落进 branches.remote，refs / log / status / push_context 都重取', async () => {
    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      // 起点：远端只有 origin/dev，界面还不知道有 origin/main
      branches: { local: [goneLocal()], remote: [originBranch('origin/dev')] },
      // `update_all_branches` 内部那次 `fetch --all --prune` 之后，远端多出 origin/main
      branchesAfterFetch: {
        remote: [originBranch('origin/dev'), originBranch('origin/main')],
      },
      // fetch 之后仓库概览也变了（状态栏的「上次获取」时间）：用来观测 `applyRepo`
      repoAfterFetch: { lastFetchAt: '2026-11-01T09:30:00+08:00' },
    });
    await openRepo();
    expect(useAppStore.getState().branches.remote.map((branch) => branch.name)).toEqual([
      'origin/dev',
    ]);
    // 起点：界面上的「上次获取」还停在 fetch 之前那一刻
    expect(useAppStore.getState().repo?.lastFetchAt).toBe('2026-10-28T10:00:00+08:00');

    const before = {
      refs: mock.count('get_refs'),
      log: mock.count('get_log'),
      status: mock.count('get_status'),
      pushCtx: mock.count('push_context'),
    };
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');

    await useAppStore.getState().syncPull({ allBranches: true });

    // 1. fetch 回来的远端分支真的落进了界面数据片（降级路径 → reloadRefs → applyRefs）
    expect(useAppStore.getState().branches.remote.map((branch) => branch.name)).toEqual([
      'origin/dev',
      'origin/main',
    ]);
    // 2. refs / log / status 三条刷新线都真的重取了（删掉 reloadLog 或 refreshStatus 会红）
    // 2b. 仓库概览也落了（`applyRepo`）：状态栏的「上次获取」跟着这次 fetch 走 ——
    //     只调 `refresh_repo` 不 `applyRepo` 的话它还停在旧值
    expect(useAppStore.getState().repo?.lastFetchAt).toBe('2026-11-01T09:30:00+08:00');
    expect(mock.count('get_refs')).toBeGreaterThan(before.refs);
    expect(mock.count('get_log')).toBeGreaterThan(before.log);
    expect(mock.count('get_status')).toBeGreaterThan(before.status);
    // 3. 推送上下文也跟着重算（它是 void 发出去的，等它落地再断言）
    await vi.waitFor(() => {
      expect(mock.count('push_context')).toBeGreaterThan(before.pushCtx);
    });
    /*
     * 4. toast 里那句「远端现有 …」取的是**刷新之后**的远端分支：origin/main 在安装时
     *    那份里根本不存在，它出现在文案里，等于又证一遍 refs 先落、文案后拼。
     */
    const toasts = useAppStore.getState().toasts;
    expect(toasts[toasts.length - 1]?.sub).toContain('远端现有 origin/dev、origin/main');
  });
});

describe('获取更新 · 降级路径自己失败', () => {
  it('update_all_branches 报网络错 → 走 failWith 的错误提示，返回 fail，不静默成功', async () => {
    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      branches: { local: [goneLocal()], remote: [originBranch('origin/main')] },
    });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');
    mock.failOnce('update_all_branches', 'GIT_FAILED', 'fatal: unable to access remote');

    const outcome = await useAppStore.getState().syncPull({ allBranches: true });

    expect(outcome).toBe('fail');
    const errors = useAppStore.getState().toasts.filter((item) => item.kind === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.title).toBe('更新失败');
    // 失败路径也要把 busy / progress 收干净
    expect(useAppStore.getState().busy).toBeNull();
    expect(useAppStore.getState().progress).toBeNull();
    // 没有「这次已获取远端最新」这种假消息
    expect(toastTitles().some((title) => title.includes('已获取远端最新'))).toBe(false);
  });
});

describe('主按钮「拉取」保持不变（防回归）', () => {
  it('非 allBranches 遇 NO_UPSTREAM + 上游失效 → 仍然弹 PullBlockedModal 的上游失效那一屏', async () => {
    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      branches: { local: [goneLocal()], remote: [originBranch('origin/main')] },
    });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');

    const outcome = await useAppStore.getState().syncPull();

    expect(outcome).toBe('fail');
    expect(pullBlockedOf()).toEqual({
      reason: 'upstreamGone',
      upstream: 'origin/master',
      branch: 'master',
    });
    // 主按钮这条路上**不该**偷偷去动旁支
    expect(mock.count('update_all_branches')).toBe(0);
  });

  it('非 allBranches + 从来没有上游 → 仍走既有的错误提示（不弹框、不去更新旁支）', async () => {
    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      branches: { local: [noUpstreamLocal()], remote: [originBranch('origin/main')] },
    });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');

    const outcome = await useAppStore.getState().syncPull();

    expect(outcome).toBe('fail');
    expect(useAppStore.getState().overlay).toBeNull();
    expect(mock.count('update_all_branches')).toBe(0);
    expect(toastTitles()).toContain('拉取失败');
  });
});

describe('获取更新 · 其它错误仍走原路', () => {
  it('DIVERGED（分叉）不享受降级：仍弹决策框、且不动旁支', async () => {
    mock = installMockGit({
      ...NO_SIDE_BRANCH,
      branches: { local: [goneLocal()], remote: [originBranch('origin/main')] },
    });
    await openRepo();
    mock.failOnce('pull', 'DIVERGED', 'fatal: Not possible to fast-forward');

    const outcome = await useAppStore.getState().syncPull({ allBranches: true });

    expect(outcome).toBe('fail');
    expect(pullBlockedOf()).not.toBeNull();
    expect(mock.count('update_all_branches')).toBe(0);
  });
});
