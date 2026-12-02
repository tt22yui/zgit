//! 前后端共享 DTO（架构文档 §A4）。
//!
//! 全部 `#[serde(rename_all = "camelCase")]`，与 `src/lib/types.ts` **逐字段一致**。
//! 改动任何字段都必须同步 TS 侧，否则前端会读到 `undefined`。
//!
//! 按域分 9 个区（见各区块的 `/* ==== ①…⑨ ==== */` 标题）：新增或删除类型时放进对应区块，
//! **不要随手追加到文件末尾**——这里是 IPC 契约的唯一真相源，一屏能对齐同类 DTO 才有用。

use serde::{Deserialize, Serialize};

/* ============================ ① 仓库与引用 ============================ */
/// git 探测结果（R-1）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitProbe {
    pub found: bool,
    /// `git version 2.55.0.windows.3` 原文；未找到时为空串
    pub version: String,
    /// git.exe 绝对路径（正斜杠）；无法定位时为空串
    pub exe_path: String,
}

/// 仓库概览（首屏一条命令拿全）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSnapshot {
    pub path: String,
    pub name: String,
    pub git_version: String,
    /// 分支短名；detached 时为 "HEAD"
    pub current_branch: String,
    pub detached: bool,
    /// 短 hash；空仓库时为空串
    pub head_hash: String,
    pub ahead: Option<u32>,
    pub behind: Option<u32>,
    pub has_remote: bool,
    pub remotes: Vec<String>,
    /// remote 名 → URL（R-11「复制仓库地址」用）。
    ///
    /// `#[serde(default)]`：老 prefs / 老前端读到没有该字段的旧结构时退化为空表，
    /// 不会反序列化失败。
    #[serde(default)]
    pub remote_urls: std::collections::BTreeMap<String, String>,
    /// ISO 8601；无 FETCH_HEAD 时 None
    pub last_fetch_at: Option<String>,
    /// user.name 与 user.email 均已配置（R-6）
    pub user_configured: bool,
    pub worktree_clean: bool,
    pub change_count: u32,
    /// 版本库类型（docs/14 §3.2）。缺省 = `git`，所以老后端 / 老夹具缺该键仍能反序列化。
    ///
    /// **前端判据一律写 `repo.vcs === 'svn'`**，不写 `repo.wc !== null`：
    /// 前者是「模式」，后者是「数据可用性」，两者不等价。
    #[serde(default)]
    pub vcs: Vcs,
    /// 工作副本信息（仅 `vcs == Svn` 时有值；Git 模式恒 `None`）。
    #[serde(default)]
    pub wc: Option<WcInfo>,
}

/// 版本库类型（`RepoSnapshot.vcs`）。
///
/// 序列化为小写：`"git"` / `"svn"`，与 `src/lib/types.ts::VcsKind` 逐字一致。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Vcs {
    /// Git 仓库（默认值：缺字段即今天的行为）
    #[default]
    Git,
    /// SVN 工作副本
    Svn,
}

/// 分支（本地 / 远程共用）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    pub name: String,
    pub is_remote: bool,
    pub commit_hash: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub is_current: bool,
}

/// 删除本地分支前的判据（`branch::delete_preview`）。
///
/// 为什么不在 `Branch` 上加一个字段：那是「侧栏列表」的模型，每次刷新都要算；
/// 而未合并数只在打开删除弹窗时用一次，按需查一次进程比让列表常背一次计算划算
/// （`for-each-ref` 一次进程也拿不到「相对 HEAD 的提交数」）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchDeletePreview {
    /// 分支里有、当前 HEAD 里没有的提交数
    pub unmerged: u32,
    /// `git branch -d` 会不会放行（等价于 `unmerged == 0`）
    pub merged: bool,
}

/// 标签。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub name: String,
    pub commit_hash: String,
    /// 创建时间（`%(creatordate:iso-strict)`，轻量标签取提交时间、注解标签取 tagger 时间）。
    ///
    /// 侧栏的「按时间排序」要用它：只靠后端排序时前端拿不到时间，用户换不了顺序也看不出
    /// 「为什么是这个顺序」。永远有值（git 对任何 ref 都给 creatordate），只有在老格式 /
    /// 特殊 ref 上才会是空串 —— 前端按「未知」处理，排到时间序列的最后。
    #[serde(default)]
    pub creator_date: String,
}

/// 侧栏三组：本地分支 / 远程分支 / 标签。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchSet {
    pub local: Vec<Branch>,
    pub remote: Vec<Branch>,
    pub tags: Vec<Tag>,
}

/* ============================ ② 提交与历史 ============================ */
/// 提交（不含文件清单）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub hash: String,
    pub short_hash: String,
    /// 首行提交信息（%s）
    pub msg: String,
    pub author: String,
    pub author_email: String,
    /// ISO 8601 带时区（%aI 原样）
    pub ts: String,
    pub parents: Vec<String>,
    pub is_merge: bool,
    /// 是否**还没推到上游**（由 `log.rs` 按「被查看的 ref + 其 upstream」算出）。
    ///
    /// `#[serde(default)]`：旧版本没有这个字段，反序列化时按 `false` 处理而不是报错。
    /// 无上游 / detached HEAD / 任何 git 调用失败时一律 `false`（没有「未推送」概念）。
    #[serde(default)]
    pub unpushed: bool,
    /// 是否**已经不在任何 ref 上**（被 `reset` 从分支上摘下来、只剩 reflog 的那一截）。
    ///
    /// 由 `log.rs` 用一次 `rev-list <rev> --not --all` 算出：结果集 =
    /// 「被查看的 rev 可达，但任何本地分支 / 远端分支 / 标签 / HEAD 都不可达」。
    ///
    /// **与 `unpushed` 是两件独立的事，谁也不覆盖谁**：
    /// - `unpushed` 按 `rev-list <分支> --not <上游>` 算，而这些提交已经不在分支上，
    ///   那条命令算不到它们 → 一律 `false`（看起来「已推送、还在分支上」）；
    /// - 实际上远端没有、分支上没有，本地只剩 reflog（默认 30~90 天后被 gc 清掉）。
    ///
    /// 前端据此画「已不在分支上」这一档（虚线节点 + 行内徽标），**优先级高于 `unpushed`**。
    /// `#[serde(default)]`：旧前端 / 回放数据没有这个字段时按 `false` 处理。
    #[serde(default)]
    pub orphaned: bool,
    /// 是否**不在 HEAD 的祖先链上**（v0.3.17，计划第 20 条「上方提交退后」）。
    ///
    /// 由 `log.rs` 用一次 `rev-list <本页 hash…> --not HEAD` 算出，与 `orphaned` 同一类
    /// 「集合 ⇒ 逐条打标」的形状：结果集 = 本页这几条里**不是 HEAD 祖先**的那些
    /// （含它们的祖先，但我们只查本页提交是否在集合里）。
    ///
    /// 为什么不能只用 `orphaned`：被 reset 摘下来的那几条如果**还挂在别的分支 / 标签上**
    /// 就完全不是 orphaned，可它们同样「不在这条路上了」——原型里那几行要退后、节点保持
    /// 实心。三者互相独立：`unpushed` 说的是「等着推」，`orphaned` 说的是「哪条历史都不认」，
    /// 这个说的是「不在当前这条链上」。
    ///
    /// `#[serde(default)]`：旧前端 / 回放数据没有这个字段时按 `false` 处理。
    #[serde(default)]
    pub off_chain: bool,
}

