# CHANGELOG · ai/

本文件记录 `ai/` 知识库的版本变更。每次内容实质变更，同时改 `VERSION` 与本文件，并写明影响了哪些文件。

## 1.0.10 · 2026-11-18

**删除 `archive/memory/` 的 13 份开发日志（minor）。**

- 原因：那批原始日志含真实用户名、内网地址、第三方产品名等不适合公开的内容，公开前已做过多轮脱敏；
  其中的技术结论早已分别沉淀到 `02-lessons.md` / `03-decisions.md`，原文只剩「考古」价值。
- 追溯方式：`git log -- ai/archive/memory/` 仍可查看历史版本（本次只删工作区，未改写历史）。
- 影响文件：删除 `archive/memory/*`（13 份）、`README.md`（索引与注意项）、`02-lessons.md`（引用改指向 git 历史）、
  `VERSION`、`CHANGELOG.md`；另有 `docs/01-prd.md`、`docs/02-architecture.md` 的「决策背景」引用改指 `03-decisions.md`。

## 1.0.9 · 2026-11-16

**「mock 形状不一致 → 测试假绿」这条补上第二次踩坑的实证（patch）。**

- `02-lessons.md`「测试与 CI 假红」：该条原来只写了风险，这次 HEAD 判定又犯了一遍（v0.3.12 的位置标记
  上线后从未生效），补上两次的具体现场与修法：HEAD 判定只走 `isHeadCommit`，
  `gitMock` 的 `headHash` 必须取 `shortHash`。
- 影响文件：`02-lessons.md`、`VERSION`、`CHANGELOG.md`。

## 1.0.8 · 2026-11-16

**补「注释里的版本标注」一节（patch）。**

- `01-conventions.md` 新增：版本号一律三段（`v0.3.11`），不写 `v0.32` 这种少一个点的形式；
  并说明 `v0.5`~`v0.10` 是早期设计轮次、不是发行版，保留原样但不再新增。
- 顺带记录本次统一：567 处（`v0.3X`→`v0.3.X` 313 处、`v0.1X/v0.2X` 252 处、`v0.40`→`v0.3.12` 2 处）。
- 影响文件：`01-conventions.md`、`VERSION`、`CHANGELOG.md`。

## 1.0.7 · 2026-11-15

**补 v0.39 这批的 6 条教训（patch，不改约定条款）。**

- `02-lessons.md`「窗口与主题」：进度条按钮的文案不能压反白（填充是半透明蓝掺在浅底上，浅色/暖沙主题会消失），
  且文案要搬到整颗 `.tool-split` 的 `inset:0` 层才盖得住下拉箭头；按钮必须定宽，96px 是按「发布分支」定的。
- `02-lessons.md`「Rust 侧 git」：进程级配置只有一个播种点（改完路径要重启），`probe_git` 缓存未命中时要按 prefs
  重新 `reseed`；以及「一条覆写覆盖全部调用」的核对方法（54 处 `Command::new("git")` 里生产代码只剩一处）。
- `02-lessons.md`「前端」：改写 HEAD 之后不刷新 `repo.headHash`，整页会被判成「已推送」——amend/rebase/reset
  成功后必须先 `applyRepo` 再重拉 log，并 `invalidateDetails`。
- `02-lessons.md`「测试与 CI 假红」：假后端把被测行为自己实现掉会让断言在旧实现下也绿（要断调用参数，并做变异）；
  夹具用 `button` 冒充 `role="tab"` 同样是假绿。
- 影响文件：`02-lessons.md`、`VERSION`、`CHANGELOG.md`。

## 1.0.6 · 2026-11-13

**补「对比视图看不到整份文件」的教训 + 「全文件默认开」这条决策（patch）。**

- `02-lessons.md` 新增 1 条：`git diff` 默认只给改动块 ±3 行，文件中间没改的行**不在文本里**，
  所以「有时候能看到整个文件」是语义差异（新文件/未跟踪走 `--no-index` 会吐整份），不是渲染 bug；
  要看整份就 `-U999999`，且大文件必须自动退回 hunk 视图，截断分支还得把 `fullContext` 标回 false。
  顺带记下 numstat 预判分支 `byteSize` 为 0 的文案坑。
- `03-decisions.md` 新增一行：**对比视图默认全文件**（牺牲文本量换「看得全」，越上限自动降级）。
- `skills/tauri-v2/references/command-inventory.md` 新增 `set_diff_full`（16c）。
- 影响文件：`02-lessons.md`、`03-decisions.md`、`skills/tauri-v2/references/command-inventory.md`、`VERSION`、`CHANGELOG.md`。

## 1.0.5 · 2026-11-12

**发布技能从子目录挪到 `skills/release.md`，并写明「AI 技能 ≠ 用户文档」（patch）。**

- `git mv ai/skills/release/SKILL.md ai/skills/release.md`：零配置的全局触发按
  `ai/skills/<名字>.md` 找仓库技能，子目录形式它找不到，会退回通用兜底 —— 本次发版
  就是按兜底读的四条规则（与仓库规则恰好一致，但那是运气）。文件末尾补了「为什么是这个路径，
  别再挪回子目录」，免得下一次重构又按 `tauri-v2/SKILL.md` 的形式挪回去。
- 内容只加两节：**边界**（发布 = 定版，不构建 / 不打包 / 不投递 / 不推送；暂存区非空先停下问）
  与**文档分离**（AI 技能回答「敲什么、什么顺序」；产物 / 回滚 / 签名 / 发布出口在
  `docs/05-release.md`）。规则仍只在 `01-conventions.md`「发布」，本文件依旧不复制正文。
