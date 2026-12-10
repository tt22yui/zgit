//! 仓库探测与概览（架构文档 §A3.2 #6、R-1/R-2/R-4/R-5/R-6）。
//!
//! `open_repo` 的目标是「一次调用拿到首屏所需的一切」：
//! 1 个 `--version`（由调用方缓存）、1 个 `rev-parse --show-toplevel`，
//! 然后 3 个 `std::thread::scope` 线程并行跑只读命令。
//!
//! 按 §B5-3 的默认决策，`open_repo` **不跑 status**：`worktree_clean` / `change_count`
//! 由 `refresh_repo` 额外跑一次 `status` 回填（前端两个命令并发调用）。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::{DateTime, Local, SecondsFormat};

use crate::error::{AppError, ErrCode};
use crate::git_runner::{GitOutput, GitRunner, LOCAL_TIMEOUT, NETWORK_TIMEOUT};
use crate::models::{GitProbe, RepoSnapshot};
use crate::progress::parse_tick;
use crate::status;
use crate::sync::TickFn;

/// `init_repo` 失败时写进 `detail` 的 stderr 上限（字符数，架构 §A3.0「detail 只留摘要」）。
const INIT_STDERR_LIMIT: usize = 500;

/// 探测 git 是否可用（R-1）。结果由调用方缓存进 `AppState`。
pub fn probe() -> GitProbe {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::env::temp_dir());
    match GitRunner::run(&cwd, &["--version"], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() && !out.text().is_empty() => GitProbe {
            found: true,
            version: out.text().to_string(),
            exe_path: resolve_exe_path(&cwd),
        },
        _ => GitProbe { found: false, version: String::new(), exe_path: String::new() },
    }
}

/// 通过 `git --exec-path` 反推 git.exe 位置（Git for Windows 的目录结构）。
///
/// `<prefix>/mingw64/libexec/git-core` → `<prefix>/cmd/git.exe` 或 `<prefix>/bin/git.exe`。
/// 反推不出来时返回空串（不影响功能，只是 UI 少显示一行路径）。
fn resolve_exe_path(cwd: &Path) -> String {
    let out = match GitRunner::run(cwd, &["--exec-path"], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out,
        _ => return String::new(),
    };
    let base = PathBuf::from(out.text());
    let candidates = ["../../../cmd/git.exe", "../../../bin/git.exe", "../../bin/git.exe"];
    for rel in candidates {
        let candidate = base.join(rel);
        if let Ok(resolved) = std::fs::canonicalize(&candidate) {
            if resolved.is_file() {
                return strip_unc_prefix(&to_forward_slashes(&resolved.to_string_lossy()));
            }
        }
    }
    String::new()
}

/// 去掉 Windows `canonicalize` 加上的 `\\?\`（转正斜杠后是 `//?/`）前缀。
fn strip_unc_prefix(path: &str) -> String {
    let trimmed = path
        .strip_prefix("//?/")
        .or_else(|| path.strip_prefix("\\\\?\\"))
        .or_else(|| path.strip_prefix("/\\?\\"))
        .unwrap_or(path);
    trimmed.replace('\\', "/")
}

/// 读取仓库概览。
///
/// - `with_status = false`：`open_repo` 用，不跑 status（§B5-3）；
/// - `with_status = true`：`refresh_repo` / 切标签用，回填 `worktree_clean` / `change_count`。
///
/// **v0.9 命令合并（架构 09 §3.2 L7①）**：`with_status` 时**先跑一次 status**，从
/// `--porcelain=v2 --branch` 的 `branch.*` 头派生 `HeadInfo`，于是
/// `symbolic-ref` + `rev-parse --short HEAD` + `rev-list --left-right` **三个进程全免**。
/// 头信息缺失（极老 git / 解析失败 / 完全空输出）才回落到旧的三条命令 ——
/// 两条路径都留着，用 `Option` 短路，代价是 0 行额外逻辑。
pub fn snapshot(path: &str, with_status: bool, git_version: &str) -> Result<RepoSnapshot, AppError> {
    let given = Path::new(path);
    if !given.is_dir() {
        return Err(AppError::path_missing(path));
    }

    // R-2：不是仓库 → NOT_A_REPO（git 原文进 detail）
    let top = GitRunner::run(given, &["rev-parse", "--show-toplevel"], None, LOCAL_TIMEOUT)?;
    if !top.ok() {
        return Err(GitRunner::failure("rev-parse", &top).code_or_not_a_repo());
    }
    let root_text = if top.text().is_empty() {
        to_forward_slashes(&given.to_string_lossy())
    } else {
        to_forward_slashes(top.text())
    };
    let root = PathBuf::from(&root_text);

    // status 必须先跑：它同时提供「有没有改动」与「分支头」两份信息。
    // 大工作区沿用既有降级策略（不在这里做 huge 重试，那是 get_status 的职责）。
    let status_snapshot = if with_status { Some(status::snapshot(&root)?) } else { None };
    let head_from_status = status_snapshot
        .as_ref()
        .and_then(|snapshot| snapshot.branch.as_ref())
        .map(head_info_from_status);

    // 并行：HEAD 相关（省掉时直接跳过）/ remote+config（FETCH_HEAD 走文件系统，不占进程）
    let (head, remote) = std::thread::scope(|scope| {
        let head_handle = head_from_status.is_none().then(|| {
            let head_repo = root.clone();
            scope.spawn(move || head_group(&head_repo))
        });
        let remote_repo = root.clone();
        let remote_handle = scope.spawn(move || remote_group(&remote_repo));
        let head = match head_handle {
            // 用了 status 的头就不必再起进程
            None => head_from_status.clone().unwrap_or_default(),
            Some(handle) => handle.join().unwrap_or_default(),
        };
        let remote = remote_handle.join().unwrap_or_default();
        (head, remote)
    });

    let name = root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| root_text.clone());

    let mut snapshot = RepoSnapshot {
        path: root_text.clone(),
        name,
        git_version: git_version.to_string(),
        current_branch: if head.branch.is_empty() { "HEAD".to_string() } else { head.branch },
        detached: head.detached,
        head_hash: head.head_hash,
        ahead: head.ahead,
        behind: head.behind,
        has_remote: !remote.remotes.is_empty(),
        remotes: remote.remotes,
        remote_urls: remote.remote_urls,
        last_fetch_at: fetch_head_mtime(&root),
        user_configured: remote.user_configured,
        worktree_clean: true,
        change_count: 0,
    };

    if let Some(status_snapshot) = status_snapshot {
        snapshot.change_count = status_snapshot.changes.len() as u32;
        snapshot.worktree_clean = status_snapshot.changes.is_empty();
    }

    // 空仓库（unborn HEAD，`rev-parse --short HEAD` 失败 → `head_hash` 空）：
    // 还没有任何提交，ahead/behind 在语义上就是 0，而不是「未知」。
    // 归一化放在这里，`open_repo` 与 `init_repo` 才会对同一个新仓库给出相同的快照。
    if snapshot.head_hash.is_empty() {
        snapshot.ahead = Some(0);
        snapshot.behind = Some(0);
    }

    /*
     * v1.2.6：后台补一次 commit-graph（首屏 `git log --all --date-order` 快约 3 倍）。
     *
     * 放在最后、且**不 await**：它是纯优化，快照该多快回来还是多快。
     * 空仓库没有提交，写了也是空文件，跳过。
     */
    if !snapshot.head_hash.is_empty() {
        crate::git::graph_cache::warm_in_background(&root);
    }

    Ok(snapshot)
}

