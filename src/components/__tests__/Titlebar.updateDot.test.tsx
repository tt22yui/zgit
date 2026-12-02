// @vitest-environment jsdom
/**
 * 标题栏设置键上的「有新版本」红点（v0.4 · 自动更新链路改造）。
 *
 * 需求口径：「有更新时在设置按钮上显示红点，更新这个动作永远让用户手动点击触发」。
 * 这个文件只钉**红点这一半**（告知），另一半（起点必须手动）在
 * `StatusBar.updateEntry.test.tsx`（点入口只弹确认）与 `hooks/__tests__/useUpdateWatch.test.ts`
 * （只订阅、零安装调用）里。
 *
 * 覆盖：
 * 1. `store.updateInfo === null` → 没有 `.icon-dot`，可访问名就是「设置」；
 * 2. `store.updateInfo` 有值 → 出现 `.icon-dot`（且 `aria-hidden`，读屏听不到这个纯装饰），
 *    可访问名补出「有新版本 vX.Y.Z」；
 * 3. 红点不改变点击行为：点下去仍然只是打开设置（`overlay.kind === 'settings'`），
 *    **不查更新、不安装**；
 * 4. 结论被清空（手动检查返回 null → `setUpdateInfo(null)`）→ 红点消失、可访问名退回「设置」。
 *
 * 为什么读 store 而不是给组件传 props：`updateInfo` 是全局单例（`store.ts`），
 * 标题栏、状态栏、设置 → 关于读的是同一份。所以每个用例都要显式重置，
 * 否则上一个用例留下的结论会让下一条用例的「两态」断言失去意义。
 *
 * `@tauri-apps/api/window` 整体 mock：jsdom 里没有 `__TAURI_INTERNALS__`，
 * 真实 `getCurrentWindow()` 会抛错（`WindowControls` 一挂载就要它）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const winMock = vi.hoisted(() => ({
  minimize: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  toggleMaximize: vi.fn(async () => undefined),
  isMaximized: vi.fn(async () => false),
  onResized: vi.fn(async () => () => undefined),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => winMock,
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));

import { Titlebar } from '../Titlebar';
import { useAppStore } from '../../store';
import type { UpdateInfo } from '../../lib/types';

/** 探测 / 手动检查拿到的一份结论（形状同 Rust 的 `UpdateInfo`）。 */
const INFO: UpdateInfo = {
  version: '1.1.4',
  current: '1.1.3',
  notes: '',
  size: 0,
  pubDate: '2025-01-01T00:00:00Z',
};

beforeEach(() => {
  // 全局单例：`updateInfo` 与 `overlay` 都必须归零，否则用例之间互相串味
  useAppStore.setState({ updateInfo: null, overlay: null });
  winMock.isMaximized.mockImplementation(async () => false);
});

/** 设置键（`#settingsBtn`）；用 id 取是刻意的 —— 可访问名会随红点变化，不适合当选择器。 */
function settingsBtn(): HTMLElement {
  const el = document.querySelector('#settingsBtn');
  if (!(el instanceof HTMLElement)) {
    throw new Error('缺 #settingsBtn');
  }
  return el;
}

describe('Titlebar · 设置键红点（无更新）', () => {
  it('updateInfo === null：不渲染 .icon-dot，可访问名就是「设置」', () => {
    const { container } = render(<Titlebar />);
    expect(container.querySelector('.icon-dot')).toBeNull();
    expect(settingsBtn().getAttribute('aria-label')).toBe('设置');
    // 副标题（气泡说明行）仍然是原来那句，没有被版本号污染
    expect(screen.getByLabelText('设置')).toBe(settingsBtn());
  });
});

describe('Titlebar · 设置键红点（有新版本）', () => {
  it('有 updateInfo：出现 .icon-dot，且它是纯装饰（aria-hidden）', () => {
    useAppStore.setState({ updateInfo: INFO });
    const { container } = render(<Titlebar />);

    const dot = container.querySelector('.icon-dot');
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute('aria-hidden')).toBe('true');
    // 红点必须长在设置键里面（否则定位基准 `position: relative` 就套不上）
    expect(settingsBtn().contains(dot)).toBe(true);
    // 红点里不放文字：版本号在「关于」里说，标题栏只有 44px 高
    expect(dot?.textContent).toBe('');
  });

  it('可访问名补出「有新版本 v1.1.4」（红点是 aria-hidden，读屏只能靠它知道）', () => {
    useAppStore.setState({ updateInfo: INFO });
    render(<Titlebar />);
    expect(settingsBtn().getAttribute('aria-label')).toBe('设置（有新版本 v1.1.4）');
    expect(settingsBtn().getAttribute('aria-label')).toContain('有新版本 v1.1.4');
  });

  it('点红点只是打开设置：overlay.kind === "settings"，不查更新、不安装', async () => {
    useAppStore.setState({ updateInfo: INFO });
    render(<Titlebar />);

    await userEvent.click(settingsBtn());
    expect(useAppStore.getState().overlay).toEqual({ kind: 'settings' });
    // 「更新」的起点只有一个（确认弹窗里的按钮）；红点本身不带任何动作
    const state = useAppStore.getState();
    expect(state.updateInfo).toEqual(INFO);
    expect(state.updateProgress).toBeNull();
  });
});

describe('Titlebar · 结论被清空后红点消失', () => {
  it('setUpdateInfo(null) 之后 .icon-dot 消失，可访问名退回「设置」', () => {
    useAppStore.setState({ updateInfo: INFO });
    const { container } = render(<Titlebar />);
    expect(container.querySelector('.icon-dot')).not.toBeNull();

    // 手动「检查更新」返回 null 时组件就是这么做的（StatusBar / SettingsModal 各一处）
    act(() => {
      useAppStore.getState().setUpdateInfo(null);
    });
    expect(container.querySelector('.icon-dot')).toBeNull();
    expect(settingsBtn().getAttribute('aria-label')).toBe('设置');
  });
});
