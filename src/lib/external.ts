/**
 * 打开外部链接（v0.1.9）。
 *
 * ## 为什么不用 `window.open`
 *
 * Tauri 里 `window.open` **不会**调起系统浏览器：它走的是 webview 的「新窗口」路径 ——
 * 被 capability 拦住时返回 null（什么也不发生），放行时得到的是一个没有地址栏、
 * 没有关闭按钮、跟着应用一起被销毁的**裸 webview 窗口**。
 * 项目里 `FloatDiff` 这个降级浮层就是给「独立对比窗口建窗失败」兜底的，
 * 说明这条路本来就不稳，不该再往上加一个外部网页。
 *
 * `plugin-opener` 只把 URL 交给操作系统的默认协议处理器（Windows 的
 * `ShellExecute` / macOS 的 `open`），不碰 webview 生命周期，也不占内存。
 *
 * ## 失败策略
 *
 * 静默吞掉。两个调用点（Git 缺失页、错误弹窗的「打开下载页」）界面上都已经明文写了
 * 下载地址，用户复制得到；这里再弹一个错误框只会盖住那句地址。
 */
import { openUrl } from '@tauri-apps/plugin-opener';

export async function openExternal(url: string): Promise<void> {
  try {
    await openUrl(url);
  } catch {
    /* 忽略：界面上已经写了地址，用户可以自己复制 */
  }
}
