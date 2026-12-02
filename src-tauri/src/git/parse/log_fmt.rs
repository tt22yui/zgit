//! `git log --format=...` 解析（架构文档 §A4、P0-3）。
//!
//! 格式常量由本模块导出，`log.rs` / `commit.rs` / `stash.rs` 共用，保证格式与解析永远一致：
//!
//! ```text
//! %H \x1f %h \x1f %s \x1f %an \x1f %ae \x1f %aI \x1f %P \x1f %ct \x1e
//! ```
//!
//! - `%H` 完整 hash、`%h` 短 hash、`%s` 首行信息、`%an`/`%ae` 作者、
//!   `%aI` ISO 8601 带时区、`%P` 父提交（空格分隔）、`%ct` committer 时间戳（仅用于排序）。
//! - 记录以 `\x1e` 结尾，git 之后还会补一个 `\n`，解析时统一剥掉。

use crate::models::Commit;

use super::{FIELD_SEP, RECORD_SEP};

/// 提交记录格式（字段顺序必须与 `parse` 一致）。
pub const LOG_FORMAT: &str = "%H\x1f%h\x1f%s\x1f%an\x1f%ae\x1f%aI\x1f%P\x1f%ct\x1e";

/// 详情格式：`LOG_FORMAT` 的全部字段 + 正文 `%b`（首行之后的其余内容，多行原样）。
///
/// 为什么不并进 `LOG_FORMAT`：列表一次几百条，每条再拖一段正文，输出体积和多行
/// 转义的风险都白担；只有详情是「一条提交、要完整读懂它写了什么」，才值得带上正文。
pub const DETAIL_FORMAT: &str = "%H\x1f%h\x1f%s\x1f%an\x1f%ae\x1f%aI\x1f%P\x1f%ct\x1f%b\x1e";

/// 一条解析结果：`commit` 直接可用于 DTO，`commit_ts` 用于按 committer 时间排序去重。
#[derive(Debug, Clone, Default)]
pub struct LogRecord {
    pub commit: Commit,
    pub commit_ts: i64,
}

/// 解析整段 log 输出。
pub fn parse(output: &str) -> Vec<LogRecord> {
    split_records(output)
        .filter_map(parse_record)
        .map(|(record, _)| record)
        .collect()
}

/// 解析**详情**输出（`DETAIL_FORMAT`）：一条提交 + 正文。
///
/// 正文取第 9 个字段（`%b`）；`LOG_FORMAT` 的输出没有这一列，解析出来的正文是空串
/// —— 所以同一个 `parse_record` 能同时服务两条路，不需要两份字段下标。
pub fn parse_detail(output: &str) -> Option<(Commit, String)> {
    split_records(output)
        .filter_map(parse_record)
        .next()
        .map(|(record, body)| (record.commit, body))
}

/// 按记录分隔符切开，剥掉 git 补的换行，丢掉空块。
fn split_records(output: &str) -> impl Iterator<Item = &str> {
    output
        .split(RECORD_SEP)
        .map(|chunk| chunk.trim_matches(['\n', '\r']))
        .filter(|raw| !raw.is_empty())
}

/// 解析一条记录：`None` = 字段不足或 hash 为空（宁缺勿造）。
fn parse_record(raw: &str) -> Option<(LogRecord, String)> {
    let fields: Vec<&str> = raw.split(FIELD_SEP).collect();
    // 至少要有 H/h/s/an/ae/aI 六个字段；`%P` / `%ct` / `%b` 缺失时按空处理
    if fields.len() < 6 {
        return None;
    }

    let hash = fields.first().copied().unwrap_or("").trim().to_string();
    if hash.is_empty() {
        return None;
    }

    let parents: Vec<String> = fields
        .get(6)
        .copied()
        .unwrap_or("")
        .split_whitespace()
        .map(str::to_string)
        .collect();

    let commit_ts = fields
        .get(7)
        .copied()
        .unwrap_or("")
        .trim()
        .parse::<i64>()
        .unwrap_or(0);

    let is_merge = parents.len() > 1;

    // git 的 `%b` 会在开头留一个空行（首行与正文之间的分隔），末尾也可能带换行；
    // 两侧都剪掉 —— 排版交给 CSS，这里只交内容。
    let body = fields.get(8).copied().unwrap_or("").trim().to_string();

    Some((
        LogRecord {
            commit: Commit {
                hash,
                short_hash: fields.get(1).copied().unwrap_or("").trim().to_string(),
                msg: fields.get(2).copied().unwrap_or("").to_string(),
                author: fields.get(3).copied().unwrap_or("").trim().to_string(),
                author_email: fields.get(4).copied().unwrap_or("").trim().to_string(),
                ts: fields.get(5).copied().unwrap_or("").trim().to_string(),
                parents,
                is_merge,
                // 解析层不认识上游：先给 false，由 `log.rs` 按「ref + upstream」统一打标
                unpushed: false,
                // 同理：解析层不知道任何 ref 的可达性，由 `log.rs` 跑一次
                // `rev-list <rev> --not --all` 统一打标（被 reset 丢弃的那一截）
                orphaned: false,
                // v0.3.17：同理 —— 解析层不知道 HEAD 在哪，由 `log.rs` 跑一次
                // `rev-list --not HEAD --stdin` 打「不在当前链上」（计划第 20 条）
                off_chain: false,
            },
            commit_ts,
        },
        body,
    ))
}

