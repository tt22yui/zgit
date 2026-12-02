//! SVN 检出（`clone_svn`：把远端地址拉成一个工作副本）。
//!
//! **为什么单独一块**：Git 的 `clone_repo` 是 `crate::git` 的领域逻辑（还会先 `ensure_git`），
//! 工作副本的「克隆」是 `svn checkout`，两者只有「选目录 + 建目录 + 取快照」这三步同形。
//! docs/14 §2 的硬约束是 `crate::svn` 不许出现 `crate::git`，所以这里另写一份，
//! **不复制 git 的校验表**：svn 没有 `.git`、没有 `--separate-git-dir`，判断项也少。
//!
//! 与 git 侧的语义对齐点（前端同一张弹窗，不能一边一个说法）：
//! - 目标目录**已是仓库** → `ALREADY_REPO`（`.git` 或 `.svn` 都算）；
//! - 目标目录**非空但不是仓库** → 未授权时 `TARGET_NOT_EMPTY`，授权后走「检出到临时目录
//!   再合并」—— 同名文件保留本地那份，和 git 的合并式克隆同一后果（会显示为「已修改」）；
//! - 成功后返回 `RepoSnapshot`（`vcs:"svn"`），前端 `addTab` 与新标签走同一条路。

use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::error::{AppError, ErrCode};
use crate::model::models::RepoSnapshot;

use super::runner::SvnRunner;

/// 检出允许的地址前缀（大小写不敏感）。
///
/// `http(s)` 是**故意收进来**的：企业内网的 svn 常用 Apache/`mod_dav_svn`，
/// 用户粘过来的就是 `http://host/svn/repo`。`file://` 也收 —— svn 原生支持，
/// 手工建的本地仓库（`svnadmin create`）用户第一反应就是拿它试。
const SVN_SCHEMES: [&str; 5] = ["svn://", "svn+ssh://", "http://", "https://", "file://"];

/// `svn checkout` 的地址前缀校验。
pub fn is_svn_url(url: &str) -> bool {
    let lower = url.trim().to_lowercase();
    SVN_SCHEMES.iter().any(|scheme| lower.starts_with(scheme))
}

/// 从地址解析目录名（与 git 侧 `repo_name_from_url` 同一口径，但不去 `.git`）。
///
/// `https://host/svn/repo/trunk/` → `trunk`；`svn://host/repo` → `repo`。
pub fn wc_dir_name(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    let last = trimmed.rsplit(['/', ':']).next().unwrap_or("");
    last.trim().to_string()
}

/// 这个名字能不能直接当目录名（不许路径指令 / 分隔符 / Windows 非法字符）。
fn is_plain_dir_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\'])
        && !name.contains([':', '*', '?', '"', '<', '>', '|'])
}

