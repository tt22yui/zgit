//! `git for-each-ref` 输出解析（架构文档 §A4、P0-2）。
//!
//! 单次进程同时覆盖本地分支 / 远程分支 / 标签，`%(refname)` 用来分组：
//!
//! ```text
//! %(refname:short) \x1f %(objectname) \x1f %(*objectname) \x1f
//! %(upstream:short) \x1f %(upstream:track,nobracket) \x1f %(HEAD) \x1f %(refname)
//! ```
//!
//! 说明：
//! - 用 `%1f`（原始 0x1f 字节）而不是 `|`，因为 git 允许 refname 含 `|`；
//! - 用完整 hash（`%(objectname)`）而不是短 hash：refs chip 要靠它精确挂到提交行上；
//! - 注解标签的 `%(*objectname)` 才是被打标签的提交，优先取它。

use crate::models::{Branch, Tag};

use super::FIELD_SEP;

/// `for-each-ref` 的格式串（字段顺序必须与 `parse_line` 一致）。
///
/// 最后一段 `%(creatordate:iso-strict)` 为**标签排序**服务：标签是给人看的时间线，
/// 必须按「创建时间」排，不能按名字排 —— 按名字排会把 `v0.1.10` 排在 `v0.1.2` 前面
/// （字典序），看起来就是「版本号乱序」。轻量标签取 committerdate、注解标签取
/// taggerdate，正是用户心里的「这个标签什么时候打的」。
///
/// 这个字段同时随 `Tag.creatorDate` **带出到前端**：侧栏支持按名称 / 时间切换排序，
/// 前端拿不到时间就排不了（见 `to_branch_set` 里那段说明）。
pub const REF_FORMAT: &str = "%(refname:short)\x1f%(objectname)\x1f%(*objectname)\x1f%(upstream:short)\x1f%(upstream:track,nobracket)\x1f%(HEAD)\x1f%(refname)\x1f%(creatordate:iso-strict)";

/// 一行 ref 的原始字段。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RefLine {
    pub short_name: String,
    pub object: String,
    pub deref_object: String,
    pub upstream: String,
    pub track: String,
    pub head: String,
    pub full_name: String,
    /// `%(creatordate:iso-strict)`（ISO 8601）。只用来给标签排时间线；
    /// 老格式（7 字段）解析出来是空串，排序时按「未知」处理。
    pub creator_date: String,
}

impl RefLine {
    /// 该 ref 指向的提交 hash（注解标签取解引用后的提交）。
    pub fn commit_hash(&self) -> String {
        if self.deref_object.is_empty() {
            self.object.clone()
        } else {
            self.deref_object.clone()
        }
    }

    /// 当前分支标记（`%(HEAD)` 为 `*`）。
    pub fn is_current(&self) -> bool {
        self.head.trim() == "*"
    }

    /// 剥掉 ref 前缀后的**真名**，用来显示、也用来回传给 git 当 ref 参数。
    ///
    /// 为什么不用 `%(refname:short)`：git 在短名会与别的 ref 撞名时**多留一段前缀消歧**。
    /// 例如分支真的叫 `head`，因为和 `HEAD` 撞了，短名会输出成 `heads/head`；
    /// 与标签同名的分支会得到 `heads/x` / `tags/x`。这个消歧名**不能再当 ref 用** ——
    /// `git switch heads/head` 会 `fatal: a branch is expected, got 'refs/heads/head'`，
    /// 侧栏双击它必然失败。从完整 refname 剥前缀则永远得到原始名字。
    pub fn display_name(&self) -> &str {
        for prefix in ["refs/heads/", "refs/remotes/", "refs/tags/"] {
            if let Some(rest) = self.full_name.strip_prefix(prefix) {
                return rest;
            }
        }
        &self.short_name
    }
}

