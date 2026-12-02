//! `svn log --xml -v` 分页 + 单条 revision 详情（docs/13 §11.3 / S-P0-5）。
//!
//! **分页游标与 git 完全不同**（docs/13 §10）：git 是 `--skip N`，svn 是
//! `-r N:1 -l L`。svn 没有 `--skip`，所以「第 2 页」只能靠
//! `-l (skip + limit)` 多取一段再丢掉前 `skip` 条 —— 这是个 O(skip) 的代价，
//! 但 svn 的 log 是流式的，跳过 200 条的成本远小于「自己实现游标 + 缓存」。
//! 游标（`oldestLoaded`）仍然给前端，将来换真游标时 DTO 不用动。
//!
//! 搜索：`svn log` **没有 `--search`**，M0 在客户端（本函数）里对 `<msg>` / `<author>` /
//! revision 号做子串匹配。代价是「搜索只在已取的窗口里生效」，与 git 侧的全库搜索不同 ——
//! 这条差异记在 docs/14 §9 的待办里，不在 M0 解。

use std::path::Path;

use crate::error::AppError;
use crate::model::models::{Revision, SvnChange, SvnLogPage, SvnRevisionDetail};

use super::runner::SvnRunner;

/// 一次最多取多少条（防止 `skip` 很大时把整段历史灌进内存）。
const MAX_WINDOW: u32 = 2000;

/// 读一页历史。`skip = 0` 就是第一页。
pub fn log(cwd: &Path, skip: u32, limit: u32, q: Option<&str>) -> Result<SvnLogPage, AppError> {
    let limit = if limit == 0 { 200 } else { limit };
    let window = skip.saturating_add(limit).min(MAX_WINDOW);
    let window_text = format!("-l{window}");
    let args: Vec<&str> = vec!["log", "--xml", "-v", "-r", "HEAD:1", &window_text];

    let out = SvnRunner::run(cwd, &args, super::NETWORK_TIMEOUT)?;
    if !out.ok() {
        return Err(SvnRunner::failure("log", &out));
    }

    let mut revisions = parse_log(&out.stdout);
    let fetched = revisions.len() as u32;

    // 搜索：客户端过滤（svn log 没有 --search）
    if let Some(query) = q.map(str::trim).filter(|t| !t.is_empty()) {
        let needle = query.to_lowercase();
        revisions.retain(|r| {
            r.msg.to_lowercase().contains(&needle)
                || r.author.to_lowercase().contains(&needle)
                || format!("r{}", r.revision) == needle
                || r.revision.to_string() == needle
        });
    }

    // 分页：丢掉前 skip 条（svn 没有 --skip）
    let start = (skip as usize).min(revisions.len());
    let page: Vec<Revision> = revisions.into_iter().skip(start).take(limit as usize).collect();

    let oldest_loaded = page.last().map(|r| r.revision).unwrap_or(0);
    Ok(SvnLogPage {
        total_loaded: page.len() as u32,
        has_more: fetched >= window && !page.is_empty(),
        oldest_loaded,
        revisions: page,
    })
}

/// 单条 revision 的详情（提交信息全文 + 变更清单）。
pub fn revision(cwd: &Path, rev: u32) -> Result<SvnRevisionDetail, AppError> {
    let rev_text = rev.to_string();
    let out = SvnRunner::run(cwd, &["log", "--xml", "-v", "-r", &rev_text], super::NETWORK_TIMEOUT)?;
    if !out.ok() {
        return Err(SvnRunner::failure("log -r", &out));
    }
    let mut revisions = parse_log(&out.stdout);
    let head = revisions
        .drain(..1)
        .next()
        .ok_or_else(|| AppError::new(crate::error::ErrCode::SvnFailed, "这条 revision 没有返回内容"))?;

    // body = <msg> 去掉首行后的其余内容（与 git 侧 `CommitDetail.body` 同语义）
    let body = match head.msg.split_once('\n') {
        Some((_, rest)) => rest.trim().to_string(),
        None => String::new(),
    };
    Ok(SvnRevisionDetail { revision: head, body })
}

