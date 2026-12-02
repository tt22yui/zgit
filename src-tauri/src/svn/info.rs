//! 工作副本信息（`svn info --xml` + `svnversion` + `propget svn:externals -R` 三合一）。
//!
//! 为什么单独成文件（docs/13 §10）：`WcInfo` 是三条命令的合体，且被 open / status /
//! commit 三处调用；塞进 `probe.rs` 会让「探测」这个「不打开仓库」的轻动作
//! 背上属性扫描与网络。
//!
//! 一条实测约束写在最前面（docs/13 §11.1）：**退出码非 0 时绝不解析 stdout** ——
//! `svn info` 在非工作副本上退 1，stdout 里却已经有半截 `<?xml…?>\n<info>`。

use std::path::Path;

use crate::error::AppError;
use crate::model::models::WcInfo;

use super::runner::SvnRunner;

/// 读工作副本信息（`open_svn_wc` 的第一段）。
///
/// `path` 是**用户打开的那个目录**（可能是 WC 内的子目录）：先 `svn info` 拿
/// `<wcroot-abspath>`，之后的命令一律以 WC 根为 cwd（docs/14 D-2：向上找根）。
pub fn info(path: &str) -> Result<WcInfo, AppError> {
    let given = Path::new(path);
    if !given.is_dir() {
        return Err(AppError::path_missing(path));
    }

    let out = SvnRunner::run(given, &["info", "--xml"], super::LOCAL_TIMEOUT)?;
    if !out.ok() {
        // `E155007` → 分类成 `NotARepo`（docs/13 §11.6「沿用不新增」）
        return Err(SvnRunner::failure("info", &out));
    }

    let roots = super::xml::parse(&out.stdout);
    let entry = roots
        .first()
        .and_then(|r| r.child("entry"))
        .ok_or_else(|| AppError::new(crate::error::ErrCode::NotARepo, "").with_detail("svn info 的 XML 里没有 <entry>"))?;

    let wc_info = entry.child("wc-info");
    let wc_root = wc_info
        .map(|w| w.child_text("wcroot-abspath"))
        .unwrap_or("")
        .replace('\\', "/");
    let wc_root = if wc_root.is_empty() {
        // 极老 svn 不吐 `<wcroot-abspath>`：退回到「打开目录自己」
        path.replace('\\', "/")
    } else {
        wc_root
    };

    let repository = entry.child("repository");
    let commit = entry.child("commit");
    let relative_url = entry.child_text("relative-url").to_string();

    // svnversion：干净 `7` / 有改动 `3M` / 混合 `3:5M`
    let version_raw = svn_version_raw(Path::new(&wc_root));

    // externals：为空时**退出码也是 0**，只能判 stdout 是否为空（docs/13 §11.1）
    let externals_dirs = externals(Path::new(&wc_root));

    Ok(WcInfo {
        path: path.replace('\\', "/"),
        wc_root,
        url: entry.child_text("url").to_string(),
        branch_dir: branch_dir_from(&relative_url),
        relative_url,
        repo_root: repository.map(|r| r.child_text("root").to_string()).unwrap_or_default(),
        repo_uuid: repository.map(|r| r.child_text("uuid").to_string()).unwrap_or_default(),
        revision: entry.attr_u32("revision").unwrap_or(0),
        last_changed_rev: commit.and_then(|c| c.attr_u32("revision")).unwrap_or(0),
        last_changed_author: commit.map(|c| c.child_text("author").to_string()).unwrap_or_default(),
        last_changed_at: commit.map(|c| c.child_text("date").to_string()).unwrap_or_default(),
        mixed: version_raw.contains(':'),
        has_local_mods: version_raw.ends_with('M'),
        version_raw,
        svn_version: SvnRunner::version().unwrap_or_default(),
        externals_dirs,
    })
}

/// `svnversion` 原样输出（失败返回空串 —— 它是**辅助**信息，不该让整个打开动作失败）。
pub fn svn_version_raw(cwd: &Path) -> String {
    // `svnversion` 是**独立可执行文件**（不是 `svn` 的子命令），必须走 run_tool
    match SvnRunner::run_tool("svnversion", cwd, &[], super::LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out.text().replace(' ', ""),
        _ => String::new(),
    }
}

