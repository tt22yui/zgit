/**
 * ZGit 前端入口。
 *
 * 职责（架构文档 §A2 / v0.3 D2）：
 * 1. 首行 import 全局样式（`styles.css` 为原型样式整文件拷贝）；
 * 2. **不再**读 Rust `Prefs` 校正主题：主题唯一权威是 `localStorage['zgit.prefs.v1']`，
 *    由 `index.html` 的首帧脚本 + `lib/prefs.ts` 负责（v0.3 起前端零调用 `ipc.setPrefs`）；
 * 3. 冷启动探测一次 git（R-1），结果打印到控制台，用于验证 IPC 通路；
 * 4. 按 `?win=diff` 分发：主窗口渲染 `<App/>`，diff 窗口渲染 `<DiffWindow/>`。
 */
import './styles.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import App from './App';
import * as ipc from './lib/ipc';
import { installGlobalErrorHandlers, logger } from './lib/logger';
import { PLATFORM } from './lib/platform';
import { revealWindow } from './lib/window';
import { DiffWindow } from './windows/DiffWindow';

/** 冷启动：探测 git，并把版本打到控制台与日志（主题由 index.html + lib/prefs 负责）。 */
async function bootstrap(): Promise<void> {
  try {
    const probe = await ipc.probeGit();
    if (probe.found) {
      logger.info(`git 可用 · ${probe.version}${probe.exePath ? ` · ${probe.exePath}` : ''}`);
    } else {
      logger.warn('未找到 git，请先安装 Git for Windows（R-1）');
    }
  } catch (e) {
    logger.error(`probe_git 失败: ${String(e)}`);
  }
}

/**
 * `?win=diff` 的对比窗口。
 * 主窗口渲染 `<App/>`，对比窗口渲染 `<DiffWindow/>`（自己拉标签数据，不共享 store）。
 * 注意：**只有一个对比窗口**（label 固定 `diff`），多文件靠窗口内的标签页，
 * 所以 URL 上不再有 `label` 参数。
 */
/** 判断当前是不是 diff 子窗口（`?win=diff`）。 */
function isDiffWindow(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('win') === 'diff';
  } catch {
    return false;
  }
}

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('挂载点 #root 缺失，检查 index.html');
}

if (isDiffWindow()) {
  document.body.classList.add('diff-win');
}

/**
 * Windows：两个窗口都是无边框（`decorations: false`）+ 自绘三键，
 * 这个 body 类用于「只微调、不改既有规则」的作用域覆盖（如 `.titlebar` 右侧内边距归零）。
 *
 * macOS：窗口走**原生装饰**（`tauri.macos.conf.json` 的 `titleBarStyle: Overlay`，
 * 红绿灯由系统画、自绘三键不渲染），类名仍然加上 —— 它只影响 `.titlebar` 的右内边距，
 * 而 mac 那条 `html[data-platform="mac"] … .titlebar` 覆盖会把右内边距还回 12px。
 */
document.body.classList.add('has-custom-titlebar');

/**
 * 平台标记（`html[data-platform]`）—— mac 专属的少数几处样式覆盖都挂在它下面
 * （标题栏给系统红绿灯让位、窗口圆角复位，见 styles.css 末尾「macOS 适配」一节）。
 *
 * 为什么不直接在 React 里传 `data-`：这些样式要在**首帧之前**就生效（否则 mac 上
 * 会先按 Windows 的布局画一帧再跳位），而 `PLATFORM` 是同步常量，这里写一次最省。
 * Windows 上取值是 `windows`，CSS 里那几条 `[data-platform="mac"]` 一条都不会命中 ——
 * 这就是「Windows 外观零变化」在 CSS 层的保证。
 */
document.documentElement.dataset['platform'] = PLATFORM;

// 全局异常兜底：必须在 React 挂载之前装，否则首屏期间的异常抓不到。
installGlobalErrorHandlers();

/**
 * 关掉 WebView2 的原生右键菜单（刷新 / 另存为 / 检查那套），桌面客户端不需要它。
 * 两个窗口都生效（本入口同时服务主窗口与 `?win=diff`）。
 * 例外：输入框、文本域、可编辑区域里保留原生菜单——粘贴 / 全选要靠它。
 * 应用自己的菜单（变更列表右键、分支过滤等）在自己的处理函数里 preventDefault，不受影响。
 */
document.addEventListener('contextmenu', (event) => {
  const target = event.target as HTMLElement | null;
  if (target?.closest('input, textarea, [contenteditable="true"]')) return;
  event.preventDefault();
});

createRoot(rootEl).render(<StrictMode>{isDiffWindow() ? <DiffWindow /> : <App />}</StrictMode>);

// 窗口在 tauri.conf.json 里是 `visible: false`：等 React 把首帧画出来再显示，
// 避免 WebView2 先刷一帧白底（暗色主题下就是启动闪白）。
//
// 真正的「显示」动作在 `App.tsx` 的 effect 里（`revealWindow(0)`，首帧提交后立刻 show）。
// 这里只留兜底：万一 App 渲染抛错、effect 没跑，400ms 后窗口至少要出现，不能永远黑着。
revealWindow();

void bootstrap();
