// @vitest-environment jsdom
/**
 * v0.1.0 · 分支级合并的 **store 约定**（QA 指出的零覆盖缺口）。
 *
 * 三个结局必须给三句不同的话，且 `upToDate` 不能用成功色 —— 它什么都没做。
 * 这些断言只能落在 store 层：组件测试里 toast 文案与 tone 都被弹窗盖住了。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';

let mock: MockGit;

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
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
    pushAfter: false,
    overlay: null,
    menu: null,
    busy: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    toasts: [],
    pendingStage: null,
    committing: false,
    logLoading: false,
    moreLoading: false,
  });
}

/** 打开假仓库（`branches.local` 里有一个 `isCurrent` 的 main）。 */
async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/** 取最后一条 toast（`pushToast` 只追加）。 */
function lastToast(): { kind: string; title: string; sub?: string } {
  const toasts = useAppStore.getState().toasts;
  const item = toasts[toasts.length - 1];
  if (item === undefined) {
    throw new Error('没有任何 toast');
  }
  return item;
}

beforeEach(() => {
  reset();
});

describe('store.mergeBranch · 三种结局的反馈', () => {
  it('快进 → ok「已把 feat 合并进 main」/「快进 2 个提交」', async () => {
    mock = installMockGit({ mergeResult: { kind: 'fastForward', head: 'aaaaaaa', commits: 2 } });
    await openRepo();

    await act(async () => {
      await useAppStore.getState().mergeBranch('feat', false);
    });

    expect(mock.lastArgs('merge_branch')).toEqual({ path: 'D:/tmp/fake-repo', name: 'feat' });
    expect(lastToast()).toMatchObject({
      kind: 'ok',
      title: '已把 feat 合并进 main',
      sub: '快进 2 个提交',
    });
  });

  it('真合并 → ok / 同一句标题 /「生成了合并提交 <head>」', async () => {
    mock = installMockGit({ mergeResult: { kind: 'merged', head: 'c0ffee1', commits: 1 } });
    await openRepo();

    await act(async () => {
      await useAppStore.getState().mergeBranch('feat', false);
    });

    expect(lastToast()).toMatchObject({
      kind: 'ok',
      title: '已把 feat 合并进 main',
      sub: '生成了合并提交 c0ffee1',
    });
  });

  it('已最新 → **info**（不是 ok）/「已经是最新的」/「feat 没有新提交可合并」', async () => {
    mock = installMockGit({ mergeResult: { kind: 'upToDate', head: '9b43b16', commits: 0 } });
    await openRepo();

    await act(async () => {
      await useAppStore.getState().mergeBranch('feat', false);
    });

    const toast = lastToast();
    // tone 是这条用例的重点：用 ok 会让用户以为刚完成了一次合并
    expect(toast.kind).toBe('info');
    expect(toast).toMatchObject({ title: '已经是最新的', sub: 'feat 没有新提交可合并' });
  });
});

describe('store.previewMerge · 只读且不抛错', () => {
  it('IPC 失败时返回 null（弹窗据此隐藏预览行）', async () => {
    mock = installMockGit({});
    await openRepo();
    mock.failOnce('merge_preview', 'GIT_FAILED');

    let result: unknown = 'unset';
    await act(async () => {
      result = await useAppStore.getState().previewMerge('feat');
    });

    expect(result).toBeNull();
    // 只读：不占 busy，也不该留下任何写操作的痕迹
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('成功时原样回传两个数字', async () => {
    mock = installMockGit({ mergePreview: { ahead: 3, behind: 1 } });
    await openRepo();

    let result: unknown = null;
    await act(async () => {
      result = await useAppStore.getState().previewMerge('feat');
    });

    expect(result).toEqual({ ahead: 3, behind: 1 });
    expect(mock.lastArgs('merge_preview')).toEqual({ path: 'D:/tmp/fake-repo', name: 'feat' });
  });
});