/// `svn propget svn:externals -R`：取每行首个 `=` 之前的本地路径。
///
/// 实测（docs/13 §11.1）：没有 externals 时**退出码也是 0**，所以不能靠退出码判断，
/// 只能判 stdout 是否为空。
fn externals(cwd: &Path) -> Vec<String> {
    let out = match SvnRunner::run(cwd, &["propget", "svn:externals", "-R"], super::LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out,
        _ => return Vec::new(),
    };
    let mut dirs = Vec::new();
    for line in out.stdout.lines() {
        let text = line.trim();
        if text.is_empty() {
            continue;
        }
        // 两种形态：`path - url@rev` 与 `path url@rev`（旧格式）
        let dir = text.split(['-', ' ']).next().unwrap_or("").trim();
        if !dir.is_empty() && !dirs.iter().any(|d: &String| d == dir) {
            dirs.push(dir.replace('\\', "/"));
        }
    }
    dirs
}

/// 由 `relative-url` 反推分支目录（docs/13 §11.3 的 `branchDir`）。
///
/// `^/trunk` → `trunk`；`^/branches/art-v2` → `branches/art-v2`；
/// `^/tags/v1.0` → `tags/v1.0`；`^/`（仓库根）→ `None`（降级，前端显示 WC 目录名）。
pub fn branch_dir_from(relative_url: &str) -> Option<String> {
    let trimmed = relative_url.trim();
    let rest = trimmed.strip_prefix("^/").unwrap_or_else(|| trimmed.strip_prefix('^').unwrap_or(""));
    let rest = rest.trim_matches('/');
    if rest.is_empty() {
        return None;
    }
    let mut parts = rest.split('/');
    let head = parts.next().unwrap_or("");
    match head {
        "trunk" | "branches" | "tags" => Some(rest.to_string()),
        _ => Some(rest.to_string()),
    }
}

/// 短名（与 `svn/refs.rs` 的剥前缀规则同一份实现，避免两处漂移）。
///
/// `trunk` → `trunk`；`branches/art-v2` → `art-v2`；`tags/v1.0` → `v1.0`。
pub fn short_branch_name(branch_dir: &str) -> String {
    for prefix in ["branches/", "tags/"] {
        if let Some(rest) = branch_dir.strip_prefix(prefix) {
            return rest.to_string();
        }
    }
    branch_dir.to_string()
}

/// 把「用户给的路径」解析成**工作副本根**（所有 svn 命令的 cwd）。
///
/// 快路径：目录里直接有 `.svn` 就是根（1.7+ 只有根带 `.svn`），省一次进程。
/// 慢路径：`svn info` 取 `<wcroot-abspath>`（docs/14 D-2：子目录要向上找根）。
/// 两条路径的**行为完全一致**，`.svn` 的存在性只是实现细节，不外泄成产品行为。
pub fn resolve_wc_root(path: &str) -> Result<std::path::PathBuf, AppError> {
    let given = std::path::Path::new(path);
    if !given.is_dir() {
        return Err(AppError::path_missing(path));
    }
    // 与 `probe` 的 ⓿ 步同一判据：**`.svn/wc.db` 文件**才算工作副本根。
    // 只判 `.svn` 目录存在会把「带空壳 .svn 的普通目录 / git 仓库」当成根，
    // 后面 `svn info` 必然 E155007（QA 复核 #6）。
    if given.join(".svn").join("wc.db").is_file() {
        return Ok(given.to_path_buf());
    }
    let info = info(path)?;
    Ok(std::path::PathBuf::from(info.wc_root))
}

