//! 统一错误模型（架构文档 §A3.0）。
//!
//! 硬约束：**错误码是唯一契约**。前端只 `switch (err.code)`，不解析 stderr 文本；
//! stderr 原文只放进 `detail`，供「查看详细输出」展开（保留英文原文）。

use std::path::Path;

use serde::Serialize;

/// 错误码。序列化为 `SCREAMING_SNAKE_CASE`，与 `src/lib/types.ts::ErrCode` 一一对应。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrCode {
    /// R-1：找不到 git.exe
    GitMissing,
    /// R-2：目标目录不是 git 仓库
    NotARepo,
    /// 「新建仓库（git init）」选到了一个**已经是仓库**的目录。
    ///
    /// 不并进 `NotARepo`：那个码的意思是「这里还没有仓库，你去开一个」，
    /// 这个码的意思正好相反（「这里已经有仓库了，你去打开它」）——
    /// 两者给出的下一步动作完全相反，前端必须能分开。
    ///
    /// 也不并进 `GitFailed`：`git init` 在已有仓库上**不会失败**（它会
    /// `Reinitialized existing`），这个错误是我们主动拒绝的，不是 git 报的。
    AlreadyRepo,
    /// 克隆的目标目录**存在、非空、但不是仓库**。
    ///
    /// `git clone` 自己会拒绝（`destination path already exists and is not an
    /// empty directory`），但 ZGit 能做得更好：前端拿到这个码后弹一次确认，
    /// 用户同意就改走 `merge_non_empty = true`（clone 到临时目录再合并进来，
    /// 同名文件保留本地）。所以它**不是终态**，是一个「要不要继续」的问句。
    ///
    /// 和 `AlreadyRepo` 分开：那个是「这里已经有仓库了，去打开」，这个是
    /// 「这里有一堆文件，要不要合并进来」—— 用户的下一步动作完全不同。
    TargetNotEmpty,
    /// 路径不存在 / 不可读
    PathMissing,
    /// R-5：仓库没有配置 remote
    NoRemote,
    /// 当前分支没有 upstream
    NoUpstream,
    /// R-7：推送被拒（non-fast-forward / [rejected]）
    NonFastForward,
    /// 远端已有同名标签，且两边展开后指向**同一个提交**（只是标签对象不同）。
    ///
    /// 典型成因：本地删掉标签后在同一提交上重新打了一次 —— annotated 标签对象里
    /// 带着打标时间，重打就产生新的对象 SHA；`git push --tags` 按对象 SHA 比较，
    /// 于是回 `! [rejected] v0.2.1 -> v0.2.1 (already exists)`。两边语义完全一致，
    /// 前端可以给出「覆盖远端标签」这一个安全动作（见 `git::tag::override_tag`）。
    ///
    /// **不能**并进 `NonFastForward`：那个码的引导是「先拉取（--ff-only）」，
    /// 而这里分支根本不落后，拉取只会原地打转。
    TagExistsSameCommit,
    /// 远端已有同名标签，且两边指向**不同的提交** —— 真正的标签冲突。
    ///
    /// 不提供一键覆盖：覆盖会改写远端标签指向的历史，必须由用户决定
    /// （改本地标签名 / 删远端标签 / 终端里自己处理）。
    TagExistsOtherCommit,
    /// v0.3.18：「强制推送」的 lease 过期 —— 用户确认之后远端又被别人改过。
    ///
    /// **为什么不复用 `NonFastForward`**：那个码会命中前端已有的 R-7 弹窗
    /// 「推送被拒绝 → 先拉取」，而这里的引导方向正好**相反** —— 用户的意图是用本地
    /// 覆盖远端，让他去「先拉取」等于把强推想干的事取消了。他该做的是重新打开
    /// 「强制推送」看一眼新的远端版本，再决定要不要继续覆盖。
    ///
    /// 触发条件：`git push --force-with-lease=<ref>:<expect>` 的 `expect` 与远端
    /// 实际值不符，git 回 `! [rejected] … (stale info)`。这是**保护**，不是故障：
    /// 宁可拒一次也不盲推，正是 lease 存在的理由。
    LeaseOutdated,
    /// 本地与远端分叉，无法快进
    Diverged,
    /// R-11：需要凭据（HTTP(S) 远端：没配令牌 / 令牌过期）
    AuthRequired,
    /// R-11 的另一半：**SSH 私钥没被接受**（`Permission denied (publickey)`）。
    ///
    /// 以前和 `AuthRequired` 共用一个码，但两者的下一步动作完全相反：
    /// `AuthRequired` 要的是「填一次访问令牌」（应用内就能做完），
    /// 这里是「换一把私钥 / 把公钥加到站点」（只能去终端和站点设置里做）。
    /// 混在一起的结果是：SSH 用户被引导去填令牌 —— 那个令牌对 SSH 远端毫无用处。
    SshAuthRequired,
    /// R-8：stash pop 冲突
    StashConflict,
    /// 暂存区为空
    NothingToCommit,
    /// 工作区没有改动
    NothingToStash,
    /// 分支名不合法
    InvalidBranchName,
    /// 同名分支已存在
    BranchExists,
    /// v0.6：删除分支时发现它还有没合并的提交（`git branch -d` 的拒绝）
    ///
    /// 单独成码而不并进 `GitFailed`：前端要靠它**只**弹一次「强制删除」确认，
    /// 而不是去解析中文文案（错误码是唯一契约）。
    BranchNotMerged,
    /// R-6：user.name / user.email 未配置（提交身份缺失）
    CommitIdentityMissing,
    /// R-10：内容过大，已省略
    TooLarge,
    /// 命令超时
    Timeout,
    /// 另一个写操作正在进行中
    Busy,
    /// 独立 diff 窗口创建失败（降级为应用内浮层）
    DiffWindowFailed,
    /// v0.7：工作区有未提交的改动，回滚 / 重置 / 检出 / 拣选 / 合并 / 变基被拒绝
    ///
    /// 单独成码而不并进 `GitFailed`：前端要靠它把「先去提交或贮藏」这句话说清楚，
    /// 而不是在 git 的一堆英文输出里猜原因。
    WorktreeDirty,
    /// v0.7：写操作（回滚 / 拣选 / 合并 / 变基）产生了冲突
    ///
    /// 后端**不自动 abort**：冲突现场是用户资产，交给用户决定「去终端解决」还是「放弃」。
    OperationConflict,
    /// v1.2.x：**连不上远端**（网络 / 代理层断了，请求根本没到对端）。
    ///
    /// 为什么不并进 `GitFailed`：那个码的兜底文案是「git 命令执行失败 + 展开看原文」，
    /// 而这类失败的用户下一步完全不是「看英文原文」，是「再试一次 / 检查代理」。
    /// 私有仓库尤其容易被误判：`SSL_ERROR_SYSCALL` 发生在认证之前，用户会以为自己没登录，
    /// 于是反复去填账号密码 —— 填一百次也过不去（TLS 就没建起来）。
    ///
    /// 触发特征见 `classify_stderr` 里那张网络表（含 schannel / OpenSSL 两套措辞）。
    Network,
    /// 其它 git 失败
    GitFailed,
}