/// 解析单行。
pub fn parse_line(line: &str) -> Option<RefLine> {
    let line = line.trim_end_matches(['\n', '\r']);
    if line.is_empty() {
        return None;
    }
    let fields: Vec<&str> = line.split(FIELD_SEP).collect();
    if fields.len() < 7 {
        return None;
    }
    let short_name = fields.first().copied().unwrap_or("").to_string();
    let full_name = fields.get(6).copied().unwrap_or("").to_string();
    if short_name.is_empty() || full_name.is_empty() {
        return None;
    }
    Some(RefLine {
        short_name,
        object: fields.get(1).copied().unwrap_or("").to_string(),
        deref_object: fields.get(2).copied().unwrap_or("").to_string(),
        upstream: fields.get(3).copied().unwrap_or("").to_string(),
        track: fields.get(4).copied().unwrap_or("").to_string(),
        head: fields.get(5).copied().unwrap_or("").to_string(),
        full_name,
        creator_date: fields.get(7).copied().unwrap_or("").to_string(),
    })
}

/// 解析整段输出。
pub fn parse(output: &str) -> Vec<RefLine> {
    output.lines().filter_map(parse_line).collect()
}

/// 解析 `%(upstream:track,nobracket)` 的文本 → `(ahead, behind)`。
///
/// 可能形态：`""`（无上游）、`"ahead 2"`、`"behind 3"`、`"ahead 2, behind 1"`、`"gone"`。
/// `gone` 表示上游已被删除，语义上 ahead/behind 就是 0/0。
pub fn parse_track(track: &str) -> (u32, u32) {
    let mut ahead = 0u32;
    let mut behind = 0u32;
    let text = track.trim().to_lowercase();
    if text.is_empty() || text == "gone" {
        return (0, 0);
    }
    for part in text.split(',') {
        let part = part.trim();
        if let Some(num) = part.strip_prefix("ahead ") {
            ahead = num.trim().parse().unwrap_or(0);
        } else if let Some(num) = part.strip_prefix("behind ") {
            behind = num.trim().parse().unwrap_or(0);
        }
    }
    (ahead, behind)
}

