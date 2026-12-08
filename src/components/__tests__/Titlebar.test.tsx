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
 * 7. 组件卸载时退订 `onResized`（不泄漏监听）；
 * 8. 账号入口：在设置键左侧、`aria-expanded` 跟随 `overlay`、两颗键互相替换
 *    （账号开着点齿轮 → `{kind:'account'}` 变成 `{kind:'settings'}`，反之亦然）。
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

/**
 * 账号入口（v0.3.19：账号设置从设置弹窗里剥离，标题栏多一颗键）。
 *
 * 三件事必须钉住，都是「改一行就静默坏掉」的那种：
 * 1. **位置**：在设置齿轮**左侧**。这里用 `compareDocumentPosition` 断 DOM 顺序，
 *    不是断像素 —— 两个平台各有一套边距，像素判据只会在其中一套上红；
 * 2. **语义**：`aria-haspopup="dialog"` + `aria-expanded` 跟随当前 overlay。
 *    写成 `overlay !== null` 的话，打开错误弹窗时它也会报「已展开」；
 * 3. **开关**：再点一次要关掉（`overlay` 是单槽，关闭就是把它置 null）。
 */
describe('Titlebar · 账号入口', () => {
  it('账号键在设置键左边，且带 dialog 语义', () => {
    const { container } = render(<Titlebar />);
    const account = screen.getByLabelText('账号');
    const settings = screen.getByLabelText('设置');

    expect(account.id).toBe('accountBtn');
    expect(account.getAttribute('aria-haspopup')).toBe('dialog');
    expect(account.getAttribute('aria-expanded')).toBe('false');

    // DOM 顺序：账号在前（FOLLOWING 位说明 settings 排在 account 之后）
    const relation = account.compareDocumentPosition(settings);
    expect((relation & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);

    // 标题栏里现在恰好两颗 icon-btn（账号 + 设置），别再多出第三颗
    expect(container.querySelectorAll('.icon-btn')).toHaveLength(2);
  });

  it('点账号键 → overlay 是 { kind: "account" }；aria-expanded 跟随', async () => {
    render(<Titlebar />);
    await userEvent.click(screen.getByLabelText('账号'));

    expect(useAppStore.getState().overlay).toEqual({ kind: 'account' });
    await waitFor(() => {
      expect(screen.getByLabelText('账号').getAttribute('aria-expanded')).toBe('true');
    });
  });

  it('账号弹窗开着时再点一次 → 关掉（overlay 变 null）', async () => {
    useAppStore.setState({ overlay: { kind: 'account' } });
    render(<Titlebar />);

    const account = screen.getByLabelText('账号');
    expect(account.getAttribute('aria-expanded')).toBe('true');

    await userEvent.click(account);
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('别的弹窗开着时账号键不报「已展开」（判据不是 overlay !== null）', () => {
    useAppStore.setState({ overlay: { kind: 'settings' } });
    render(<Titlebar />);

    expect(screen.getByLabelText('账号').getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByLabelText('设置').getAttribute('aria-expanded')).toBe('true');
  });

  /*
   * 两颗键是**互斥替换**，不是两个独立开关（`overlay` 单槽）。
   *
   * 这条用例存在的理由：两颗键各自的 `onClick` 写的是 `xxxOpen ? null : {…}`，
   * 如果哪天有人把判据写成「点齿轮 = 关掉齿轮」，账号开着时点齿轮会先变成
   * `{kind:'settings'}` 再被自己关掉 —— 用户看到的是「点了一下，弹窗没了」。
   * 顺带钉住反向的 aria：账号开着时齿轮必须是 `false`（别两颗一起亮）。
   */
  it('账号开着点齿轮 → overlay 从 account 换成 settings（不是关掉）', async () => {
    useAppStore.setState({ overlay: { kind: 'account' } });
    render(<Titlebar />);

    const settings = screen.getByLabelText('设置');
    expect(settings.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByLabelText('账号').getAttribute('aria-expanded')).toBe('true');

    await userEvent.click(settings);

    expect(useAppStore.getState().overlay).toEqual({ kind: 'settings' });
    await waitFor(() => {
      expect(screen.getByLabelText('设置').getAttribute('aria-expanded')).toBe('true');
    });
    // 反向：齿轮亮起来的同时账号必须灭掉
    expect(screen.getByLabelText('账号').getAttribute('aria-expanded')).toBe('false');
  });

  it('设置开着点账号键 → overlay 从 settings 换成 account', async () => {
    useAppStore.setState({ overlay: { kind: 'settings' } });
    render(<Titlebar />);

    await userEvent.click(screen.getByLabelText('账号'));

    expect(useAppStore.getState().overlay).toEqual({ kind: 'account' });
    await waitFor(() => {
      expect(screen.getByLabelText('账号').getAttribute('aria-expanded')).toBe('true');
    });
    expect(screen.getByLabelText('设置').getAttribute('aria-expanded')).toBe('false');
  });
});