/// 提交详情。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub commit: Commit,
    pub files: Vec<FileChange>,
    /// 提交信息正文（`%b`，首行之外的其余内容，多行原样）。
    ///
    /// 只有详情带正文：列表的 `msg` 是 `%s` 首行，一次几百条带上正文纯属浪费。
    /// `#[serde(default)]`：老前端不认这个字段也不该炸。
    #[serde(default)]
    pub body: String,
}

/// 单文件变更。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    /// 相对仓库根，`/` 分隔，UTF-8 原样
    pub path: String,
    /// 仅重命名/复制时有值
    pub orig_path: Option<String>,
    /// M | A | D | R | U
    pub status: String,
    /// 新增行数；`None` = 二进制 / 超限 / 取不到（前端渲染 `+?`，绝不显示 `+0`）
    pub add: Option<u32>,
    /// 删除行数；同 `add`
    pub del: Option<u32>,
    pub binary: bool,
    pub staged: bool,
}

impl FileChange {
    /// 便捷构造：只有路径与状态（行数未知时为 None）。
    pub fn new(path: impl Into<String>, status: impl Into<String>, staged: bool) -> Self {
        Self {
            path: path.into(),
            orig_path: None,
            status: status.into(),
            add: None,
            del: None,
            binary: false,
            staged,
        }
    }
}

/// 贮藏条目。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stash {
    pub index: u32,
    pub msg: String,
    /// 来源分支；解析失败为空串
    pub branch: String,
    /// 基础提交短 hash
    pub base: String,
    pub ts: String,
    pub file_count: u32,
}

/// 贮藏详情。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StashDetail {
    pub stash: Stash,
    pub files: Vec<FileChange>,
}

/// 历史分页返回。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogPage {
    pub commits: Vec<Commit>,
    /// skip + commits.len()
    pub total_loaded: u32,
    pub has_more: bool,
}

/* ============================ ③ 工作区状态 ============================ */
/// `git status --porcelain=v2 --branch` 里的 `branch.*` 头（v0.9 T05a，架构 09 §3.2 L7①）。
///
/// 为什么要把它暴露给前端 / 让 `repo::snapshot` 复用：这些值本来就在**同一条** status
/// 命令的输出里，而旧实现为了拿分支名 / 短 hash / ahead-behind 又单独跑了
/// `symbolic-ref` + `rev-parse --short HEAD` + `rev-list --left-right` **三个进程**。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusBranchInfo {
    /// `branch.oid`（完整 hash）；unborn 仓库（`(initial)`）时为 `None`
    pub oid: Option<String>,
    /// `branch.head`；detached HEAD 时 git 给的是 `(detached)`
    pub head: Option<String>,
    /// `branch.upstream`（形如 `origin/main`）；没有上游时为 `None`
    pub upstream: Option<String>,
    /// `branch.ab +<ahead> -<behind>` 的 ahead 部分
    pub ahead: u32,
    /// `branch.ab` 的 behind 部分
    pub behind: u32,
}

/// 工作区状态快照。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusSnapshot {
    pub changes: Vec<FileChange>,
    pub staged_count: u32,
    pub unstaged_count: u32,
    /// 是否因未跟踪文件过多而启用 `--untracked-files=no`（R-10）
    /// `branch.*` 头（v0.9）。`None` = status 输出里没有任何头信息（极老 git / 解析失败），
    /// 此时 `repo::snapshot` 回落到旧的三条探测命令。
    ///
    /// `#[serde(default)]`：这个字段是 v0.9 新增的，老前端读到的 JSON 少一个键也必须能解析。
    #[serde(default)]
    pub branch: Option<StatusBranchInfo>,
    /// `true` = 本次是 **fast 模式**，`add`/`del`/`binary` 没算（`changes` 里对应字段为 `NULL`）。
    ///
    /// 前端据此决定要不要补一次 full status（架构 09 §3.2 L3）：行数只是展示细节，
    /// 不该把它挤在「切标签首帧」这条最贵的路径上。
    #[serde(default)]
    pub counts_pending: bool,
}

/* ============================ ④ 差异视图 ============================ */
/// diff 来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DiffSource {
    Commit,
    Stash,
    WorktreeUnstaged,
    WorktreeStaged,
}

impl Default for DiffSource {
    fn default() -> Self {
        DiffSource::Commit
    }
}

impl DiffSource {
    /// 中文上下文（标题栏右侧兜底文案）。
    pub fn label(&self) -> &'static str {
        match self {
            DiffSource::Commit => "提交",
            DiffSource::Stash => "贮藏",
            DiffSource::WorktreeUnstaged => "工作区 · 未暂存",
            DiffSource::WorktreeStaged => "工作区 · 已暂存",
        }
    }
}

/// diff 窗口数据。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffPayload {
    /// 窗口 label（固定 `"diff"`；保留字段是为了兼容既有 IPC 契约）
    pub label: String,
    /// 窗口内的标签 id（`tab-1`、`tab-2`…，由 `DiffRegistry` 自增分配）
    #[serde(default)]
    pub tab_id: String,
    pub path: String,
    pub status: String,
    pub source: DiffSource,
    pub context_label: String,
    /// 太大 / 二进制时为 None（Rust 侧截断，避免大文本经 IPC）
    pub diff_text: Option<String>,
    pub binary: bool,
    pub byte_size: u64,
    pub line_count: u32,
    pub truncated: bool,
    pub old_label: String,
    pub new_label: String,
    /// 这份 diff 是否按「忽略空白」（`git diff -w`）算出来的（v0.3.2）。
    ///
    /// 由 Rust 侧权威给出：前端切开关时调 `set_diff_ws` 重算，**不能**在前端藏行 ——
    /// 藏行只能藏掉看得见的，hunk 头里的行号与计数会跟着错。
    #[serde(default)]
    pub ignore_ws: bool,
    /// 这份 diff 是不是按「整份文件」算出来的（v0.3.10，`git diff -U999999`）。
    ///
    /// 权威值同样来自 Rust：全文件的 diff 文本会随文件长度线性变大，越过
    /// [`crate::diff::MAX_LINES`] 时 Rust 侧**自动退回 hunk 视图**（见 `diff::over_limit`）
    /// 并把这里置 `false` —— 前端按钮据此显示为「关」，
    /// 不会出现「开关亮着、看到的却是改动块」的假象。
    #[serde(default)]
    pub full_context: bool,
    /// 这份 diff 是用哪一种版本库的取数方式算出来的（v0.4.12）。
    ///
    /// 对比窗口里「忽略空白 / 整份文件」两颗开关的说明行要写对应的命令
    /// （`git diff -w` vs `svn diff -x -w`）—— 在工作副本上写 `git` 是假信息。
    /// `#[serde(default)]`：老 payload 缺这个键时按 git 处理（唯一的历史来源）。
    #[serde(default)]
    pub vcs: Vcs,
}

/// `open_diff_window` 入参。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffWindowRequest {
    pub repo_path: String,
    pub path: String,
    /// M | A | D | R | U
    pub status: String,
    pub source: DiffSource,
    /// commit hash 或 `stash@3`
    pub object: Option<String>,
    /// 标题栏右侧：「<hash> · <msg>」/「stash@{n} · <msg>」/「工作区 · 已暂存」
    pub context_label: String,
    /// 是否忽略空白（v0.3.2，对应 `git diff -w`）。
    ///
    /// `#[serde(default)]`：老前端不带这个字段 → `false`，行为与以前完全一致。
    #[serde(default)]
    pub ignore_ws: bool,
    /// 是否铺开整份文件（v0.3.10，对应 `git diff -U999999`）。
    ///
    /// **默认 `true`**：git 默认只给改动块 ±3 行上下文，「看差异」的用户预期却是整份文件；
    /// `#[serde(default = "default_true")]` 让老前端不带这个字段时也走全文件视图。
    #[serde(default = "default_true")]
    pub full_context: bool,
}

