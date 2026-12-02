// @vitest-environment jsdom
/**
 * `useFocusRefresh` —— 窗口重新激活时自动刷新激活标签。
 *
 * 背景（本次缺陷）：用户从**外部进程**（终端 / 脚本）`git commit` 后切回 zgit 主窗口，
 * 界面数据不刷新（提交历史、ahead 角标、状态栏哈希都是旧的），必须按 F5。
 * 应用没有 `.git` 监听，外部提交只能靠"窗口重新激活"发现，而原来唯一的触发源是
 * DOM 的 `window.onfocus` + `document.hasFocus()` 守卫 —— WebView2 下这层 DOM 焦点
 * 状态不可靠，信号被静默吞掉。
 *
 * 因此本文件最关键的用例是 (d)：`document.hasFocus()` 返回 false 时，
 * **原生焦点事件仍然必须触发刷新**（回归用例）。
 *
 * 覆盖：
 * a. 原生 focused=true → 触发一次 `refreshActiveTab`；
 * b. 原生 + DOM 同时到达 / 连续多次，在 debounce 窗口内只刷一次；
 * c. `busy !== null` 时不触发；
 * d. `document.hasFocus()` 为假时原生事件仍然触发（本 bug 的回归用例）；
 * e. 非 Tauri 环境回退到 DOM focus 行为（`document.hasFocus()` 为假则不触发）；
 * f. 卸载时退订原生监听（含"Promise 兑现前就卸载"的 StrictMode 场景）。
 *
 * 注意两点（否则会假绿）：
 * 1. `lastRefreshAt` 在挂载时初始化为 `Date.now()`，假时钟下也是"挂载那一刻"，
 *    所以每条用例都要先 `advance(MIN_INTERVAL_MS)` 越过 800ms 节流窗口，
 *    否则事件会被 `throttled` 静默吞掉，断言 0 次调用会"通过"但其实什么都没测到；
 * 2. `onWindowFocusChanged` 是 async 的，监听要等 Promise 兑现才挂上，
 *    所以挂载后必须冲刷微任务，再用真实注册进来的 handler 触发事件。
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 与 `useFocusRefresh.ts` 内部常量保持一致（未导出，只能在此复述）。 */
const MIN_INTERVAL_MS = 800;
const DEBOUNCE_MS = 300;
const REPO_PATH = 'D:/repo/my/zgit';

