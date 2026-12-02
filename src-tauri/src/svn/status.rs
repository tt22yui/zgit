//! `svn status --xml` → `SvnStatusSnapshot`（docs/13 §11.3 / §11.4）。
//!
//! 与 `git/status.rs` 的映射规则**完全相反**（那边是 porcelain v2），所以不共用任何
//! 代码 —— docs/13 §10 把理由写在文件清单里：「共用只会写出一堆 `if svn`」。
//!
//! 实测要点（docs/13 §11.1，写代码前必须知道的四条）：
//! 1. `<entry>` **没有 `kind` 属性** —— 目录与否只能靠 `fs::metadata` / 子路径前缀推；
//! 2. `path` 是**反斜杠**（`docs\readme.md`）—— 必须归一成正斜杠；
//! 3. `unversioned` 项**没有 `revision` 属性** → `revision = -1`；
//! 4. `-u` 时「落后」是条目内多一个 `<repos-status>`，服务器版本在 `<against revision>`。
//!
//! 还有一条非 XML 的补充：`size` / `mtimeMs` 不在 status 里，逐 entry 补一次
//! `fs::metadata`，取不到（`!` / `D`）落 `-1`。这两个字段只驱动 D-2 行尾那行小字，
//! **不参与能不能提交**（docs/13 §11.8 的取舍说明）。

use std::collections::BTreeSet;
use std::path::Path;

use crate::error::AppError;
use crate::model::models::{SvnChange, SvnLockInfo, SvnStatusSnapshot};

use super::runner::SvnRunner;

/// 读工作区状态。`with_server = true` 时加 `-u`（会联网，超时走 `NETWORK_TIMEOUT`）。
pub fn snapshot(cwd: &Path, with_server: bool) -> Result<SvnStatusSnapshot, AppError> {
    let timeout = if with_server { super::NETWORK_TIMEOUT } else { super::LOCAL_TIMEOUT };
    let args: Vec<&str> = if with_server {
        vec!["status", "--xml", "-u"]
    } else {
        vec!["status", "--xml"]
    };

    let out = SvnRunner::run(cwd, &args, timeout)?;
    if !out.ok() {
        return Err(SvnRunner::failure("status", &out));
    }

    let snapshot = parse_status(&out.stdout);

    // svnversion 与 status 同一时刻取一次，避免两次 IPC 之间漂移（docs/13 §11.3）
    let mut snapshot = snapshot;
    snapshot.wc_version = super::info::svn_version_raw(cwd);

    // size / mtime：逐 entry 补（取不到落 -1）
    let mut changes = snapshot.changes;
    for change in &mut changes {
        fill_size(change, cwd);
    }
    // conflictCopies：同目录下 `<path>.mine` / `.r<N>` 兄弟
    let existing: BTreeSet<String> = changes.iter().map(|c| c.path.clone()).collect();
    for index in 0..changes.len() {
        if changes[index].status != "C" && changes[index].item != "conflicted" {
            continue;
        }
        let base = changes[index].path.clone();
        let mut copies: Vec<String> = Vec::new();
        for sibling in &existing {
            if sibling == &base {
                continue;
            }
            if let Some(rest) = sibling.strip_prefix(&format!("{base}.")) {
                if rest == "mine" || (rest.starts_with('r') && rest[1..].chars().all(|c| c.is_ascii_digit())) {
                    copies.push(sibling.clone());
                }
            }
        }
        copies.sort();
        changes[index].conflict_copies = copies;
    }

    snapshot.changes = changes;
    /*
     * 未版本化**目录**要摊开成文件。
     *
     * `svn status` 只报 `? newdir` 一行，目录里的文件一条都不给（`--no-ignore` /
     * `--depth infinity` 都一样，实测 1.14.5）。而「未暂存」的口径是「所有未忽略的文件，
     * 包括新增的」—— 不摊开的话，用户新建一个目录、往里放几个文件，界面上只看到一行
     * 目录（还会被 `ChangeList` 滤掉），等于这批新文件在客户端里不存在。
     *
     * 忽略规则只认 `global-ignores`，理由见 `ignore.rs` 文件头；只有当真有未版本化目录时
     * 才去读配置，常见路径（工作区干净 / 只有文件改动）零额外 I/O。
     */
    expand_unversioned_dirs(&mut snapshot.changes, cwd);

    // staged 一律 false：后端不产出「已暂存」这个概念（docs/13 §11.4 末段）
    for change in &mut snapshot.changes {
        change.staged = false;
    }
    snapshot.unversioned_count = snapshot
        .changes
        .iter()
        .filter(|c| c.item == "unversioned" && c.conflict_copies.is_empty())
        .count() as u32;
    snapshot.pending_count = 0;
    Ok(snapshot)
}

