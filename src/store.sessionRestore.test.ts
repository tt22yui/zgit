// @vitest-environment jsdom
/**
 * 冷启动「恢复完要落盘」的回归（v0.3.4 修）。
 *
 * 抓到的现象：界面里明明开着仓库，`prefs.json` 里 `tabsSession` 却是 `null` ——
 * 下次启动只能走「打开最近一个仓库」兜底，标签的别名 / 分组 / 固定顺序全丢。
 *
 * 根因：`bootstrap` 先 `restoreSession()`（此时 `sessionRestored` 还是 false，订阅被门禁挡住），
 * 再置 `sessionRestored = true`，而置 true 不改 key → 订阅不触发 → 恢复的动作从来没被写过盘。
 *
 * 这两条一起钉住：门禁打开那一刻必须补写；但**打开之前仍然一个字都不写**
 * （否则会用空 `openTabs` 把上次的标签组冲掉，那才是更严重的回退）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ sessions: [] as unknown[] }));

vi.mock('./lib/ipc', () => ({
  getTabsSession: vi.fn(async () => null),
  setTabsSession: vi.fn(async (session: unknown) => {
    calls.sessions.push(session);
  }),
}));

import { attachSessionPersistence, useAppStore } from './store';

const TAB = 'D:/repo/practice-git';

let detach: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  calls.sessions.length = 0;
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    tabMeta: {},
    groups: [],
    sessionRestored: false,
  });
});

afterEach(() => {
  detach?.();
  detach = null;
  vi.useRealTimers();
});

describe('冷启动会话落盘', () => {
  it('恢复标签组之后补写一次（否则盘上永远停在上一次会话）', async () => {
    detach = attachSessionPersistence();

    // bootstrap 第 5 步：restoreSession() 先立标签，activeTab 还是 null
    useAppStore.setState({
      openTabs: [TAB],
      tabMeta: { [TAB]: { name: 'practice-git' } as never },
      activeTab: null,
    });
    // 接着 loadLazyTab 成功 → activeTab 定下来
    useAppStore.setState({ activeTab: TAB });
    // 最后 bootstrap 收尾
    useAppStore.setState({ sessionRestored: true, repoLoading: false });

    await vi.advanceTimersByTimeAsync(400);

    expect(calls.sessions.length).toBeGreaterThan(0);
    expect(calls.sessions.at(-1)).toMatchObject({
      tabs: [{ path: TAB }],
      active: TAB,
    });
  });

  it('门禁打开之前一个字都不写（不能用空标签冲掉上次的会话）', async () => {
    detach = attachSessionPersistence();

    // 恢复动作发生在 sessionRestored 还是 false 的时候
    useAppStore.setState({ openTabs: [TAB], tabMeta: { [TAB]: { name: 'practice-git' } as never } });
    await vi.advanceTimersByTimeAsync(400);

    expect(calls.sessions).toHaveLength(0);
  });
});
