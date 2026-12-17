// @vitest-environment jsdom
/**
 * `syncPush` 的返回值（v0.3.10）。
 *
 * 这个返回值是推送动效唯一的「结果信号」：`syncPush` 自己把错误吞进 toast / 弹窗，
 * 调用方从外面看不到成没成，而动效在失败时必须把卡片收回来、把数字交还给 ahead。
 *
 * 三态各钉一条，顺带守住「skip 不能真的发命令」—— 动效是拿 ahead > 0 当前置条件的，
 * 一旦 skip 也发 push，两边对同一次点击的理解就不一致了。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, type MockGit } from './test/gitMock';
import { useAppStore } from './store';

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
    bgSync: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    /*
     * `syncPush` 的「上游已失效」放行判据读的就是这两个字段：不重置的话，
     * 上一条用例（尤其本文件末尾那两条）留下的 `upstreamDeleted` 上下文会让后面
     * 任何 `ahead=0` 的用例突然真的发起 push —— 靠声明顺序才对，早晚会踩。
     */
    pushCtx: null,
    pushCtxPath: '',
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

describe('store · syncPush 的结局', () => {
  it('成功 → "ok"', async () => {
    installMockGit({ ahead: 2 });
    await openRepo();

    let outcome = '';
    await act(async () => {
      outcome = await useAppStore.getState().syncPush();
    });

    expect(outcome).toBe('ok');
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('被拒 → "fail"（错误已经交给弹窗，返回值只回答「成没成」）', async () => {
    mock = installMockGit({ ahead: 1 });
    await openRepo();
    mock.failOnce('push', 'NON_FAST_FORWARD', 'fatal: failed to push some refs');

    let outcome = '';
    await act(async () => {
      outcome = await useAppStore.getState().syncPush();
    });

    expect(outcome).toBe('fail');
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('ahead=0 → "skip"，并且一条 push 都不发', async () => {
    mock = installMockGit({ ahead: 0 });
    await openRepo();

    let outcome = '';
    await act(async () => {
      outcome = await useAppStore.getState().syncPush();
    });

    expect(outcome).toBe('skip');
    expect(mock.count('push')).toBe(0);
  });

  /*
   * 上一条「ahead=0 → skip」有一个**必须放行**的例外：上游已失效。
   *
   * 本地还配着 `origin/master`、远端那条分支却没了（被删 / 改名）时，
   * `%(upstream:track)` 一律报 `0/0` —— 那个 0 是「查不到」，不是「没有可推的提交」。
   * 拿它当判据，工具栏在 `upstreamDeleted` 态写着「发布分支」，点下去只会弹一句
   * 「没有需要推送的提交」，一次 push 都不发（与 `PullBlockedModal` 里那颗旧按钮
   * 一模一样的空转）。判据只能取后端 `push_context` 的 `upstreamDeleted`。
   */
  it('上游已失效：ahead 被 track 归零也要真的推（判据取 pushCtx.upstreamDeleted）', async () => {
    mock = installMockGit({
      ahead: 0,
      pushCtx: {
        state: 'upstreamDeleted',
        upstreamConfigured: true,
        upstream: 'origin/master',
        branch: 'master',
        targetBranch: 'master',
        remoteHead: '',
        ahead: 0,
      },
      branches: {
        local: [
          {
            name: 'master',
            isRemote: false,
            commitHash: '9b43b16aa',
            upstream: 'origin/master',
            ahead: 0,
            behind: 0,
            isCurrent: true,
          },
        ],
        remote: [],
      },
    });
    await openRepo();
    await act(async () => {
      await useAppStore.getState().loadPushCtx();
    });
    expect(useAppStore.getState().pushCtx?.state).toBe('upstreamDeleted');

    let outcome = '';
    await act(async () => {
      outcome = await useAppStore.getState().syncPush();
    });

    expect(outcome).toBe('ok');
    expect(mock.count('push')).toBe(1);
  });

  /*
   * 反向的一条：`pushCtx` 还停在**上一个仓库**时不能拿它放行。
   * 判据里那句 `sameRepo(pushCtxPath, target)` 就是为这件事：切标签之后上下文是
   * 迟到的，用 A 的 `upstreamDeleted` 去放行 B 的推送，B 会白推一次。
   */
  it('pushCtx 是别的仓库的时候，不放行（ahead=0 照旧 skip）', async () => {
    mock = installMockGit({
      ahead: 0,
      pushCtx: { state: 'upstreamDeleted', upstreamConfigured: true },
    });
    await openRepo();
    await act(async () => {
      await useAppStore.getState().loadPushCtx();
    });
    // 伪造「上下文是另一个仓库的」
    act(() => {
      useAppStore.setState({ pushCtxPath: 'D:/tmp/another-repo' });
    });

    let outcome = '';
    await act(async () => {
      outcome = await useAppStore.getState().syncPush();
    });

    expect(outcome).toBe('skip');
    expect(mock.count('push')).toBe(0);
  });
});