/// `serde` 的布尔默认值 `true`（字段缺省 = 开启）。
pub fn default_true() -> bool {
    true
}

/// `open_diff_window` 返回。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffWindowResult {
    /// false 时前端用 payload 渲染应用内浮层（不是错误）
    pub window_opened: bool,
    /// 唯一的对比窗口 label（固定 `"diff"`）
    pub label: String,
    /// 本次打开对应的标签 id（`tab-N`）；去重命中时是**已有**标签的 id
    pub tab_id: String,
    pub payload: DiffPayload,
}

/* ============================ ⑤ 写操作回包 ============================ */
/// 提交结果。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub hash: String,
    pub subject: String,
    pub files_committed: u32,
}

/// 同步结果（fetch / pull / push / updateBranch）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncOutcome {
    pub kind: String,
    pub updated_count: u32,
    pub commit_count: u32,
    pub message: String,
    /// 是否顺带建立了 upstream（R-5 首次推送）
    pub upstream_created: bool,
    /// 这次拉取发现「远端历史被改写」的分支（如 `origin/main`）。
    ///
    /// 判据：拉取前后 `refs/remotes/<upstream>` 变了，且旧值**不是**新值的祖先 ——
    /// 那就是有人 force push 把远端历史抹了。正常前进时旧值一定是新值的祖先，
    /// 所以这个判据不会误报。
    ///
    /// 为什么必须放在结果里而不是事后单独查：这个对比只有在拉取那一瞬间才准，
    /// 晚一步旧值就被覆盖了。
    #[serde(default)]
    pub rewritten_refs: Vec<String>,
}

/// 单个分支的更新结果。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchUpdate {
    pub name: String,
    /// updated | upToDate | skipped | failed
    pub kind: String,
    pub commit_count: u32,
    pub detail: Option<String>,
}

/// 「更新所有分支」汇总。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAllReport {
    pub branches: Vec<BranchUpdate>,
    pub updated_count: u32,
    pub commit_count: u32,
    pub skipped: u32,
}

/// 贮藏结果。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StashPushResult {
    pub files: Vec<FileChange>,
    pub stash_index: u32,
}

/// 弹出贮藏结果。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StashPopResult {
    pub files: Vec<FileChange>,
    /// 弹出后剩余的贮藏数量
    pub remaining: u32,
}

/* ============================ ⑥ 会话与偏好 ============================ */
/// 最近打开的仓库。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentRepo {
    pub path: String,
    pub name: String,
    /// 路径当前是否可读（P0-1 失效置灰）
    pub exists: bool,
    /// 脏净状态点；None = 未知
    pub dirty: Option<bool>,
    /// ISO 8601
    pub opened_at: String,
}

/// 一条标签的持久化信息（与前端 `lib/types.ts::SessionTab` 一致）。
///
/// 不存 `perRepo` 快照（视图 / 过滤 / 选中 / 暂存 / 提交草稿仍只存内存）。
///
/// **v0.9 扩了 `alias` / `group` / `pin` 三个可选字段**（PRD ALS/GRP/PIN，架构 09 §1.3）。
/// 三条约束（架构 09 §1.2，都是「降级安全」D-5 的实现）：
/// 1. 全部 `Option` + `skip_serializing_if`：**一条元数据都没有时，落盘 JSON 与老版本逐字节相同**，
///    老版本读到的是一份它完全认识的旧文件（比「靠忽略未知字段」更强）；
/// 2. 全部走宽容反序列化（见 [`de_lenient_string`] / [`de_lenient_pin`]）：手改坏的
///    `"alias": 42` / `"pin": -3` 只让**这一个字段**回落 `None`，不能连累整份会话被丢弃（D-10）；
/// 3. 身份仍然只有 `path`（D-7）：别名 / 分组 / 固定都不参与判等。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTab {
    /// 仓库根目录（正斜杠，与 `RepoSnapshot.path` 同形）。
    ///
    /// `#[serde(default)]`：手改坏的 JSON 里少一个 `path` 键**不能连累整份 `prefs.json`**
    /// —— 那会让 `theme` / `recentRepos` / `logPageSize` 一起回默认值。缺键这里落空串，
    /// 归一化阶段按「空路径」丢掉这一条（见 `prefs::normalize_session`）。
    #[serde(default)]
    pub path: String,
    /// 显示名；缺失 / 空串时归一化阶段用路径末段兜底（与前端 `baseName` 同口径）。
    ///
    /// 走宽容解析：`"name": 42` 这类类型错误只让**这一条的名字**回落路径末段，
    /// 而不是整条标签被丢掉（前端 `sanitizeSession` 就是这么做的，双端必须一致）。
    #[serde(default, deserialize_with = "de_lenient_string_or_empty")]
    pub name: String,
    /// 别名（trim 后 1~[`MAX_ALIAS_CHARS`] 字符）；`None` = 无别名，标签显示 `name`
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "de_lenient_string"
    )]
    pub alias: Option<String>,
    /// 所属分组名；`None` = 未分组。非空时**必须**能在 [`TabsSession::groups`] 里找到
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "de_lenient_string"
    )]
    pub group: Option<String>,
    /// 固定序号（1,2,3… 会话内单调递增，**不是时间戳**）；`None` = 未固定。
    ///
    /// 同时表达「是否固定」与「固定先后」（PRD T-03：固定区按固定先后排）。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "de_lenient_pin"
    )]
    pub pin: Option<u32>,
}

/// 标签页会话（与前端 `lib/session.ts::TabsSession` 逐字段一致）。
///
/// 为什么落到 `prefs.json` 而不是 `localStorage`：`localStorage` 按 origin 隔离，
/// 换 dev 端口 / 换 WebView2 用户数据目录就全部丢失（v0.5 踩过：1420 → 2607 后标签全没了）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabsSession {
    /// 结构版本；只认 [`TABS_VERSION`]，其它值当「没有会话」（见 `prefs::normalize_session`）
    pub v: u32,
    /// 按打开顺序排列（旧的在前）。
    ///
    /// **逐条宽松解析**（[`de_lenient_tabs`]）：`tabs` 里混进一个坏条目（缺字段 / 不是对象）
    /// 时只丢那一条，不能让整份 `prefs.json` 解析失败 —— 用户手打的主题与最近列表
    /// 不该为一条坏标签陪葬。类型仍是 `Vec<SessionTab>`，调用方无感。
    ///
    /// `#[serde(default)]`：`tabs` 键缺失等价于空会话（与前端 `!Array.isArray` → 空会话同口径）。
    #[serde(default, deserialize_with = "de_lenient_tabs")]
    pub tabs: Vec<SessionTab>,
    /// 关闭时激活的标签；可能不在 `tabs` 里 —— 读的时候归一化。
    ///
    /// 宽容解析：`"active": 42` 只让「没有激活标签」，不能让整份会话被丢弃
    /// （前端 `sanitizeSession` 对非字符串 active 也是置 null）。
    #[serde(default, deserialize_with = "de_lenient_string")]
    pub active: Option<String>,
    /// 分组名列表：**数组顺序 = 创建顺序**（PRD 4.3：分组按创建先后排，不按名称）。
    ///
    /// 为什么必须单独存：空分组要保留（GRP-02② / GRP-04），而空分组按定义
    /// 没有任何标签能承载它 —— 只靠 `SessionTab::group` 存不下来。
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "de_lenient_string_list"
    )]
    pub groups: Vec<String>,
}

/* ---------------- `SessionTab` / `TabsSession` 的宽容反序列化 ---------------- */

