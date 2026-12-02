//! git 进度行的解析（`Receiving objects: 45% (450/1000)…`）。
//!
//! ## 为什么单独一个模块
//!
//! 进度不是 git 的正式接口，是 stderr 里给人看的一行行文本（用 `\r` 刷新，不是 `\n`）。
//! 解析规则散落在 `sync.rs` 里会让那个已经有 800 行的文件更难读；更重要的是
//! **这里是最容易悄悄失效的地方** —— git 换个说法（本地化、版本差异）就会解析不到，
//! 而 UI 上表现为「进度条不动」，很难归因。单独成模块 + 表驱动测试，改坏了立刻知道。
//!
//! ## 关键事实
//!
//! - 进度只出现在 **stderr**，且只有传了 `--progress` 才会输出（非 tty 下 git 默认闭嘴）
//! - 刷新用 `\r`，所以读取端必须按 `\r` **或** `\n` 切段，不能按行读（会一次读到一坨）
//! - 阶段之间**分母会重算**：`Receiving objects` 到 100% 之后，`Resolving deltas`
//!   从 0% 重新开始。所以这里只上报「当前阶段 + 该阶段百分比」，绝不做跨阶段累加 ——
//!   那是「进度倒退」的来源。
//! - `remote:` 前缀是服务端进程的输出（`remote: Counting objects: …`），要去掉再解析

use serde::Serialize;

/// 一次进度上报。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProgressTick {
    /// 中文阶段名。解析不出阶段时为空串（纯百分比也没有，那就整条不上报）
    pub phase: String,
    /// 当前**阶段内**的百分比（0~100）
    pub percent: u8,
    /// `450/1000` 这类计数摘要，取不到就是空串
    pub detail: String,
}

/// 从一行 stderr 里抠出进度；不是进度行就返回 `None`。
///
/// 认得的形状（大小写不敏感、`remote: ` 前缀可有可无）：
/// ```text
/// Receiving objects:  45% (450/1000), 1.2 MiB | 3.4 MiB/s
/// remote: Counting objects: 100% (12/12), done.
/// Updating files:  60% (30/50)
/// ```
pub fn parse_tick(line: &str) -> Option<ProgressTick> {
    let text = line.trim();
    if text.is_empty() {
        return None;
    }
    // 服务端进程的输出带这个前缀，剥掉才认得出阶段名
    let text = text.strip_prefix("remote: ").unwrap_or(text).trim_start();

    // 百分号必须在，且前面紧挨着数字 —— 这是「这行是进度」的最强特征
    //
    // 但没有百分号的行也要看一眼：`remote: Enumerating objects: 12, done.` 是
    // **唯一**一种不含百分号的进度行，而它恰好出现在最前面（服务端要先把整个
    // 对象图枚举完才知道分母）。这段静默可能几十秒，以前整条丢掉，界面上就只剩
    // 一个转圈 —— 用户没法判断「它到底动没动」。
    let Some(pct_at) = text.find('%') else {
        return parse_without_percent(text);
    };
    let digits_end = pct_at;
    let bytes = text.as_bytes();
    let mut digits_start = digits_end;
    while digits_start > 0 && bytes[digits_start - 1].is_ascii_digit() {
        digits_start -= 1;
    }
    if digits_start == digits_end {
        return None; // `%` 前面没有数字，不是进度
    }
    // 最多三位：`100%` 本身就是三位；四位以上一定是别的数字（时间戳、字节数），不是进度
    if digits_end - digits_start > 3 {
        return None;
    }
    let percent: u8 = text[digits_start..digits_end].parse().ok()?;
    if percent > 100 {
        return None;
    }

    // 阶段名：百分比前面的部分，去掉末尾的冒号/空白
    let head = text[..digits_start].trim_end();
    let head = head.trim_end_matches(':').trim_end();
    let (phase, known) = match phase_label(head) {
        Some(label) => (label.to_string(), true),
        // 认不出的阶段先按原文留着，下面再决定要不要上报
        None => (head.to_string(), false),
    };
    if phase.is_empty() {
        return None;
    }

    // 计数：`(450/1000)`，取了就放到 detail 里给 UI 当副标题
    let detail = extract_counts(text).unwrap_or_default();

    /*
     * 判据收紧：**认不出的阶段名必须带 `(N/M)` 计数才算进度**。
     *
     * 否则 `usage: 100%-safe` 这种带百分号的普通文本会被当成「100% 完成」，
     * 在界面上表现为进度条突然跳满然后停住 —— 比不显示更糟。
     * 已知阶段（Receive/Writing/…）不需要这个兜底，它们本身就是强特征。
     */
    if !known && detail.is_empty() {
        return None;
    }

    Some(ProgressTick { phase, percent, detail })
}

/// `Enumerating objects: 12, done.` 这类**没有百分号**的阶段行。
///
/// 判据只有两条，都取最保守的形状：
/// 1. 冒号前面那段被 `phase_label` 认得（8 种已知阶段之一）—— 认不出就放弃，
///    否则 `error: failed to push some refs` 这种也会被当成进度；
/// 2. 冒号后面**紧跟着数字** —— `--progress` 的每一行都长这样（`12`、`100% (12/12)`），
///    而 `warning: receiving objects is slow` 这种以文字开头的句子会被挡在这里。
///
/// `percent` 一律报 0：枚举阶段 git 根本不给百分比（分母要枚举完才知道），
/// 编一个数字就是在骗人。`detail` 有 `(N/M)` 就用，没有就是空串。
fn parse_without_percent(text: &str) -> Option<ProgressTick> {
    let (head, rest) = text.split_once(':')?;
    let phase = phase_label(head.trim())?;
    if !rest.trim_start().starts_with(|c: char| c.is_ascii_digit()) {
        return None;
    }
    Some(ProgressTick {
        phase,
        percent: 0,
        detail: extract_counts(text).unwrap_or_default(),
    })
}