/// 把 ref 行进分成 `BranchSet` 三组（同时过滤 `origin/HEAD` 这类符号引用）。
pub fn to_branch_set(lines: &[RefLine]) -> (Vec<Branch>, Vec<Branch>, Vec<Tag>) {
    let mut local: Vec<Branch> = Vec::new();
    let mut remote: Vec<Branch> = Vec::new();
    // 标签带上创建时间，循环结束后统一按时间排（见下面的注释）。
    let mut tags: Vec<(String, Tag)> = Vec::new();

    for line in lines {
        if line.full_name.starts_with("refs/heads/") {
            let (ahead, behind) = parse_track(&line.track);
            local.push(Branch {
                name: line.display_name().to_string(),
                is_remote: false,
                commit_hash: line.commit_hash(),
                upstream: if line.upstream.is_empty() { None } else { Some(line.upstream.clone()) },
                ahead,
                behind,
                is_current: line.is_current(),
            });
        } else if line.full_name.starts_with("refs/remotes/") {
            // `origin/HEAD` 是符号引用（指向 origin/main），展示上只会造成重复。
            //
            // 判定必须看**完整** refname：真实 `git for-each-ref` 里
            // `%(refname:short)` 把 `refs/remotes/origin/HEAD` 渲染成 `origin`
            // （尾部 `/HEAD` 被省略），只判 `short_name` 会漏掉它，
            // 侧栏就会多出一条名叫 `origin` 的假远程分支（与真实远程名重名）。
            if line.full_name.ends_with("/HEAD") || line.short_name.ends_with("/HEAD") {
                continue;
            }
            let (ahead, behind) = parse_track(&line.track);
            remote.push(Branch {
                name: line.display_name().to_string(),
                is_remote: true,
                commit_hash: line.commit_hash(),
                upstream: None,
                ahead,
                behind,
                is_current: false,
            });
        } else if line.full_name.starts_with("refs/tags/") {
            tags.push((
                line.creator_date.clone(),
                Tag {
                    name: line.display_name().to_string(),
                    commit_hash: line.commit_hash(),
                    creator_date: line.creator_date.clone(),
                },
            ));
        }
    }

    /*
     * 标签后端仍按创建时间**由旧到新**排，但**它不再是用户看到的最终顺序**。
     *
     * 侧栏自 v0.3.15 起支持排序（计划第 14 条）：默认「时间 新→旧」，还可以切名称 A→Z /
     * Z→A / 时间 旧→新，全部在前端 `lib/sort.ts` 里做（`Intl.Collator` 的自然序，
     * `v0.1.2` 在 `v0.1.10` 前面）。这里保留旧→新只是给前端一个**稳定基线**：
     * 同一秒打的两个标签、或前端没拿到时间时，顺序仍可复现，不会随刷新抖动。
     *
     * 时间相同（同一秒打的两个标签）时保持 git 给的顺序（`sort_by` 是稳定排序）。
     * 拿不到创建时间（老格式 / 特殊 ref）的排在最后，别让它们插队到时间线中间。
     */
    tags.sort_by(|left, right| match (left.0.is_empty(), right.0.is_empty()) {
        (true, true) => std::cmp::Ordering::Equal,
        (true, false) => std::cmp::Ordering::Greater,
        (false, true) => std::cmp::Ordering::Less,
        (false, false) => left.0.cmp(&right.0),
    });
    let tags: Vec<Tag> = tags.into_iter().map(|(_, tag)| tag).collect();

    (local, remote, tags)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_current_local_branch_with_track() {
        let line = concat!(
            "main\x1f9b43b16ad2728186f9e71289a0c3ae0fbbcdc061\x1f\x1f",
            "origin/main\x1fahead 1\x1f*\x1frefs/heads/main",
        );
        let parsed = parse_line(line).expect("should parse");
        assert_eq!(parsed.short_name, "main");
        assert_eq!(parsed.commit_hash(), "9b43b16ad2728186f9e71289a0c3ae0fbbcdc061");
        assert_eq!(parsed.upstream, "origin/main");
        assert!(parsed.is_current());
    }

    #[test]
    fn parses_remote_branch_without_upstream() {
        // 7 个字段：short / object / deref / upstream / track / HEAD / refname
        let line = "origin/main\x1f21f0e082772b83d9068a28ab54042b7c3dc80734\x1f\x1f\x1f\x1f \x1frefs/remotes/origin/main";
        let parsed = parse_line(line).expect("should parse");
        assert_eq!(parsed.short_name, "origin/main");
        assert!(!parsed.is_current());
        assert!(parsed.upstream.is_empty());
        assert_eq!(parsed.full_name, "refs/remotes/origin/main");
    }

    #[test]
    fn annotated_tag_prefers_dereferenced_commit() {
        let line = "v1.0\x1f9d75a395563a416981c2ca470352ed96b4597d23\x1f7a80c27a7ff2c9a2fb0c7b777884e3388b7e70b1\x1f\x1f\x1f \x1frefs/tags/v1.0";
        let parsed = parse_line(line).expect("should parse");
        assert_eq!(parsed.commit_hash(), "7a80c27a7ff2c9a2fb0c7b777884e3388b7e70b1");
    }

    #[test]
    fn lightweight_tag_uses_object_hash() {
        let line = "light-1\x1f7a80c27a7ff2c9a2fb0c7b777884e3388b7e70b1\x1f\x1f\x1f\x1f \x1frefs/tags/light-1";
        let parsed = parse_line(line).expect("should parse");
        assert_eq!(parsed.commit_hash(), "7a80c27a7ff2c9a2fb0c7b777884e3388b7e70b1");
    }

    #[test]
    fn parses_track_text_variants() {
        assert_eq!(parse_track(""), (0, 0));
        assert_eq!(parse_track("gone"), (0, 0));
        assert_eq!(parse_track("ahead 2"), (2, 0));
        assert_eq!(parse_track("behind 3"), (0, 3));
        assert_eq!(parse_track("ahead 2, behind 1"), (2, 1));
        assert_eq!(parse_track("behind 12, ahead 34"), (34, 12));
    }

    #[test]
    fn splits_groups_and_filters_origin_head() {
        let output = concat!(
            "main\x1faaaa\x1f\x1forigin/main\x1fahead 1\x1f*\x1frefs/heads/main\n",
            "feature/x\x1fbbbb\x1f\x1f\x1fgone\x1f \x1frefs/heads/feature/x\n",
            "origin/HEAD\x1faaaa\x1f\x1f\x1f\x1f \x1frefs/remotes/origin/HEAD\n",
            "origin/main\x1faaaa\x1f\x1f\x1f\x1f \x1frefs/remotes/origin/main\n",
            "v0.1\x1fcccc\x1f\x1f\x1f\x1f \x1frefs/tags/v0.1\n",
        );
        let lines = parse(output);
        assert_eq!(lines.len(), 5);
        let (local, remote, tags) = to_branch_set(&lines);
        assert_eq!(local.len(), 2);
        assert_eq!(remote.len(), 1, "origin/HEAD 应被过滤");
        assert_eq!(tags.len(), 1);
        assert!(local[0].is_current);
        assert_eq!(local[0].ahead, 1);
        assert!(local[1].upstream.is_none(), "track=gone 且 upstream 为空 → None");
        assert_eq!(local[1].ahead, 0);
        assert_eq!(local[1].behind, 0);
        assert_eq!(remote[0].name, "origin/main");
        assert!(remote[0].is_remote);
        assert_eq!(tags[0].name, "v0.1");
    }

    #[test]
    fn filters_origin_head_whose_short_name_is_just_remote() {
        // 真实 git 输出（本机 `origin/HEAD` 存在时）：
        //   `%(refname:short)` → `origin`，`%(refname)` → `refs/remotes/origin/HEAD`
        // 回归用例：曾经只判 short_name.ends_with("/HEAD")，漏掉这条后侧栏会多一条假分支 `origin`。
        let output = concat!(
            "origin\x1faaaa\x1f\x1f\x1f\x1f \x1frefs/remotes/origin/HEAD\n",
            "origin/main\x1faaaa\x1f\x1f\x1f\x1f \x1frefs/remotes/origin/main\n",
        );
        let (_, remote, _) = to_branch_set(&parse(output));
        assert_eq!(remote.len(), 1, "名叫 origin 的符号引用必须被过滤");
        assert_eq!(remote[0].name, "origin/main");
    }

    #[test]
    fn disambiguated_short_name_does_not_leak_into_branch_name() {
        // 真实 git 输出（本仓库曾经真的有个叫 `head` 的分支）：
        //   `%(refname:short)` → `heads/head`（因为和 `HEAD` 撞名，git 主动多留 `heads/`），
        //   `%(refname)` → `refs/heads/head`
        // 用消歧名当分支名会直接坏掉：`git switch heads/head` 报
        // `fatal: a branch is expected, got 'refs/heads/head'`，侧栏双击必然失败。
        let output = concat!(
            "heads/head\x1faaaa\x1f\x1f\x1f\x1f \x1frefs/heads/head\n",
            // 分支与标签同名时 git 同样会消歧成 `heads/x` / `tags/x`
            "heads/x\x1fbbbb\x1f\x1f\x1f\x1f \x1frefs/heads/x\n",
            "tags/x\x1fcccc\x1f\x1f\x1f\x1f \x1frefs/tags/x\n",
        );
        let (local, _, tags) = to_branch_set(&parse(output));
        assert_eq!(local[0].name, "head", "必须剥掉 heads/ 消歧前缀");
        assert_eq!(local[1].name, "x", "与标签同名的分支也只留真名");
        assert_eq!(tags[0].name, "x", "标签同理，不能变成 tags/x");
    }

    #[test]
    fn tolerates_malformed_lines() {
        assert!(parse_line("").is_none());
        assert!(parse_line("only|three|fields").is_none());
        assert!(parse("").is_empty());
    }

    /// 标签按**创建时间**由旧到新，而不是按 refname 的字典序。
    ///
    /// 字典序里 `v0.1.10` < `v0.1.2`（'1' 与 '2' 的差别在第三位之后），于是侧栏会出现
    /// 「v0.1.1、v0.1.10、v0.1.2」这种看起来乱序的版本号。这里刻意让名字顺序与时间顺序
    /// 相反，断言结果跟时间走。
    #[test]
    fn tags_sorted_by_creator_date_not_name() {
        let output = concat!(
            "v0.1.10\x1fa1\x1f\x1f\x1f\x1f \x1frefs/tags/v0.1.10\x1f2026-01-01T00:00:00+08:00\n",
            "v0.1.2\x1fa2\x1f\x1f\x1f\x1f \x1frefs/tags/v0.1.2\x1f2026-02-01T00:00:00+08:00\n",
            "v0.1.9\x1fa3\x1f\x1f\x1f\x1f \x1frefs/tags/v0.1.9\x1f2025-12-01T00:00:00+08:00\n",
        );
        let (_, _, tags) = to_branch_set(&parse(output));
        assert_eq!(
            tags.iter().map(|tag| tag.name.as_str()).collect::<Vec<_>>(),
            vec!["v0.1.9", "v0.1.10", "v0.1.2"],
            "应按创建时间由旧到新"
        );
    }

    /// 没有创建时间（老格式 / 特殊 ref）的排最后，不能插队到时间线中间。
    #[test]
    fn tags_without_date_go_last() {
        let output = concat!(
            "no-date\x1fa1\x1f\x1f\x1f\x1f \x1frefs/tags/no-date\n",
            "v2\x1fa2\x1f\x1f\x1f\x1f \x1frefs/tags/v2\x1f2026-02-01T00:00:00+08:00\n",
            "v1\x1fa3\x1f\x1f\x1f\x1f \x1frefs/tags/v1\x1f2026-01-01T00:00:00+08:00\n",
        );
        let (_, _, tags) = to_branch_set(&parse(output));
        assert_eq!(
            tags.iter().map(|tag| tag.name.as_str()).collect::<Vec<_>>(),
            vec!["v1", "v2", "no-date"]
        );
    }

    /// 创建时间必须**跟着标签一起出到前端**（计划第 14 条）。
    ///
    /// 以前它只参与后端那段 `sort_by`，`Tag` 里根本没有这一列 —— 前端于是拿不到时间，
    /// 侧栏无法按时间排序，也没法在行尾显示「这个标签什么时候打的」。
    /// 这条断言钉的是**序列化出去的那条数据**，不是排序结果。
    #[test]
    fn tag_carries_creator_date_to_frontend() {
        let output = concat!(
            "v1\x1fa1\x1f\x1f\x1f\x1f \x1frefs/tags/v1\x1f2026-01-01T09:00:00+08:00\n",
            "v2\x1fa2\x1f\x1f\x1f\x1f \x1frefs/tags/v2\n",
        );
        let (_, _, tags) = to_branch_set(&parse(output));
        assert_eq!(tags[0].creator_date, "2026-01-01T09:00:00+08:00");
        assert_eq!(tags[1].creator_date, "", "老格式没有时间列时是空串，不是占位值");
        let json = serde_json::to_string(&tags[0]).expect("Tag 必须可序列化");
        assert!(
            json.contains("\"creatorDate\""),
            "前端按 creatorDate 读，字段名不能漂：{json}"
        );
    }
}
