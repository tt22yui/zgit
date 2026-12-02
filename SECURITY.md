# 安全策略

## 支持范围

只维护**最新发布版**。旧版本不单独出补丁，请先升级到
[Releases](https://github.com/tt22yui/zgit_gh/releases/latest) 里的最新一版再复现问题。

| 版本 | 是否接收安全修复 |
|---|---|
| 最新 Release | ✅ |
| 更早的版本 | ❌（请先升级） |

## 上报漏洞

**请不要用公开 issue 报安全问题。**

1. **首选**：[GitHub Security Advisory 私密上报](https://github.com/tt22yui/zgit_gh/security/advisories/new)，
   只有维护者和你可见，后续修复与致谢都在那里走。
2. **备选**：如果无法使用上面的入口，先开一个**不含任何细节**的 issue，只写「有一个安全问题想私下沟通」，
   维护者会回复私下联系方式。**不要在公开 issue 里贴 PoC、路径、日志或凭据。**

上报时请尽量带上：受影响版本、操作系统、复现步骤、预期与实际结果。
维护者会先确认收到，评估影响后同步修复计划；修复版本发布后再公开细节。

## 安全基线的当前取舍

### `csp: null`（内容安全策略暂未启用）

`src-tauri/tauri.conf.json` 里 `app.security.csp` 目前是 `null`，这是**当前有意为之**，不是遗漏：

- 应用窗口只加载随包分发的本地资源（`frontendDist: ../dist`，单页 `index.html`），
  运行期不加载任何远程页面、远程脚本或远程字体；
- 所有网络访问都在 **Rust 侧**完成（`git` 子进程 + `ureq` 拉更新清单），不经过 WebView 的加载链路；
  外部链接一律交系统浏览器打开，不在 WebView 内导航；
- 因此在现有形态下，收紧 CSP 带来的收益低于误伤本地资源（内联样式、`data:` 图标、动态 SVG）
  导致界面挂掉的风险。

**后续计划**：等界面里动态生成的样式与图标全部收敛成静态或 `nonce` 形式后，
再给 `csp` 上一条白名单（`default-src 'self'`，`img-src 'self' data:`，禁用 `object-src`），
届时会在 Release Notes 里说明。在此之前，若你发现任何「WebView 能加载到远程内容」的路径，按上面的渠道上报。

### 其他已知边界

- **更新包校验**：自动更新读 `latest.json`，比对 `sha256` 后把当前 exe 备份为 `.old.exe` 再替换。
  注意 `src-tauri/src/update.rs` 里已写明：清单的 `sha256` 只防「传了一半」和「拿错了文件」，
  **不构成防篡改**——它来自同一个 HTTPS 下载源。真正要防投毒需要给清单加签名，目前没有做。
- **本机凭据**：应用自己**不持久化**任何账号密码或令牌。HTTPS 凭据交给你本机已配置的
  `git credential.helper` 代管（应用只通过 `git credential approve` 的 stdin 递令牌，不写进日志）；
  SSH 只记私钥**路径**，调 `git` 时用 `GIT_SSH_COMMAND` 注入，路径存在本机偏好文件里，不进仓库、不进日志。