/// 只要 `Commit`（不需要排序键时用）。
pub fn parse_commits(output: &str) -> Vec<Commit> {
    parse(output).into_iter().map(|r| r.commit).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 两行记录，第二条是合并提交，作者名带中文。
    fn fixture() -> String {
        concat!(
            "3250459d19ff8ee0e9ecb4a3cf5153c7e3813d87\x1f3250459\x1ffeat: 初始 提交\x1f测试 用户\x1fft@example.com\x1f2026-10-28T19:55:35+08:00\x1f\x1f1793188535\x1e\n",
            "aaaa111122223333444455556666777788889999\x1faaaa111\x1fchore: merge\x1fbob\x1fbob@example.com\x1f2026-10-29T08:00:00+08:00\x1f3250459d19ff8ee0e9ecb4a3cf5153c7e3813d87 bbbb222233334444555566667777888899990000\x1f1793190400\x1e\n",
        )
        .to_string()
    }

    #[test]
    fn parses_two_records_skipping_trailing_newline() {
        let records = parse(&fixture());
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].commit.short_hash, "3250459");
        assert_eq!(records[0].commit.msg, "feat: 初始 提交");
        assert_eq!(records[0].commit.author, "测试 用户");
        assert_eq!(records[0].commit.author_email, "ft@example.com");
        assert_eq!(records[0].commit.ts, "2026-10-28T19:55:35+08:00");
        assert_eq!(records[0].commit_ts, 1793188535);
    }

    #[test]
    fn detects_merge_and_lists_parents() {
        let records = parse(&fixture());
        let merge = &records[1].commit;
        assert!(merge.is_merge);
        assert_eq!(merge.parents.len(), 2);
        assert_eq!(merge.parents[0], "3250459d19ff8ee0e9ecb4a3cf5153c7e3813d87");
        assert_eq!(merge.parents[1], "bbbb222233334444555566667777888899990000");
        assert!(!records[0].commit.is_merge);
        assert!(records[0].commit.parents.is_empty(), "初始提交没有父提交");
    }

    #[test]
    fn empty_output_yields_no_records() {
        assert!(parse("").is_empty());
        assert!(parse("\n").is_empty());
        assert!(parse("\x1e\n").is_empty());
    }

    #[test]
    fn skips_malformed_records_instead_of_panicking() {
        // 字段不足 + 空 hash
        let out = concat!("only-one-field\x1e\n", "\x1fh\x1fmsg\x1f\x1f\x1f\x1e\n");
        assert!(parse(out).is_empty());
    }

    #[test]
    fn missing_committer_ts_defaults_to_zero() {
        let out = "abcdef1234567890\x1fabcdef1\x1fmsg\x1fauthor\x1fa@b.c\x1f2026-01-01T00:00:00+00:00\x1e\n";
        let records = parse(out);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].commit_ts, 0);
        assert!(records[0].commit.parents.is_empty());
    }

    #[test]
    fn parse_commits_drops_sort_key() {
        let commits = parse_commits(&fixture());
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[1].msg, "chore: merge");
    }

    #[test]
    fn parse_detail_keeps_multi_line_body() {
        // 详情格式：前 8 个字段与 LOG_FORMAT 一致，第 9 个是正文
        let out = concat!(
            "3250459d19ff8ee0e9ecb4a3cf5153c7e3813d87\x1f3250459\x1fbuild:BDM_V00_01_77",
            "\x1fzzj\x1fzzj@example.com\x1f2026-11-13T09:12:00+08:00\x1fe097305\x1f1794000000",
            "\x1fTPMS: CAN1 新增 0x682 测试报文接收\n\nTPMS: AES 模式下不做 RF 帧过滤\x1e\n",
        );
        let (commit, body) = parse_detail(out).expect("应解析出一条提交");
        assert_eq!(commit.msg, "build:BDM_V00_01_77");
        assert_eq!(commit.short_hash, "3250459");
        assert_eq!(commit.parents, vec!["e097305".to_string()]);
        assert_eq!(
            body,
            "TPMS: CAN1 新增 0x682 测试报文接收\n\nTPMS: AES 模式下不做 RF 帧过滤"
        );
    }

    #[test]
    fn parse_detail_without_body_yields_empty_string() {
        // 只有首行的提交（`%b` 为空）不该冒出一个空段落
        let (_, body) = parse_detail(&fixture()).expect("应解析出第一条");
        assert_eq!(body, "");
    }

    #[test]
    fn parse_detail_ignores_extra_records_and_empty_output() {
        assert!(parse_detail("").is_none(), "空输出没有提交");
        let (commit, _) = parse_detail(&fixture()).expect("取第一条");
        assert_eq!(commit.msg, "feat: 初始 提交", "详情只取第一条记录");
    }
}