/// 标签冲突的结构化载荷（`AppError::tag_conflict`，camelCase 传给前端）。
///
/// 文案（`message`）只给人看；前端要做「覆盖远端标签」这个动作时需要的是
/// `tag` / `remote` 两个可执行入参，以及 `sameCommit` 来确认动作是否成立 ——
/// 这些都不能靠前端去解析 stderr 或中文文案，所以在错误对象上单独带一份。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagConflict {
    /// 冲突的标签名（不带 `refs/tags/` 前缀）
    pub tag: String,
    /// 发生冲突的远端名（如 `origin`）
    pub remote: String,
    /// 本地与远端展开后的提交是否相同（`true` = 只是标签对象不同）
    pub same_commit: bool,
    /// 本地标签展开后的提交哈希（取不到时为空串）
    pub local_commit: String,
    /// 远端标签展开后的提交哈希（取不到时为空串）
    pub remote_commit: String,
}

/// 前后端统一的错误对象。
#[derive(Debug, Clone, thiserror::Error, Serialize)]
#[serde(rename_all = "camelCase")]
#[error("{message}")]
pub struct AppError {
    /// 机器可读的错误码
    pub code: ErrCode,
    /// 面向用户的中文一句话
    pub message: String,
    /// git stderr 原文（英文，可能为 None）
    pub detail: Option<String>,
    /// 仅标签冲突类错误携带；`skip_serializing_if` 保证其它错误的 IPC 形状不变
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag_conflict: Option<TagConflict>,
}