/// 宽容读一个「本该是字符串」的字段：非字符串（数字 / 对象 / 数组 / 布尔）一律当 `None`。
///
/// 为什么不用 `Option<String>` 的默认实现：那样 `"alias": 42` 会让**整份
/// `TabsSession` 反序列化失败** → 12 个标签全丢。PRD D-10 要的是「安静回落为无别名」。
fn de_lenient_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match raw {
        Some(serde_json::Value::String(text)) => Some(text),
        _ => None,
    })
}

/// 宽容读 `pin`：只接受**有限、整数值、≥1** 的 number；`0` / 负数 / 小数 / 字符串 / `null`
/// 一律 `None`。超大值 clamp 到 `u32::MAX`（前端 `renumberPins` 同口径）。
///
/// 为什么用 `as_f64` 而不是 `as_u64`：JSON 里 `1.0` / `1e2` / `1e21` 在 `serde_json` 里
/// 都不是 `u64`（要么是浮点、要么超出范围），`as_u64()` 会把它们全判成 `None`，
/// 而前端 `JSON.parse` 得到的是整数 `1` / `100` / `1e21` —— 双端就会对同一份数据
/// 给出不同结果。`as_f64` + `fract() == 0` 才能和「整数值的 number」对齐。
///
/// 「重复值」不在这里处理 —— 归一化阶段按 `(pin, 原序)` 重编号（架构 09 §1.5 规则 8）。
fn de_lenient_pin<'de, D>(deserializer: D) -> Result<Option<u32>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match raw {
        Some(serde_json::Value::Number(number)) => number
            .as_f64()
            .filter(|value| value.is_finite() && *value >= 1.0 && value.fract() == 0.0)
            .map(|value| value.min(u32::MAX as f64) as u32),
        _ => None,
    })
}

/// 宽容读「整份标签会话」字段（`Prefs::tabs_session`）。
///
/// 实现上先落成 `serde_json::Value`，再 `from_value::<Option<TabsSession>>`：
/// 会话内部的结构问题（`"v": "1"` / 漏 `v` / `tabs` 不是数组…）在这里就被吃掉，
/// 只让**会话**变 `None`。不这么做的话 `TabsSession.v` 的严格 `u32` 会让
/// **整份 `prefs.json`** 反序列化失败 → `load_from` 回默认值，theme / recentRepos /
/// logPageSize 一并丢失（D-10 要的是「安静回落」，不是「整份作废」）。
///
/// `v` 仍然严格：只认数字 `1`，不认识的版本当「没有会话」（与前端 `v !== 1` 同口径）。
fn de_lenient_session<'de, D>(deserializer: D) -> Result<Option<TabsSession>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(raw.and_then(|value| serde_json::from_value::<TabsSession>(value).ok()))
}

/// 宽容读「本该是字符串、缺失时按空串」的字段（`SessionTab::name`）。
///
/// 只靠 `#[serde(default)]` 兜不住类型错误：`default` 只管「键缺失」，
/// `"name": 42` 会让**整条 tab** 反序列化失败 → 该标签被丢掉；
/// 而前端 `sanitizeSession` 会留下这条 tab、把 name 回落路径末段。
/// 双端差分里这就是「一侧少一条标签」的来源。
fn de_lenient_string_or_empty<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match raw {
        Some(serde_json::Value::String(text)) => text,
        _ => String::new(),
    })
}

/// 宽容读 `tabs`：逐条 `from_value::<SessionTab>`，坏条目（不是对象 / 字段类型不对）跳过。
///
/// 为什么不直接 `Vec<SessionTab>`：那样 `tabs` 里只要有一条坏数据，**整份 `prefs.json`**
/// 都会解析失败 → `load_from` 回默认值，用户的主题、最近仓库、日志分页一起丢（D-10 的
/// 本意是「安静回落」，不是「整份作废」）。
/// 不是数组 → 空列表（等价于「没有会话」，与前端 `!Array.isArray(tabs)` 同口径）。
fn de_lenient_tabs<'de, D>(deserializer: D) -> Result<Vec<SessionTab>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = serde_json::Value::deserialize(deserializer)?;
    let serde_json::Value::Array(items) = raw else {
        return Ok(Vec::new());
    };
    Ok(items
        .into_iter()
        .filter_map(|item| serde_json::from_value::<SessionTab>(item).ok())
        .collect())
}

/// 宽容读 `groups`：不是数组 → 空列表；数组里的非字符串项逐个丢掉。
///
/// 注意「不是数组 → 空列表」之后**仍会**对每个标签跑一遍「孤儿分组补登记」规则
/// （架构 09 §1.4 的「宁可多一个分组名，也不让归属凭空消失」），两侧同口径。
fn de_lenient_string_list<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match raw {
        Some(serde_json::Value::Array(items)) => items
            .into_iter()
            .filter_map(|item| match item {
                serde_json::Value::String(text) => Some(text),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    })
}

/* ============================ ⑦ 偏好与设置 ============================ */
/// 用户偏好（`<数据目录>/prefs.json`，见 `paths.rs`：可写时 `exe/data/`，否则 `%APPDATA%/zgit`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prefs {
    /// dark | light
    pub theme: String,
    pub recent_repos: Vec<RecentRepo>,
    /// 历史分页大小，默认 2000（R-10）
    pub log_page_size: u32,
    /// 指定的 SSH 私钥路径（`None` / 空 = 不注入，按系统 `~/.ssh` 默认查找）。
    ///
    /// 老版本 `prefs.json` 没有这个键 → `default` 兜底，不能让解析失败退回默认主题。
    #[serde(default)]
    pub ssh_key: Option<String>,
    /// 指定的 Git 可执行文件（`None` / 空 = 用 PATH 里的 `git`）。
    ///
    /// 为什么需要：Git 装在非默认路径（或 PATH 里没有）时，`git --version` 探测永远失败，
    /// 用户连「未找到 Git」这一页都出不去。给一个显式路径比让他改系统 PATH 现实得多。
    ///
    /// `#[serde(default)]` 必须有：老 `prefs.json` 没有这个键，少一行就会整份解析失败、
    /// 退回默认主题（连带最近仓库一起丢）。
    #[serde(default)]
    pub git_path: Option<String>,
    /// 标签页会话（v0.7 从 `localStorage` 迁到 `prefs.json`）。
    ///
    /// `#[serde(default)]`：老 `prefs.json` 没有这个键，必须能正常解析（否则会退默认主题）。
    ///
    /// **整个字段再包一层宽容解析**（[`de_lenient_session`]）：手改坏的 `"tabsSession": "x"`
    /// 或 `{"v": "1"}` 只让**会话**变 `None`，不能让整份 `prefs.json` 解析失败 ——
    /// 会话丢了顶多重新开标签，主题与最近仓库丢了是实打实的用户数据损失。
    #[serde(default, deserialize_with = "de_lenient_session")]
    pub tabs_session: Option<TabsSession>,
    /// 日志级别：`off` / `error` / `info` / `debug`。
    ///
    /// 为什么放在 Rust 侧而不是前端 `localStorage`：日志在**启动第一行**就要按级别决定
    /// 要不要写，那时候 WebView 还没起来、前端的 prefs 还没加载。
    ///
    /// 默认值按构建类型分叉（见 [`default_log_level`]）：开发版 `debug`，
    /// **正式版 `off`** —— 用户没主动开就不落盘。
    #[serde(default = "default_log_level")]
    pub log_level: String,
    /// 账号管理里的凭据**元数据**（v0.3.18）。令牌本身不在这里 —— 它在系统凭据助手里。
    ///
    /// 为什么落盘而不是放 localStorage：清一次 WebView 数据不该让「已连接的站点」列表消失；
    /// 元数据只有 host / 用户名 / 时间 / 状态，没有秘密。
    /// `#[serde(default)]`：老 prefs.json 没有这个键，必须能解析。
    #[serde(default)]
    pub credentials: Vec<CredentialMeta>,
    /// 上次退出时主窗口是否**最大化**（v0.4.11）。
    ///
    /// 只存这一位，**位置与尺寸一律不存**：最大化是「要么全屏要么原样」的可逆状态，
    /// 而位置/尺寸一旦落盘，换显示器 / 拔掉副屏 / 改缩放之后窗口就会跑到屏幕外 ——
    /// 那正是「窗口跑偏」的来源。用户想恢复默认，关掉窗口再开就是原尺寸居中。
    ///
    /// 后端独占字段（前端 `Prefs` 里没有它）：`replace_prefs` 整份覆盖时必须保留。
    #[serde(default)]
    pub window_maximized: bool,
}

