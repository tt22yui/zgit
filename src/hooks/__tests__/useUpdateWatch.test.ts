// @vitest-environment jsdom
/**
 * `useUpdateWatch` —— 「发现新版本」事件 → `store.updateInfo`（v0.4 更新链路改造）。
 *
 * 这个文件的核心是**一条守卫**：「原点必须手动」。hook 的职责到「告诉你」为止，
 * 所以除了 `onUpdateAvailable` 之外它不该碰任何更新相关的 IPC：
 *
 * - `checkUpdate` **零调用** —— 探测由 Rust 在启动 30 秒后做一次，前端再查一遍
 *   等于每次开窗多打一次网络往返，还会和 Rust 那次撞在一起；
 * - `installUpdate` **零调用** —— 它会让程序下载、替换 exe 并退出重启，
 *   在 mount / 事件回调里替用户按下它就是「用户不知情时重启，未提交的编辑直接丢」。
 *   `installUpdate()` 全应用唯一调用点是确认弹窗里那颗「下载并重启」
 *   （`components/modals/confirmRoutes.tsx`），这里用调用次数 0 把它钉住。
 *
 * 另外钉住两件实现细节：订阅只挂一次、卸载即退订（事件订阅泄漏会让关掉的窗口继续写 store）。
 *
 * mock 用 `importOriginal` 做**部分替换**（同 `windows/__tests__/DiffWindow.test.tsx`）：
 * `store.ts` 也 import 了同一个 `lib/ipc`，整体替换会把它的其余出口一起架空。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  /** 被测 hook 订阅的出口：假实现把回调捕获下来，用例里手动触发 */
  onUpdateAvailable: vi.fn(),
  /** 卸载时执行的退订函数 */
  unlisten: vi.fn(),
  /** 两个绝对不该被调到的出口 */
  checkUpdate: vi.fn(),
  installUpdate: vi.fn(),
  captured: { handler: undefined as ((info: unknown) => void) | undefined },
}));

vi.mock('../../lib/ipc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/ipc')>();
  return {
    ...actual,
    onUpdateAvailable: mocks.onUpdateAvailable,
    checkUpdate: mocks.checkUpdate,
    installUpdate: mocks.installUpdate,
  };
});

import { useUpdateWatch } from '../useUpdateWatch';
import { useAppStore } from '../../store';
import type { UpdateInfo } from '../../lib/types';

/** 一份探测结论（形状同 Rust 的 `UpdateInfo`）。 */
function info(version: string): UpdateInfo {
  return { version, current: '1.1.3', notes: '', size: 0, pubDate: '2025-01-01T00:00:00Z' };
}

beforeEach(() => {
  useAppStore.setState({ updateInfo: null, overlay: null, updateProgress: null });
  mocks.captured.handler = undefined;
  mocks.onUpdateAvailable.mockReset();
  mocks.unlisten.mockReset();
  mocks.checkUpdate.mockReset();
  mocks.installUpdate.mockReset();
  mocks.onUpdateAvailable.mockImplementation((handler: (info: unknown) => void) => {
    mocks.captured.handler = handler;
    return mocks.unlisten;
  });
});

/** 触发一次「发现新版本」事件（Rust 探测 / 手动检查都会走这条链路）。 */
function emit(payload: UpdateInfo): void {
  const handler = mocks.captured.handler;
  if (handler === undefined) {
    throw new Error('hook 没有订阅 onUpdateAvailable');
  }
  act(() => {
    handler(payload);
  });
}

describe('useUpdateWatch · 只订阅、只写 store', () => {
  it('事件到达 → store.updateInfo 等于传入的结论', () => {
    renderHook(() => useUpdateWatch());
    expect(mocks.onUpdateAvailable).toHaveBeenCalledTimes(1);

    emit(info('1.1.4'));
    expect(useAppStore.getState().updateInfo).toEqual(info('1.1.4'));
  });

  it('有结论之后不自动开确认弹窗（要不要更新由用户自己点）', async () => {
    renderHook(() => useUpdateWatch());
    emit(info('1.1.4'));
    // 给微任务 / 副作用一个机会：真有「自动弹窗 / 自动安装」的实现会在这里露出来
    await Promise.resolve();
    expect(useAppStore.getState().overlay).toBeNull();
    expect(useAppStore.getState().updateProgress).toBeNull();
  });

  it('整个挂载周期内 checkUpdate 与 installUpdate 都是零调用', async () => {
    const view = renderHook(() => useUpdateWatch());
    emit(info('1.1.4'));
    emit(info('1.1.5'));
    await Promise.resolve();
    view.unmount();

    // 这就是「触发必须手动」的守卫：被告知 ≠ 被安装
    expect(mocks.checkUpdate).toHaveBeenCalledTimes(0);
    expect(mocks.installUpdate).toHaveBeenCalledTimes(0);
    // 只订阅了一个事件，且只订阅一次（重复订阅会让一次事件写多遍、退订也漏）
    expect(mocks.onUpdateAvailable).toHaveBeenCalledTimes(1);
  });

  it('后到的结论覆盖先到的（红点跟最新版本，不跟第一次探测）', () => {
    renderHook(() => useUpdateWatch());
    emit(info('1.1.4'));
    emit(info('1.1.5'));
    expect(useAppStore.getState().updateInfo).toEqual(info('1.1.5'));
  });

  it('卸载即退订（不泄漏事件监听）', () => {
    const view = renderHook(() => useUpdateWatch());
    expect(mocks.unlisten).toHaveBeenCalledTimes(0);
    view.unmount();
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);
  });
});