/// 检出工作副本。
///
/// 参数语义与 `commands::clone_svn` 一一对应；失败信息直接给用户看。
pub fn checkout(url: &str, parent_dir: &str, merge_non_empty: bool) -> Result<RepoSnapshot, AppError> {
    // 1) 地址
    let remote = url.trim();
    if remote.is_empty() {
        return Err(AppError::new(ErrCode::SvnFailed, "请填写仓库地址"));
    }
    if !is_svn_url(remote) {
        return Err(AppError::new(
            ErrCode::SvnFailed,
            "SVN 地址要以 svn:// 、svn+ssh:// 、http:// 或 https:// 开头",
        ));
    }
    // 2) 父目录
    let parent_text = parent_dir.trim();
    if parent_text.is_empty() {
        return Err(AppError::new(ErrCode::SvnFailed, "请填写克隆到的目录"));
    }
    let parent = Path::new(parent_text);
    if !parent.is_dir() {
        return Err(AppError::path_missing(parent_text));
    }
    // 3) 目录名
    let name = wc_dir_name(remote);
    if name.is_empty() {
        return Err(AppError::new(ErrCode::SvnFailed, "无法从仓库地址解析出目录名"));
    }
    if !is_plain_dir_name(&name) {
        return Err(AppError::new(
            ErrCode::SvnFailed,
            format!("仓库地址里的目录名不合法：{name}（不能是 . 或 ..，也不能含路径分隔符）"),
        ));
    }
    // 4) 目标目录三种情况（与 git clone 同口径）
    let target = parent.join(&name);
    let target_text = forward(&target);
    let mut merge = false;
    if target.exists() {
        let empty = fs::read_dir(&target).map(|mut it| it.next().is_none()).unwrap_or(false);
        if !empty {
            if target.join(".svn").exists() || target.join(".git").exists() {
                return Err(AppError::new(
                    ErrCode::AlreadyRepo,
                    format!("这个位置已经是一个仓库：{target_text}"),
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
        return checkout_into_existing(remote, parent, &target);
    }
    // 5) 真正检出（cwd = 父目录，网络 300s 档）
    run_checkout(parent, remote, &target_text)?;
    super::info::open_snapshot(&target_text)
}

/// `svn checkout <url> <target>`；失败按 svn 的 stderr 分类。
fn run_checkout(cwd: &Path, remote: &str, target: &str) -> Result<(), AppError> {
    // `--non-interactive` 由 `SvnRunner` 统一加，调用方没有漏掉的机会
    let out = SvnRunner::run_write(cwd, &["checkout", remote, target], super::NETWORK_TIMEOUT)?;
    if !out.ok() {
        return Err(SvnRunner::failure("检出", &out));
    }
    Ok(())
}

/// 合并式检出：先检到临时目录，再「同名保留本地、其余补进来」。
///
/// 与 git 侧 `clone_into_existing` 同一套做法与同一后果：`svn checkout` 本身也拒绝
/// 覆盖已有文件（E155000），所以合成是唯一不丢本地内容的路。
fn checkout_into_existing(remote: &str, parent: &Path, target: &Path) -> Result<RepoSnapshot, AppError> {
    let tmp = parent.join(format!(".zgit-svn-{}", unique_suffix()));
    let tmp_text = forward(&tmp);
    let result = (|| -> Result<(), AppError> {
        run_checkout(parent, remote, &tmp_text)?;
        merge_into(&tmp, target)
    })();
    // 成功失败都清理临时目录（失败时它是半截工作副本，留着只会占地方）
    let _ = fs::remove_dir_all(&tmp);
    result?;
    super::info::open_snapshot(&forward(target))
}

/// 把 `from` 里的条目补进 `to`：同名保留 `to` 的版本，其余复制；最后把 `.svn` 挪过去。
fn merge_into(from: &Path, to: &Path) -> Result<(), AppError> {
    for entry in fs::read_dir(from).map_err(io_err)? {
        let entry = entry.map_err(io_err)?;
        let name = entry.file_name();
        let src = entry.path();
        let dst = to.join(&name);
        if dst.exists() {
            // 同名：两边都是目录才继续往下合并；文件一律保留本地那份
            if src.is_dir() && dst.is_dir() {
                merge_into(&src, &dst)?;
            }
            continue;
        }
        copy_recursive(&src, &dst)?;
    }
    // svn 1.7+ 的元数据只在根下一份，搬过去即可（路径是相对 WC 根的）
    let svn_dir = from.join(".svn");
    if svn_dir.is_dir() && !to.join(".svn").exists() {
        fs::rename(&svn_dir, to.join(".svn")).map_err(io_err)?;
    }
    Ok(())
}

fn copy_recursive(from: &Path, to: &Path) -> Result<(), AppError> {
    if from.is_dir() {
        fs::create_dir_all(to).map_err(io_err)?;
        for entry in fs::read_dir(from).map_err(io_err)? {
            let entry = entry.map_err(io_err)?;
            copy_recursive(&entry.path(), &to.join(entry.file_name()))?;
        }
        return Ok(());
    }
    fs::copy(from, to).map_err(io_err)?;
    Ok(())
}

fn io_err(e: std::io::Error) -> AppError {
    AppError::new(ErrCode::SvnFailed, "写入工作副本失败").with_detail(e.to_string())
}

/// 临时目录后缀（时间戳 + 进程内计数，够用且不引依赖）。
fn unique_suffix() -> String {
    static SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("{nanos}-{seq}")
}

fn forward(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// 测试用的临时目录（只在本模块的用例里建，跑完删）。
#[cfg(test)]
fn temp_workspace(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("zgit-svn-clone-{tag}-{}", unique_suffix()));
    let _ = fs::create_dir_all(&dir);
    dir
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scheme_detection_is_case_insensitive() {
        assert!(is_svn_url("SVN://host/repo"));
        assert!(is_svn_url("svn+ssh://user@host/repo"));
        assert!(is_svn_url("https://host/svn/repo"));
        assert!(is_svn_url("http://host/svn/repo"));
        assert!(is_svn_url("file:///D:/repo"));
        assert!(!is_svn_url("git@host:repo.git"));
    }

    #[test]
    fn dir_name_comes_from_last_segment() {
        assert_eq!(wc_dir_name("https://host/svn/repo/trunk/"), "trunk");
        assert_eq!(wc_dir_name("svn://host/repo"), "repo");
        assert_eq!(wc_dir_name("svn+ssh://user@host:3690/repo"), "repo");
    }

    #[test]
    fn rejects_path_tricks_as_dir_name() {
        assert!(!is_plain_dir_name(".."));
        assert!(!is_plain_dir_name("a/b"));
        assert!(!is_plain_dir_name("c:\\x"));
        assert!(is_plain_dir_name("trunk"));
    }

    #[test]
    fn empty_or_foreign_url_is_rejected_before_touching_fs() {
        let parent = temp_workspace("bad-url");
        let err = checkout("", &forward(&parent), false).unwrap_err();
        assert_eq!(err.message, "请填写仓库地址");
        let err = checkout("git@host:repo.git", &forward(&parent), false).unwrap_err();
        assert!(err.message.contains("svn://"), "got: {}", err.message);
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn existing_work_copy_is_rejected_as_already_repo() {
        let parent = temp_workspace("already");
        let target = parent.join("trunk");
        fs::create_dir_all(target.join(".svn")).unwrap();
        fs::write(target.join("a.txt"), "x").unwrap();
        let err = checkout("svn://example.com/repo/trunk", &forward(&parent), false).unwrap_err();
        assert_eq!(err.code, ErrCode::AlreadyRepo);
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn non_empty_target_needs_confirmation() {
        let parent = temp_workspace("nonempty");
        let target = parent.join("trunk");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("local.txt"), "keep me").unwrap();
        let err = checkout("svn://example.com/repo/trunk", &forward(&parent), false).unwrap_err();
        assert_eq!(err.code, ErrCode::TargetNotEmpty);
        let _ = fs::remove_dir_all(&parent);
    }
}
