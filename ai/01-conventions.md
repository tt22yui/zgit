# 01 · 仓库约定（ZGit）

本文件是**所有 AI 编码助手**（Claude Code / Codex / Cursor / Gemini CLI / Copilot / Windsurf /
Amp / Jules…）和人共用的仓库约定。不管你从哪个工具进来，动手前把这一页读完。

> 只写「不读就会做错」的东西。架构细节看 `docs/`（编号即顺序），Tauri 前后端的坑看
> `ai/skills/tauri-v2/SKILL.md`，踩过的坑看 `ai/02-lessons.md`。

## 30 秒定位

| 我要做什么 | 去哪 |
|---|---|
| 改 UI / 前端逻辑 | `src/`（React 19 + TS，样式集中在 `src/styles.css`） |
| 改 git 能力 / IPC | `src-tauri/src/`（`git/` 读写本体、`infra/` 能力层、`system/` 机器环境、`model/` DTO、`commands/` IPC），命令清单见 `ai/skills/tauri-v2/references/command-inventory.md` |
| 加 / 改一条 IPC 命令 | 命令体在 `src-tauri/src/commands/`，注册进 `src-tauri/src/init/app.rs` 的 `generate_handler![]`，前端封装在 `src/lib/ipc.ts` |
| 看产品/架构决策 | `docs/01-prd.md`、`docs/02-architecture.md`、`docs/03`/`04` 是 v0.3 增量 |
| 发版规则 | 本文件「发布」一节 |
| 打包 | `scripts/pack.mjs`（`npm run tauri build` 出包；客户端自动更新走 GitHub Releases） |
| 为什么会这么设计 | `ai/03-decisions.md` |

仓库是**标准 Tauri 结构**：前端在仓库根（`src/`、`package.json`、`vite.config.ts`、`index.html`），
Rust 在 `src-tauri/`，脚本在 `scripts/`，AI 经验库在 `ai/`。

**后端目录（v0.4 重构后，硬约束）**：`src-tauri/src/` 根下**只允许 `main.rs`**；lib 根是
`src-tauri/src/init/mod.rs`（由 `Cargo.toml` 的 `[lib] path` 指定，`[lib] name` 仍是 `zgit_lib`）。
`init/` 是装配套（`mod.rs` 门面 + `app.rs` Builder），与五个包**平级**：
`infra/`（能力层）、`system/`（机器与用户环境）、`model/`（前后端共享 DTO + 全局状态）、
`git/`（git 读写本体，含 `parse/`）、`commands/`（104 条 IPC 命令）。
**新增后端模块禁止往 `src-tauri/src/` 根放 `.rs`**，必须落到 `src-tauri/src/<包>/`，
再在该包的 `mod.rs` 里加 `pub mod <名字>;`；只有需要 `crate::<名字>` 短路径时才在
`init/mod.rs` 补一条 `pub use <包>::<名字>;`（新代码优先写全路径，详见 `init/mod.rs` 文件头）。
`init/mod.rs` 里那 5 条 `#[path = "../<包>/mod.rs"]` 不是可选风格：crate 根在 `src/init/`，
而各包在 `src/` 下，必须靠它指过去；新增包照抄同样的形式，**别把包塞进 `init/`**。

## 常用命令（都在仓库根目录跑）

```bash
npm run tauri dev        # 开发（改前端 HMR，改 Rust 会重编）
npx tsc --noEmit         # 类型检查
npx vitest run           # 全量单测
npm run build            # 前端产物（tsc + vite build）
npm run tauri build      # 编译 + 出包（Win: zip/exe/latest.json；macOS: dmg）
npm run pack             # 同上（等价别名，CI 用这个名字）
```

提交前的最低门槛：`npx tsc --noEmit` 干净 + `npx vitest run` 全绿。

## 提交约定

- Conventional Commits，**scope 用模块名**，正文中文：
  `feat(app): …`、`fix(app): …`、`style(app): …`、`chore(repo): …`、`docs: …`