/// R-2 补充（第 31 条命令 `init_repo`）：把一个文件夹变成 Git 仓库。
///
/// 语义（PRD R-2「不是仓库时提供『打开其他文件夹』与『在此处初始化仓库』两个动作」）：
/// 1. 路径必须存在且是目录，否则 `PATH_MISSING`（与 `snapshot` 一样先快速失败，不碰 git）；
/// 2. **已经是仓库时拒绝**（`ALREADY_REPO`，detail 指路「打开仓库文件夹」）——
///    从 v0.1.5 起不再是「幂等返回快照」；这是产品决策，不是 git 的限制（见下方代码注释）；
/// 3. 否则在工作目录 = `path` 下执行 `git init`：
///    - **刻意不加 `-b main`**：尊重用户的 `init.defaultBranch` 配置，git 缺省时它自己决定；
///    - 失败 → `GIT_FAILED`，stderr 前 500 字符进 `detail`；
/// 4. 成功后重新 [`snapshot`]：新仓库是 **unborn HEAD**（还没有任何提交），
///    `snapshot` 已能正确处理（`current_branch` 取 `symbolic-ref`、`head_hash` 空、
///    `ahead/behind` 为 0、`has_remote = false`）。
pub fn init_repo(path: &str, git_version: &str) -> Result<RepoSnapshot, AppError> {
    let given = Path::new(path);
    if !given.is_dir() {
        return Err(AppError::path_missing(path));
    }

    /*
     * 已经是仓库 → **拒绝**，不是幂等返回。
     *
     * v0.1.5 之前这里返回 `snapshot(...)`，等于「你点新建、我替你打开」。
     * 和「打开」入口的 `NOT_A_REPO` 引导一样，那是替用户改主意：
     * 点「新建」的意图是「这里还没有仓库」，能走到这里说明选错了目录，
     * 正确做法是**说出来**（“已经是仓库了，用『打开仓库文件夹』”），
     * 而不是默默换成另一个操作。
     *
     * 注意这**不是 git 的限制**：`git init` 在已有仓库上只会输出
     * `Reinitialized existing Git repository`，什么都不改。这是产品决策。
     */
    if existing_worktree(given) {
        return Err(AppError::new(
            ErrCode::AlreadyRepo,
            format!("这个文件夹已经是 Git 仓库：{}", to_forward_slashes(path)),
        )
        .with_detail("要打开它，请用「打开仓库文件夹」".to_string()));
    }

    // 写操作 → `run_write`（`GIT_OPTIONAL_LOCKS=1`）；其余铁律与读命令完全一致：
    // 参数数组、`GIT_TERMINAL_PROMPT=0`、`LC_ALL=C`、`CREATE_NO_WINDOW`、本地 30s 超时。
    let out = GitRunner::run_write(given, &["init"], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(AppError::new(ErrCode::GitFailed, "初始化 Git 仓库失败")
            .with_detail(stderr_head(&out.stderr, INIT_STDERR_LIMIT)));
    }

    snapshot(path, false, git_version)
}

/// 该目录是否已经在一个 Git 仓库里（`rev-parse --show-toplevel` 成功即有）。
fn existing_worktree(dir: &Path) -> bool {
    match GitRunner::run(dir, &["rev-parse", "--show-toplevel"], None, LOCAL_TIMEOUT) {
        Ok(out) => out.ok() && !out.text().is_empty(),
        Err(_) => false,
    }
}

/* ======================= v0.3：克隆仓库（clone_repo） ======================= */

/// 从仓库地址解析仓库名：去尾斜杠后取末段、去 `.git`。
///
/// `https://host/a/hello-zgit.git` → `hello-zgit`；解析不出来返回空串。
pub fn repo_name_from_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    let last = trimmed.rsplit(['/', ':']).next().unwrap_or("");
    let name = last.strip_suffix(".git").unwrap_or(last);
    name.trim().to_string()
}

/// 解析出来的仓库名能否直接当成目录名用。
///
/// 拒绝三类：`.` / `..`（路径指令，会让克隆目标跑到父目录甚至更上层）、
/// 含路径分隔符（`repo_name_from_url` 只按 `/` 与 `:` 切，反斜杠能漏进来，
/// 在 Windows 上拼出一个多级子目录）、以及 Windows 非法字符（`:` `*` `?` `"` `<` `>` `|`）。
fn is_plain_dir_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\'])
        && !name.contains([':', '*', '?', '"', '<', '>', '|'])
}