/// 一条凭据的**元数据**（不含令牌）。令牌由系统凭据助手保存，ZGit 不落盘。
///
/// v1 是「每站一把」：`host` 是唯一键，重新登录会覆盖同站点的记录（用户名一起更新）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialMeta {
    /// 归一化后的主机名（`github.com`）
    #[serde(default)]
    pub host: String,
    /// 登录名；GCM 不总是回显，可能是空串
    #[serde(default)]
    pub username: String,
    /// 首次保存时间（RFC3339）
    #[serde(default)]
    pub added_at: String,
    /// 最近一次在线校验时间；`null` = 从未校验
    #[serde(default)]
    pub checked_at: Option<String>,
    /// `ok` / `expired` / `unknown` / `none`（`none` = 本机助手已经找不到这把）
    #[serde(default = "default_credential_status")]
    pub status: String,
}

fn default_credential_status() -> String {
    "unknown".to_string()
}

/// `log_level` 的默认值：开发版开、正式版关。
///
/// `cfg!(debug_assertions)` 而不是 `#[cfg]`：这样两种构建下字段类型一致，
/// 只是常量不同，不需要维护两份结构体。
pub fn default_log_level() -> String {
    if cfg!(debug_assertions) {
        "debug".to_string()
    } else {
        "off".to_string()
    }
}

/// `get_remote_tags` 的返回值：远端有哪些 tag（用来给「仅本地存在」的 tag 打「本地」标）。
///
/// `ok = false` 表示**没能确认**（没有 remote / 离线 / 超时 / 命令失败）——
/// 此时前端一律不显示徽标，宁可不显示也不要误标。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTagsResult {
    /// 远端已有的 tag 名（不含 `^{}` peeled 条目）
    pub names: Vec<String>,
    /// 是否成功查询到（false = 未知，不是「一个都没有」）
    pub ok: bool,
}

/// `get_data_dir` 的返回值：程序数据实际落在哪。
///
/// 便携模式（`portable = true`）表示数据就在 exe 同级 `data/` 下，拷走目录即带走全部数据；
/// 否则 `fallbackReason` 说明为什么没用上便携目录（例如装在 `C://Program Files` 里不可写，
/// 或者 macOS 上按设计固定在 `~/Library/Application Support/zgit`）。
///
/// 注意两处平台差异：`portable` 在 macOS 上恒为 false；`webviewPath` 在 macOS 上是**空串**
/// （WKWebView 的数据目录由系统托管，我们既没设置也不该伪造一条路径）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataDirInfo {
    /// 数据根目录（正斜杠；prefs.json 就在这里）
    pub path: String,
    /// 浏览器的用户数据目录（Windows：`<path>/webview`，其中含前端 `localStorage`；
    /// macOS：空串 —— 由 WKWebView 自己管，见 `paths::describe`）
    pub webview_path: String,
    /// 日志目录（`<path>/logs`，`zgit.log` 所在处）
    pub log_path: String,
    /// 是否用上了 exe 同级目录（macOS 恒为 false）
    pub portable: bool,
    /// 非便携时的原因（给 tooltip 用）
    pub fallback_reason: Option<String>,
}

/// 默认分页大小（R-10）。
pub const DEFAULT_LOG_PAGE_SIZE: u32 = 2000;
/// 最近打开列表上限。
pub const MAX_RECENT_REPOS: usize = 12;
/// 标签会话结构版本（与前端 `TABS_VERSION` 同口径）。
pub const TABS_VERSION: u32 = 1;
/// 最多恢复多少个标签（与前端 `MAX_SESSION_TABS` 同口径）。
///
/// 两边必须一致：前端保存时按它截断，后端读盘时再截一次（防手改 / 旧版本遗留）。
pub const MAX_SESSION_TABS: usize = 12;
/// 别名长度上限（**字符**数，不是字节数；PRD ALS-02③）。
pub const MAX_ALIAS_CHARS: usize = 20;
/// 分组名长度上限（字符数；PRD GRP-01①）。
pub const MAX_GROUP_CHARS: usize = 16;
/// 会话里能登记多少个分组（超出后不再登记新的孤儿分组）。
pub const MAX_GROUPS: usize = 24;

impl Default for Prefs {
    fn default() -> Self {
        Self {
            // v0.3.9（计划第 11 条）：默认跟随系统深浅；'auto' 由前端的 `resolvedTheme` 解析
            theme: "auto".to_string(),
            recent_repos: Vec::new(),
            log_page_size: DEFAULT_LOG_PAGE_SIZE,
            ssh_key: None,
            git_path: None,
            tabs_session: None,
            log_level: default_log_level(),
            credentials: Vec::new(),
            // 首次启动：不最大化（也没有「上次」可言）
            window_maximized: false,
        }
    }
}

/// `open_in_shell` 的目标程序。
///
/// v0.3.17（三段式）：新增 `Reveal` / `OpenFile` 两个**文件类** kind —— 前三者要求目标
/// 是**目录**（`shell::open` 第一行的 `is_dir()` 判据），后两者要求目标是**文件**。
/// 前端 `src/lib/types.ts` 的 `ShellKind` 与这里**必须逐字同步**（serde camelCase
/// → `"reveal"` / `"openFile"`），否则运行时收到未知 kind 会直接反序列化失败。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShellKind {
    Dir,
    Term,
    Editor,
    /// v0.3.17：打开所在目录并**选中**这个文件（Win `explorer /select,`、mac `open -R`）
    Reveal,
    /// v0.3.17：用系统默认程序打开这个文件（Win `start`、mac `open`、Linux `xdg-open`）
    OpenFile,
}

/* ==================== ⑧ 文件预览（变更区右栏，v0.3.1 起） ==================== */

/// 不能预览的原因（`FilePreview::Blocked.reason`）。
///
/// 序列化成 camelCase 字符串（`binary` / `tooLarge` / …），与 TS 侧
/// `PreviewBlockReason` 一一对应 —— 前端只按它选图标与文案。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PreviewBlock {
    /// 二进制（前 8KB 含 NUL，或不是合法 UTF-8）
    Binary,
    /// 超过大小上限（文本 64MB / 图片 4MB）
    TooLarge,
    /// 没有读权限
    NoPermission,
    /// 文件已经不存在了（工作区被删 / 索引里没有这条）
    Deleted,
    /// 其它读不出来的情况（越界路径 / 不是普通文件 / git 报错）
    Unknown,
}

impl Default for PreviewBlock {
    /// `PreviewBlocked` 派生 `Default` 需要它；语义上「不知道为什么」就是 `Unknown`。
    fn default() -> Self {
        PreviewBlock::Unknown
    }
}