const winMock = vi.hoisted(() => ({
  /** 置 true 模拟非 Tauri 环境（浏览器预览 / jsdom）：`getCurrentWindow()` 抛错。 */
  nonTauri: false,
  onFocusChanged: vi.fn(
    async (_handler: (event: { payload: boolean }) => void): Promise<() => void> => () => undefined,
  ),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => {
    if (winMock.nonTauri) {
      throw new Error('window.__TAURI_INTERNALS__ is undefined');
    }
    return winMock;
  },
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));

import { useFocusRefresh } from '../useFocusRefresh';
import type { RepoSnapshot } from '../../lib/types';
import { useAppStore, type AppStore } from '../../store';

/** 原生焦点监听回调（`EventCallback<boolean>` 的入参形状）。 */
type NativeFocusHandler = (event: { payload: boolean }) => void;

/** 一份最小的合法仓库快照（本 hook 只判 `repo !== null`）。 */
const repoSnapshot: RepoSnapshot = {
  path: REPO_PATH,
  name: 'zgit',
  gitVersion: '2.45.0.windows.1',
  currentBranch: 'main',
  detached: false,
  headHash: 'abc1234',
  ahead: 2,
  behind: 0,
  hasRemote: true,
  remotes: ['origin'],
  remoteUrls: { origin: 'git@example.com:some/repo.git' },
  lastFetchAt: null,
  userConfigured: true,
  worktreeClean: true,
  changeCount: 0,
};

/** 收集原生通道真正注册进来的 handler（订阅是 async 的）。 */
let nativeHandlers: NativeFocusHandler[] = [];
/** 原生通道的退订函数。 */
let unlistenSpy: ReturnType<typeof vi.fn>;
/** `document.hasFocus` 的控制器。 */
let hasFocusSpy: ReturnType<typeof vi.spyOn>;

/**
 * 重置 store：只改本 hook 读到的三个字段（`repo` / `busy` / `refreshActiveTab`），
 * 其余字段用 store 自带的初始值，避免复制一大坨与本次无关的重置代码。
 *
 * @returns `refreshActiveTab` 的 spy，用来断言"刷了 / 没刷"。
 */
function setupStore(patch: Partial<AppStore> = {}): ReturnType<typeof vi.fn> {
  const refreshSpy = vi.fn(async () => undefined);
  useAppStore.setState({
    repo: repoSnapshot,
    busy: null,
    activeTab: REPO_PATH,
    refreshActiveTab: refreshSpy,
  });
  if (Object.keys(patch).length > 0) {
    useAppStore.setState(patch);
  }
  return refreshSpy;
}

/** 冲刷微任务：让 `await win.onFocusChanged(...)` 的 then 链跑完。 */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/** 推进假时钟（同时触发已排定的定时器）。 */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

/** 越过 800ms 节流窗口（挂载时 `lastRefreshAt = Date.now()`）。 */
async function passThrottle(): Promise<void> {
  await advance(MIN_INTERVAL_MS + 100);
}

/** 从原生通道触发一次焦点事件。 */
async function fireNativeFocus(focused: boolean): Promise<void> {
  const handler = nativeHandlers[0];
  if (handler === undefined) {
    throw new Error('原生焦点监听还没订阅上（先 await flushMicrotasks()）');
  }
  await act(async () => {
    handler({ payload: focused });
  });
}

/** 从 DOM 兜底通道触发一次 `window` 的 focus 事件。 */
async function fireDomFocus(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
}

/** 挂载 hook、冲刷订阅微任务，并断言原生监听已注册。 */
async function mountHook(): Promise<ReturnType<typeof renderHook>> {
  const view = renderHook(() => useFocusRefresh());
  await flushMicrotasks();
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  // `restoreMocks: true` 会把 spy 还原，这里每次重新装一遍
  nativeHandlers = [];
  unlistenSpy = vi.fn();
  winMock.nonTauri = false;
  winMock.onFocusChanged.mockImplementation(async (handler: NativeFocusHandler) => {
    nativeHandlers.push(handler);
    return unlistenSpy;
  });
  hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  // 静默业务日志（skip 原因用的是 console.debug / 订阅失败是 console.warn）
  vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  setupStore();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useFocusRefresh · 原生通道（主链路）', () => {
  it('(a) 原生 focused=true 触发一次 refreshActiveTab', async () => {
    const refreshSpy = setupStore();
    await mountHook();

    await passThrottle();
    await fireNativeFocus(true);
    // debounce 未到 → 还没刷
    expect(refreshSpy).not.toHaveBeenCalled();

    await advance(DEBOUNCE_MS);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it('(a2) 失焦事件（focused=false）不刷新', async () => {
    const refreshSpy = setupStore();
    await mountHook();

    await passThrottle();
    await fireNativeFocus(false);
    await advance(DEBOUNCE_MS * 3);

    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it('(b) 原生 + DOM 同时到达、连续多次，debounce 窗口内只刷一次', async () => {
    const refreshSpy = setupStore();
    await mountHook();

    await passThrottle();
    // 两条通道同时到达（真实场景：DOM 与原生事件一起派发）
    await fireNativeFocus(true);
    await fireDomFocus();
    await advance(100);
    // 窗口内又来了两次（例如用户连点两下任务栏图标）
    await fireNativeFocus(true);
    await fireDomFocus();

    // 尾随防抖：最后一次事件之后 300ms 才真正执行
    await advance(DEBOUNCE_MS);
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // 节流窗口内再来一次，也不该追加刷新
    await fireNativeFocus(true);
    await advance(DEBOUNCE_MS);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it('(c) 当前仓库忙时不触发', async () => {
    const refreshSpy = setupStore({
      busy: { kind: 'push', label: '推送中', path: REPO_PATH },
    });
    await mountHook();

    await passThrottle();
    await fireNativeFocus(true);
    await advance(DEBOUNCE_MS * 3);

    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it('(c2) 别的仓库忙时不拦：只判当前仓库（isBusyFor）', async () => {
    const refreshSpy = setupStore({
      busy: { kind: 'push', label: '推送中', path: 'D:/repo/my/other-repo' },
    });
    await mountHook();

    await passThrottle();
    await fireNativeFocus(true);
    await advance(DEBOUNCE_MS);

    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it('(c3) busy 期间的焦点信号记账，busy 结束后补刷一次', async () => {
    const refreshSpy = setupStore({
      busy: { kind: 'push', label: '推送中', path: REPO_PATH },
    });
    await mountHook();

    await passThrottle();
    await fireNativeFocus(true);
    await advance(DEBOUNCE_MS * 3);
    // 忙的时候不刷（既有行为）
    expect(refreshSpy).not.toHaveBeenCalled();

    // 写操作结束 → 订阅到 busy=null，补跑一次（仍走 300ms 尾随防抖）
    await act(async () => {
      useAppStore.setState({ busy: null });
    });
    expect(refreshSpy).not.toHaveBeenCalled();
    await advance(DEBOUNCE_MS);

    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it('(i) 节流窗口内的信号不丢弃：窗口结束后补刷一次', async () => {
    const refreshSpy = setupStore();
    await mountHook();

    await passThrottle();
    await fireNativeFocus(true);
    await advance(DEBOUNCE_MS);
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // 刚刷完 300ms 就再次切回来（< 800ms 节流窗口）：不能丢，要记账
    await fireNativeFocus(true);
    await advance(DEBOUNCE_MS);
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // 节流窗口结束后补跑：arm 还会再走一次 300ms 尾随防抖
    await advance(MIN_INTERVAL_MS);
    await advance(DEBOUNCE_MS);
    expect(refreshSpy).toHaveBeenCalledTimes(2);
  });

  it('(d) 【回归】document.hasFocus() 为假时，原生事件仍然触发刷新', async () => {
    const refreshSpy = setupStore();
    hasFocusSpy.mockReturnValue(false);
    await mountHook();

    await passThrottle();
    await fireNativeFocus(true);
    await advance(DEBOUNCE_MS);

    // 本 bug 的核心：DOM 焦点状态不可靠时，原生通道必须兜住
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });
});

describe('useFocusRefresh · DOM 兜底通道（非 Tauri 环境）', () => {
  it('(e) 非 Tauri 环境：hasFocus 为假不触发，为真则触发', async () => {
    winMock.nonTauri = true;
    const refreshSpy = setupStore();
    await mountHook();

    // 非 Tauri 环境不订阅原生监听
    expect(winMock.onFocusChanged).not.toHaveBeenCalled();
    expect(nativeHandlers).toHaveLength(0);

    hasFocusSpy.mockReturnValue(false);
    await passThrottle();
    await fireDomFocus();
    await advance(DEBOUNCE_MS * 2);
    expect(refreshSpy).not.toHaveBeenCalled();

    // 浏览器里真正拿到焦点时才刷新
    hasFocusSpy.mockReturnValue(true);
    await fireDomFocus();
    await advance(DEBOUNCE_MS);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it('(e2) Tauri 环境里 DOM 通道仍可用（hasFocus 为真时也会刷新）', async () => {
    const refreshSpy = setupStore();
    await mountHook();

    await passThrottle();
    await fireDomFocus();
    await advance(DEBOUNCE_MS);

    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });
});

describe('useFocusRefresh · 订阅生命周期', () => {
  it('(f) 卸载后触发事件不再刷新，并退订原生监听', async () => {
    const refreshSpy = setupStore();
    const view = await mountHook();
    expect(winMock.onFocusChanged).toHaveBeenCalledTimes(1);

    view.unmount();
    expect(unlistenSpy).toHaveBeenCalledTimes(1);

    await passThrottle();
    // handler 已经不该再被调用；即使被调用（旧引用），disposed 也会拦住刷新
    const handler = nativeHandlers[0];
    if (handler !== undefined) {
      await act(async () => {
        handler({ payload: true });
      });
    }
    await advance(DEBOUNCE_MS * 3);
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it('(g) StrictMode：Promise 兑现前就卸载 → 兑现后立刻退订（不泄漏）', async () => {
    // 用数组装 resolve：TS 不会把 `arr[0]` 的判空收窄成 never（`let x = null` 会）
    const pendingResolve: Array<(off: () => void) => void> = [];
    winMock.onFocusChanged.mockImplementation(
      (handler: NativeFocusHandler) =>
        new Promise<() => void>((resolve) => {
          nativeHandlers.push(handler);
          pendingResolve.push(resolve);
        }),
    );
    setupStore();

    const view = renderHook(() => useFocusRefresh());
    await flushMicrotasks();
    expect(winMock.onFocusChanged).toHaveBeenCalledTimes(1);

    // 卸载发生在订阅兑现之前
    view.unmount();
    expect(unlistenSpy).not.toHaveBeenCalled();

    const settle = pendingResolve[0];
    if (settle === undefined) {
      throw new Error('订阅没有被发起');
    }
    await act(async () => {
      settle(unlistenSpy);
    });
    await flushMicrotasks();

    // 兑现后必须立刻退订，否则监听永久泄漏
    expect(unlistenSpy).toHaveBeenCalledTimes(1);
  });

  it('(h) 卸载时清掉未执行的 debounce 定时器（防抖期间关窗不再刷新）', async () => {
    const refreshSpy = setupStore();
    const view = await mountHook();

    await passThrottle();
    await fireNativeFocus(true);
    view.unmount();

    await advance(DEBOUNCE_MS * 3);
    expect(refreshSpy).not.toHaveBeenCalled();
  });
});
