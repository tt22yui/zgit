// @vitest-environment jsdom
/**
 * 新增项目（打开 / 克隆 / 初始化）的等待层数据 `onboard` 的生命周期。
 *
 * 契约只有一条，但漏了就是「一层遮罩永远盖住界面」：**进入操作前 set、`finally` 里清**，
 * 成功 / 失败 / 抛错三条出口都要清。所以这里按三个入口各钉一遍，
 * 并且专门测一次失败出口（`TARGET_NOT_EMPTY`）—— 那是克隆最容易被点到的错。
 *
 * 断言点选在 `await` 之间：`set` 在 async 函数体里是同步执行的，调用后立刻就能读到；
 * 用可控 Promise 把命令卡住，才能在「进行中」这一帧检查它。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, invokeMock, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';
import type { InvokeArgs } from '@tauri-apps/api/core';

let mock: MockGit;

/**
 * 把某条命令卡在门口，返回「放行」函数。
 *
 * 做法是包一层 `mockImplementation`：命中目标命令先等门，其余原样转交给
 * `installMockGit` 装好的那套假后端 —— 不去动共享夹具 `gitMock.ts`。
 */
function gateCommand(cmd: string): () => void {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  const original = invokeMock.getMockImplementation();
  invokeMock.mockImplementation(async (name: string, args?: InvokeArgs) => {
    if (name === cmd) {
      await gate;
    }
    if (original === undefined) {
      throw new Error(`没有安装假后端，无法处理：${name}`);
    }
    return original(name, args);
  });
  return release;
}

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

describe('store · onboard（新增项目的等待层）', () => {
  it('克隆：进行中带 { kind: clone, label: 地址 }，成功收尾后清空', async () => {
    const release = gateCommand('clone_repo');
    const url = 'https://github.com/tt22yui/zgit.git';

    const pending = useAppStore.getState().cloneRepo(url, 'D:/tmp');

    // 放行前：等待层的数据已经在位（`label` 是地址 —— 等待层要把它显示出来）
    // `vcs` 决定等待层说「克隆」还是「检出」（v0.4.13）
    expect(useAppStore.getState().onboard).toEqual({ kind: 'clone', label: url, vcs: 'git' });
    // 与 `busy` 并存：前者管互斥，后者管画面
    expect(useAppStore.getState().busy?.kind).toBe('clone');

    release();
    await act(async () => {
      await pending;
    });

    expect(useAppStore.getState().onboard).toBeNull();
    expect(useAppStore.getState().busy).toBeNull();
    expect(mock.count('clone_repo')).toBe(1);
  });

  it('克隆失败（目标目录非空）：onboard 一样要清 —— 否则界面被一层遮罩永久盖住', async () => {
    mock.failOnce('clone_repo', 'TARGET_NOT_EMPTY');

    let error: unknown = null;
    await act(async () => {
      error = await useAppStore.getState().cloneRepo('https://github.com/tt22yui/zgit.git', 'D:/tmp');
    });

    expect(error).not.toBeNull();
    expect(useAppStore.getState().onboard).toBeNull();
    // 失败时标签不该被建出来（红字与「仍然克隆」留给克隆弹窗自己表达）
    expect(useAppStore.getState().openTabs).toEqual([]);
  });

  it('初始化：进行中带 { kind: init, label: 文件夹名 }，收尾后清空', async () => {
    const release = gateCommand('init_repo');

    const pending = useAppStore.getState().initRepo('D:/tmp/my-project');

    // 目录名而不是整条路径：等待层只放得下一小行
    expect(useAppStore.getState().onboard).toEqual({ kind: 'init', label: 'my-project' });

    release();
    await act(async () => {
      await pending;
    });

    expect(useAppStore.getState().onboard).toBeNull();
    expect(useAppStore.getState().openTabs).toEqual(['D:/tmp/my-project']);
  });

  it('打开：已有仓库时再开一个，进行中带 { kind: open, label: 目录名 }', async () => {
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/repo-a');
    });
    // 上一个操作收尾了，等待层必须先归零，否则下面读到的不是这一次的
    expect(useAppStore.getState().onboard).toBeNull();

    const release = gateCommand('open_repo');
    const pending = useAppStore.getState().openRepo('D:/tmp/repo-b');

    expect(useAppStore.getState().onboard).toEqual({ kind: 'open', label: 'repo-b' });
    // **不能**打 `viaBoot`：这次是「已有仓库时从 `+` 菜单再开一个」，
    // `booting` 那层根本不会出现，等待层必须自己开。标记写死就等于这个场景永远没反馈。
    expect(useAppStore.getState().onboard?.viaBoot).toBeUndefined();

    release();
    await act(async () => {
      await pending;
    });

    expect(useAppStore.getState().onboard).toBeNull();
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-b');
  });

  it('打开（从欢迎页）：进行中带 viaBoot —— 整段等待交给冷启动那层，App 不再开一层', async () => {
    // 初态就是欢迎页：`repo === null`
    expect(useAppStore.getState().repo).toBeNull();

    const release = gateCommand('open_repo');
    const pending = useAppStore.getState().openRepo('D:/tmp/repo-c');

    // `viaBoot` 是「这次操作从哪个入口发起」的记录，不是「现在 repo 是什么」——
    // `addTab` 一写 `repo` 它就过时了，所以必须在发起的那一刻定下来。
    expect(useAppStore.getState().onboard).toEqual({ kind: 'open', label: 'repo-c', viaBoot: true });

    release();
    await act(async () => {
      await pending;
    });

    expect(useAppStore.getState().onboard).toBeNull();
    expect(useAppStore.getState().repo?.path).toBe('D:/tmp/repo-c');
  });

  it('打开：已经开着只切标签，不设 onboard（不闪一层盖住界面）', async () => {
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/repo-a');
    });
    const calls = mock.count('open_repo');

    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/repo-a');
    });

    expect(mock.count('open_repo')).toBe(calls);
    expect(useAppStore.getState().onboard).toBeNull();
  });
});