/// 文本预览。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewText {
    /// 文件内容（超过 1MB 时为前 1MB，按 UTF-8 边界截断）
    pub text: String,
    /// 文件**真实**字节数（不是 `text` 的长度）
    pub byte_size: u64,
    pub line_count: u32,
    /// 是否只读了一部分（前端给「只显示前 N 行 / 只读了前 1MB」的提示条）
    pub truncated: bool,
    /// **暂存版**预览专用：工作区里这份文件在 add 之后又被改过（`git status` 的 `MM`）。
    ///
    /// 为什么要这个标记：`porcelain_v2::map_xy` 把 `MM` 归成一条 `staged = true` 的记录，
    /// 前端的预览目标因此永远指向 index —— 用户刚写进磁盘的内容在面板上**够不着**，
    /// 而且没有任何提示。后端顺手跑一次 `git diff --quiet -- <path>`（退出码 1 = 有差异）
    /// 把这个事实带上来，前端据此给出「工作区还有更新的改动 / 看工作区版本」的出口。
    ///
    /// `staged = false`（读工作区那份）时恒为 `false`：那时候看到的**就是**工作区。
    pub worktree_differs: bool,
}

/// 图片预览（位图走 base64，直接塞进 `data:` URL）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewImage {
    /// `image/png` 等
    pub mime: String,
    /// 标准 base64（无换行、带 `=` 填充）
    pub data_base64: String,
    pub byte_size: u64,
    /// **暂存版**预览专用：工作区里这张图在 add 之后又被改过。
    ///
    /// 与 [`PreviewText::worktree_differs`] 同一个语义、同一个判据（`git diff --quiet`）。
    /// 为什么图片也要带：`MM` 的位图同样只有一条 `staged = true` 的记录，没有这个标记
    /// 的话前端连「还有一份新的」都不知道，用户看的就是旧图且毫无出口。
    pub worktree_differs: bool,
}

/// 「不能预览」的结果。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewBlocked {
    pub reason: PreviewBlock,
    /// 给用户看的整句（后端已经拼好，前端直接展示）
    pub message: String,
    pub byte_size: u64,
}

/// 单文件预览结果（内部 tag：`kind` → `text` / `image` / `blocked`）。
///
/// 为什么不用三个 `Option` 字段：三态互斥，tagged union 才能让前端
/// `switch (preview.kind)` 之后直接拿到对应字段，且「既要又要」的非法组合不可表示。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FilePreview {
    Text(PreviewText),
    Image(PreviewImage),
    Blocked(PreviewBlocked),
}

/* ==================== ⑨ 重置 / 强制更新 / 合并（v0.3.1 起） ==================== */

/// `git reset` 的模式（历史右键「重置到此版本」弹窗里选）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResetMode {
    /// 移动 HEAD 与索引，工作区不动（差异变成「未暂存」）
    Mixed,
    /// 连工作区一起丢弃
    Hard,
}

impl Default for ResetMode {
    fn default() -> Self {
        ResetMode::Mixed
    }
}

/// 「强制更新」前的计划（只读语义：`fetch` 之后算清楚要丢什么）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceUpdatePlan {
    /// 当前分支短名
    pub branch: String,
    /// 上游（`origin/main`）
    pub upstream: String,
    /// 上游所属的 remote 名
    pub remote: String,
    /// 本地 HEAD 完整 hash
    pub local_head: String,
    /// 上游 HEAD 完整 hash
    pub upstream_head: String,
    /// 会被丢掉的本地提交数（`@{u}..HEAD`）
    pub discard_commits: u32,
    /// 会快进/追赶的提交数（`HEAD..@{u}`）
    pub behind_commits: u32,
    /// 已跟踪文件的未暂存改动数
    pub dirty_files: u32,
    /// 暂存区里的文件数
    pub staged_files: u32,
    /// 未跟踪文件数（**强制更新不会删除它们**，但要让用户知道有多少）
    pub untracked_files: u32,
}

/* ==================== 推送上下文 / 强推计划（v0.3.18） ==================== */

/// 推送按钮要显示什么，全由这份上下文决定（`push_context`，**只读、不打网络**）。
///
/// 为什么要多一条只读命令：工具栏按钮的文案（「推送」/「发布分支」/「关联远端」）、
/// 右上角的 `↑N`、以及「普通推送会不会被拒绝」这三件事，过去是从 `Branch.upstream`
/// （来自分支列表）和 `ahead` 猜的 —— 而分支列表只在 `refreshRepo` 时刷新，
/// 且**分不清**「从没关联过」和「关联过但远端被删了」这两种局面。它们下一步动作
/// 完全不同（一个去建关联，一个去重建分支），猜错就是死胡同。
///
/// 全部字段都从本地 ref 与 config 读，**一次网络都不打**：它挂在每个可能改变同步
/// 状态的动作之后，打网络会让按钮变成「点一下转两秒」。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushContext {
    /// 当前分支短名；detached 时为空串
    pub branch: String,
    /// 选中的 remote 名（优先 `origin`）；无 remote 时为空串
    pub remote: String,
    /// 仓库是否配了 remote
    pub has_remote: bool,
    /// HEAD 是否游离（detached）
    pub detached: bool,
    /// 推送状态机：`noRemote` / `detached` / `newBranch` / `upstreamDeleted` / `needsLink` /
    /// `synced` / `ahead` / `behind` / `diverged`（判定表见 `git/push_ctx.rs` 文件头）
    pub state: String,
    /// 本地分支 HEAD 完整 hash
    pub local_head: String,
    /// 远端跟踪引用（`refs/remotes/<remote>/<branch>`）的完整 hash；没有该引用时为空串
    pub remote_head: String,
    /// `branch.<x>.remote` / `branch.<x>.merge` 是否配置过（**不等价于 `@{u}` 能解析**）
    pub upstream_configured: bool,
    /// 上游短名（`origin/main`）；解析不到时为空串
    pub upstream: String,
    /// 上游对应的**远端分支短名**（`origin/dev` → `dev`）；本地与远端异名时它才是落点。
    ///
    /// 前端「恢复到旧值」那条路径没有 `ForcePushPlan`，只能从这里拿目标分支，
    /// 让它自己按第一个 `/` 猜会在「remote 名里带斜杠」时猜错。
    pub target_branch: String,
    /// 本地领先远端几个提交
    pub ahead: u32,
    /// 本地落后远端几个提交
    pub behind: u32,
    /// 上一次**从远端拉回**这条分支的时间（ISO8601）；取不到 `None`
    pub last_fetch_at: Option<String>,
    /// 远端跟踪引用的最近一次变动来源（是否被强推覆盖过）
    pub rewrite: Option<RemoteRewrite>,
}

/// 远端跟踪引用「上一次是怎么变的」——用来告诉用户「远端被别人强推过」。
///
/// 数据来源是 `git reflog show refs/remotes/<r>/<b>`：这条 reflog 只在两种情况下
/// 长出新记录，`%gs` 分别是 `update by push`（我们推上去的）和 `update by fetch`
/// （从远端拉回来的）。**它不改变 `state`**，只影响提示 —— 强推过的分支可能刚好
/// 「领先 0 / 落后 0」，看起来一切正常，但历史已经不是原来那条了。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRewrite {
    /// `push` / `fetch` / `unknown`
    pub source: String,
    /// 最近一次变动的时间（ISO8601）；取不到 `None`
    pub at: Option<String>,
    /// **上一次**记录里的 hash（即被覆盖前的远端值）；取不到时为空串
    pub from: String,
    /// 当前远端跟踪引用的 hash
    pub to: String,
}