/// 解析 `svn status --xml` 的正文（纯函数，单测直接吃字符串）。
pub fn parse_status(xml: &str) -> SvnStatusSnapshot {
    let roots = super::xml::parse(xml);
    let mut snapshot = SvnStatusSnapshot::default();
    let Some(status_root) = roots.first() else {
        return snapshot;
    };

    // `<against revision="4"/>`：服务器 revision（仅 -u）。
    // 实测它会出现在**两个位置**：`svn status -u --xml` 里在 `<target>` 之后、
    // `<status>` 的顶层（docs/13 §11.1 的样本就是这种）；个别版本放进 `<target>`。
    // 两处都认，取最后出现的那个。
    if let Some(against) = status_root.child("against") {
        snapshot.server_revision = against.attr_u32("revision");
    }
    for target in status_root.kids("target") {
        if let Some(against) = target.child("against") {
            snapshot.server_revision = against.attr_u32("revision");
        }
        for entry in target.kids("entry") {
            snapshot.changes.push(change_from_entry(entry));
        }
    }
    snapshot
}

fn change_from_entry(entry: &super::xml::Element) -> SvnChange {
    let path = entry.attr("path").unwrap_or("").replace('\\', "/");
    let wc = entry.child("wc-status");
    let item = wc.and_then(|w| w.attr("item")).unwrap_or("normal").to_string();
    let props = wc.and_then(|w| w.attr("props")).unwrap_or("none").to_string();
    let revision = wc.and_then(|w| w.attr_u32("revision")).map(|v| v as i64).unwrap_or(-1);
    let tree_conflicted = wc
        .and_then(|w| w.attr("tree-conflicted"))
        .map(|v| v == "true")
        .unwrap_or(false);

    // `<repos-status>`（仅 -u）：落后标记 + 他人持锁信息
    let repos = entry.child("repos-status");
    let out_of_date = repos.is_some();
    let lock = repos.and_then(|r| r.child("lock")).map(|lock| SvnLockInfo {
        owner: lock.child_text("owner").to_string(),
        comment: lock.child_text("comment").to_string(),
        created: lock.child_text("created").to_string(),
        token: lock.child_text("token").to_string(),
    });

    let status = letter_for(&item, &props, tree_conflicted);

    SvnChange {
        path,
        item,
        props,
        revision,
        status,
        staged: false,
        size: -1,
        mtime_ms: -1,
        is_dir: false,
        tree_conflicted,
        out_of_date,
        lock,
        conflict_copies: Vec::new(),
        add: None,
        del: None,
        binary: false,
    }
}

/// 单字母映射（docs/13 §11.4 的表，逐行照抄）。
///
/// `ignored` / `external` / `normal`（无属性改动）**不进列表** —— 调用方按
/// `status == ""` 过滤，所以这里给空串而不是硬塞一个字母。
pub fn letter_for(item: &str, props: &str, tree_conflicted: bool) -> String {
    if tree_conflicted || item == "conflicted" || props == "conflicted" {
        return "C".to_string();
    }
    match item {
        // 纯属性改动：item 是 normal，只有 props 变了
        "modified" => "M".to_string(),
        "added" | "replaced" => "A".to_string(),
        "deleted" | "missing" => "D".to_string(),
        "obstructed" => "!".to_string(),
        "unversioned" => "?".to_string(),
        "normal" if props == "modified" => "M".to_string(),
        // normal / ignored / external / incomplete / 未知 → 不进列表
        _ => String::new(),
    }
}