impl AppError {
    /// 构造一个只有错误码与用户文案的错误。
    pub fn new(code: ErrCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), detail: None, tag_conflict: None }
    }

    /// 附上标签冲突的结构化信息（供前端 `override-remote-tag` 动作用）。
    pub fn with_tag_conflict(mut self, conflict: TagConflict) -> Self {
        self.tag_conflict = Some(conflict);
        self
    }

    /// 追加 stderr 原文。
    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        let text = detail.into();
        let trimmed = text.trim();
        self.detail = if trimmed.is_empty() { None } else { Some(trimmed.to_string()) };
        self
    }

    /// 只在 detail 未设置时补充（避免覆盖更有价值的信息）。
    pub fn or_detail(self, detail: impl Into<String>) -> Self {
        if self.detail.is_none() {
            return self.with_detail(detail);
        }
        self
    }

    /// git 退出码非零的通用包装（文案固定，stderr 进 detail）。
    pub fn git_failed(message: impl Into<String>) -> Self {
        Self::new(ErrCode::GitFailed, message)
    }

    /// 路径不存在。
    pub fn path_missing(path: impl AsRef<Path>) -> Self {
        Self::new(ErrCode::PathMissing, "路径不存在或无法读取")
            .with_detail(path.as_ref().to_string_lossy().to_string())
    }
}

/// 网络层失败的 stderr 特征表（`classify_stderr` 与测试共用）。
///
/// 只收「连不上 / 连上了又被掐断」这一类，不收证书错误：证书问题（`certificate verify
/// failed` / `SSL certificate problem`）的下一步是「换 CA 或关掉公司代理的 TLS 拦截」，
/// 说成「网络断了」会把人引到错误方向。
pub const NETWORK_SIGNS: &[&str] = &[
    // OpenSSL 后端：对端一个字节没回就关闭（`errno 0`）
    "ssl_error_syscall",
    // schannel 后端（Windows 默认）
    "recv failure",
    "connection was reset",
    "connection reset by peer",
    "schannel: failed to receive handshake",
    "gnutls_handshake() failed",
    // 连不上 / 解析不了
    "could not resolve host",
    "temporary failure in name resolution",
    "failed to connect",
    "connection refused",
    "connection timed out",
    "operation timed out",
    "timeout was reached",
    "no route to host",
    "network is unreachable",
    // 传一半断了
    "early eof",
    "unexpected eof",
    "remote end hung up unexpectedly",
    "rpc failed",
    "http2 error",
    "http/2 stream",
];