/// 「强制推送」弹窗要展示的计划（`prepare_force_push`：**fetch 之后**才算得准）。
///
/// 与 [`ForceUpdatePlan`] 是镜像关系：那个算「远端会覆盖掉我什么」，这个算
/// 「我会覆盖掉远端什么」。两个数字必须分开报 —— 用户要能一眼看出自己这一下
/// 会让别人丢掉几个提交。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForcePushPlan {
    /// 当前分支短名
    pub branch: String,
    /// remote 名
    pub remote: String,
    /// 上游短名（`origin/main`）
    pub upstream: String,
    /// **远端的目标分支短名**（`main` / `dev`）。上游与本地分支异名时它才是真正的落点。
    ///
    /// 为什么不能直接用本地分支名：`git push --force-with-lease=refs/heads/<x>:… origin <src>:refs/heads/<x>`
    /// 里的 `<x>` 是**远端**那条 ref 的名字。本地 `main` 关联到 `origin/dev` 时，
    /// 拿本地分支名去填会把 `origin/main` 覆盖掉 —— 而用户想覆盖的是 `dev`。
    pub target_branch: String,
    /// lease 用的 refname（`refs/heads/<target_branch>`）——`--force-with-lease` 的键
    pub lease_ref: String,
    /// 本地 HEAD 完整 hash
    pub local_head: String,
    /// 远端当前完整 hash（`refs/remotes/<r>/<b>`）
    pub remote_head: String,
    /// 本地会推上去的提交数（`<remote>..HEAD`）
    pub ahead_commits: u32,
    /// **会被覆盖掉的远端提交数**（`HEAD..<remote>`）
    pub lost_commits: u32,
    /// 远端是本地祖先 → 普通推送就能成功，压根不需要强推
    pub fast_forward: bool,
}

/* ==================== 合并分支（分支级合并，v0.1.0） ==================== */

/// 合并前的双方差额（`merge_preview`，只读；弹窗里那句「将并入 N 条 / 会产生合并提交」）。
///
/// 两个数都相对**当前分支**而言，方向容易搞反，所以字段名按 git 的 `HEAD..<目标>` /
/// `<目标>..HEAD` 严格对齐，不做「谁的提交」这种含混说法。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePreview {
    /// 目标分支有、当前分支没有的提交数（`git rev-list --count HEAD..<目标>`）。
    ///
    /// 口径 = **这次合并真正会带进来的提交数**：快进时它就是 HEAD 前进的步数，
    /// 真合并时它是合并提交的「另一侧」有多少条。用户点「合并」前最想知道的正是这个数。
    pub ahead: u32,
    /// 当前分支有、目标分支没有的提交数（`git rev-list --count <目标>..HEAD`）。
    ///
    /// 为什么单独给：**它 > 0 就不可能快进** —— 双方都有对方没有的提交，git 只能生成
    /// 一条合并提交（`behind == 0` 才会 `Fast-forward`）。前端据此提前告诉用户
    /// 「这次会留下一个合并提交」，而不是等合并完才让人发现历史多了一个节点。
    ///
    /// 注意方向：`behind` 大**不是**「当前分支落后」，而是「当前分支比目标多走了几步」。
    /// 名字沿用 `Branch::behind` 的既有口径（`Branch.behind` 是「上游比本地多的条数」），
    /// 这里换成「目标比本地少的条数」纯属对称取名 —— 判据以注释为准，别按名字猜。
    pub behind: u32,
}

/// 合并分支的结果（`merge_branch`）。
///
/// 三种结局在 UI 上是三句不同的话，所以必须由后端判定后回传，不能只回一个 bool：
/// 用户要区分「白白快进了 3 条」和「生成了一条合并提交」。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeResult {
    /// `fastForward` | `merged` | `upToDate`（与 `SyncOutcome.kind` 同一套驼峰字符串风格）。
    ///
    /// 判定依据是 **git 自己的 stdout**，不是「HEAD 有没有变」：
    /// 一条「空合并」（目标已是 HEAD 的祖先）不会移动 HEAD，但它不是 `upToDate`。
    pub kind: String,
    /// 合并后的短 hash（7 位，`git rev-parse --short HEAD`）。
    ///
    /// 为什么给短 hash：前端 toast 里要写「已合并，当前 <hash>」，长 hash 放不下；
    /// 7 位与列表里 `Commit.shortHash` 的口径一致，用户能直接对照历史。
    pub head: String,
    /// 这次合并产生了多少条提交：快进 = 并入的条数，真合并 = 1（那条合并提交），
    /// 已最新 = 0。
    ///
    /// 为什么真合并固定 1：合并提交**是**这次操作新增的唯一一条提交；目标分支带来的
    /// 那些提交在上一次被合并时就已存在于当前分支的历史里（只是从另一侧可达），
    /// 把它们算进「本次新增」会让数字虚高，与 `ahead` 重复。
    pub commits: u32,
}

impl MergeResult {
    /// 三种结局的固定字符串（前后端共用常量，避免各处手打拼错）。
    pub const KIND_FAST_FORWARD: &'static str = "fastForward";
    pub const KIND_MERGED: &'static str = "merged";
    pub const KIND_UP_TO_DATE: &'static str = "upToDate";
}

/* ==================== 冲突视图「来源」行（模仿同类客户端的单侧提交信息） ==================== */

/// 冲突某一侧的提交信息（只用于合并态的「来源」一行）。
///
/// 冲突视图要把两侧来源显示成 `名字（本地） 作者 时间 → 短 hash`，而 [`crate::conflict::OpState`]
/// 里原先只有 `onto` / `from` 两个**分支名** —— 名字能看出「哪条分支」，但看不出
/// 「具体是哪一条提交」，同名分支被反复改写时用户无法对照历史。
///
/// 只给合并态用（详见 `conflict::OpState::{ours_tip, theirs_tip}` 的注释）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeSide {
    /// 短 hash（7 位）
    pub hash: String,
    /// 作者名（`%an`）
    pub author: String,
    /// 作者时间（`%aI`，ISO 8601 带时区；前端自己决定怎么显示）
    pub date: String,
}

/// 撤销最近一次提交的结果。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoCommitResult {
    /// 被撤销提交的完整 hash
    pub hash: String,
    pub short_hash: String,
    /// 被撤销提交的首行信息
    pub subject: String,
    /// 撤销后 HEAD 指向（= 原 HEAD 的父提交）
    pub new_head: String,
    /// 退回暂存区的文件数（`git diff --cached --name-only` 的行数）
    pub restored_files: u32,
}

/* ==================== ⑩ SVN（docs/13 §11.3，docs/14 §2） ==================== */
///
/// 逐字段对齐 `src/lib/types.ts` 的 ⑩ 区。字段名与注释里标注了「证据」——
/// 每一条都是从本机 svn 1.14.5 的真实输出里核过的（docs/13 §11.1），
/// 未取得样本的字段标了 `待验证`（docs/13 §11.7），**不许按猜的写**。
///
/// 为什么合成一个区而不是新建 `model/svn.rs`：本文件是「IPC 契约的唯一真相源」，
/// 拆开就没有「一屏对齐同类 DTO」了（docs/13 §10 末段）。

/// `probe_svn` 的返回：本机 svn 是否可用。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvnProbe {
    pub found: bool,
    /// `svn --version --quiet` 的单行输出（如 `1.14.5`）；未找到时为空串
    pub version: String,
    /// 可执行文件路径；本版恒为空串（svn 走 PATH，不做定位）
    pub exe_path: String,
}