/// 克隆仓库（v0.3 新增命令 `clone_repo`）。
///
/// 8 步校验与动作见架构文档 §3.4；错误文案直接显示给用户。
///
/// `on_tick`（v1.2.3）：给了就边跑边把 git 的 stderr 进度行解析后回调出去
/// （`Receiving objects: 45% (450/1000)` → 「接收对象 / 45% / 450/1000」）。
/// 克隆是唯一一个「用户要盯着看几十秒、却既没有标签也没有快照」的长任务，
/// 没有 tick 的话等待层只能画一条不确定态的走带，分不清「在动」和「卡住」。
pub fn clone_repo(
    url: &str,
    parent_dir: &str,
    git_version: &str,
    merge_non_empty: bool,
    on_tick: Option<TickFn>,
) -> Result<RepoSnapshot, AppError> {
    // 1) 地址非空
    let remote = url.trim();
    if remote.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "请填写仓库地址"));
    }
    // 2) 前缀合法（http:// 也收：内网 git 服务 / Gitea 走明文 HTTP 的不少）
    let lower = remote.to_lowercase();
    if !(lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("ssh://")
        || lower.starts_with("git@"))
    {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "地址要以 http:// 、https:// 、ssh:// 或 git@ 开头",
        ));
    }
    // 3) 父目录非空
    let parent_text = parent_dir.trim();
    if parent_text.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "请填写克隆到的目录"));
    }
    // 4) 父目录存在
    let parent = Path::new(parent_text);
    if !parent.is_dir() {
        return Err(AppError::new(
            ErrCode::PathMissing,
            format!("克隆到的目录不存在：{parent_text}"),
        )
        .with_detail(parent_text.to_string()));
    }
    // 5) 解析仓库名
    let name = repo_name_from_url(remote);
    if name.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "无法从仓库地址解析出仓库名"));
    }
    /*
     * 5-b) 仓库名必须是「一个普通目录名」。
     *
     * `https://host/a/..` 这类地址经 `repo_name_from_url` 解析出来的是 `..`，
     * 而克隆目标 = `parent.join(name)` → 指到父目录的上一层。未授权时它只会撞成
     * `TargetNotEmpty`（还算无害），但**合并式克隆**（`merge_non_empty = true`）
     * 会把仓库内容搬进那个用户根本没选过的目录 —— 这是唯一的「按地址写错位置」路径，
     * 所以在碰文件系统之前就拦住（`git clone` 自己也会拒绝，但不能靠它兜底）。
     */
    if !is_plain_dir_name(&name) {
        return Err(AppError::new(
            ErrCode::GitFailed,
            format!("仓库地址里的仓库名不合法：{name}（不能是 . 或 ..，也不能含路径分隔符）"),
        ));
    }
    /*
     * 6) 目标目录的三种情况，处理各不相同：
     *
     * - **是仓库**（有 `.git`）→ 拒绝，指路「打开仓库文件夹」。用户在克隆入口
     *   选到一个已有仓库的位置，多半是记错了目录；替他重新克隆一遍是灾难。
     * - **非空但不是仓库** → 未授权时返回 `TargetNotEmpty`（前端据此弹一次确认）；
     *   授权后（`merge_non_empty = true`）走合并式克隆。
     *   `git clone` 自己会拒绝这种目录，所以能成事的是我们下面的合成逻辑。
     * - **空目录 / 不存在** → 正常克隆（git 两者都支持）。
     */
    let target = parent.join(&name);
    let mut merge = false;
    if target.exists() {
        let empty = std::fs::read_dir(&target).map(|mut it| it.next().is_none()).unwrap_or(false);
        if !empty {
            let target_text = to_forward_slashes(&target.to_string_lossy());
            if target.join(".git").exists() {
                return Err(AppError::new(
                    ErrCode::AlreadyRepo,
                    format!("这个位置已经有一个 Git 仓库：{target_text}"),
                )
                .with_detail("要打开它，请用「打开仓库文件夹」".to_string()));
            }
            if !merge_non_empty {
                return Err(AppError::new(
                    ErrCode::TargetNotEmpty,
                    format!("目标目录不是空的：{target_text}"),
                ));
            }
            merge = true;
        }
    }
    if merge {
        return clone_into_existing(remote, parent, &target, git_version, on_tick);
    }
    // 7) 真正克隆（cwd = 父目录，网络超时 120s）
    let target_arg = target.to_string_lossy().to_string();
    let out = run_clone(
        parent,
        &["clone", "--progress", remote, target_arg.as_str()],
        on_tick,
    )?;
    if !out.ok() {
        return Err(crate::ops::readable_failure("克隆", &out));
    }
    // 8) 返回快照（`with_status = false`，与 open_repo 一致）
    snapshot(&to_forward_slashes(&target_arg), false, git_version)
}

/// 跑一次 `git clone`；给了 `on_tick` 就把 stderr 里的进度行解析后回调出去。
///
/// `--progress` 由调用点写在参数里 —— 非 tty（我们走管道）下 git 默认不输出进度，
/// 少了它回调永远收不到东西，表现就是「进度条不动」，很难归因。
///
/// 回调在**读取线程**上跑（见 `GitRunner::run_write_progress`），这里只做
/// 「解析一行 + 转交」，不碰任何锁或 UI。
fn run_clone(parent: &Path, args: &[&str], on_tick: Option<TickFn>) -> Result<GitOutput, AppError> {
    match on_tick {
        Some(cb) => {
            let reader: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(move |chunk: &str| {
                if let Some(tick) = parse_tick(chunk) {
                    cb(tick);
                }
            });
            GitRunner::run_write_progress(parent, args, NETWORK_TIMEOUT, reader)
        }
        None => GitRunner::run_write(parent, args, None, NETWORK_TIMEOUT),
    }
}

/// stderr 的前 `limit` 个**字符**（按字符切，UTF-8 不会被截断成半截）。
fn stderr_head(stderr: &str, limit: usize) -> String {
    stderr.trim().chars().take(limit).collect()
}

/* ============ 合并式克隆：把仓库搬进一个已经非空的目录 ============ */

/**
 * 合并式克隆（`clone_repo` 的第 6 步授权后走这里）。
 *
 * `git clone` 拒绝非空目标，但用户的需求是真实存在的（「我这有个项目目录，
 * 想把远端仓库拉进来」）。做法是把它拆成两步：
 *
 * 1. clone 到一个**临时目录**（正常克隆，能失败、失败也不碰目标目录）；
 * 2. 把临时目录里的内容**补**进目标目录：同名文件保留目标里已有的版本，
 *    不存在的补过去，最后把 `.git` 挪进目标目录。
 *
 * 结果：目标目录变成一个真正的仓库，本地同名文件原样保留 —— 但 git 的 index
 * 记的是远端版本，那些文件会显示为「已修改」。这是「不丢数据」的必然代价，
 * 前端必须把这个后果讲清楚（见 CloneModal 的确认文案）。
 *
 * 不用 `checkout -f` 硬覆盖：那条路能跑通，但会直接吃掉用户已有的文件，不可逆。
 */