- **只提交本次改动涉及的文件**。禁止 `git add -A` / `git add .` —— 仓库里有未跟踪的
  设计/审计产物等，一律会被卷进去。
- 不 `--amend` 已推送的提交，不 `--no-verify` 跳过 hook。
- 提交前先 `git status` 看清暂存区里有什么，别把别人的改动带进去。
- 多行提交信息一律写临时文件再 `git commit -F <文件>`；**别用 `@'...'@`（PowerShell here-string 在 bash 里会被当正文）**，
  也别在 `-m` 里写反引号（会被 bash 命令替换吃掉）。
- **提交信息里不写版本号**：不写 `（v1.2.4）`、`(v1.2.5)` 这类尾注，也不在正文里
  「本版」来「本版」去。落到哪一版由发版那一刻决定，写提交时无从判断；旧账就是
  v1.2.3 之后两条提交自标了 v1.2.4 / v1.2.5，结果没有一个真打上 tag，定版时对不上。
  **版本号只出现在 `chore(release): vX.Y.Z` 这一条和 tag 上。**

## 发布

用户说「**发布 / 发版 / 出个版本 / release / 升版本号 / 打个版本 tag / 定版**」时，走这一节。
发布 = 定版（版本号 + 提交 + tag），**不是**打包、不是上传、默认也不是推送。

### 四条硬规则（不得自行放宽）

1. **版本号默认 patch +1**（`0.2.3 → 0.2.4`）。用户明确说了 minor / major / 具体版本才改口径；
   只说「发布」就是 patch。
2. **一定打 tag**：annotated，名字 `vX.Y.Z`，message 用「`vX.Y.Z` · 一句话标题」。
   tag 必须指向本次版本提交。
3. **默认只提交，不推送**。用户没说「推送 / push / 推到远端 / 发到 GitHub」就到此为止，
   把推送命令写进报告让用户自己按。说了才推，且**分支和 tag 都要推**。
4. **暂存区有未提交的东西就停下来提醒**，列明细让用户选（一起发 / 先单独提交 / 先撤掉 /
   取消发布）。绝不因为「反正要发版」就把工作区其它改动扫进版本提交。

### 步骤

**0 · 预检**

```bash
git status --porcelain                 # 分类：XY 中 X=暂存、_X=工作区、??=未跟踪
git diff --cached --name-only          # 暂存区明细（硬规则 4 的判据）
git tag --list "v*" --sort=-v:refname | head -5
```

- 暂存区非空 → 停下，按硬规则 4 提问。
- 工作区有改动 / 未跟踪文件 → 不阻断，但报告里点明（别让用户以为它们进了 tag）。
- 不在 main → 提一句，不阻断。
- 多处版本号不一致 → 让用户定基准，别猜。

**1 · 升版本号**

版本号要同步到五个文件：`package.json`、`package-lock.json`（顶层 `version` 与
`packages[""].version` 两处）、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`（`[package]`），
以及 `src-tauri/Cargo.lock` 里 `zgit` 那一条（漏了它，`cargo build --locked` 会失败、下次构建还会把工作区弄脏；
漏了 lock，每次 `npm install` 都会把工作区弄脏）。用脚本改，别手抄：

```bash
python scripts/bump_version.py              # patch（默认）
python scripts/bump_version.py --part minor
python scripts/bump_version.py --to 0.2.5
python scripts/bump_version.py --dry-run    # 只报告
```

脚本只做字段级替换，不重排不格式化，`[dependencies]` 里的 `version` 不会被误改。
跑完 `git diff --stat` 确认**只有这五个版本文件（外加 CHANGELOG.md）变了**，且 `Cargo.lock` / `package-lock.json`
的 diff 只有本包那几行。

**1.5 · 落 CHANGELOG 版本段**

平时新条目写在 `CHANGELOG.md` 的「## 未发布」下；发版时把它改成版本标题 + 日期：

```markdown
## vX.Y.Z — 一句话标题

2026-12-02