/// `probe_vcs` 的返回：这个目录该按哪种版本库打开（docs/14 §3.4.1 三步判定）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsProbe {
    /// `"git"` / `"svn"` / `"none"`
    pub vcs: String,
    /// `git rev-parse` 命中的仓库根（正斜杠）；未命中为空串
    pub git_root: String,
    /// `svn info` 命中的工作副本根；未命中为空串
    pub svn_root: String,
    /// 两者同时成立（本版永远 false —— git 先试、命中即 git，见 docs/14 §9-2 待拍）
    pub also_git: bool,
    pub also_svn: bool,
    /// 工作副本需要 `svn upgrade`（`E155036` 或 `svn upgrade` 子串）；**样本未取得**
    pub needs_upgrade: bool,
}

/// 工作副本信息（`svn info --xml` + `svnversion` + `propget svn:externals -R` 三合一）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WcInfo {
    /// 打开目录的绝对路径（正斜杠）；**不是** WC root
    pub path: String,
    /// `<wcroot-abspath>` —— 决定所有 svn 命令的 cwd
    pub wc_root: String,
    /// `<url>`
    pub url: String,
    /// `<relative-url>`，如 `^/trunk` —— 分支目录推断的唯一输入
    pub relative_url: String,
    /// `<repository><root>`
    pub repo_root: String,
    /// `<repository><uuid>`
    pub repo_uuid: String,
    /// `<entry revision>` = **BASE**（F 区「BASE r3」）
    pub revision: u32,
    /// `<commit revision>`
    pub last_changed_rev: u32,
    /// `<commit><author>`；空串 = 未知
    pub last_changed_author: String,
    /// `<commit><date>` 原样 ISO 8601 UTC（`2026-11-30T01:18:52.629870Z`）
    pub last_changed_at: String,
    /// `svnversion` 原样：`7` / `3M` / `3:5M`
    pub version_raw: String,
    /// `version_raw` 含 `:`（混合版本）
    pub mixed: bool,
    /// `version_raw` 末尾是 `M` —— 前端**不得**把它当版本号的一部分渲染
    pub has_local_mods: bool,
    /// `svn --version --quiet`，如 `1.14.5`
    pub svn_version: String,
    /// 由 `relative_url` 反推：`trunk` / `branches/x` / `tags/y`；失败为 `None`（降级）
    pub branch_dir: Option<String>,
    /// `propget svn:externals -R` 的非空行首列（本地路径）；空数组 = 无
    pub externals_dirs: Vec<String>,
}

/// 仓库锁（`<repos-status><lock>`，仅 `-u` 且他人持锁时出现）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvnLockInfo {
    pub owner: String,
    pub comment: String,
    pub created: String,
    pub token: String,
}

/// 一条工作副本改动（`svn status --xml` 的 `<entry>`）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvnChange {
    /// `entry@path`，反斜杠已归一成正斜杠
    pub path: String,
    /// `normal|modified|added|deleted|conflicted|unversioned|missing|replaced|obstructed|external|ignored`
    pub item: String,
    /// `none|modified|conflicted` —— **属性改动只能靠这个字段**（此时 item 是 normal）
    pub props: String,
    /// `-1` = 未版本化（实测 unversioned 项无 revision 属性）
    pub revision: i64,
    /// 前端渲染用单字母：`M` / `A` / `D` / `C` / `?` / `!`
    pub status: String,
    /// 已暂存 = 在客户端清单里。**后端不产出这个概念**，`status.rs` 一律填 false，
    /// 由前端 `reconcileSvnStage` 按清单回填。
    pub staged: bool,
    /// 文件大小（字节）；`!` / `D` 取不到时为 `-1`
    pub size: i64,
    /// 修改时间（ms）；同上
    pub mtime_ms: i64,
    /// 派生：目录（`fs::metadata` 是 dir）
    pub is_dir: bool,
    /// `wc-status@tree-conflicted="true"`（**样本未取得**，按属性存在即 true）
    pub tree_conflicted: bool,
    /// 条目内存在 `<repos-status>`（仅 `withServer`）
    pub out_of_date: bool,
    /// 他人持锁时的锁信息（仅 `withServer`）
    pub lock: Option<SvnLockInfo>,
    /// 同目录下的 `<path>.mine` / `<path>.r<N>` 兄弟（实测三副本都是 `?` 项）
    pub conflict_copies: Vec<String>,
    /// 由 diff 的 Index 块内 `+` 计数补；M0 未算，恒 `None`
    pub add: Option<i64>,
    pub del: Option<i64>,
    /// 二进制判定（docs/13 §11.5 的四步顺序）；M0 只在 `svn_diff` 里判定
    pub binary: bool,
}

/// `get_svn_status` 的返回。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvnStatusSnapshot {
    pub changes: Vec<SvnChange>,
    /// 同一时刻的 `svnversion`（避免两次 IPC 之间漂移）
    pub wc_version: String,
    /// `<against revision="N"/>`；未联网时 `None`（F 区只显示 BASE）
    pub server_revision: Option<u32>,
    /// = D-2 的文件条目数（`staged == true` 的文件条目数）
    pub pending_count: u32,
    /// `item == 'unversioned'` 且不在 `conflict_copies` 里
    pub unversioned_count: u32,
    /// 判据 = D-2 路径集合 ∩ `externals_dirs` ≠ ∅（本地判定）。M1 才算，M0 恒 false
    pub externals_blocked: bool,
}

/// 一条历史提交（`svn log --xml -v` 的 `<logentry>`）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Revision {
    /// `logentry@revision`
    pub revision: u32,
    pub author: String,
    /// `<date>` 原样 ISO 8601 UTC
    pub ts: String,
    /// `<msg>`：首行给列表，全文给 E 区
    pub msg: String,
    /// 来自 `<paths>`：`action` → `status`、`kind` → `isDir`
    pub files: Vec<SvnChange>,
}

/// `get_svn_log` 的返回（分页靠 `-r N:1 -l L`，不用 `--skip`）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvnLogPage {
    pub revisions: Vec<Revision>,
    pub total_loaded: u32,
    /// 本页取满 `limit` 即 true
    pub has_more: bool,
    /// 下一页游标（本页最小 revision）
    pub oldest_loaded: u32,
}

/// `get_svn_revision` 的返回：一条 revision 的详情（提交信息全文 + 变更清单）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvnRevisionDetail {
    pub revision: Revision,
    /// 提交信息正文（`<msg>` 去掉首行后的其余内容，多行原样）
    pub body: String,
}

/// `svn_commit` 的返回（docs/13 §11.3）。
///
/// ⚠️ **没有 `Committed revision` 就不是成功**，哪怕退出码是 0（实测，docs/13 §11.10）。
/// 对账集合 = 本次发出的 `files` 数组（提交是原子的），`files_committed` 只用于自检。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvnCommitResult {
    pub revision: u32,
    pub files_committed: u32,
    /// stderr 里点名的冲突路径（`remains in conflict`）
    pub conflicts: Vec<String>,
}

/// `svn_update` 的返回（docs/13 §11.3）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvnUpdateReport {
    /// 更新前 `svnversion`（可能 `3:5M`）
    pub from_revision: String,
    /// `Updated to revision 7.` / `At revision 7.` 里的 7
    pub to_revision: u32,
    /// 命中「At revision」→ 前端 toast「已经是最新的（r7）」
    pub up_to_date: bool,
    pub updated: u32,
    pub added: u32,
    pub deleted: u32,
    pub conflicted: u32,
    /// 出现过的 `C` 行路径
    pub conflicts: Vec<String>,
    /// 逐行字母命中过的**全部路径**（§11.9 规则 2 要拿它与暂存清单求交）
    pub touched: Vec<String>,
    /// 最后一个已处理路径
    pub current_file: String,
    /// 已处理条目数（svn 不给总数，进度无分母）
    pub done: u32,
}