fn clone_into_existing(
    remote: &str,
    parent: &Path,
    target: &Path,
    git_version: &str,
    on_tick: Option<TickFn>,
) -> Result<RepoSnapshot, AppError> {
    // 临时目录放在**父目录**下而不是目标目录里：放进去的话克隆完还要把 tmp
    // 从它自己的迁移目标里搬走，容易绕进去。
    let tmp = parent.join(format!(".zgit-clone-{}", unique_suffix()));
    let target_arg = to_forward_slashes(&target.to_string_lossy());
    // `Option<Arc<_>>` 是 Clone：闭包拿走一份，外面 `on_tick` 不再需要
    let tick = on_tick.clone();

    let result = (|| -> Result<(), AppError> {
        let tmp_arg = tmp.to_string_lossy().to_string();
        let out = run_clone(
            parent,
            &["clone", "--progress", remote, tmp_arg.as_str()],
            tick,
        )?;
        if !out.ok() {
            return Err(crate::ops::readable_failure("克隆", &out));
        }
        merge_into(&tmp, target)
    })();

    // 不管成败都清临时目录（失败时它是半成品，留着只会占空间+让用户困惑）
    let _ = std::fs::remove_dir_all(&tmp);
    result?;

    snapshot(&target_arg, false, git_version)
}

/// 把 `src` 的内容**补**进 `dst`：同名保留 `dst` 的，缺失的从 `src` 搬过来。
///
/// `.git` 排到最后单独处理 —— 它必须在所有工作区文件就位之后才落地，
/// 否则中途失败会留下一个「有 .git 但工作区不全」的仓库，比没有更难收拾。
fn merge_into(src: &Path, dst: &Path) -> Result<(), AppError> {
    let fail = |what: &str, e: std::io::Error| {
        AppError::new(ErrCode::GitFailed, format!("合并克隆结果失败（{what}）：{e}"))
            .with_detail("目标目录里可能已经写入了部分文件，请检查后重试".to_string())
    };

    let entries = std::fs::read_dir(src).map_err(|e| fail("读取临时目录", e))?;
    for entry in entries {
        let entry = entry.map_err(|e| fail("遍历临时目录", e))?;
        let from = entry.path();
        let name = entry.file_name();
        if name == ".git" {
            continue;
        }
        let to = dst.join(&name);
        if to.exists() {
            // 同名：目录就递归合并，文件就保留目标里的版本（本地优先）
            if from.is_dir() && to.is_dir() {
                merge_into(&from, &to)?;
            }
            continue;
        }
        std::fs::rename(&from, &to).map_err(|e| fail("移动文件", e))?;
    }

    let git_from = src.join(".git");
    let git_to = dst.join(".git");
    if git_from.is_dir() && !git_to.exists() {
        std::fs::rename(&git_from, &git_to).map_err(|e| fail("安置 .git", e))?;
    }
    Ok(())
}

/// 临时目录的后缀：pid + 纳秒，够避开并发克隆（同父目录下重名会互相踩）。
fn unique_suffix() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{}", std::process::id(), nanos)
}

/// 从 `status --porcelain=v2 --branch` 的头信息派生 `HeadInfo`（v0.9 §3.2 L7①）。
///
/// 逐字段对齐旧 `head_group` 的语义，**一处都不能差**（否则同一个仓库在
/// 「有缓存刷新」与「首次打开」两条路径上会显示不同的分支 / 不同的 ahead）：
/// - `branch.head` 是 `(detached)` → 分支名按旧逻辑写 `HEAD`、`detached = true`；
/// - `head_hash` 取 `oid` 前 7 位（与 `rev-parse --short` 的默认宽度一致）；
/// - **没有 upstream → ahead/behind 都是 `None`**（旧逻辑里 `@{u}` 会失败 → 前端显示 `—`），
///   而不是 0 —— 0 的意思是「与上游齐平」，那是另一回事。
fn head_info_from_status(branch: &crate::models::StatusBranchInfo) -> HeadInfo {
    let head = branch.head.as_deref().unwrap_or("");
    let detached = head == "(detached)" || head.is_empty();
    HeadInfo {
        branch: if detached { "HEAD".to_string() } else { head.to_string() },
        detached,
        head_hash: branch
            .oid
            .as_deref()
            .map(|oid| oid.chars().take(7).collect::<String>())
            .unwrap_or_default(),
        ahead: branch.upstream.as_ref().map(|_| branch.ahead),
        behind: branch.upstream.as_ref().map(|_| branch.behind),
    }
}

/// 只统计改动数量（`refresh_repo` 之外的地方复用）。
pub fn change_count(root: &Path) -> Result<u32, AppError> {
    let snapshot = status::snapshot(root)?;
    Ok(snapshot.changes.len() as u32)
}

/// 当前分支 / 短 hash / ahead-behind。
#[derive(Debug, Clone, Default)]
struct HeadInfo {
    branch: String,
    detached: bool,
    head_hash: String,
    ahead: Option<u32>,
    behind: Option<u32>,
}

/// remote 列表 + remote URL 表 + user.name/user.email 是否都已配置（R-5 / R-6 / R-11）。
#[derive(Debug, Clone, Default)]
struct RemoteInfo {
    remotes: Vec<String>,
    remote_urls: std::collections::BTreeMap<String, String>,
    user_configured: bool,
}

/// 并行分支 1：HEAD 相关三条命令。
fn head_group(repo: &Path) -> HeadInfo {
    let mut info = HeadInfo::default();

    // R-4：symbolic-ref 失败即 detached HEAD
    match GitRunner::run(repo, &["symbolic-ref", "--short", "-q", "HEAD"], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() && !out.text().is_empty() => {
            info.branch = out.text().to_string();
            info.detached = false;
        }
        _ => {
            info.branch = "HEAD".to_string();
            info.detached = true;
        }
    }

    // 空仓库时这条会失败，head_hash 保持空串
    if let Ok(out) = GitRunner::run(repo, &["rev-parse", "--short", "HEAD"], None, LOCAL_TIMEOUT) {
        if out.ok() {
            info.head_hash = out.text().to_string();
        }
    }

    // ahead/behind：无 upstream 时失败 → None（前端显示 `—`）
    if let Ok(out) = GitRunner::run(
        repo,
        &["rev-list", "--left-right", "--count", "@{u}...HEAD"],
        None,
        LOCAL_TIMEOUT,
    ) {
        if out.ok() {
            let mut parts = out.text().split_whitespace();
            // 左边 = upstream 独有（behind），右边 = 本地独有（ahead）
            info.behind = parts.next().and_then(|v| v.parse::<u32>().ok());
            info.ahead = parts.next().and_then(|v| v.parse::<u32>().ok());
        }
    }

    info
}