/// stderr 关键字分类表（`sync.rs` / `diff.rs` / 各读命令共用，见 §A3.0）。
///
/// 命中返回对应错误码；未命中返回 `None`，调用方兜底 `GitFailed`。
pub fn classify_stderr(stderr: &str) -> Option<ErrCode> {
    let text = stderr.to_lowercase();

    if text.contains("not a git repository") {
        return Some(ErrCode::NotARepo);
    }
    /*
     * v0.3.18：**先判 lease 过期**，再判一般的「被拒」。
     *
     * `--force-with-lease` 失败时 git 打的是
     * ` ! [rejected]        main -> main (stale info)`，
     * 和普通的 non-fast-forward 一样带 `[rejected]` —— 顺序反了就会被下面那条
     * 抢走，前端于是弹「推送被拒绝，先拉取」，而用户此刻要做的正好相反。
     */
    if text.contains("stale info") {
        return Some(ErrCode::LeaseOutdated);
    }
    /*
     * 「远端已有同名标签」(`already exists`) 不能落进下面通用的 `[rejected]`：
     * 那一条会变成 `NonFastForward` → 前端「先拉取」，而此刻分支根本没落后。
     *
     * 这里只负责把它**排除**在 non-fast-forward 之外（返回 `None`）；到底是
     * 「同一提交仅标签对象不同」还是「指向不同提交」，必须结合远端才能判断 ——
     * 由各 push 入口先调 `git::tag::push_failure`（内部 `ls-remote` 核对后给出
     * `TagExistsSameCommit` / `TagExistsOtherCommit`）。没接上的路径会落到兜底
     * `GitFailed`，至少不会把人骗去拉取。
     */
    if text.contains("[rejected]") && text.contains("already exists")
        && !text.contains("non-fast-forward")
        && !text.contains("fetch first")
    {
        return None;
    }
    if text.contains("non-fast-forward") || text.contains("[rejected]") || text.contains("fetch first") {
        return Some(ErrCode::NonFastForward);
    }
    /*
     * SSH 与 HTTP(S) 的认证失败必须分开（v0.3.4）：
     * `git@host: Permission denied (publickey)` 说的是「这把钥匙不被接受」，
     * 界面该给的是「换私钥 / 把公钥加到站点」，而不是「填令牌」——
     * 在 SSH 远端上填令牌是纯无用功（git 根本不会用 HTTP 凭据助手）。
     * 用独立的错误码而不是前端匹配 stderr 文本：错误码是唯一契约。
     *
     * 顺序：**先判 SSH**。下面那组 HTTP 关键字里有 `access denied` / `401`，
     * 先判 SSH 才能保证 `permission denied (publickey)` 不被更宽的条件抢走。
     */
    if text.contains("permission denied") && text.contains("publickey") {
        return Some(ErrCode::SshAuthRequired);
    }
    if text.contains("could not read username")
        || text.contains("could not read password")
        || text.contains("authentication failed")
        /*
         * v0.3.4 补的两条（QA 复核发现的漏网）：
         * GitLab 对 HTTP Basic 只回 `remote: HTTP Basic: Access denied`，配上一句
         * `fatal: unable to access '…': The requested URL returned error: 401` ——
         * 两句里都没有 `authentication failed`，于是整条落进兜底的 `GIT_FAILED`：
         * 用户看到「git 命令执行失败」，弹窗上**没有登录入口**，正是这次要消灭的那条死胡同。
         */
        || text.contains("access denied")
        || text.contains("returned error: 401")
        || text.contains("returned error:401")
    {
        return Some(ErrCode::AuthRequired);
    }
    /*
     * v1.2.x：**网络层失败**（连不上 / 连接被掐断），单独成码。
     *
     * 放在认证判定**之后**：`could not read Username` 是「要凭据」，而这里说的是
     * 「TLS/TCP 就没通」。两者在用户眼里都像「登录出问题」，但下一步完全相反 ——
     * 前者该填账号密码，后者该检查网络或代理（填一百次也过不去）。
     *
     * 措辞有两套，必须都收：
     * - OpenSSL 后端：`OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0`（errno 0 = 对端
     *   一个字节没回就关了，GFW / 代理节点重置的典型特征）；
     * - schannel 后端（Windows 默认）：`Recv failure: Connection was reset`。
     * 同一个故障，两套文案；只认一套就会有一半用户继续落在 `GitFailed` 的兜底里。
     */
    if NETWORK_SIGNS.iter().any(|sign| text.contains(sign)) {
        return Some(ErrCode::Network);
    }
    if text.contains("not possible to fast-forward") || text.contains("diverging branches") {
        return Some(ErrCode::Diverged);
    }
    if text.contains("could not apply") || text.contains("automatic merge failed") {
        // v0.7：拣选 / 变基 / 合并的冲突特征。`conflict` 单独一条留给下面
        // （那张表把它归给 `StashConflict`，语义是「弹出贮藏时冲突」）。
        return Some(ErrCode::OperationConflict);
    }
    /*
     * v0.3.3：仓库**停在中间态**。
     *
     * `git pull` 在 MERGE_HEAD / rebase 目录还在时直接拒绝，报的就是这几句。归到
     * `OperationConflict` 而不是兜底的 `GitFailed`：用户该做的是「把上一次收尾」，
     * 不是「重试一次命令」—— 后者只会让现场更乱。前端靠这个码才弹得出
     * 「继续处理 / 放弃这次」的选择。
     */
    if text.contains("you have not concluded your merge")
        || text.contains("rebase in progress")
        || text.contains("already a rebase-merge directory")
        || text.contains("cherry-pick is already in progress")
        || text.contains("revert is already in progress")
    {
        return Some(ErrCode::OperationConflict);
    }
    if text.contains("conflict") {
        return Some(ErrCode::StashConflict);
    }
    None
}

/// 提交身份缺失（R-6）：`git var GIT_AUTHOR_IDENT` / `git commit` 的 stderr 特征。
/// 单独成函数而不进 `classify_stderr`：这个判定只在提交路径上有意义，
/// 混进总表会让「checkout 冲突」之类的场景误判成身份问题。
pub fn is_identity_missing(stderr: &str) -> bool {
    let text = stderr.to_lowercase();
    text.contains("unable to auto-detect email address")
        || text.contains("please tell me who you are")
        || text.contains("empty ident name")
        || text.contains("author identity unknown")
        || text.contains("committer identity unknown")
}

/// 没有可提交内容。
pub fn is_nothing_to_commit(stderr: &str) -> bool {
    let text = stderr.to_lowercase();
    text.contains("nothing to commit") || text.contains("no changes added to commit")
}