/// 把「未版本化目录」摊开成目录里的文件（不产生目录行 —— `ChangeList` 只渲染文件）。
///
/// 只在真有未版本化目录时才读忽略配置，并把规则复用给这一轮的所有目录。
fn expand_unversioned_dirs(changes: &mut Vec<SvnChange>, cwd: &Path) {
    let roots: Vec<String> = changes
        .iter()
        .filter(|change| change.item == "unversioned" && change.is_dir)
        .map(|change| change.path.clone())
        .collect();
    if roots.is_empty() {
        return;
    }
    let rules = super::ignore::IgnoreRules::load();
    let mut extra: Vec<SvnChange> = Vec::new();
    for root in roots {
        for (path, size, mtime_ms) in super::ignore::files_under(&cwd.join(&root), &root, &rules) {
            extra.push(SvnChange {
                path,
                item: "unversioned".to_string(),
                props: "none".to_string(),
                revision: -1,
                status: "?".to_string(),
                staged: false,
                size,
                mtime_ms,
                is_dir: false,
                tree_conflicted: false,
                out_of_date: false,
                lock: None,
                conflict_copies: Vec::new(),
                add: None,
                del: None,
                binary: false,
            });
        }
    }
    if extra.is_empty() {
        return;
    }
    changes.extend(extra);
    changes.sort_by(|a, b| a.path.cmp(&b.path));
}

/// 补 `size` / `mtime_ms` / `is_dir`（`fs::metadata`，取不到落 -1）。
fn fill_size(change: &mut SvnChange, cwd: &Path) {
    if change.path.is_empty() {
        return;
    }
    let full = cwd.join(&change.path);
    match std::fs::metadata(&full) {
        Ok(meta) => {
            change.size = meta.len() as i64;
            change.is_dir = meta.is_dir();
            change.mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(-1);
        }
        Err(_) => {
            // `!`（missing）/ `D`（deleted）取不到是**正常**的，不是错误
            change.size = -1;
            change.mtime_ms = -1;
            change.is_dir = false;
        }
    }
}