- …（原有条目原样保留）
```

**必须在 tag 之前提交**：Release 正文由 `scripts/release-notes.mjs` 从 CHANGELOG 抽本版本段生成
（`release.yml` 里是 `body_path`，不再用 `generate_release_notes`）。tag 指向的 CHANGELOG 没这一段，
Release 正文就只剩「本版未记条目」+ compare 链接。推送前自检：

```bash
node scripts/release-notes.mjs --tag vX.Y.Z --stdout
```

**2 · 只提交版本文件与 CHANGELOG**

```bash
git add package.json package-lock.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock CHANGELOG.md
git commit -m "chore(release): vX.Y.Z"
```

**3 · 打 tag**

一句话标题从这次要发的内容里提炼（`git log --oneline vX.Y.(Z-1)..HEAD`）：

```bash
git tag -a vX.Y.Z -m "vX.Y.Z · 一句话标题"
git tag --points-at HEAD                # 自检：tag 确实在 HEAD 上
```

同名 tag 已存在 → 停，让用户决定换版本号还是先撤旧 tag。**不覆盖、不加 -f。**

**4 · 报告**

```text
版本号：0.2.2 → 0.2.3（5 个版本文件 + CHANGELOG.md）
提交：b92f123 chore(release): v0.2.3
tag：v0.2.3（annotated，指向 b92f123）
未推送。要推就：
  git push origin main
  git push origin v0.2.3
```

### 发布不做什么

- **不构建、不打包、不上传**：`npm run pack` 与「推 tag → CI 挂 Release」是流水线下一段，与定版分开。
  CI（`release.yml`）只在推 `v*` tag 时构建 + 打包 + 挂 Release，**不跑任何测试** —— tsc / vitest / `cargo test`
  都是打 tag 前的本地门槛，自己过。
- **不推送**（见硬规则 3）。
- **不批量 add**。
- **不重写已推送的 tag**。

回滚顺序、产物三件套、产物出口（GitHub Releases），见 `docs/05-release.md`。

## 改 UI 时的额外约定

- 颜色/字号/圆角/动效一律走 `src/styles.css` 顶部的令牌（`--text-2`、`--dur-fast`、`--fs-*`…），
  不写字面量。**三套主题**（`[data-theme="dark"]` / `light`（石墨）/ `warm`（暖沙））都要看，
  对比度按 WCAG AA（小字 4.5:1，非文本 3:1）。
- 字号已经有阶梯（`--fs-2xs/xs/sm/md/lg/xl`），不要新增 0.5px 档位。
- 侧栏某行的图标、间距改动，会牵动 `docs/archive/04-历史列表与视觉评审.md` 里记的那几条断点回归，
  改完至少跑一遍 `npx vitest run`（有几何与快照类用例兜底）。
- 调任何底色，都要复算标签六色（`--tag-g*`）与 `--chg-guide` 的对比度，它们最容易跌破线。
- **界面地图要同步**：A~F 与 D-1/D-2/D-3 是**交流用语**（`Shift+R` 标的也是这套），
  布局、区域名、新增面板一变，就跟着改 `README.md`「界面地图」的两张表 +
  `docs/ui-map-changes.svg`、`docs/ui-map-history.svg`。改代号前先想清楚，别制造第二套说法。

## 注释里的版本标注

- **版本号一律写三段**：`v0.3.11`，不写 `v0.311` / `v0.32` 这种少一个点的形式
  （2026-11-16 一次性修掉了 567 处，`v0.32`→`v0.3.2`、`v0.15`→`v0.1.5`）。
  原因不是洁癖：`v0.32` 与 `v0.3.2` 肉眼几乎一样，`git log --grep` 和全文搜索会漏，
  排查「这条注释是哪个版本加的」时对不上 tag。
- **`v0.5`~`v0.10` 是早期设计轮次，不是发行版**（那几版从没发布过）。这 231 处保留原样，
  指的是「第 N 轮设计迭代」；**新注释不要再造新的轮次编号**，要标就标真实版本号。
- 注释里引用「计划第 N 条」时写 `计划第 9 条`，别写成 `v0.x`——两套编号不要互相借。
