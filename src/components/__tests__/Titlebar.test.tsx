// @vitest-environment jsdom
/**
 * 无边框窗口的自绘标题栏（最小化 / 最大化-还原 / 关闭 + 拖拽区双击）。
 *
 * 覆盖：
 * 1. 点「最小化」→ `minimize()`；
 * 2. 点「关闭」→ `close()`（并且关闭键带 `win-ctl-close`，hover 变红靠这个类）；
 * 3. 点第二键 → `toggleMaximize()`，非最大化时 `title="最大化"` 且渲染方框图标；
 * 4. `isMaximized()` 返回 true → 渲染「向下还原」+ 还原图标（两个方框）；
 * 5. 双击 `.grow`（拖拽区）→ `toggleMaximize()`；
 * 6. 双击三键按钮**不**触发 `toggleMaximize()`（避免误最大化）；
 * 7. 组件卸载时退订 `onResized`（不泄漏监听）。
 *
 * `@tauri-apps/api/window` 整体 mock：jsdom 里没有 `__TAURI_INTERNALS__`，
 * 真实 `getCurrentWindow()` 会抛错。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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

function resetStore(): void {
  useAppStore.setState({
    // v0.3：多仓库会话字段也要清（否则上一个用例的标签会被「打开或激活」直接复用）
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
    theme: 'dark',
  });
}

/** 取标题栏里的拖拽空白区（`.grow`）。 */
function growArea(): HTMLElement {
  const el = document.querySelector('.grow');
  if (!(el instanceof HTMLElement)) {
    throw new Error('缺少 .grow 拖拽区');
  }
  return el;
}

beforeEach(() => {
  resetStore();
  winMock.minimize.mockClear();
  winMock.close.mockClear();
  winMock.toggleMaximize.mockClear();
  winMock.isMaximized.mockClear();
  winMock.onResized.mockClear();
  winMock.isMaximized.mockImplementation(async () => false);
  // `data-window-max` 是窗口级共享状态，用例之间不能串味
  delete document.documentElement.dataset['windowMax'];
});

describe('Titlebar · 自绘三键', () => {
  it('点「最小化」调用 minimize()', async () => {
    render(<Titlebar />);
    await userEvent.click(screen.getByLabelText('最小化'));
    expect(winMock.minimize).toHaveBeenCalledTimes(1);
    expect(winMock.toggleMaximize).not.toHaveBeenCalled();
  });

  it('点「关闭」调用 close()，且关闭键带 win-ctl-close 类', async () => {
    render(<Titlebar />);
    const closeBtn = screen.getByLabelText('关闭');
    expect(closeBtn.className).toContain('win-ctl-close');
    await userEvent.click(closeBtn);
    expect(winMock.close).toHaveBeenCalledTimes(1);
  });

  it('未最大化时第二键是「最大化」并渲染方框图标，点击调用 toggleMaximize()', async () => {
    render(<Titlebar />);
    const maxBtn = screen.getByLabelText('最大化');
    // 10×10 的方框图标（rect），而不是两个方框的还原图标
    expect(maxBtn.querySelector('rect')).not.toBeNull();
    expect(maxBtn.querySelectorAll('rect').length).toBe(1);
    await userEvent.click(maxBtn);
    expect(winMock.toggleMaximize).toHaveBeenCalledTimes(1);
  });

  it('isMaximized() = true 时第二键变成「向下还原」并渲染两个方框', async () => {
    winMock.isMaximized.mockImplementation(async () => true);
    render(<Titlebar />);
    const restoreBtn = await screen.findByLabelText('向下还原');
    // 还原图标：一个 rect（前面的方框）+ 一条 path（后面方框露出的两条边）
    expect(restoreBtn.querySelectorAll('rect').length).toBe(1);
    expect(restoreBtn.querySelector('path')).not.toBeNull();
    await userEvent.click(restoreBtn);
    expect(winMock.toggleMaximize).toHaveBeenCalledTimes(1);
  });
});

describe('Titlebar · 拖拽区双击最大化', () => {
  it('双击 .grow（拖拽区）调用一次 toggleMaximize()', async () => {
    render(<Titlebar />);
    await userEvent.dblClick(growArea());
    expect(winMock.toggleMaximize).toHaveBeenCalledTimes(1);
  });

  it('双击三键按钮不会触发 toggleMaximize()（只有按钮本身的动作）', async () => {
    render(<Titlebar />);
    await userEvent.dblClick(screen.getByLabelText('最小化'));
    await waitFor(() => {
      expect(winMock.minimize).toHaveBeenCalled();
    });
    expect(winMock.toggleMaximize).not.toHaveBeenCalled();
  });
});

describe('Titlebar · 最大化状态订阅', () => {
  it('挂载时订阅 onResized，卸载时退订', async () => {
    const unlisten = vi.fn();
    winMock.onResized.mockImplementation(async () => unlisten);

    const view = render(<Titlebar />);
    await waitFor(() => {
      expect(winMock.onResized).toHaveBeenCalledTimes(1);
    });
    view.unmount();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});

/**
 * 最大化时标题栏**保留**拖动入口（v0.4.x 定稿）。
 *
 * 被限制的是内容区空白（见 `useWindowDrag`）：那边空地最大、最容易被无意按住，
 * 一按就可能被系统先还原。标题栏不一样 —— 按住标题栏把最大化窗口拖下来是
 * 用户预期动作，所以三处 `data-tauri-drag-region` 必须原样保留。
 *
 * 这条用例的价值是**防止后来者顺手把属性也条件化**：主窗口与对比窗口各一份，
 * 任何一边漏回来，最大化下拖标题栏就没反应（或只剩系统双击）。
 */
describe('Titlebar · 最大化时标题栏仍可拖', () => {
  it('最大化状态不改变三处拖拽属性', () => {
    const { container } = render(<Titlebar />);
    // 真实运行时由 `useWindowMaxAttr` 写；这里直接置位，验证渲染不看这个状态
    document.documentElement.dataset['windowMax'] = '1';

    expect(container.querySelector('.titlebar')?.getAttribute('data-tauri-drag-region')).toBe('');
    expect(container.querySelector('.brand')?.getAttribute('data-tauri-drag-region')).toBe('deep');
    expect(growArea().getAttribute('data-tauri-drag-region')).toBe('');
  });
});
