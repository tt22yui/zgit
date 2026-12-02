# 安全策略

## 支持范围

只维护**最新发布版**。旧版本不单独出补丁，请先升级到
[Releases](https://github.com/tt22yui/zgit/releases/latest) 里的最新一版再复现问题。

| 版本 | 是否接收安全修复 |
|---|---|
| 最新 Release | ✅ |
| 更早的版本 | ❌（请先升级） |

## 上报漏洞

**请不要用公开 issue 报安全问题。**

1. **首选**：[GitHub Security Advisory 私密上报](https://github.com/tt22yui/zgit/security/advisories/new)，
   只有维护者和你可见，后续修复与致谢都在那里走。
2. **备选**：如果无法使用上面的入口，先开一个**不含任何细节**的 issue，只写「有一个安全问题想私下沟通」，
   维护者会回复私下联系方式。**不要在公开 issue 里贴 PoC、路径、日志或凭据。**

上报时请尽量带上：受影响版本、操作系统、复现步骤、预期与实际结果。
维护者会先确认收到，评估影响后同步修复计划；修复版本发布后再公开细节。

## 安全基线的当前取舍

### CSP 白名单（已启用）

`src-tauri/tauri.conf.json` 里 `app.security.csp` 是一条**显式白名单**，不是 `null`：

- `default-src 'self'`；
- `script-src 'self'` + `index.html` 首帧内联脚本的 `sha256`（见下面「三处实现细节」第 1 条）；
- `style-src 'self' 'unsafe-inline'`；
- `img-src 'self' data:`；
- `font-src 'self' data:`；
- `connect-src 'self' ipc: http://ipc.localhost` —— 两条缺一不可：macOS 与 Windows 的 IPC 源不同，
  少一条就是白屏；
- `object-src 'none'`、`base-uri 'self'`、`frame-ancestors 'none'`。

之所以能收得这么窄，是因为应用本身只有这一种加载形态：

- 应用窗口只加载随包分发的本地资源（`frontendDist: ../dist`，单页 `index.html`），
  运行期不加载任何远程页面、远程脚本或远程字体；
- 所有网络访问都在 **Rust 侧**完成（`git` 子进程 + `ureq` 拉更新清单），不经过 WebView 的加载链路；
  外部链接一律交系统浏览器打开，不在 WebView 内导航；
- `style-src` 保留 `'unsafe-inline'` 是必要的而不是图省事：`index.html` 里有一段内联 `<style>`
  （首帧底色），组件也用内联 `style` 属性；`img-src` 放开 `data:` 是给图片预览用的（预览走 `data:` URL）。

三处实现细节：

1. **`script-src` 用 sha256 钉死首帧脚本。** `index.html` 里那段防闪白的 `<script>` 是内联的，
   CSP 靠它的 `sha256`（base64，按两个标签之间的逐字节原文计算，**含首尾换行**）放行。
   **改那段脚本 = 必须同步重算 `csp` 里的 hash**：hash 对不上时脚本会被拦掉，
   首帧的 `data-theme` 写不进去（窗口仍会由 `revealWindow()` 显示出来，只是浅色 / 暖沙用户会首屏错色或闪一下）。
2. **换行符必须固定。** hash 是按字节算的，所以仓库用 `.gitattributes` 把 `index.html` 固定为
   `eol=lf`：在 `core.autocrlf=true` 的机器上，一旦 checkout 出 CRLF，同一个文件就会算出不同的
   hash，脚本同样被拦。
3. **`devCsp` 是开发模式专用的放宽版。** `app.security.devCsp` 只在 `npm run tauri dev` 时生效，
   生产构建走的是 `csp`。开发模式要连 Vite HMR 的 `ws://127.0.0.1:2607`、
   `@vitejs/plugin-react` 还会注入一段内联的 refresh 脚本，所以那一份把 `script-src` 放宽到
   `'unsafe-inline' 'unsafe-eval'`、`img-src` 多一个 `blob:`；**生产 `csp` 的 `script-src` 不含任何
   `unsafe-*`，整条也不含 `ws:`**（`style-src` 里那个 `'unsafe-inline'` 是内联样式的必要项，见上文，
   不属于放宽）—— 这几条由 `src/security.csp.test.ts` 守着（同一份测试还校验 dev 端口在
   `vite.config.ts` / `build.devUrl` / `devCsp` 三处一致，改端口漏一处就会红）。

若你发现任何「WebView 能加载到远程内容」的路径，按上面的渠道上报。

### 其他已知边界

- **更新包校验**：自动更新读 `latest.json`，比对 `sha256` 后把当前 exe 备份为 `.old.exe` 再替换。
  注意 `src-tauri/src/update.rs` 里已写明：清单的 `sha256` 只防「传了一半」和「拿错了文件」，
  **不构成防篡改**——它来自同一个 HTTPS 下载源。真正要防投毒需要给清单加签名，目前没有做。
- **本机凭据**：应用自己**不持久化**任何账号密码或令牌。HTTPS 凭据交给你本机已配置的
  `git credential.helper` 代管（应用只通过 `git credential approve` 的 stdin 递令牌，不写进日志）；
  SSH 只记私钥**路径**，调 `git` 时用 `GIT_SSH_COMMAND` 注入，路径存在本机偏好文件里，不进仓库、不进日志。