/// 把 git 的英文阶段名换成界面上的中文；认不出返回 `None`。
fn phase_label(raw: &str) -> Option<String> {
    let lower = raw.to_lowercase();
    let known: [(&str, &str); 8] = [
        ("enumerating objects", "枚举对象"),
        ("counting objects", "统计对象"),
        ("compressing objects", "压缩对象"),
        ("writing objects", "写入对象"),
        ("receiving objects", "接收对象"),
        ("resolving deltas", "解析增量"),
        ("updating files", "检出文件"),
        ("checking out files", "检出文件"),
    ];
    for (needle, label) in known {
        if lower.contains(needle) {
            return Some(label.to_string());
        }
    }
    None
}

/// 取 `(450/1000)` 里的 `450/1000`；没有括号计数就返回 `None`。
fn extract_counts(text: &str) -> Option<String> {
    let open = text.find('(')?;
    let close = text[open..].find(')')? + open;
    let inner = text[open + 1..close].trim();
    // 只认 `数字/数字` 形状，别把 `(delta 2)` 这种当计数
    let (a, b) = inner.split_once('/')?;
    let a = a.trim().trim_end_matches(',');
    let b = b.trim();
    if a.chars().all(|c| c.is_ascii_digit()) && b.chars().all(|c| c.is_ascii_digit()) {
        Some(format!("{a}/{b}"))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_receiving_with_counts() {
        let tick = parse_tick("Receiving objects:  45% (450/1000), 1.2 MiB | 3.4 MiB/s").expect("应解析");
        assert_eq!(tick.phase, "接收对象");
        assert_eq!(tick.percent, 45);
        assert_eq!(tick.detail, "450/1000");
    }

    #[test]
    fn strips_remote_prefix() {
        let tick = parse_tick("remote: Counting objects: 100% (12/12), done.").expect("应解析");
        assert_eq!(tick.phase, "统计对象");
        assert_eq!(tick.percent, 100);
        assert_eq!(tick.detail, "12/12");
    }

    #[test]
    fn parses_resolving_deltas() {
        let tick = parse_tick("Resolving deltas:  60% (300/500)").expect("应解析");
        assert_eq!(tick.phase, "解析增量");
        assert_eq!(tick.percent, 60);
        assert_eq!(tick.detail, "300/500");
    }

    #[test]
    fn ignores_non_progress_lines() {
        // 下面这些是真会出现在 stderr 里的普通文本，不能误报成进度
        assert!(parse_tick("To gitlab.example.com:group/repo.git").is_none());
        assert!(parse_tick("Total 5 (delta 2), reused 0 (delta 0)").is_none());
        assert!(parse_tick("error: failed to push some refs").is_none());
        assert!(parse_tick("").is_none());
        // 带百分号但不是进度：未知阶段 + 没有 (N/M) 计数 → 拒绝
        assert!(parse_tick("usage: 100%-safe").is_none());
    }

    #[test]
    fn keeps_unknown_phase_name() {
        // 认不出的阶段也要上报，否则 git 改了说法进度条就整段消失
        let tick = parse_tick("Frobnicating objects: 20% (2/10)").expect("应解析");
        assert_eq!(tick.phase, "Frobnicating objects");
        assert_eq!(tick.percent, 20);
    }

    #[test]
    fn percent_boundaries() {
        assert_eq!(parse_tick("Receiving objects:   0% (0/1)").unwrap().percent, 0);
        assert_eq!(parse_tick("Receiving objects: 100% (1/1)").unwrap().percent, 100);
        // 进度不可能超过 100；超了说明这行不是进度（宁可不上报，也不能让条跳满）
        assert!(parse_tick("Receiving objects: 250% (25/10)").is_none());
    }

    /*
     * 下面三条对应「点完拉取后很久才看到进度」那段静默：服务端枚举阶段
     * **没有百分号**，以前整条被丢掉，界面上只剩一个转圈。
     */
    #[test]
    fn picks_up_enumeration_line_without_percent() {
        let tick = parse_tick("remote: Enumerating objects: 12, done.").expect("应解析");
        assert_eq!(tick.phase, "枚举对象");
        // 枚举阶段 git 不给百分比（分母要枚举完才知道），报 0 而不是编一个数
        assert_eq!(tick.percent, 0);
        // 这一行没有 `(N/M)`，所以 detail 是空串
        assert_eq!(tick.detail, "");
    }

    #[test]
    fn no_percent_line_still_needs_known_phase_and_number() {
        // 放宽「必须有百分号」不能把未知阶段的文本放进来
        assert!(parse_tick("error: failed to push some refs").is_none());
        assert!(parse_tick("warning: receiving objects is slow").is_none());
        // 阶段名认得，但冒号后面不是数字 → 不是进度行（`--progress` 的行都带计数）
        assert!(parse_tick("Enumerating objects: done.").is_none());
        // 没有冒号的普通输出
        assert!(parse_tick("Total 5 (delta 2), reused 0 (delta 0)").is_none());
    }

    #[test]
    fn percent_lines_unaffected_by_enumeration_rule() {
        // 有百分号的行仍走原来的解析路径，行为一个字都不能变
        let tick = parse_tick("Receiving objects: 45% (450/1000)").expect("应解析");
        assert_eq!(tick.phase, "接收对象");
        assert_eq!(tick.percent, 45);
        assert_eq!(tick.detail, "450/1000");
        // 带百分号但阶段未知且无计数 → 仍然拒绝
        assert!(parse_tick("usage: 100%-safe").is_none());
    }
}
