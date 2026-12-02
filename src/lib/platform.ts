/**
 * ZGit · 运行平台判定（本应用只区分 Windows 与 macOS）
 *
 * ## 为什么用 UA，而不是用 IPC 问 Rust
 *
 * 因为平台判定必须**同步可得**：
 * 1. `lib/prefs.ts` 的 `DEFAULT_PREFS` 是**模块级常量**，`loadUiPrefs()` 又在 store 的
 *    `initialPrefs()` 里于**模块导入期**同步执行 —— 三者都要在第一帧之前拿到平台；
 * 2. `@tauri-apps/api` 的 `invoke` 只能异步返回。异步拿平台意味着：
 *    - `DEFAULT_PREFS` 得先按「未知平台」算一遍，随后再整份替换；
 *    - store 首帧的 `prefs` 可能是错的，工具表 / tooltip 要多一次重渲染；
 *    - 单纯为了「我在哪」引入一条 IPC 往返，还会拖慢首屏。
 *
 * `navigator.userAgent` 在 WebView 里读到的就是宿主系统的 UA，同步、零成本。
 *
 * ## 已知风险（退化点）
 *
 * 若将来给 WebView 设了自定义 UA（`WebviewWindowBuilder::user_agent`）或做了
 * 「伪装成别的平台」的功能，`platformOf()` 会判错。届时应当改成
 * 「IPC 异步确认 + 首帧乐观值（再校正）」的方案 —— 这是当前取舍的代价，
 * 写在这里以免后来者踩坑。
 */

/** 本应用需要区分的平台。 */
export type Platform = 'windows' | 'mac';

/** 读浏览器 UA（`navigator` 不存在时返回空串，交给「未知 → Windows」兜底）。 */
function defaultUserAgent(): string {
  try {
    return typeof navigator === 'undefined' ? '' : navigator.userAgent;
  } catch {
    return '';
  }
}

/**
 * 从 UA 判定平台（纯函数，可单测）。
 *
 * - 含 `Macintosh` 或 `Mac OS X` → `'mac'`（Safari / WKWebView / Chrome 在 macOS 上都是这两种写法）；
 * - 其它（含空串、iPod/iPhone 之外的未知 UA）→ `'windows'`。
 *
 * 为什么未知一律当 Windows：这是改造前的**既有行为**（整个应用只支持 Windows），
 * 落在 Windows 分支上最多是「保持现状」，落在 mac 分支则会让老用户突然失去默认工具。
 *
 * @param ua UA 字符串；不传则读 `navigator.userAgent`
 */
export function platformOf(ua?: string): Platform {
  const text = ua ?? defaultUserAgent();
  if (text.includes('Macintosh') || text.includes('Mac OS X')) {
    return 'mac';
  }
  return 'windows';
}

/**
 * 当前平台（模块级常量，导入即可同步使用）。
 *
 * 只算一次：UA 在 WebView 生命周期内不会变，重复解析没有意义。
 */
export const PLATFORM: Platform = platformOf();
