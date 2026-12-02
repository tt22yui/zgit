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
 * 静默吞掉。四个调用点（`Guard.tsx` 的 Git 缺失页、`errorModal.tsx` 的下载页与令牌页、
 * `AccountSettings.tsx` 的令牌页）界面上都已经明文写了下载地址 / 令牌页地址，用户复制得到；
 * 这里再弹一个错误框只会盖住那句地址。
 *
 * ## 协议白名单（只放行 http / https）
 *
 * `openUrl` 把字符串原样交给操作系统的协议处理器，等于「页面上出现什么字符串，
 * 本机就可能被执行什么」：`file:` 能直接拉起本机的可执行文件或目录，自定义 scheme
 * （`ms-settings:`、`vscode:`、安装器注册的 `xxx:`）能触发任意已注册处理器。
 * 这个客户端的 URL 全都来自仓库远端地址（`https://…`），一旦某处渲染出被污染的
 * 远端名 / 分支名 / 提交信息，未校验的调用就变成了一条「从仓库内容到本机程序」的通道。
 * 因此这里只承认 `http:` / `https:` 两种协议，其余（含解析失败）一律当作无效 URL。
 *
 * 白名单判定放在**调用 `openUrl` 之前**，与上面的失败策略一致：拒绝同样是静默的 ——
 * 界面上已经写了可复制的地址，多弹一个「不支持的协议」只会盖住那句话。
 */
import { openUrl } from '@tauri-apps/plugin-opener';

/** 允许交给系统浏览器的协议（`new URL()` 解析出的 `protocol`，带冒号、已小写）。 */
const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

/**
 * 判断一个字符串是不是可直接交给系统浏览器的网页地址。
 *
 * 只认 `http:` / `https:`：解析失败、相对路径、`file:` / `javascript:` / `data:` /
 * 自定义 scheme 全部返回 `false`。
 *
 * @param url 待判定的字符串（来自界面，可能是任何内容）。
 * @returns 可以交给 `openUrl` 时为 `true`。
 */
function isAllowedUrl(url: string): boolean {
  try {
    return ALLOWED_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    /* `new URL()` 抛错 = 不是绝对 URL（相对路径、带空格的随手字符串等） */
    return false;
  }
}

/**
 * 用系统默认浏览器打开一个外部链接。
 *
 * 非 http/https 的地址（以及解析失败的地址）直接返回，不产生任何副作用，
 * 也不写日志 / 弹窗（见文件头的失败策略）。
 *
 * @param url 要打开的地址；只有 `http:` / `https:` 会被放行。
 */
export async function openExternal(url: string): Promise<void> {
  if (!isAllowedUrl(url)) {
    return;
  }
  try {
    await openUrl(url);
  } catch {
    /* 忽略：界面上已经写了地址，用户可以自己复制 */
  }
}