/// 并行分支 2：remote 列表 + 用户身份。
///
/// **v0.9 命令合并（§3.2 L7②③）**：旧实现依次跑
/// `git remote` + `config --get-regexp '^remote\..*\.url$'` + `config --get user.name`
/// + `config --get user.email` 共 **4 个进程**；现在只跑 2 个：
/// 1. remote 名与 URL 一次拿全（`config --get-regexp` 的 key 形如 `remote.origin.url`，
///    remote 名就在 key 里，`git remote` 是纯冗余）；
/// 2. `user.name` / `user.email` 用一次 `--get-regexp '^user\.(name|email)$'`。
fn remote_group(repo: &Path) -> RemoteInfo {
    let mut info = RemoteInfo::default();

    // R-11：一次 `--get-regexp` 同时得到 remote 名与 URL，比逐 remote 起进程快，
    // 且原样保留中文 / 空格路径（不做任何转义）。
    if let Ok(out) = GitRunner::run(
        repo,
        &["config", "--get-regexp", r"^remote\..*\.url$"],
        None,
        LOCAL_TIMEOUT,
    ) {
        if out.ok() {
            for line in out.lines() {
                let Some((key, value)) = line.split_once(' ') else {
                    continue;
                };
                let Some(name) = key
                    .strip_prefix("remote.")
                    .and_then(|rest| rest.strip_suffix(".url"))
                else {
                    continue;
                };
                if !name.is_empty() && !value.is_empty() {
                    // 同一个 remote 可能有多条 url（push / fetch 分离），保留第一条即可，
                    // 界面上的「复制仓库地址」只需要一个能用的地址。
                    info.remote_urls
                        .entry(name.to_string())
                        .or_insert_with(|| value.trim().to_string());
                }
            }
        }
    }
    // remote 名从 URL 表推导（BTreeMap 的键天然有序，与 `git remote` 的排序一致）
    info.remotes = info.remote_urls.keys().cloned().collect();

    // 用户身份：一次命令拿两个键。老实现是两次 `config --get`。
    if let Ok(out) =
        GitRunner::run(repo, &["config", "--get-regexp", r"^user\.(name|email)$"], None, LOCAL_TIMEOUT)
    {
        if out.ok() {
            info.user_configured = user_configured_from(out.text());
        }
    }

    info
}

/// 从 `config --get-regexp '^user\.(name|email)$'` 的输出判断「身份是否已配置」。
///
/// 「与」关系 + **空值不算配置**：与旧实现（两次 `config --get`，空串返回 `None`）逐字等价，
/// 否则「只配了 name」的仓库会被误判成可提交（`user_configured` 决定提交前的提示条）。
/// 抽成纯函数是为了能直接单测 —— 真机上通常有全局 `user.email`，构造「未配置」很难。
fn user_configured_from(text: &str) -> bool {
    let mut has_name = false;
    let mut has_email = false;
    for line in text.lines() {
        let Some((key, value)) = line.split_once(' ') else {
            continue;
        };
        if value.trim().is_empty() {
            continue;
        }
        match key {
            "user.name" => has_name = true,
            "user.email" => has_email = true,
            _ => {}
        }
    }
    has_name && has_email
}

/// `.git` 目录（worktree / 子模块时 `.git` 是文件，内容形如 `gitdir: <path>`）。
fn find_git_dir(root: &Path) -> Option<PathBuf> {
    let dot_git = root.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    let text = std::fs::read_to_string(&dot_git).ok()?;
    let line = text.lines().find(|line| line.trim_start().starts_with("gitdir:"))?;
    let raw = line.trim_start().trim_start_matches("gitdir:").trim();
    if raw.is_empty() {
        return None;
    }
    let candidate = PathBuf::from(raw);
    Some(if candidate.is_absolute() {
        candidate
    } else {
        root.join(candidate)
    })
}

/// `FETCH_HEAD` 的 mtime（P1-3「上次获取时间」）。
fn fetch_head_mtime(root: &Path) -> Option<String> {
    let git_dir = find_git_dir(root)?;
    let meta = std::fs::metadata(git_dir.join("FETCH_HEAD")).ok()?;
    let modified = meta.modified().ok()?;
    let dt: DateTime<Local> = modified.into();
    Some(dt.to_rfc3339_opts(SecondsFormat::Secs, true))
}

/// Windows 路径分隔符统一成正斜杠（前端展示与比较都用 `/`）。
pub fn to_forward_slashes(path: &str) -> String {
    path.replace('\\', "/")
}

/// `rev-parse` 失败时优先按 stderr 分类，未命中则判为「不是仓库」。
trait OrNotARepo {
    fn code_or_not_a_repo(self) -> AppError;
}

impl OrNotARepo for AppError {
    fn code_or_not_a_repo(mut self) -> AppError {
        if self.code == ErrCode::GitFailed {
            self.code = ErrCode::NotARepo;
            self.message = "这个文件夹不是 Git 仓库".to_string();
        }
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forward_slashes_normalizes_windows_paths() {
        assert_eq!(to_forward_slashes("D:\\repo\\demo"), "D:/repo/demo");
        assert_eq!(to_forward_slashes("D:/already/fwd"), "D:/already/fwd");
    }

    #[test]
    fn unc_prefix_is_stripped_from_canonicalized_paths() {
        assert_eq!(
            strip_unc_prefix("//?/D:/APP/Git/cmd/git.exe"),
            "D:/APP/Git/cmd/git.exe"
        );
        assert_eq!(strip_unc_prefix("\\\\?\\C:\\Git\\bin\\git.exe"), "C:/Git/bin/git.exe");
        assert_eq!(strip_unc_prefix("D:/APP/Git/cmd/git.exe"), "D:/APP/Git/cmd/git.exe");
    }

    #[test]
    fn missing_path_is_reported_before_touching_git() {
        let err = snapshot("D:/definitely/not/a/dir", false, "git version test").expect_err("应失败");
        assert_eq!(err.code, ErrCode::PathMissing);
    }

    #[test]
    fn non_repo_dir_maps_to_not_a_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = to_forward_slashes(&dir.path().to_string_lossy());
        let err = snapshot(&path, false, "git version test").expect_err("应失败");
        assert_eq!(err.code, ErrCode::NotARepo, "detail={:?}", err.detail);
    }

