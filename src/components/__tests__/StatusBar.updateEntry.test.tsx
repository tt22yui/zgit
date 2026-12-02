// @vitest-environment jsdom
/**
 * 状态栏右下角的版本号 = 手动更新入口（v0.4 更新链路改造）。
 *
 * 需求口径：「有更新时在设置按钮上显示红点，**更新这个动作永远让用户手动点击触发**」。
 * 红点那一半在 `Titlebar.updateDot.test.tsx`；这个文件钉的是起点这一半：
 *
 * 1. `updateInfo === null` + `checkUpdate()` 返回 `null`（已是最新）→ store 保持 `null`，
 *    红点不会因为这次检查而挂上，并给出「已是最新版本」提示；
 * 2. 探测结论在检查途中才到（Rust 那次 30 秒探测与用户手动检查撞在一起）→
 *    `checkUpdate()` 返回 `null` 时必须把结论**清空**，否则旧结论会让标题栏红点一直挂着；
 * 3. 已有结论时点入口 → **只弹确认弹窗**，既不重新查、更不安装。
 *    这是「起点必须手动」在 UI 上最直接的一条：用户点一下只会看到一张问「更新到 vX？」的弹窗，
 *    下载 / 校验 / 替换 / 重启都发生在弹窗里那颗「下载并重启」被按下之后。
 *
 * mock 用 `importOriginal` 做部分替换：`store.ts` 共用同一个 `lib/ipc`，整体 mock 会把
 * 它的其余出口一起架空（那些出口在别处已有覆盖）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const ipcMock = vi.hoisted(() => ({
  appVersion: vi.fn(),
  checkUpdate: vi.fn(),
  installUpdate: vi.fn(),
}));

vi.mock('../../lib/ipc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/ipc')>();
  return {
    ...actual,
    appVersion: ipcMock.appVersion,
    checkUpdate: ipcMock.checkUpdate,
    installUpdate: ipcMock.installUpdate,
  };
});

import { StatusBar } from '../StatusBar';
import { useAppStore } from '../../store';
import type { UpdateInfo } from '../../lib/types';

const INFO: UpdateInfo = {
  version: '1.1.4',
  current: '1.1.3',
  notes: '',
  size: 0,
  pubDate: '2025-01-01T00:00:00Z',
};

beforeEach(() => {
  // 全局单例：结论 / 浮层 / toast 全部归零，避免上一个用例的结论串进来
  useAppStore.setState({ updateInfo: null, overlay: null, toasts: [] });
  ipcMock.appVersion.mockReset();
  ipcMock.checkUpdate.mockReset();
  ipcMock.installUpdate.mockReset();
  ipcMock.appVersion.mockResolvedValue('1.1.3');
  ipcMock.checkUpdate.mockResolvedValue(null);
});

/** 状态栏右下角那颗版本号按钮（唯一的手动更新入口）。 */
function versionBtn(container: HTMLElement): HTMLElement {
  const el = container.querySelector('.sb-ver');
  if (!(el instanceof HTMLElement)) {
    throw new Error('缺 .sb-ver 版本按钮');
  }
  return el;
}

/** 已弹出的 toast 标题（判「已是最新版本」这类结论提示）。 */
function toastTitles(): string[] {
  return useAppStore.getState().toasts.map((item) => item.title);
}

describe('StatusBar · 手动检查：已是最新', () => {
  it('checkUpdate 返回 null → store.updateInfo 保持 null，红点不会被点亮', async () => {
    const { container } = render(<StatusBar />);

    await userEvent.click(versionBtn(container));

    expect(ipcMock.checkUpdate).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(toastTitles()).toContain('已是最新版本');
    });
    expect(useAppStore.getState().updateInfo).toBeNull();
    // 一次「检查」绝不能顺带装上
    expect(ipcMock.installUpdate).toHaveBeenCalledTimes(0);
    // 也不该弹确认弹窗：没新版本，无事可确认
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('检查途中探测结论才到、而 checkUpdate 返回 null → 结论被清空（不让红点滞留）', async () => {
    let resolveCheck: (value: UpdateInfo | null) => void = () => undefined;
    ipcMock.checkUpdate.mockImplementation(
      () =>
        new Promise<UpdateInfo | null>((resolve) => {
          resolveCheck = resolve;
        }),
    );

    const { container } = render(<StatusBar />);
    await userEvent.click(versionBtn(container));
    await waitFor(() => {
      expect(ipcMock.checkUpdate).toHaveBeenCalledTimes(1);
    });

    // 用户在等手动检查的结果时，Rust 启动 30 秒的那次探测先推过来了
    act(() => {
      useAppStore.getState().setUpdateInfo(INFO);
    });
    expect(useAppStore.getState().updateInfo).toEqual(INFO);

    // 手动检查的结论是「没有新版本」（例如用户已从别的渠道换过 exe）
    await act(async () => {
      resolveCheck(null);
    });
    await waitFor(() => {
      expect(useAppStore.getState().updateInfo).toBeNull();
    });
    expect(ipcMock.installUpdate).toHaveBeenCalledTimes(0);
  });
});

describe('StatusBar · 已有结论时点入口', () => {
  it('只弹确认弹窗，不重新检查、不安装（起点必须手动）', async () => {
    useAppStore.setState({ updateInfo: INFO });
    const { container } = render(<StatusBar />);

    // 有结论时按钮自己变成「更新 v1.1.4」，这是同一颗按钮的另一个语义
    expect(versionBtn(container).textContent).toContain('更新 v1.1.4');

    await userEvent.click(versionBtn(container));

    expect(useAppStore.getState().overlay).toEqual({ kind: 'confirmUpdate', info: INFO });
    // 「点一下入口」这一步不该产生任何网络 / 安装副作用
    expect(ipcMock.checkUpdate).toHaveBeenCalledTimes(0);
    expect(ipcMock.installUpdate).toHaveBeenCalledTimes(0);
    // 结论仍留在 store 里：弹窗被 Esc 关掉之后红点还在，用户随时能回来
    expect(useAppStore.getState().updateInfo).toEqual(INFO);
  });
});
