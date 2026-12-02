/**
 * 窗口控制的安全封装（无边框窗口的自绘标题栏用）。
 *
 * 为什么需要这一层：
 * 1. `getCurrentWindow()` 在**非 Tauri 环境**（浏览器里 `npm run dev` 预览、jsdom 单测）会抛错
 *    （`window.__TAURI_INTERNALS__` 不存在），而标题栏是首帧就渲染的组件，一旦抛错整窗白屏；
 * 2. 窗口命令全部是 `Promise`，不 await 也不 catch 会变成 unhandled rejection，
 *    在 `tauri dev` 的 WebView 控制台里刷一堆红字；
 * 3. 所有失败都降级成 no-op：按钮「能点但什么都不做」，UI 与交互不受影响。
 */
import { getCurrentWindow, ProgressBarStatus } from '@tauri-apps/api/window';

/** `getCurrentWindow()` 的返回类型（`@tauri-apps/api/window` 的 `Window`）。 */
type AppWindow = ReturnType<typeof getCurrentWindow>;

/** 取消监听的函数（与 Tauri 的 `UnlistenFn` 同形，但不依赖它的类型导出）。 */
export type Unlisten = () => void;

/** 统一日志前缀，便于在控制台里筛出窗口相关告警。 */
const TAG = '[zgit] window';

/** 取当前窗口；非 Tauri 环境返回 `null`（不抛错）。 */
function currentWindow(): AppWindow | null {
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
}

/**
 * 把窗口显示出来（配合 `tauri.conf.json` 里的 `"visible": false`）。
 *
 * 为什么窗口要先隐藏：WebView2 在 CSS 到达之前会先刷一帧默认白底，暗色主题下就是
 * 启动/开对比窗口时"闪一下白"。改成「配置里隐藏 → React 首帧渲染完再 show」，
 * 用户看到的第一帧就是上色后的界面。
 *
 * 三路保险：
 * 1. 双 `requestAnimationFrame`（第一帧等 React 提交，第二帧等真正画到屏幕）；
 * 2. 400ms 硬兜底 —— 后台窗口里 rAF 可能被节流，不能让窗口"永远不出现"；
 * 3. 失败只 warn：宁可窗口按配置可见，也不要因为一次 IPC 失败卡住启动。
 *
 * 幂等：内部用闭包标记，重复调用只生效一次。
 */
export function revealWindow(delayMs = 400): void {
  const win = currentWindow();
  if (win === null) {
    return;
  }
  let shown = false;
  const show = (): void => {
    if (shown) {
      return;
    }
    shown = true;
    try {
      void win.show().catch((error: unknown) => {
        console.warn(`${TAG} 显示窗口失败`, error);
      });
    } catch (error) {
      // 测试环境的 window mock 可能没有 show()：同步抛错时 .catch 接不住，这里兜一层，
      // 否则会变成 Vitest 的 uncaught exception（组件测试只要挂载 App 就会走到这里）。
      console.warn(`${TAG} 显示窗口失败`, error);
    }
  };
  requestAnimationFrame(() => {
    requestAnimationFrame(show);
  });
  window.setTimeout(show, delayMs);
}

/** 最小化当前窗口；失败只打一条 warn，不影响交互。 */
export function minimizeWindow(): void {
  const win = currentWindow();
  if (win === null) {
    return;
  }
  void win.minimize().catch((error: unknown) => {
    console.warn(`${TAG} 最小化失败`, error);
  });
}

/**
 * 最大化 ↔ 还原（Windows 上等价于标题栏第二键）。
 *
 * ⚠️ macOS 上同一个调用落到的是 **zoom**（`NSWindow.zoom`），不是 Windows 那种
 * 「铺满屏幕」：系统按自己的规则决定放大到多大（可能只占工作区一部分），也不会进入
 * 全屏空间。双击标题栏（`useDragRegion`）走的就是这里，所以 mac 上「双击标题栏」
 * 的行为与 Windows **不同是预期**，不要当成 bug 去「修」。
 * 本轮不改语义（真要用全屏得走 `setFullscreen`，那是另一件事）。
 */
export function toggleMaximizeWindow(): void {
  const win = currentWindow();
  if (win === null) {
    return;
  }
  void win.toggleMaximize().catch((error: unknown) => {
    console.warn(`${TAG} 切换最大化失败`, error);
  });
}

/** 关闭当前窗口；非 Tauri 环境退回浏览器语义的 `window.close()`。 */
export function closeWindow(): void {
  const win = currentWindow();
  if (win === null) {
    window.close();
    return;
  }
  void win.close().catch((error: unknown) => {
    console.warn(`${TAG} 关闭窗口失败`, error);
  });
}

/**
 * 读当前窗口是否处于最大化。
 *
 * 永远 resolve（失败给 `false`），调用方不需要 try/catch。
 */
export async function isWindowMaximized(): Promise<boolean> {
  const win = currentWindow();
  if (win === null) {
    return false;
  }
  try {
    return await win.isMaximized();
  } catch (error: unknown) {
    console.warn(`${TAG} 读取最大化状态失败`, error);
    return false;
  }
}

/**
 * 订阅窗口尺寸变化（最大化 / 还原 / 手动拉伸 / 双击标题栏都会触发）。
 *
 * 返回取消订阅函数；**必须先 await 再判断是否需要立刻退订**——
 * 组件可能在 Promise 兑现之前就卸载了（StrictMode 下必然发生一次）。
 */
export async function onWindowResized(handler: () => void): Promise<Unlisten> {
  const win = currentWindow();
  if (win === null) {
    return () => {
      /* 非 Tauri 环境：无需退订 */
    };
  }
  try {
    return await win.onResized(() => {
      handler();
    });
  } catch (error: unknown) {
    console.warn(`${TAG} 订阅 resize 失败`, error);
    return () => {
      /* 订阅失败：无需退订 */
    };
  }
}

