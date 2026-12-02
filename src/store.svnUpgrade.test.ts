/**
 * svn 1.6 及更早格式的工作副本 —— 打开时给一条明确提示，而不是「不是仓库」。
 *
 * ## 背景（这是一条被修掉的死开关）
 *
 * `VcsProbe.needsUpgrade` 从 M0 就存在，但赋值点在 `query_wc_root` 的 **`out.ok()`**
 * 分支里 —— 而需要升级的副本恰恰是 `svn info` **非零退出**（`E155036`）。于是它恒
 * `false`，前端也没有任何消费点，等于一个从 DTO 到 UI 全须全尾、却永远不可能为真的字段。
 *
 * 现在两半都接上了：探测侧在失败路径里判 `E155036`，store 在打开前看到 `needsUpgrade`
 * 就**不往下走**（不进 `openSvnWc`，否则每条 svn 命令都会失败），只给一条提示。
 *
 * 回退即变红：删掉 `if (vcsProbe.needsUpgrade) { … }` 那段，本用例会因为
 * `open_svn_wc` 被调用（`openTabs` 非空 / invoke 收到 `open_svn_wc`）而失败。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { useAppStore } from './store';

const invokeMock = vi.mocked(invoke);

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    toasts: [],
    repoError: null,
    onboard: null,
    lastPickPath: null,
    svnStage: [],
    view: 'history',
    q: '',
    msg: '',
    filter: null,
  });
}

beforeEach(() => {
  resetStore();
  invokeMock.mockReset();
});

describe('探测 · 需要升级的工作副本', () => {
  it('probe 说 svn + needsUpgrade → 不打开、不进 open_svn_wc，只弹一条升级提示', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'probe_vcs') {
        return {
          vcs: 'svn',
          gitRoot: '',
          svnRoot: 'D:/oldwc',
          alsoGit: false,
          alsoSvn: false,
          needsUpgrade: true,
        };
      }
      return null;
    });

    await useAppStore.getState().openRepo('D:/oldwc');

    const state = useAppStore.getState();
    expect(state.openTabs).toHaveLength(0);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'open_svn_wc')).toBe(false);
    const toast = state.toasts.find((item) => item.title.includes('工作副本需要升级'));
    expect(toast).toBeDefined();
    expect(toast?.sub).toContain('svn upgrade');
  });
});
