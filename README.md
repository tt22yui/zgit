# ZGit

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)

**简体中文** | [English](README.en.md)

轻量 Git 桌面客户端：把「看历史 → 改代码 → 暂存 → 提交 → 推送/拉取」压进一屏，
所有数据来自真实仓库，所有写操作真实落到 `git.exe`，不需要打开终端。

> **它只做一件事：给 Git 加一层更好用的界面。** 不发明新语义、不替代 `git`、不接管你的仓库——
> 界面上每个按钮背后都是一条普通的 `git` 命令，能在这里做的，命令行里也做得到。

Tauri 2（Rust）+ React 19 + TypeScript。主支持 Windows，macOS 提供通用 dmg。

## 功能

左列是界面分区代号，含义见后面「[界面地图](#界面地图)」。

| 区域 | 能力 |
|---|---|
| D 区 · 历史列表 | 泳道图展示分叉与合并、分支/远程/标签标记贴在提交行、虚拟滚动（万级提交）、`/` 搜索、加载更多 |
| E 区 · 提交详情 | hash / 作者 / 时间 / 父提交，点父提交可跳转；变更文件清单 |
| D 区 · 变更 | 「未暂存 / 已暂存」两个常驻框，行级一键暂存或取消暂存，双击也行；`Ctrl/Cmd+A` 全选全部变更文件；只提交已暂存的文件（`Ctrl+Enter`） |
| E 区 · 提交框 | 全局唯一主按钮；暂存区为空 / 信息为空 / 身份未配置时禁用并给原因 |
| 比对窗口 | 独立窗口里的左右双栏 diff（旧左新右），支持多窗口、`Esc` 关闭 |
| C 区 · 分支 | 不切换分支即可把某个落后分支快进到上游；「获取更新」；拉取可选变基 |
| B 区 · 同步 | 领先/落后计数，拉取与推送按钮自带实时进度 |
| C 区 · 贮藏 | 收进贮藏、看来源分支与 diff、一键弹回 |
| 冲突态 · B~E 区 | 整屏接管，单栏内联三段内容，实时保存，继续 / 放弃（A 区标题栏与 F 区状态栏保留） |
| A 区 · 多仓库 | 标签页（会话持久化）、固定 / 分组 / 别名，最近打开列表 + 文件夹选择器 |
| A 区 · 设置 | 主题深色 / 浅色（石墨）/ 暖沙，`Ctrl+L` 循环切换，首帧无闪白 |
| B 区 · 本机打开 | 资源管理器 / 终端（优先 Windows Terminal）/ VS Code，真实拉起，不复制路径 |
| F 区 · 更新 | GitHub Releases 读清单 → 校验 sha256 → 原地替换 exe（不换目录，`data/` 跟着走） |

**不做**：`git add -p`、文件系统监听（刷新时机 = 窗口重获焦点 / 每次 git 操作成功后 / F5）、
推拉之外的历史改写（rebase -i、cherry-pick 等）。

## 原则：只为 Git 做扩展，纯本地、不收集、无账号

上面那张表是「现在有什么」，这一节是「什么不会变」。功能可以加，下面四条不改——
如果你打算提 PR，先把这一节当评审口径过一遍。

**① 只为 Git 做扩展。** 目标读者是「已经会用 git、只是不想开终端」的人，不是「想绕开 git 的人」。
所以不发明语义、不做 `git` 的替代实现、不接管你的仓库；也不深绑某一家托管平台，不做代码托管、
CI、issue、代码评审——那些是别人的事。判断一个功能该不该做，先问一句：
**它是不是让同一条 `git` 命令更好用？** 会的人用不用得上、命令行里对不对得上，比「功能多」重要。

**② 纯本地。** 没有服务端，没有云端存储，没有「登录后同步」。数据只有一处：exe 同级的
`data/`（`prefs.json`、`logs/`、WebView2 缓存）——拷走目录就是完整迁移，删掉目录就是彻底清空。
所有功能在断网下可用；除了 git 自己的命令，只有「检查更新」会出网（GET GitHub Releases 的
`latest.json`，不带任何标识），不点就不会有请求。

**③ 不收集任何数据。** 没有遥测、崩溃上报、使用统计、设备指纹、静默心跳。日志只落在本地
`data/logs/`（有大小上限、会轮转），不上传。

唯一敏感的东西是访问令牌，而 **ZGit 自己一条都不落盘**：写入交给系统已配置的凭据助手
（GCM / manager / store），`prefs.json` 里只留 `host / username / 时间 / 状态` 这类元数据；
「断开」也是让助手删。后续会把这份本地元数据做成加密存储——但无论怎么改，令牌不会为
「云端同步」服务。

**④ 不做账号同步。** 不做账号体系、不做设置云同步、不做多端漫游、不做团队协作面板。
换机器就是拷 `data/`，不想同步就各用各的。

### 会被婉拒的 PR

不是做得不好，是方向不对：

- 接第三方统计 / 埋点 / 崩溃平台（包括「只上报版本号」这种）；
- 需要登录、账号、云端配置的功能；把仓库内容、diff、提交历史上传到外部服务的功能
  （云端 AI 代码分析、代码托管、协作、审核）；
- 为某一家托管平台（GitHub / Gitee / …）单独做的强绑定界面——我们只跟 `git` 二进制说话；
- 需要常驻后台进程、系统服务、浏览器扩展才能工作的能力。

### 欢迎的 PR

- 更准的 porcelain 解析、更好的 diff / 冲突体验、更多纯本地的 git 能力；
- 性能（万级提交、超大 diff）、键盘操作、可访问性；
- 跨平台细节（Linux、macOS）、打包与更新链路的健壮性；
- 文档、测试，以及复现步骤清楚的 bug 修复。

一句话：凡是能让「一台不联网、不登录的机器」上改代码更顺的改动，都欢迎。

## 下载与安装

从 [Releases](https://github.com/tt22yui/zgit/releases/latest) 取最新一版：

| 平台 | 文件 | 怎么装 |
|---|---|---|
| Windows 10/11 x64 | `zgit-v<ver>-win64.zip` | 解压到任意目录，双击 `zgit.exe`。不要放进 `Program Files`——`data/` 跟着 exe 走，目录只读会存不住偏好 |
| macOS（Intel + Apple Silicon） | `zgit-v<ver>-mac-universal.dmg` | 拖进 `/Applications`。**当前未签名、未公证**，首次打开会被 Gatekeeper 拦，见下方「macOS 未签名怎么办」。装好后可在应用内自动更新 |

Windows 版内置更新：在「设置 → 关于」里点检查，按 `latest.json` 校验 sha256 后就地替换 exe（目录不变）。
macOS 版同样在「设置 → 关于」里更新：按 `latest-mac.json` 下载整个 `.app` 包并替换（应用需放在可写的「应用程序」目录；从 dmg 或下载隔离位置直接运行时无法替换，会提示先拖进「应用程序」）。
启动时**不会**自动查更新，状态栏的版本号只是展示，不打扰。

### macOS 未签名怎么办

本项目没有 Apple 开发者证书，产出的 dmg 是**未签名、未公证**的。拷进 `/Applications` 后它会带
`com.apple.quarantine` 标记：

- macOS 14 及更早：可以「右键 → 打开」临时放行一次；
- **macOS 15（Sequoia）起这个方法失效** —— 会看到「Apple 无法验证…」且没有「仍要打开」按钮。

需要用的话自己去掉标记（一次性，之后正常双击）：

```bash
xattr -dr com.apple.quarantine /Applications/zgit.app
```

**这等于绕过 Gatekeeper 的同一道防线**，只应在确认包来自本项目 Release 页时这么做。

## 界面地图

一屏固定六区，代号 **A~F**。「变更 / 历史」不是两个界面，只是 **D、E 两区换内容**，
其余四区完全一样 —— 所以描述位置时一律先说代号。

![变更视图：A 标题栏 / B 工具行 / C 侧栏 / D 列表面板 / E 详情面板 / F 状态栏](assets/ui-map-changes.svg)

上面是**变更视图**（日常最多用）：C 区选分支 → D-1 里点圆点把文件暂存 → D-3 写提交信息 → 提交。

![历史视图：D 区变成五列提交列表，E 区变成提交详情](assets/ui-map-history.svg)

上面是**历史视图**：D 区变成五列提交列表，E 区变成提交详情（hash / 分支 / 作者 / 时间 / 状态 / 父提交 + 变更文件）。

| 代号 | 名称 | 里面是什么 | 我们会怎么叫 |
|---|---|---|---|
| **A** | 标题栏 | logo、仓库标签条（一张标签一个仓库，中段空白可拖窗）、`+` 打开更多、账号键（署名与各站点凭据）、设置齿轮、最小化 / 最大化 / 关闭 | 「A 区标签条」「切到 zgit 那张标签」 |
| **B** | 工具行 | 左：分支控件（切换 / 新建）；中：`变更 / 历史` 切换 + 拉取 / 推送（各带一个 caret 菜单）；右：刷新、目录、终端、编辑器 | 「B 区拉取」「工具行最右那个终端」 |
| **C** | 侧栏 | 过滤框 + 四个可折叠分区：本地 / 远程 / 标签 / 贮藏 | 「C 区标签分区」「侧栏贮藏里那条」 |
| **D** | 列表面板 | 变更视图：D-1 未暂存框 + D-2 已暂存框；历史视图：D-1 提交列表（泳道 / 信息 / 时间 / 作者 / 哈希） | 「D 区」「D-1 第二行」 |
| **E** | 详情面板 | 变更视图：D-3 提交框 + 文件预览；历史视图：提交详情 + 变更文件清单 | 「E 区预览」「详情里的父提交」 |
| **F** | 状态栏 | 分支、`↑↓` 领先落后、已暂存 / 未暂存数、未推送与当前分支总提交数、编码与行尾、版本号（点它查更新）、仓库路径 | 「F 区版本号」 |

D 区里的子块单独编号：

| 代号 | 名称 | 在哪 | 说明 |
|---|---|---|---|
| **D-1** | 未暂存框 / 提交列表 | D 区上半 | 变更视图是「未暂存」；历史视图是提交列表 |
| **D-2** | 已暂存框 | D 区下半（变更视图） | 只有这里面的文件会被提交 |
| **D-3** | 提交框 | **E 区顶部**（变更视图） | v0.2.1 从 D 区搬到了 E 区，编号沿用旧名；`Shift+R` 标的也是 D-3 |

不在六区里的几块常驻界面：独立**比对窗口**（左右双栏 diff，`Esc` 关）、**设置弹窗**、
**账号弹窗**（A 区账号键打开，署名 + 各站点凭据；「添加凭据」进登录卡，与推送被拒时同一张）、
右键菜单、状态栏上方居中的 **Toast**、启动时的 **Splash** 覆盖层（盖住 A 区以下，标题栏三键仍可点）。

> **自己标一遍**：开发构建（`npm run tauri dev`）里按 `Shift+R`，界面会叠上上面这些框和编号，
> 截个图就能直接说「D-1 第三条」「F 区版本号」，不用描述半天。生产构建里这一层会被摇掉。

### 改界面时同步这里

- 动了布局、新增 / 删掉区域、改了区域名 → 改 `assets/ui-map-changes.svg` 和 `assets/ui-map-history.svg`，再同步上面这两张表；
- 只改控件文案 → 只改「里面是什么」一列；
- 新增可折叠分区或面板 → 顺手改 `src/components/RegionLayer.tsx` 里的 `MAIN_REGIONS` 与子块列表，让 `Shift+R` 也标得出来。

## 开发

### 环境

- Windows 10/11（WebView2 由系统提供）
- [Git for Windows](https://git-scm.com/download/win)，`git --version` 能在 PATH 里跑通
- Node.js 22.22.2+（`jsdom@30` 的 engines 下限，推荐 24 LTS）、Rust stable（`rustup`）

### 从源码跑

仓库是**标准 Tauri 结构**：前端直接在仓库根，Rust 在 `src-tauri/`。所有命令都在**仓库根目录**执行：

```bash
npm install
npm run tauri dev      # 开发：前端 HMR，改 Rust 会重编
```

| 命令 | 作用 |
|---|---|
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | vitest 全量单测 |
| `npm run build` | 前端产物（`tsc` + `vite build`），供 `tauri::generate_context!` 读取 |
| `npm run tauri build` / `npm run pack` | 编译 + 出包（Win: `win64.zip` + 裸 exe + `latest.json`；macOS: dmg） |
| `cd src-tauri && cargo test` | Rust 单测（后端解析与平台决策逻辑） |

提交前的最低门槛：`npx tsc --noEmit` 干净 + `npx vitest run` 全绿（打 tag 前另建议 `cd src-tauri && cargo test`）。
CI 只负责发包，不跑测试。

想参与贡献请看 [`CONTRIBUTING.md`](CONTRIBUTING.md)（环境、常用命令、提交约定、PR 门槛）；
发现安全问题请走 [`SECURITY.md`](SECURITY.md) 的私下渠道，**不要开公开 issue**。

## 目录结构

```
src/                     React 前端：组件、zustand store、纯逻辑模块（lib/）
src-tauri/               Rust 侧：git 子进程、porcelain 解析、偏好、自动更新
scripts/                 打包 / 发版脚本（pack.mjs、tauri.mjs、bump_version.py、capture_window.py）
assets/                  README 用的示意图（ui-map-changes.svg、ui-map-history.svg）
ai/                      AI 协作经验库：约定 / 教训 / 决策 / skills / 历史日志归档
.github/workflows/       release.yml（唯一 CI：推 v* tag 出包并挂 Release，不跑测试）
package.json / vite.config.ts / index.html / tsconfig*.json   前端工程（在仓库根）
AGENTS.md                所有 AI 编码助手与人的极简入口（正文在 ai/）
```

## 发布

发版 = 升版本号 + 提交 + 打 tag，**不打包、不上传、默认不推送**。完整规则见 `ai/01-conventions.md`「发布」一节。

```bash
python scripts/bump_version.py     # patch +1，同步 5 个文件
git add package.json package-lock.json src-tauri/{tauri.conf.json,Cargo.toml,Cargo.lock}
git commit -m "chore(release): vX.Y.Z"
git tag -a vX.Y.Z -m "vX.Y.Z · 一句话标题"
```

推 tag 会触发 GitHub Release（Windows zip + 裸 exe + `latest.json`、macOS dmg）；客户端读 `releases/latest/download/latest.json` 自查更新，**推 tag 即挂上 Release**。

## 文档

**协作约定**（改代码前看，`AGENTS.md` 是入口）

| 文档 | 内容 |
|---|---|
| [`ai/README.md`](ai/README.md) | 索引与版本管理规则 |
| [`ai/01-conventions.md`](ai/01-conventions.md) | 仓库约定：定位表、命令、提交、发布、改 UI 约定 |
| [`ai/02-lessons.md`](ai/02-lessons.md) | 踩过的坑（按主题，现象→原因→做法） |
| [`ai/03-decisions.md`](ai/03-decisions.md) | 关键架构决策（决策/理由/代价/出处） |

**参与与治理**

| 文档 | 内容 |
|---|---|
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | 环境、常用命令、提交约定、PR 门槛 |
| [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | 行为准则（Contributor Covenant 2.1 要点版）；上报只走 GitHub |
| [`SECURITY.md`](SECURITY.md) | 安全策略：漏洞私下上报渠道、CSP 白名单 |
| [`CHANGELOG.md`](CHANGELOG.md) | 版本级更新日志；每条对应的完整内容见 GitHub Releases |

## 许可

[AGPL-3.0-only](LICENSE) © 2026 tiantian

强 copyleft：修改后**分发**、或改造成**通过网络提供服务**（AGPL 第 13 条），都必须以同一许可开放完整源码。
只是自己本地用不受影响。

第三方依赖以 MIT / Apache-2.0 为主（React、Tauri、zustand、tokio、serde…），与本项目的 AGPL-3.0 兼容；
各依赖的版权与许可声明随其自身分发，完整清单见 `package-lock.json` 与 `src-tauri/Cargo.lock`。
应用图标基于 Tauri 模板图标的几何改造而来（模板随 MIT 提供），泳道节点部分为本项目原创。