/// 解析 `svn log --xml -v` 的正文（纯函数）。
pub fn parse_log(xml: &str) -> Vec<Revision> {
    let roots = super::xml::parse(xml);
    let Some(root) = roots.first() else {
        return Vec::new();
    };
    root.kids("logentry")
        .into_iter()
        .map(|entry| {
            let mut files: Vec<SvnChange> = Vec::new();
            if let Some(paths) = entry.child("paths") {
                for path in paths.kids("path") {
                    let action = path.attr("action").unwrap_or("M");
                    let kind = path.attr("kind").unwrap_or("file");
                    files.push(SvnChange {
                        // log 里的 path 是**仓库绝对路径**（`/trunk/docs/readme.md`），
                        // 去掉前导 `/` 与分支前缀的事交给前端映射层（它才知道分支目录）
                        path: path.text.trim().to_string(),
                        item: action_to_item(action),
                        props: if path.attr("prop-mods") == Some("true") { "modified".into() } else { "none".into() },
                        revision: entry.attr_u32("revision").map(|v| v as i64).unwrap_or(-1),
                        status: action.to_string(),
                        staged: false,
                        size: -1,
                        mtime_ms: -1,
                        is_dir: kind == "dir",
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
            Revision {
                revision: entry.attr_u32("revision").unwrap_or(0),
                author: entry.child_text("author").to_string(),
                ts: entry.child_text("date").to_string(),
                msg: entry.child_text("msg").to_string(),
                files,
            }
        })
        .collect()
}

/// `action`（A/M/D/R）→ `item`（added/modified/deleted/replaced）。
fn action_to_item(action: &str) -> String {
    match action {
        "A" => "added",
        "D" => "deleted",
        "R" => "replaced",
        _ => "modified",
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// docs/13 §11.1 的真实样本（`svn log --xml -v`）。
    const SAMPLE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<log>
<logentry revision="3">
<author>JaneDoe</author>
<date>2026-11-30T01:18:52.629870Z</date>
<paths>
<path prop-mods="true" text-mods="false" kind="file" action="M">/trunk/docs/readme.md</path>
</paths>
<msg>第二次：改 a.txt、加 new-file.txt 与 sub/、改属性</msg>
</logentry>
<logentry revision="2">
<author>JaneDoe</author>
<date>2026-11-30T01:17:00.000000Z</date>
<paths>
<path kind="file" action="A">/trunk/a.txt</path>
<path kind="dir" action="A">/trunk/sub</path>
</paths>
<msg>加 b.txt 删 sub/s.txt</msg>
</logentry>
</log>"#;

    #[test]
    fn parses_log_entries() {
        let revisions = parse_log(SAMPLE);
        assert_eq!(revisions.len(), 2);
        assert_eq!(revisions[0].revision, 3);
        assert_eq!(revisions[0].author, "JaneDoe");
        assert_eq!(revisions[0].ts, "2026-11-30T01:18:52.629870Z");
        assert_eq!(revisions[0].msg, "第二次：改 a.txt、加 new-file.txt 与 sub/、改属性");
        assert_eq!(revisions[0].files.len(), 1);
        assert_eq!(revisions[0].files[0].status, "M");
        assert_eq!(revisions[0].files[0].path, "/trunk/docs/readme.md");
        assert_eq!(revisions[0].files[0].props, "modified");

        assert_eq!(revisions[1].files.len(), 2);
        assert!(revisions[1].files[1].is_dir, "kind=dir 要标出来");
        assert_eq!(revisions[1].files[1].item, "added");
    }

    #[test]
    fn empty_and_broken_input_is_empty_not_panic() {
        assert!(parse_log("").is_empty());
        assert!(parse_log("<log></log>").is_empty());
        assert!(parse_log("<log><logentry>").len() == 1, "半个元素也要能出一行（revision 0）");
    }

    /// 真实工作副本（存在才跑）：分页与单条详情都要能落地。
    #[test]
    fn reads_real_wc_log_when_present() {
        let _guard = crate::svn::fixture_guard();
        let wc = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tmp/svn-probe/wc");
        if !wc.is_dir() {
            return;
        }
        let page = log(&wc, 0, 5, None).expect("svn log 应成功");
        assert!(!page.revisions.is_empty(), "工作副本至少有一条提交");
        assert!(page.revisions[0].revision >= 1);
        assert_eq!(page.total_loaded as usize, page.revisions.len());
        // 最新的一条在上
        let first = page.revisions[0].revision;
        let last = page.revisions.last().unwrap().revision;
        assert!(first >= last, "按 -r HEAD:1 排，应是倒序");

        // 单条详情：正文与 revision 一致
        let detail = revision(&wc, first).expect("svn log -r N 应成功");
        assert_eq!(detail.revision.revision, first);
        assert!(!detail.revision.author.is_empty(), "作者不该为空");
    }
}