- 影响文件：`README.md`（索引行）、`VERSION`、`CHANGELOG.md`、`skills/release.md`。

## 1.0.4 · 2026-11-10

**补「禁用态与进行中文案」两类教训 + 一份已知不一致清单（patch）。**

- `02-lessons.md`「窗口与主题」新增 4 条：禁用态只降一档文字色看不出禁用（改用 `--text-disabled`）；
  危险色规则写在 `[disabled]` 之后导致禁用条目仍是橙色（危险色一律 `:not([disabled])` + 源码契约）；
  禁用时图标比文字亮（`color: inherit` + 特异性）；**按钮上的进行中文案其实来自 `store` 的 `busy.label`**，
  只改 Toolbar 的回落串等于没改。
- 新增「已知不一致」小节：`.tool-caret` 等 6 处禁用态仍是 `--text-3(+opacity)`；全站进行中文案仍两套风格；
  `.mi-sub` 与 `.mi-swatch` 的禁用态缺口。这些是**记录**而非待办，改动前先看是否已有同类契约。

## 1.0.3 · 2026-11-10

**补 3 条「测试假红」教训（patch），并说明 1.0.2 与代码提交的先后关系。**

- `02-lessons.md`「测试与 CI 假红」新增：①外部参照与实现不同口径（`--no-renames` 把一条重命名算成两条，
  459 vs 757）；②产品语义改了、用例没跟着改（`init_repo` 幂等 → `ALREADY_REPO`，长期假红，
  改断言而不是放宽断言）；③`TMP`/`TEMP` 被指到仓库内导致「空目录」用例集体假红（Windows/Git Bash 里
  `TMP` 本就是导出变量，`std::env::temp_dir()` 会把 `tempdir()` 建进 worktree）。
- 补注：**1.0.2 随目录重构提交 `de0ce60` 先入库，它记录的修复由紧随其后的 `12507c7`（`perf(app)`）落地** ——
  知识库条目早于对应代码提交属同一批交付的入库顺序，不是内容错误。

## 1.0.2 · 2026-11-10

**补登「首次打开慢 / 历史长期转圈」的排查结论与修复决策（patch，不改约定条款）。**

- `02-lessons.md`「前端虚拟列表与性能」补 4 条：首屏历史被最慢的 status 拖住、失败一次就永久转圈、
  早发起晚返回的 log 覆盖新筛选结果、巨大工作区标记只在内存里。每条都是「现象 → 原因 → 做法」。
- `03-decisions.md` 补 2 行决策：①历史与工作区状态解耦（log 单独落地 + `allSettled`）；
  ②`logSeq` 后发起者赢 + `Prefs.huge_repos` 落盘（含 `replace_prefs` 必须保留该后端独占字段）。
- 不影响 `01-conventions.md` 与 `skills/` 的任何操作口径。

## 1.0.1 · 2026-11-10

**QA 验收后的收口修正（patch，不改任何约定条款）。**

- `03-decisions.md`：修掉一处 U+FFFD 乱码（「样式手写 CSS 变量」那条的代价列，现为「无原子类可用」）。
- `02-lessons.md`：横滚条那条原先把**已废弃**做法写成了现行做法 —— `scrollbar-gutter: stable` + `fillDescWidth`
  已被 `useListWidth` → `--list-w` 取代（全仓已 0 命中），改为现行方案，并在「已废弃做法」清单补登。
- 配合 `docs/07-ui-review.md` 补上 `docs/mockups/` 已删除的说明、`src-tauri/src/lib.rs` 注释去掉 `app/` 前缀。
- 不影响 `01-conventions.md` 的任何约定条款，也不影响 `skills/` 里的操作手册。

## 1.0.0 · 2026-11-10

**首次建立 ai/ 知识库（目录重构的一部分）。**

- 新增 `ai/README.md`（索引 + 使用说明 + 版本管理规则）、`ai/VERSION`、`ai/CHANGELOG.md`。
- 新增 `ai/01-conventions.md`：以原根 `AGENTS.md` 为主体，路径全部改为新结构
  （去掉 `app/` 这一层后前端 `src/`、`src-tauri/` 直接在仓库根；`.agents/skills/…`→`ai/skills/…`），
  删除 `prototype/` 相关段落，发布步骤的四个版本文件改为 `package.json`、`src-tauri/tauri.conf.json`、
  `src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`。
- 新增 `ai/02-lessons.md`：从 13 份开发日志（约 3200 行）提炼，按 Tauri/IPC、窗口与主题、
  Rust 侧 git、前端性能、测试与 CI、打包与投递、平台差异、协作与流程 8 个主题整理，
  每条「现象 → 原因 → 做法」，结尾附「已废弃做法」清单。
- 新增 `ai/03-decisions.md`：17 条关键架构决策的「决策 / 理由 / 代价 / 出处」表。
- 迁入技能：`ai/skills/tauri-v2/{SKILL.md,references/command-inventory.md}`（原 `.agents/skills/tauri-v2/`）、
  `ai/skills/release/SKILL.md`（原 `.agents/skills/release/`）、`ai/skills/zgit-dev/SKILL.md`
  （原 `.workbuddy-ai/skills/zgit-dev/`），正文里 `app/` 路径改新结构。
- 归档日志：`ai/archive/memory/2026-10-28.md` ~ `2026-11-10.md` 共 13 份原文。

**影响的文件**：整个 `ai/` 目录（新建）；配合根目录 `AGENTS.md` 精简为入口、删除
`CLAUDE.md` / `GEMINI.md` / `.github/copilot-instructions.md` / `.agents/` / `.workbuddy-ai/` / `.workbuddy/`。