/// 读一次状态并只保留「进列表」的条目（`ignored` / `external` / 真 normal 被滤掉）。
pub fn snapshot_listed(cwd: &Path, with_server: bool) -> Result<SvnStatusSnapshot, AppError> {
    let mut snapshot = snapshot(cwd, with_server)?;
    snapshot.changes.retain(|c| !c.status.is_empty());
    snapshot.unversioned_count = snapshot
        .changes
        .iter()
        .filter(|c| c.item == "unversioned" && c.conflict_copies.is_empty())
        .count() as u32;
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// docs/13 §11.1 的真实样本（`svn status --xml`）。
    const SAMPLE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<status>
<target path=".">
<entry path="docs\readme.md">
<wc-status props="modified" item="normal" revision="3">
<commit revision="3"><author>JaneDoe</author><date>2026-11-30T01:18:52.629870Z</date></commit>
</wc-status>
</entry>
<entry path="untracked.txt">
<wc-status props="none" item="unversioned"></wc-status>
</entry>
<entry path="sub\b.txt">
<wc-status props="none" item="modified" revision="4"></wc-status>
</entry>
<entry path="skip.log">
<wc-status props="none" item="ignored"></wc-status>
</entry>
</target>
<against revision="4"/>
</status>"#;

    #[test]
    fn maps_real_sample_to_changes() {
        let snapshot = parse_status(SAMPLE);
        assert_eq!(snapshot.changes.len(), 4);
        assert_eq!(snapshot.server_revision, Some(4), "服务器 revision 来自 <against>");

        let readme = &snapshot.changes[0];
        assert_eq!(readme.path, "docs/readme.md", "反斜杠必须归一成正斜杠");
        assert_eq!(readme.item, "normal");
        assert_eq!(readme.props, "modified");
        assert_eq!(readme.status, "M", "纯属性改动也是 M（唯一靠 props 判的一档）");
        assert_eq!(readme.revision, 3);

        let untracked = &snapshot.changes[1];
        assert_eq!(untracked.status, "?");
        assert_eq!(untracked.revision, -1, "未版本化项没有 revision 属性");

        assert_eq!(snapshot.changes[2].status, "M");
        assert_eq!(snapshot.changes[2].path, "sub/b.txt");

        let ignored = &snapshot.changes[3];
        assert_eq!(ignored.status, "", "ignored 不进列表，字母留空串");
    }

    #[test]
    fn maps_letters_per_table() {
        assert_eq!(letter_for("modified", "none", false), "M");
        assert_eq!(letter_for("added", "none", false), "A");
        assert_eq!(letter_for("replaced", "none", false), "A");
        assert_eq!(letter_for("deleted", "none", false), "D");
        assert_eq!(letter_for("missing", "none", false), "D");
        assert_eq!(letter_for("conflicted", "none", false), "C");
        assert_eq!(letter_for("normal", "conflicted", false), "C");
        assert_eq!(letter_for("normal", "none", true), "C", "树冲突也是 C");
        assert_eq!(letter_for("unversioned", "none", false), "?");
        assert_eq!(letter_for("obstructed", "none", false), "!");
        assert_eq!(letter_for("normal", "none", false), "", "真 normal 不进列表");
    }

    #[test]
    fn with_server_marks_out_of_date() {
        let xml = r#"<status><target path=".">
<entry path="a.txt"><wc-status props="none" item="modified" revision="3"></wc-status>
<repos-status props="none" item="modified"><lock><owner>lisi</owner><comment>改这张图</comment><created>2026-11-30T02:00:00Z</created><token>opaquelocktoken:1</token></lock></repos-status>
</entry></target><against revision="5"/></status>"#;
        let snapshot = parse_status(xml);
        let change = &snapshot.changes[0];
        assert!(change.out_of_date, "条目内有 <repos-status> 即落后");
        let lock = change.lock.as_ref().expect("锁信息");
        assert_eq!(lock.owner, "lisi");
        assert_eq!(lock.comment, "改这张图");
        assert_eq!(snapshot.server_revision, Some(5));
    }

    /// 真实工作副本（存在才跑）：`svn status --xml` 能被解析成 DTO 且至少有一行。
    #[test]
    fn parses_real_wc_status_when_present() {
        let _guard = crate::svn::fixture_guard();
        let wc = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tmp/svn-probe/wc");
        if !wc.is_dir() {
            return;
        }
        let snapshot = snapshot_listed(&wc, false).expect("svn status 应成功");
        assert!(!snapshot.wc_version.is_empty(), "wcVersion 来自 svnversion");
        // 这份夹具当前实测：`A empty-dir` / `? newdir` / `! sub` / `? to-add.txt` /
        // `? untracked.txt`（会随时间变，所以按「至少有一行 + 每行的字母都在表内」断言，
        // 不钉死具体文件 —— 钉死了就会在别人动一下夹具之后变红）。
        assert!(!snapshot.changes.is_empty(), "工作副本当前有改动，不该是空列表");
        for change in &snapshot.changes {
            assert!(
                ["M", "A", "D", "C", "?", "!"].contains(&change.status.as_str()),
                "字母必须在 §11.4 的表内：{} {}",
                change.path,
                change.status
            );
            assert!(!change.path.contains('\\'), "路径必须已归一成正斜杠：{}", change.path);
        }
        // `?` 项：revision = -1（未版本化没有 revision 属性）
        for change in snapshot.changes.iter().filter(|c| c.status == "?") {
            assert_eq!(change.revision, -1, "unversioned 的 revision 必须是 -1");
        }
        // `!`（missing）取不到 metadata：size/mtime 落 -1，不能报错
        for change in snapshot.changes.iter().filter(|c| c.status == "!") {
            assert_eq!(change.size, -1);
            assert_eq!(change.mtime_ms, -1);
        }
        assert!(snapshot.unversioned_count >= 1);
        assert_eq!(snapshot.pending_count, 0, "M0 后端不产出「已暂存」");
    }

    /// 未版本化**目录**要摊开成文件：`svn status` 只给 `? newdir` 一行，
    /// 目录里的 `x.txt` / `pkg/c.txt` 全都不在输出里（实测 1.14.5）。
    #[test]
    fn unversioned_dir_is_expanded_into_its_files() {
        let root = std::env::temp_dir().join(format!("zgit-status-expand-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("newdir/pkg")).unwrap();
        std::fs::write(root.join("newdir/x.txt"), b"xx").unwrap();
        std::fs::write(root.join("newdir/pkg/c.txt"), b"ccc").unwrap();

        let mut changes = vec![SvnChange {
            path: "newdir".to_string(),
            item: "unversioned".to_string(),
            status: "?".to_string(),
            is_dir: true,
            ..Default::default()
        }];
        expand_unversioned_dirs(&mut changes, &root);

        let files: Vec<&str> = changes
            .iter()
            .filter(|c| !c.is_dir)
            .map(|c| c.path.as_str())
            .collect();
        assert_eq!(files, vec!["newdir/pkg/c.txt", "newdir/x.txt"]);
        for change in changes.iter().filter(|c| !c.is_dir) {
            assert_eq!(change.item, "unversioned", "摊开出来的条目仍是 `?`");
            assert_eq!(change.revision, -1, "未版本化没有 revision");
            assert!(change.size > 0, "size 从 fs 补，不能是 -1");
            assert!(change.mtime_ms > 0, "mtime 从 fs 补");
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}