/// 打开工作副本 → `RepoSnapshot`（`vcs = svn` + `wc`）。
///
/// 字段映射（Git 侧同名字段的 svn 语义）：
/// - `path` = **WC 根**（不是所选目录）；`name` = WC 根目录名；
/// - `gitVersion` 复用为 **svn 版本串**（`1.14.5`）—— 前端只把它当「工具版本」显示；
/// - `currentBranch` = 分支短名（`trunk` / `art-v2`）；
/// - `headHash` = `r<BASE revision>`（历史列表的 hash 也是 `rN`，两者同形）；
/// - `ahead` / `behind` = `None`（svn 没有 upstream 概念，F 区按 BASE/服务器两段显示）；
/// - `hasRemote` = false、`remotes` / `remoteUrls` 空（svn 的「远端」是仓库 URL，不是 remote 表）；
/// - `userConfigured` = true（svn 不在客户端配署名，它用服务端认证）；
/// - `worktreeClean` / `changeCount` 来自打开时的 status（M0 只要数字）。
pub fn open_snapshot(path: &str) -> Result<crate::model::models::RepoSnapshot, AppError> {
    use crate::model::models::{RepoSnapshot, Vcs};

    let info = info(path)?;
    let root = std::path::PathBuf::from(&info.wc_root);
    if !root.is_dir() {
        return Err(AppError::path_missing(&info.wc_root));
    }

    // 打开时读一次 status：`changeCount` / `worktreeClean` 要真值（首屏就用）
    let status = super::status::snapshot_listed(&root, false)?;
    /*
     * 必须与前端 `svnToStatus()` **同源**（QA #8）：那里会滤掉目录行（`ChangeList` 只渲染
     * 文件），所以这里也按「非目录」计数。否则 `addTab` 先把 raw 条数写进标签徽标、
     * 随后 `applyStatus` 用过滤后的条数覆盖 —— svn 下会看到徽标 5 → 3 跳一下
     * （Git 侧两者恒等，看不出来）。
     */
    let change_count = status.changes.iter().filter(|change| !change.is_dir).count() as u32;

    let name = root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| info.wc_root.clone());
    let current_branch = info
        .branch_dir
        .as_deref()
        .map(short_branch_name)
        .unwrap_or_else(|| name.clone());

    Ok(RepoSnapshot {
        path: info.wc_root.clone(),
        name,
        git_version: info.svn_version.clone(),
        current_branch,
        detached: false,
        head_hash: format!("r{}", info.revision),
        ahead: None,
        behind: None,
        has_remote: false,
        remotes: Vec::new(),
        remote_urls: Default::default(),
        last_fetch_at: None,
        user_configured: true,
        worktree_clean: change_count == 0,
        change_count,
        vcs: Vcs::Svn,
        wc: Some(info),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_branch_dir_from_relative_url() {
        assert_eq!(branch_dir_from("^/trunk").as_deref(), Some("trunk"));
        assert_eq!(branch_dir_from("^/branches/art-v2").as_deref(), Some("branches/art-v2"));
        assert_eq!(branch_dir_from("^/tags/v1.0").as_deref(), Some("tags/v1.0"));
        assert_eq!(branch_dir_from("^/"), None, "仓库根没有分支名，降级成 None");
        assert_eq!(branch_dir_from("").as_deref(), None);
    }

    #[test]
    fn shortens_branch_names() {
        assert_eq!(short_branch_name("trunk"), "trunk");
        assert_eq!(short_branch_name("branches/art-v2"), "art-v2");
        assert_eq!(short_branch_name("tags/v1.0"), "v1.0");
        // 分支目录自身嵌套时保留一层（docs/14 §7-10 的期望形态）
        assert_eq!(short_branch_name("branches/art/v2"), "art/v2");
    }

    /// 真实工作副本（存在才跑）：三条命令都要能落地成 `WcInfo`。
    #[test]
    fn reads_real_wc_when_present() {
        let _guard = crate::svn::fixture_guard();
        let wc = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tmp/svn-probe/wc");
        if !wc.is_dir() {
            return;
        }
        let info = info(&wc.to_string_lossy()).expect("svn info 应成功");
        assert!(info.wc_root.replace('\\', "/").to_lowercase().ends_with("svn-probe/wc"));
        assert!(info.url.starts_with("file:///"), "url 应是 file://，实际 {}", info.url);
        assert!(info.relative_url.starts_with('^'), "relative-url 应形如 ^/trunk");
        assert_eq!(info.branch_dir.as_deref(), Some("trunk"));
        assert!(!info.svn_version.is_empty(), "svn_version 不该为空");
        assert!(!info.version_raw.is_empty(), "svnversion 不该为空");
        assert!(info.revision >= 1, "BASE revision 应 >= 1");
    }
}