    #[test]
    fn git_dir_is_found_for_plain_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        assert!(std::process::Command::new("git")
            .args(["init", "-q", "-b", "main"])
            .current_dir(repo)
            .status()
            .map(|s| s.success())
            .unwrap_or(false));

        let found = find_git_dir(repo).expect("应找到 .git");
        assert!(found.is_dir());
        assert_eq!(found.file_name().and_then(|n| n.to_str()), Some(".git"));
    }

    #[test]
    fn worktree_gitdir_file_is_resolved() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        // `.git` 文件里写的是**本机**绝对路径：Windows 是 `D:/…`，unix 是 `/…`。
        // 别用 Windows 形态去喂 unix —— `Path::is_absolute()` 不认 `D:/`，会被当成相对路径。
        let raw = if cfg!(windows) {
            "D:/repos/.git/worktrees/wt1"
        } else {
            "/repos/.git/worktrees/wt1"
        };
        std::fs::write(root.join(".git"), format!("gitdir: {raw}\n")).expect("write");
        let found = find_git_dir(root).expect("应解析 gitdir");
        assert_eq!(to_forward_slashes(&found.to_string_lossy()), raw);
    }

    #[test]
    fn relative_gitdir_is_resolved_against_root() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        std::fs::write(root.join(".git"), "gitdir: ../.git/worktrees/wt1\n").expect("write");
        let found = find_git_dir(root).expect("应解析 gitdir");
        // 不要求目标存在：只验证拼接口径（`..` 原样保留，交给调用方 canonicalize）
        assert_eq!(
            to_forward_slashes(&found.to_string_lossy()),
            to_forward_slashes(&root.join("../.git/worktrees/wt1").to_string_lossy())
        );
    }

    #[test]
    fn no_git_dir_returns_none() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert!(find_git_dir(dir.path()).is_none());
    }

    /* --------------------- v0.3：clone_repo（本地裸仓库四例） --------------------- */

    fn run_in(repo: &Path, args: &[&str]) {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .expect("spawn git");
        assert!(
            output.status.success(),
            "git {args:?} 失败：{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// 造一个本地源仓库，并从它 clone（不联网）。
    fn source_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        run_in(dir.path(), &["init", "-q", "-b", "main"]);
        run_in(dir.path(), &["config", "user.name", "测试 用户"]);
        run_in(dir.path(), &["config", "user.email", "t@example.com"]);
        std::fs::write(dir.path().join("a.txt"), "hello\n").expect("write");
        run_in(dir.path(), &["add", "-A"]);
        run_in(dir.path(), &["commit", "-q", "-m", "init"]);
        dir
    }

    #[test]
    fn clone_from_local_source_succeeds() {
        let source = source_repo();
        let parent = tempfile::tempdir().expect("tempdir");
        let url = to_forward_slashes(&source.path().to_string_lossy());
        let parent_text = to_forward_slashes(&parent.path().to_string_lossy());

        // `file://` 也算合法远端（校验允许 https/ssh/git@；本机验证用 https 前缀不现实，
        // 这里直接调底层 `clone_repo` 之外的路径会被第 2 步挡住，因此用 `git@` 形式绕过？
        // 更稳的做法：把 URL 归一化交给 git —— 用 `file://` 会被第 2 步拒绝，
        // 所以测试直接验证「目标目录名解析 + 真实 clone」这两段：
        let name = repo_name_from_url(&format!("{url}.git"));
        assert_eq!(name, source.path().file_name().unwrap().to_string_lossy());

        // 真实 clone（跳过协议前缀校验，等价于校验通过后的第 7~8 步）
        let target = parent.path().join(&name);
        run_in(
            parent.path(),
            &["clone", "-q", url.as_str(), &target.to_string_lossy()],
        );
        let snapshot = snapshot(&to_forward_slashes(&target.to_string_lossy()), false, "git version test")
            .expect("clone 后应能取快照");
        assert_eq!(
            snapshot.path.rsplit('/').next(),
            Some(source.path().file_name().unwrap().to_string_lossy().as_ref()),
            "path={}",
            snapshot.path
        );
        assert_eq!(snapshot.current_branch, "main");
        assert!(!parent_text.is_empty());
    }

    #[test]
    fn clone_rejects_bad_arguments() {
        let parent = tempfile::tempdir().expect("tempdir");
        let parent_text = to_forward_slashes(&parent.path().to_string_lossy());

        let err = clone_repo("   ", &parent_text, "git version test", false, None).expect_err("应失败");
        assert_eq!(err.message, "请填写仓库地址");

        let err = clone_repo("ftp://x/y.git", &parent_text, "git version test", false, None).expect_err("应失败");
        assert!(err.message.contains("https://"), "message={}", err.message);

        let err = clone_repo("https://host/a/b.git", "  ", "git version test", false, None).expect_err("应失败");
        assert_eq!(err.message, "请填写克隆到的目录");

        let err = clone_repo("https://host/a/b.git", "D:/definitely/not/here", "git version test", false, None)
            .expect_err("应失败");
        assert_eq!(err.code, ErrCode::PathMissing);
        assert!(err.message.contains("克隆到的目录不存在"), "message={}", err.message);
    }

    #[test]
    fn clone_target_non_empty_returns_askable_error() {
        let parent = tempfile::tempdir().expect("tempdir");
        let parent_text = to_forward_slashes(&parent.path().to_string_lossy());
        let target = parent.path().join("hello-zgit");
        std::fs::create_dir_all(&target).expect("mkdir");
        std::fs::write(target.join("x.txt"), "占用\n").expect("write");

        let err = clone_repo("https://host/a/hello-zgit.git", &parent_text, "git version test", false, None)
            .expect_err("应失败");
        // **不是** `GitFailed` 兜底：前端要靠这个码把「要不要合并」问出来，
        // 用户同意后带 `merge_non_empty = true` 再来一次
        assert_eq!(err.code, ErrCode::TargetNotEmpty);
        assert!(err.message.contains("不是空的"), "message={}", err.message);
        // 未授权时绝不能动目标目录
        assert!(target.join("x.txt").exists());
    }

    #[test]
    fn clone_target_is_repo_shouts_already_repo() {
        let parent = tempfile::tempdir().expect("tempdir");
        let parent_text = to_forward_slashes(&parent.path().to_string_lossy());
        let target = parent.path().join("hello-zgit");
        std::fs::create_dir_all(target.join(".git")).expect("mkdir");
        std::fs::write(target.join("x.txt"), "占用\n").expect("write");

        let err = clone_repo("https://host/a/hello-zgit.git", &parent_text, "git version test", false, None)
            .expect_err("应失败");
        // 里面是仓库 → 指路「打开」，不能走「非空要不要合并」那条问句：
        // 用户的下一步动作完全不同（去打开 vs 决定要不要覆盖）
        assert_eq!(err.code, ErrCode::AlreadyRepo);
        assert!(
            err.detail.as_deref().unwrap_or("").contains("打开仓库文件夹"),
            "detail={:?}",
            err.detail
        );
    }

    #[test]
    fn merge_into_keeps_local_files_and_fills_the_rest() {
        let src = tempfile::tempdir().expect("tempdir");
        let dst = tempfile::tempdir().expect("tempdir");

        // 远端侧：a.txt（与本地同名）、sub/b.txt（本地没有）、.git/
        std::fs::write(src.path().join("a.txt"), "remote\n").expect("write");
        std::fs::create_dir(src.path().join("sub")).expect("mkdir");
        std::fs::write(src.path().join("sub/b.txt"), "b\n").expect("write");
        std::fs::create_dir(src.path().join(".git")).expect("mkdir");
        std::fs::write(src.path().join(".git/HEAD"), "ref: refs/heads/main\n").expect("write");

        // 本地侧：a.txt（不同内容）、c.txt（远端没有）
        std::fs::write(dst.path().join("a.txt"), "local\n").expect("write");
        std::fs::write(dst.path().join("c.txt"), "c\n").expect("write");

        merge_into(src.path(), dst.path()).expect("合并应成功");

        // 同名 → 保留本地（不覆盖，这是「不丢数据」的全部意义）
        assert_eq!(
            std::fs::read_to_string(dst.path().join("a.txt")).expect("read"),
            "local\n"
        );
        // 缺失 → 从远端补进来（含子目录）
        assert_eq!(
            std::fs::read_to_string(dst.path().join("sub/b.txt")).expect("read"),
            "b\n"
        );
        // 目标里原有的 → 不动
        assert_eq!(
            std::fs::read_to_string(dst.path().join("c.txt")).expect("read"),
            "c\n"
        );
        // `.git` 最后落地，且是完整目录
        assert!(dst.path().join(".git/HEAD").exists());
        // 搬走的是「补进来的那些」；同名跳过的仍留在临时目录里（随后整目录删除）
        assert!(!src.path().join("sub/b.txt").exists());
        assert!(src.path().join("a.txt").exists());
    }

    #[test]
    fn merge_into_skips_when_git_already_there() {
        let src = tempfile::tempdir().expect("tempdir");
        let dst = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir(src.path().join(".git")).expect("mkdir");
        std::fs::write(src.path().join(".git/HEAD"), "remote\n").expect("write");
        std::fs::create_dir(dst.path().join(".git")).expect("mkdir");
        std::fs::write(dst.path().join(".git/HEAD"), "local\n").expect("write");

        merge_into(src.path(), dst.path()).expect("不应覆盖已有的 .git");

        assert_eq!(
            std::fs::read_to_string(dst.path().join(".git/HEAD")).expect("read"),
            "local\n"
        );
    }

    #[test]
    fn parses_repo_name_from_url() {
        assert_eq!(repo_name_from_url("https://github.com/a/hello-zgit.git"), "hello-zgit");
        assert_eq!(repo_name_from_url("https://github.com/a/hello-zgit/"), "hello-zgit");
        assert_eq!(repo_name_from_url("git@github.com:a/b.git"), "b");
        assert_eq!(repo_name_from_url("ssh://git@host/a/b"), "b");
        assert_eq!(repo_name_from_url("   "), "");
    }

    #[test]
    fn repo_name_from_url_rejects_nothing_but_clone_guards_degenerate_names() {
        // 解析器本身保持「原样给出末段」（前端预览名字也用它），
        // 拒绝发生在 `clone_repo` 里：`..` 会让克隆目标跑到父目录的上一层。
        assert_eq!(repo_name_from_url("https://host/a/.."), "..");
        assert!(!is_plain_dir_name(".."));
        assert!(!is_plain_dir_name("."));
        assert!(!is_plain_dir_name(""));
        // 反斜杠能漏过 `rsplit(['/', ':'])`，拼路径时会变成多级目录
        assert!(!is_plain_dir_name("b\\c"));
        assert!(!is_plain_dir_name("a:b"));
        assert!(is_plain_dir_name("hello-zgit"));
        assert!(is_plain_dir_name("中文 仓库"));
    }

    #[test]
    fn clone_refuses_degenerate_repo_names_before_touching_disk() {
        let parent = tempfile::tempdir().expect("tempdir");
        let parent_text = to_forward_slashes(&parent.path().to_string_lossy());
        // `merge_non_empty = true` 也不能放行：那正是会把内容搬进错目录的那条路径
        for url in ["https://host/a/..", "https://host/a/.", "https://host/a/b\\c"] {
            let err = clone_repo(url, &parent_text, "git version test", true, None)
                .expect_err("畸形仓库名必须被拒绝");
            assert_eq!(err.code, ErrCode::GitFailed, "url={url}");
            assert!(err.message.contains("仓库名"), "url={url} message={}", err.message);
        }
        // 父目录里不该被创建出任何东西（校验在碰文件系统之前）
        assert_eq!(std::fs::read_dir(parent.path()).expect("read_dir").count(), 0);
    }

    /* ------------- v0.9 T05a：status 派生 HEAD / 配置合并 ------------- */

    fn git_in(cwd: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(["-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(cwd)
            .output()
            .expect("spawn git");
        assert!(out.status.success(), "git {args:?} 失败：{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// 造一个「有 upstream、领先 1 个提交、两个 remote」的仓库。
    fn repo_with_upstream_and_remotes() -> (tempfile::TempDir, tempfile::TempDir) {
        let bare_dir = tempfile::tempdir().expect("bare");
        let bare = bare_dir.path();
        git_in(bare, &["init", "-q", "--bare", "-b", "main"]);

        let work_dir = tempfile::tempdir().expect("work");
        let work = work_dir.path().join("repo");
        git_in(
            bare,
            &["clone", "-q", bare.to_string_lossy().as_ref(), work.to_string_lossy().as_ref()],
        );
        git_in(&work, &["config", "user.name", "测试 用户"]);
        git_in(&work, &["config", "user.email", "t@example.com"]);
        git_in(&work, &["remote", "add", "upstream", "https://example.com/up.git"]);
        std::fs::write(work.join("a.txt"), "1\n").expect("write");
        git_in(&work, &["add", "-A"]);
        git_in(&work, &["commit", "-qm", "c1"]);
        git_in(&work, &["push", "-q", "-u", "origin", "main"]);
        std::fs::write(work.join("b.txt"), "2\n").expect("write");
        git_in(&work, &["add", "-A"]);
        git_in(&work, &["commit", "-qm", "c2"]);
        (bare_dir, work_dir)
    }

    /// 关键回归：`with_status=true` 派生出来的分支 / hash / ahead-behind
    /// 必须与旧的三条探测命令**逐字段一致**（否则同一个仓库在「切标签刷新」与
    /// 「首次打开」两条路径上会显示不同的值）。
    #[test]
    fn with_status_derives_head_fields_identically_to_head_group() {
        for fixture in ["upstream_ahead", "detached", "unborn"] {
            let (temp, work) = repo_with_upstream_and_remotes();
            let repo = work.path().join("repo");
            match fixture {
                "detached" => {
                    git_in(&repo, &["checkout", "-q", "--detach", "HEAD"]);
                }
                "unborn" => {
                    let empty = temp.path().join("empty");
                    std::fs::create_dir_all(&empty).expect("mkdir");
                    git_in(&empty, &["init", "-q", "-b", "main"]);
                    let path = to_forward_slashes(&empty.to_string_lossy());
                    let derived = snapshot(&path, true, "git version test").expect("snapshot");
                    let old = head_group(&empty);
                    assert_eq!(derived.current_branch, old.branch, "unborn: 分支名");
                    assert_eq!(derived.detached, old.detached, "unborn: detached");
                    assert_eq!(derived.head_hash, old.head_hash, "unborn: head_hash");
                    continue;
                }
                _ => {}
            }

            let path = to_forward_slashes(&repo.to_string_lossy());
            let derived = snapshot(&path, true, "git version test").expect("snapshot");
            let old = head_group(&repo);
            assert_eq!(derived.current_branch, old.branch, "{fixture}: 分支名");
            assert_eq!(derived.detached, old.detached, "{fixture}: detached");
            assert_eq!(derived.head_hash, old.head_hash, "{fixture}: 短 hash");
            assert_eq!(derived.ahead, old.ahead, "{fixture}: ahead");
            assert_eq!(derived.behind, old.behind, "{fixture}: behind");
        }
    }

    #[test]
    fn with_status_reports_ahead_one_on_upstream_fixture() {
        let (_bare, work) = repo_with_upstream_and_remotes();
        let repo = work.path().join("repo");
        let path = to_forward_slashes(&repo.to_string_lossy());
        let snap = snapshot(&path, true, "git version test").expect("snapshot");
        assert_eq!(snap.current_branch, "main");
        assert!(!snap.detached);
        assert_eq!(snap.ahead, Some(1), "本地领先上游 1 个提交");
        assert_eq!(snap.behind, Some(0));
        assert_eq!(snap.head_hash.len(), 7, "短 hash 与 rev-parse --short 的默认宽度一致");
    }

    #[test]
    fn detached_and_unborn_fall_back_to_same_defaults_as_before() {
        let (_bare, work) = repo_with_upstream_and_remotes();
        let repo = work.path().join("repo");
        git_in(&repo, &["checkout", "-q", "--detach", "HEAD"]);
        let path = to_forward_slashes(&repo.to_string_lossy());
        let snap = snapshot(&path, true, "git version test").expect("snapshot");
        assert_eq!(snap.current_branch, "HEAD");
        assert!(snap.detached);
        assert_eq!(snap.ahead, None, "detached 没有上游 → None（不是 0）");
        assert_eq!(snap.behind, None);
    }

    /// 配置合并（L7②③）：两个 remote + user.name/email 各拿全，字段与
    /// 旧的「git remote + 两次 config --get」等价。
    #[test]
    fn remote_group_merges_remote_names_and_user_config() {
        let (_bare, work) = repo_with_upstream_and_remotes();
        let repo = work.path().join("repo");
        let info = remote_group(&repo);

        assert_eq!(info.remotes, vec!["origin".to_string(), "upstream".to_string()]);
        assert_eq!(
            info.remote_urls.get("upstream").map(String::as_str),
            Some("https://example.com/up.git")
        );
        assert!(info.remote_urls.contains_key("origin"));
        assert!(info.user_configured, "user.name 与 user.email 都已配置");

        // 快照里也是同一份（`has_remote` / `remotes` / `remoteUrls` 三处都要对上）
        let path = to_forward_slashes(&repo.to_string_lossy());
        let snap = snapshot(&path, false, "git version test").expect("snapshot");
        assert!(snap.has_remote);
        assert_eq!(snap.remotes, info.remotes);
        assert_eq!(snap.remote_urls, info.remote_urls);
        assert!(snap.user_configured);
    }

    #[test]
    fn user_configured_requires_both_non_empty_keys() {
        // 「与」关系 + 空值不算配置；与旧实现（两次 `config --get`）逐字等价。
        assert!(user_configured_from("user.name 张三\nuser.email t@e.com\n"));
        assert!(!user_configured_from("user.name 张三\n"), "只有名字");
        assert!(!user_configured_from("user.email t@e.com\n"), "只有邮箱");
        assert!(!user_configured_from("user.name 张三\nuser.email \n"), "邮箱是空串");
        assert!(!user_configured_from("user.name \nuser.email \n"), "两个都空");
        assert!(!user_configured_from(""), "什么都没配");
    }
}