/// 工作区没有可贮藏的改动。
pub fn is_nothing_to_stash(stderr: &str) -> bool {
    stderr.to_lowercase().contains("no local changes to save")
}

/// 写操作（回滚 / 拣选 / 合并 / 变基）的 stderr 是否表示「产生了冲突」。
///
/// 为什么不直接复用 `classify_stderr`：那张表把 `conflict` 归给 `StashConflict`，
/// 文案是「弹出贮藏时发生冲突」；历史操作需要的是「去终端解决，或放弃这次操作」，
/// 两者的用户动作完全不同，混用会让前端只能靠猜。这里只判断「要不要弹冲突提示」。
pub fn is_operation_conflict(stderr: &str) -> bool {
    let text = stderr.to_lowercase();
    text.contains("conflict")
        || text.contains("could not apply")
        || text.contains("automatic merge failed")
        || text.contains("you have not concluded your merge")
}

/// 把「某个读命令失败」翻译成用户可见的错误：分类 + 一句中文 + stderr 原文。
///
/// v0.3.17：`NotARepo` / `AuthRequired` / `SshAuthRequired` / `NonFastForward` /
/// `Diverged` / `Network` / `GitFailed` 这 7 条的文案与前端 `src/lib/err.ts::ERROR_INFO.title`
/// 逐字重复（两份表迟早会漂），所以**后端只传空串**，由前端 `errorText()` 兜底到
/// 表里的 title。字段保留（IPC 形状不变），前端 Modal 早就靠
/// `error.message !== ''` 决定是否多渲染一行。
///
/// 唯一的特例：`SshAuthRequired` 配了私钥时后端会给一句**前端表里没有**的更具体
/// 建议（「换一把或在服务端补登记」），那句必须留下。
pub fn failed_command(command: &str, stderr: &str) -> AppError {
    let code = classify_stderr(stderr).unwrap_or(ErrCode::GitFailed);
    let message = match code {
        // 6 条与前端重复的一律留空（见函数注释）
        ErrCode::NotARepo => "",
        /*
         * v0.3.4：SSH 的拒绝已经独立成 `SshAuthRequired`（见 `classify_stderr`）。
         * 留在 `AuthRequired` 的只剩 HTTP(S) 远端 —— 「填令牌」这件事前端文案表
         * 的 title / hint / `login-credential` 按钮已经说全了，后端不再重复。
         */
        ErrCode::AuthRequired => "",
        /*
         * 特例：**配了私钥**（`has_key()`）时后端给一句前端文案表里没有的更具体建议 ——
         * 「指定的那把没被接受」，用户该做的是换一把 / 去站点补登记，而不是重新检查
         * 有没有配过私钥。没配私钥时这句就不成立，落到空串，由前端 `SSH_AUTH_REQUIRED`
         * 的 title「SSH 私钥没有被接受，检查密钥或把公钥加到站点」承担（那句本来就是
         * 说给「还没配」的场景听的）。
         */
        ErrCode::SshAuthRequired if crate::ssh::has_key() => {
            "远端认证失败：指定的 SSH 私钥没被接受，换一把或在服务端补登记"
        }
        ErrCode::SshAuthRequired => "",
        ErrCode::NonFastForward => "",
        /*
         * v0.3.18：lease 过期同样不在这里说 —— 前端 `store.failWith` 有一句
         * 更贴场景的话（「重新打开『强制推送』看新的远端版本」），与 R-7 那句
         * 「先拉取」方向相反，两处都写会互相打架。
         */
        ErrCode::LeaseOutdated => "",
        ErrCode::Diverged => "",
        /*
         * 网络层失败同样只留空串：前端 `ERROR_INFO.NETWORK` 那屏要说的是
         * 「再试一次 / 检查代理」，比后端任何一句都具体，两边都写必然漂。
         */
        ErrCode::Network => "",
        ErrCode::GitFailed => "",
        // 其余码（`StashConflict` / `OperationConflict` 等）保持原文案不变
        _ => "git 命令执行失败",
    };
    AppError::new(code, message).or_detail(format!("git {command}\n{stderr}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_not_a_repo() {
        let msg = "fatal: not a git repository (or any of the parent directories): .git";
        assert_eq!(classify_stderr(msg), Some(ErrCode::NotARepo));
    }

    #[test]
    fn classifies_non_fast_forward() {
        let msg = " ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push";
        assert_eq!(classify_stderr(msg), Some(ErrCode::NonFastForward));
    }

    /// 标签 `already exists` 不能被通用 `[rejected]` 抢走归成非快进：
    /// 具体是「同提交 / 异提交」由 push 入口结合远端解析（见 `git::tag::tag_conflict_error`）。
    #[test]
    fn does_not_misclassify_existing_tag_as_non_fast_forward() {
        let msg = " ! [rejected]        v0.2.1 -> v0.2.1 (already exists)\n\
                   error: failed to push some refs to 'https://example.com/a.git'\n\
                   hint: Updates were rejected because the tag already exists in the remote.";
        assert_eq!(classify_stderr(msg), None);
        // 分支被拒（非快进）+ 标签冲突同时出现时仍按非快进报，不掩盖分支问题
        let both = " ! [rejected]        v0.2.1 -> v0.2.1 (already exists)\n\
                    ! [rejected]        main -> main (non-fast-forward)";
        assert_eq!(classify_stderr(both), Some(ErrCode::NonFastForward));
    }

    #[test]
    fn tag_conflict_serializes_as_camel_case_and_only_when_present() {
        let plain = AppError::new(ErrCode::GitFailed, "x");
        let plain_json = serde_json::to_value(&plain).expect("serialize");
        assert!(plain_json.get("tagConflict").is_none(), "普通错误不应多出字段");

        let with = AppError::new(ErrCode::TagExistsSameCommit, "标签 v1 同名").with_tag_conflict(TagConflict {
            tag: "v1".to_string(),
            remote: "origin".to_string(),
            same_commit: true,
            local_commit: "aaaa".to_string(),
            remote_commit: "aaaa".to_string(),
        });
        let json = serde_json::to_value(&with).expect("serialize");
        assert_eq!(json["code"], "TAG_EXISTS_SAME_COMMIT");
        assert_eq!(json["tagConflict"]["tag"], "v1");
        assert_eq!(json["tagConflict"]["sameCommit"], true);
        assert_eq!(json["tagConflict"]["remoteCommit"], "aaaa");
    }

    #[test]
    fn classifies_auth_required() {
        assert_eq!(
            classify_stderr("fatal: could not read Username for 'https://example.com': terminal prompts disabled"),
            Some(ErrCode::AuthRequired)
        );
        assert_eq!(
            classify_stderr("fatal: Authentication failed for 'https://example.com/a/b.git/'"),
            Some(ErrCode::AuthRequired)
        );
        /*
         * v0.3.4（QA 复核补的漏网）：GitLab 对 HTTP Basic 只回这两句，
         * 里面没有 `authentication failed`。原来整条落 `GIT_FAILED`，
         * 界面上就没有登录入口 —— 同一类死胡同。
         */
        assert_eq!(
            classify_stderr("remote: HTTP Basic: Access denied"),
            Some(ErrCode::AuthRequired)
        );
        assert_eq!(
            classify_stderr("fatal: unable to access 'https://gitlab.com/a/b.git/': The requested URL returned error: 401"),
            Some(ErrCode::AuthRequired)
        );
        // 401 的关键字不能把 404 / 500 也吞掉
        assert_eq!(
            classify_stderr("fatal: unable to access 'https://x/a.git/': The requested URL returned error: 404"),
            None
        );
    }

    /// v1.2.x：网络层失败单独成码。
    ///
    /// 这条守的是「私有仓库报 SSL 错误被当成登录问题」那个坑：`SSL_ERROR_SYSCALL`
    /// 发生在认证之前，用户反复填账号密码也过不去。归到 `NETWORK` 才能把话说到
    /// 「检查网络或代理，再试一次」上。
    #[test]
    fn classifies_network_failures() {
        // 用户实际遇到的那句（OpenSSL 后端，私有仓库克隆）
        assert_eq!(
            classify_stderr(
                "Cloning into 'C:\\Users\\me\\Desktop\\yodaar'...\nfatal: unable to access \
                 'https://github.com/tt22yui/yodaar.git/': OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0"
            ),
            Some(ErrCode::Network)
        );
        // 同一个故障的 schannel 措辞
        assert_eq!(
            classify_stderr(
                "fatal: unable to access 'https://github.com/a/b.git/': Recv failure: Connection was reset"
            ),
            Some(ErrCode::Network)
        );
        assert_eq!(
            classify_stderr("fatal: unable to access 'https://x/a.git/': Could not resolve host: x"),
            Some(ErrCode::Network)
        );
        assert_eq!(
            classify_stderr(
                "fatal: unable to access 'https://x/a.git/': Failed to connect to 127.0.0.1 port 7897 after 0 ms: Could not connect to server"
            ),
            Some(ErrCode::Network)
        );
        assert_eq!(
            classify_stderr("error: RPC failed; curl 56 Recv failure: Connection was reset"),
            Some(ErrCode::Network)
        );
        // 客户端超时（大仓库传一半卡住）
        assert_eq!(
            classify_stderr("error: RPC failed; curl 28 Failed to recv: Operation timed out"),
            Some(ErrCode::Network)
        );
        /*
         * 反向断言：证书错误**不能**归到网络。
         *
         * 证书问题的下一步是「换 CA / 关掉公司代理的 TLS 拦截」，说成「网络断了」
         * 会把人引去反复重试。这条同时锁住 `NETWORK_SIGNS` 里别顺手加 `ssl` 关键字。
         */
        assert_eq!(
            classify_stderr(
                "fatal: unable to access 'https://x/a.git/': SSL certificate problem: unable to get local issuer certificate"
            ),
            None
        );
        // 认证失败的判定优先级仍在网络之前（两句同时出现时按认证处理）
        assert_eq!(
            classify_stderr("fatal: could not read Username for 'https://x': terminal prompts disabled"),
            Some(ErrCode::AuthRequired)
        );
        let err = failed_command("clone", "fatal: unable to access 'https://x/a.git/': OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0");
        assert_eq!(err.code, ErrCode::Network);
        // 文案留空，由前端 `ERROR_INFO.NETWORK` 唯一持有
        assert_eq!(err.message, "");
        assert_eq!(serde_json::to_value(&err).expect("serialize")["code"], "NETWORK");
    }

    /// v0.3.4：SSH 的「钥匙不被接受」不再和 HTTP 的「要令牌」共用一个码。
    ///
    /// 预期行为变更（不是放宽断言）：两者的下一步动作相反 —— 前者要去终端 / 站点换钥匙，
    /// 后者在应用内填一次令牌就能继续。混用一个码会让 SSH 用户被引导去填令牌。
    #[test]
    fn classifies_ssh_auth_separately() {
        assert_eq!(
            classify_stderr("git@github.com: Permission denied (publickey)."),
            Some(ErrCode::SshAuthRequired)
        );
        // ssh 会把可用的认证方式都列出来，不止 publickey 一种
        assert_eq!(
            classify_stderr("Permission denied (publickey,keyboard-interactive)."),
            Some(ErrCode::SshAuthRequired)
        );
        let err = failed_command("push", "git@github.com: Permission denied (publickey).");
        assert_eq!(err.code, ErrCode::SshAuthRequired);
        // 串行化后被前端读到的是 SSH_AUTH_REQUIRED
        assert_eq!(
            serde_json::to_value(&err).expect("serialize")["code"],
            "SSH_AUTH_REQUIRED"
        );
    }

    /// v0.3.3：仓库停在中间态时 `git pull` 的拒绝。
    ///
    /// 这两句以前落在兜底的 `GitFailed`（文案「git 命令执行失败」），用户以为重试一次
    /// 就好 —— 实际每次都一样失败。归到 `OPERATION_CONFLICT` 才能让界面给出
    /// 「继续处理 / 放弃这次」的选择。
    #[test]
    fn classifies_mid_operation() {
        assert_eq!(
            classify_stderr("error: You have not concluded your merge (MERGE_HEAD exists)."),
            Some(ErrCode::OperationConflict)
        );
        assert_eq!(
            classify_stderr("fatal: It seems that there is already a rebase-merge directory"),
            Some(ErrCode::OperationConflict)
        );
    }

    #[test]
    fn classifies_diverged_and_conflict() {
        assert_eq!(
            classify_stderr("fatal: Not possible to fast-forward, aborting."),
            Some(ErrCode::Diverged)
        );
        assert_eq!(classify_stderr("CONFLICT (content): Merge conflict in a.txt"), Some(ErrCode::StashConflict));
        assert_eq!(classify_stderr("nothing interesting"), None);
    }

    /// v0.3.17：这 7 条的文案与前端 `ERROR_INFO.title` 重复，后端只传**空串**。
    ///
    /// 前端 `errorText()` 在 `message` 为空时回落到文案表里的 title，所以用户看到的
    /// 那句话一个字都没变；重复的那份却没了。谁把文案写回后端，这条就会红。
    ///
    /// `SshAuthRequired` 是唯一的特例：配了私钥时后端给的是前端表里**没有**的一句
    /// 更具体的建议（「换一把或在服务端补登记」），那句必须留着。
    #[test]
    fn deduplicated_messages_are_empty() {
        let cases: [(&str, ErrCode); 7] = [
            ("fatal: not a git repository (or any of the parent directories): .git", ErrCode::NotARepo),
            ("fatal: Authentication failed for 'https://example.com/a/b.git/'", ErrCode::AuthRequired),
            ("git@github.com: Permission denied (publickey).", ErrCode::SshAuthRequired),
            (" ! [rejected]        main -> main (non-fast-forward)", ErrCode::NonFastForward),
            ("fatal: Not possible to fast-forward, aborting.", ErrCode::Diverged),
            ("fatal: unable to access 'https://x/a.git/': OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0", ErrCode::Network),
            ("something git says that nobody classified", ErrCode::GitFailed),
        ];
        // 进程级全局槽，读一次就够（避免循环里被别的用例改掉导致误判）
        let keyed = crate::ssh::has_key();
        for (stderr, code) in cases {
            let err = failed_command("fetch", stderr);
            assert_eq!(err.code, code, "stderr={stderr}");
            if code == ErrCode::SshAuthRequired && keyed {
                assert!(
                    err.message.contains("指定的 SSH 私钥没被接受"),
                    "配了私钥时该给更具体的那句：{}",
                    err.message
                );
                continue;
            }
            assert_eq!(err.message, "", "code={code:?} 的文案应只留在前端 ERROR_INFO");
        }
    }

    #[test]
    fn serializes_to_camel_case_payload() {
        let err = AppError::new(ErrCode::NoRemote, "这个仓库没有配置远程地址").with_detail("  boom  ");
        let json = serde_json::to_value(&err).expect("serialize");
        assert_eq!(json["code"], "NO_REMOTE");
        assert_eq!(json["message"], "这个仓库没有配置远程地址");
        assert_eq!(json["detail"], "boom");
    }

    #[test]
    fn empty_detail_becomes_none() {
        let err = AppError::new(ErrCode::Busy, "忙").with_detail("   ");
        assert!(err.detail.is_none());
    }

    #[test]
    fn detects_identity_missing_and_nothing_to_commit() {
        assert!(is_identity_missing(
            "*** Please tell me who you are.\n\nfatal: unable to auto-detect email address (got 'a@b.(none)')"
        ));
        assert!(is_identity_missing("fatal: empty ident name (for <>) not allowed"));
        assert!(!is_identity_missing("fatal: not a git repository"));

        assert!(is_nothing_to_commit("nothing to commit, working tree clean"));
        assert!(is_nothing_to_commit("no changes added to commit (use \"git add\")"));
        assert!(!is_nothing_to_commit("CONFLICT (content): Merge conflict in a.txt"));

        assert!(is_nothing_to_stash("No local changes to save"));
        assert!(!is_nothing_to_stash("error: something else"));
    }

    #[test]
    fn commit_identity_code_serializes_as_expected() {
        let err = AppError::new(ErrCode::CommitIdentityMissing, "请先配置 Git 用户名与邮箱");
        let json = serde_json::to_value(&err).expect("serialize");
        assert_eq!(json["code"], "COMMIT_IDENTITY_MISSING");
    }

    #[test]
    fn v07_codes_serialize_as_screaming_snake_case() {
        let dirty = AppError::new(ErrCode::WorktreeDirty, "工作区有未提交的改动");
        assert_eq!(serde_json::to_value(&dirty).expect("serialize")["code"], "WORKTREE_DIRTY");
        let conflict = AppError::new(ErrCode::OperationConflict, "有冲突需要手动解决");
        assert_eq!(
            serde_json::to_value(&conflict).expect("serialize")["code"],
            "OPERATION_CONFLICT"
        );
    }

    #[test]
    fn detects_operation_conflict_markers() {
        // 合并 / 拣选 / 变基的典型输出都要认出来
        assert!(is_operation_conflict("CONFLICT (content): Merge conflict in a.txt"));
        assert!(is_operation_conflict("error: could not apply 1234567... feat: x"));
        assert!(is_operation_conflict(
            "fatal: Automatic merge failed; fix conflicts and then commit the result"
        ));
        assert!(!is_operation_conflict("fatal: unknown revision or path not in the working tree"));
        assert!(!is_operation_conflict("Already up to date."));
    }
}