/**
 * 订阅窗口焦点变化（原生通道，`WindowEvent::Focused` → 前端 `tauri://focus` / `blur`）。
 *
 * 为什么需要原生通道：DOM 的 `window.onfocus` 在 WebView2 下**不可靠**——
 * 用户从终端 / 其它进程切回 zgit 时，DOM 焦点事件可能根本不触发（或触发时
 * `document.hasFocus()` 仍为 false），于是"外部 git commit 之后界面不刷新"。
 * 原生事件由窗口系统直接投递，不依赖 DOM 焦点状态。
 *
 * 语义：`focused === true` 表示当前窗口被激活，`false` 表示失去焦点。
 *
 * 与 `onWindowResized` 一样：**必须先 await 再判断是否需要立刻退订**——
 * 组件可能在 Promise 兑现之前就卸载了（StrictMode 下必然发生一次）。
 * 非 Tauri 环境 / 订阅失败一律返回空退订函数，调用方无需 try/catch。
 */
export async function onWindowFocusChanged(handler: (focused: boolean) => void): Promise<Unlisten> {
  const win = currentWindow();
  if (win === null) {
    return () => {
      /* 非 Tauri 环境：无需退订 */
    };
  }
  try {
    return await win.onFocusChanged((event) => {
      // Tauri 的 EventCallback 给的是 `{ event, id, payload }`，焦点状态在 payload 上
      handler(event.payload);
    });
  } catch (error: unknown) {
    console.warn(`${TAG} 订阅 focus 失败`, error);
    return () => {
      /* 订阅失败：无需退订 */
    };
  }
}

/** 开始拖动窗口（只在 `data-tauri-drag-region` 失效时的兜底路径使用）。 */
export function startDraggingWindow(): void {
  const win = currentWindow();
  if (win === null) {
    return;
  }
  void win.startDragging().catch((error: unknown) => {
    console.warn(`${TAG} 拖动窗口失败`, error);
  });
}

/**
 * 改窗口标题（任务栏 / Alt-Tab 里显示；对比窗口要跟随当前激活的标签）。
 *
 * 无边框窗口的原生标题栏不可见，但任务栏、Alt-Tab、窗口枚举器（EnumWindows）
 * 读的仍是它 —— 所以标签切换时**必须**同步。
 * 非 Tauri 环境（jsdom / 浏览器预览）静默降级：只改 `document.title`。
 */
export function setWindowTitle(title: string): void {
  document.title = title;
  const win = currentWindow();
  if (win === null) {
    return;
  }
  try {
    void win.setTitle(title).catch((error: unknown) => {
      console.warn(`${TAG} 设置窗口标题失败`, error);
    });
  } catch (error: unknown) {
    // 旧版 mock / 更早的 API 没有 setTitle：不影响 UI
    console.warn(`${TAG} 设置窗口标题失败`, error);
  }
}

/**
 * 任务栏 / Dock 进度条的状态（`null` = 收起进度条）。
 *
 * `progress` 只在 `status === 'normal'` 时有意义（0~100）。
 * `indeterminate` 用于「任务已经在跑但还没有任何一个 tick」的阶段 ——
 * 任务栏会画一条来回跑的光带，比「什么都不画」更能说明「有活在做」。
 */
export interface TaskbarProgress {
  status: 'none' | 'normal' | 'indeterminate';
  progress?: number;
}

/**
 * 把进度写到任务栏图标上（Windows）/ Dock 图标上（macOS）。
 *
 * 两个平台的能力差异：
 * - Windows：`ITaskbarList3::SetProgressValue`，`indeterminate` 是一条滚动光带；
 * - macOS：`NSDockTile` 上的圆形进度，**`indeterminate` 会被当成 `normal`**（Tauri 文档写明），
 *   所以 mac 上「不确定」的表现是「圆环停在 0」，仍然是个「有活在跑」的指示。
 *
 * 失败一律只 warn：
 * 1. 非 Tauri 环境（jsdom / 浏览器预览）`getCurrentWindow()` 会抛 —— 首帧就挂的组件不能因此白屏；
 * 2. 旧版 mock 可能没有 `setProgressBar`，同步抛错时 `.catch` 接不住；
 * 3. 拒绝也常见（ACL 没放 `core:window:allow-set-progress-bar` 时后端会驳回）——
 *    进度条是**锦上添花**的信息，丢了不影响任何操作，绝不能因此打断 UI。
 *
 * 幂等：传 `null` 与 `{ status: 'none' }` 等价，都收起进度条。
 *
 * @param state 进度状态；`null` 收起
 */
export function setTaskbarProgress(state: TaskbarProgress | null): void {
  const win = currentWindow();
  if (win === null) {
    return;
  }
  const next = state ?? { status: 'none' as const };
  try {
    void win
      .setProgressBar({
        status: toProgressBarStatus(next.status),
        progress: next.progress,
      })
      .catch((error: unknown) => {
        console.warn(`${TAG} 设置任务栏进度失败`, error);
      });
  } catch (error: unknown) {
    console.warn(`${TAG} 设置任务栏进度失败`, error);
  }
}

/** 本模块的字符串状态 → Tauri 的枚举（两边一一对应，`status` 拼错时落 `None`）。 */
function toProgressBarStatus(status: TaskbarProgress['status']): ProgressBarStatus {
  switch (status) {
    case 'normal':
      return ProgressBarStatus.Normal;
    case 'indeterminate':
      return ProgressBarStatus.Indeterminate;
    default:
      return ProgressBarStatus.None;
  }
}
