//! 忽略文件 / 后缀并停止跟踪（v0.3 新增命令 `ignore_paths`）。
//!
//! 语义（架构文档 §3.3）：`files` 与 `exts` 二选一非空（也可同时给，逐个处理）。
//!
//! 1. 求仓库根：`rev-parse --show-toplevel`，`.gitignore` 写在**根目录**；
//! 2. 生成 pattern：文件 → `/<rel>`、**目录 → `/<rel>/`**（前导 `/` 锚定仓库根；目录
//!    多一个尾斜杠，详见 [`dir_pattern`] 的注释）；
//!    后缀 → `*<ext>`（`ext` 统一转小写、带前导 `.`，如 `.md` → `*.md`）；
//! 3. 追加 `.gitignore`：逐行 trim 后比对，已存在则跳过（**幂等**），写完保证末尾有 `\n`；
//! 4. 停止跟踪：文件模式 → `rm --cached -r -f -- <rel>`（先 `ls-files --error-unmatch` 判定，
//!    未跟踪就只写 `.gitignore`）；后缀模式 → `ls-files -z` 全量取已跟踪清单，
//!    按 `ends_with`（忽略大小写）过滤，再 `rm --cached -r -f --` **分批（每批 100 个路径）**；
//! 5. 返回最新 `StatusSnapshot`。
//!
//! 三条硬约束：
//! - **不带 pathspec 的 `git rm` 永远不写**（防误删索引）；
//! - `-f` 必需（文件若同时有已暂存改动，`rm --cached` 会拒绝）；
//! - 磁盘文件**不动**（toast 由前端说明「仍留在磁盘上」）。

use std::path::Path;

use crate::error::{AppError, ErrCode};
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};
use crate::models::StatusSnapshot;
use crate::ops::readable_failure;
use crate::paths::repo_dir;
use crate::status;

/// `git rm --cached` 每批传入的路径上限（Windows 命令行长度有限）。
const RM_CHUNK: usize = 100;

/// 仓库根（正斜杠）。`rev-parse` 失败时回落到传入目录。
fn repo_root(dir: &Path) -> String {
    match GitRunner::run(dir, &["rev-parse", "--show-toplevel"], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() && !out.text().is_empty() => crate::repo::to_forward_slashes(out.text()),
        _ => crate::repo::to_forward_slashes(&dir.to_string_lossy()),
    }
}

/// 后缀归一化：`md` / `.md` / `.MD` → `.md`。
pub fn normalize_ext(raw: &str) -> String {
    let trimmed = raw.trim().to_lowercase();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with('.') {
        trimmed
    } else {
        format!(".{trimmed}")
    }
}

/// 入参路径 → 仓库根相对的纯正斜杠路径（`.gitignore` 的书写基础，v0.3.17）。
///
/// 做五件事：`trim`、反斜杠转正斜杠、反复剥掉前导 `./`、折叠重复 `/`、剥掉尾部 `/`。
/// 不做两件事：**不剥前导 `/`**（绝对路径由调用方过滤，见 [`ignore_paths`] ①），
/// 也不做任何转义 —— 转义是 [`escape_pattern`] 的活，两件事混在一起会让「归一化」这个名字失真。
///
/// 含 `..` 段的路径一律判空（等于丢弃）：那会写出 `/../x` 这种荒唐 pattern，
/// 而变更列表里的路径永远是仓库根相对的，出现 `..` 只可能是调用方传错。
///
/// **两端空白就这样剪掉，不再续命**：`.gitignore` 一行写不下换行，漏一个 `\n` 进来
/// 会把一条规则劈成两条、还可能让下半截变成注释 —— 剪掉比留着安全得多。
/// 代价只有一个方向：名字本身以空格结尾的目录 / 文件（Windows 上根本建不出来）
/// 会被写成剪掉空格后的名字，那最多是**少忽略**，不会多忽略别的东西。
///
/// 为什么不复用 `ops::normalize_rel_paths`：那个是「洗一批交给 git 的 pathspec」，
/// 空列表直接报错（这里允许只给 `exts`），而且**不能**剥尾斜杠（`rm --cached` 的
/// pathspec 让用户怎么写都行）。两边要的东西本来就不一样，各留一份比拧成一份清楚。
pub fn normalize_rel(raw: &str) -> String {
    let mut rel = raw.trim().replace('\\', "/");
    while let Some(rest) = rel.strip_prefix("./") {
        rel = rest.to_string();
    }
    while rel.contains("//") {
        rel = rel.replace("//", "/");
    }
    let rel = rel.trim_end_matches('/').to_string();
    if rel.split('/').any(|segment| segment == "..") {
        return String::new();
    }
    rel
}

/// 把仓库相对路径转成 `.gitignore` 里「只匹配这个字面名字」的形态（v0.3.17）。
///
/// git 会把这三类字符当**语法**而不是名字，白名单式放过其余字符：
/// - `*` `?` `[` 是通配 —— `a[1]` 不转义会连 `a1` 一起忽略（`[` 单独转义就够，
///   没有配对 `[` 的 `]` 本身就是字面量，真 git 验过）；
/// - `#` / `!` 只在**行首**是注释 / 取反 —— 我们的 pattern 一律以 `/` 开头，天然踩不到；
/// - 空格只有**行尾**会被 git 吃掉，行中间（含目录形态 `/trail /` 那个）是字面量。
///   行尾的情况由 [`normalize_rel`] 的 `trim` 提前消掉了（见那里的取舍说明），
///   所以这里不用再逐个 `\ ` 锁尾。
///
/// 反斜杠不用转：`normalize_rel` 已经把它转成 `/`（Windows 文件名里本来也不许出现 `\`）。
fn escape_pattern(rel: &str) -> String {
    let mut out = String::with_capacity(rel.len() + 4);
    for ch in rel.chars() {
        if ch == '*' || ch == '?' || ch == '[' {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// 文件路径 → `.gitignore` 里的 pattern（前导 `/` 锚定仓库根）。
pub fn file_pattern(path: &str) -> String {
    let rel = normalize_rel(path);
    let rel = rel.trim_start_matches('/');
    if rel.is_empty() {
        return String::new();
    }
    format!("/{}", escape_pattern(rel))
}

/// 目录路径 → `.gitignore` 里的 pattern（`/<rel>/`，v0.3.17）。
///
/// **为什么目录要尾斜杠**：`/build` 与 `/build/` 都能覆盖整棵子树（真 git 验过），
/// 差别只在「同名**普通文件**要不要一起忽略」——
///
/// ```text
/// .gitignore = /build      → 忽略 build/(目录) 与 build(普通文件)
/// .gitignore = /build/     → 只忽略 build/(目录)，同名普通文件安然无恙
/// ```
///
/// 用户点的是「忽略该目录」，多忽略一个日后新建的同名文件属于**静默扩大作用域**：
/// 那个文件永远不会出现在变更列表里，用户也不会收到任何提示。所以目录一律带尾斜杠。
///
/// 已知代价：`/build/` 不匹配**指向目录的符号链接**（git 把 symlink 记成普通 blob），
/// 与上一条的取舍同一个方向 —— 宁可少忽略，不可多忽略。
pub fn dir_pattern(path: &str) -> String {
    let rel = normalize_rel(path);
    let rel = rel.trim_start_matches('/');
    if rel.is_empty() {
        return String::new();
    }
    format!("/{}/", escape_pattern(rel))
}

/// 这个仓库相对路径是不是目录（决定用 [`dir_pattern`] 还是 [`file_pattern`]）。
///
/// 两路判定，缺一不可：
/// 1. 磁盘上还在 → `is_dir()` 最直接；
/// 2. 磁盘上已经没了（整个目录删干净 = 变更列表里只剩删除记录）→ 拿索引反推：
///    `ls-files -- <rel>/` 还有已跟踪文件，说明它曾经是目录（真 git 验过，目录不存在也照查索引）。
///
/// 两路都不成立只能当普通文件：那种情况下写 `/build` 也仍然覆盖子树，只是丢掉了
/// 「同名普通文件不被误配」这条保护 —— 不会错成「忽略不到」。
fn looks_like_dir(dir: &Path, rel: &str) -> bool {
    if dir.join(rel).is_dir() {
        return true;
    }
    let spec = format!("{rel}/");
    match GitRunner::run(dir, &["ls-files", "-z", "--", &spec], None, LOCAL_TIMEOUT) {
        Ok(out) => out.ok() && !out.stdout.is_empty(),
        Err(_) => false,
    }
}

/// 一条待写入的 `.gitignore` 行 + 它在 git 语义上的「等价形态」（v0.3.17）。
///
/// 等价形态只用于**判重**，不落盘：命中任一即认为「用户已经表达过这个意图」。
/// 目录的等价形态有两个（`/build/` 与 `/build`），因为 `/build` ⊇ `/build/`；
/// 文件的只有一个 —— `/build/` 并不覆盖名为 `build` 的普通文件，不代表文件已忽略。
struct Pattern {
    /// 真正落盘的那一行
    text: String,
    /// 已有 `.gitignore` 里出现任一条就算「写过」
    equivalents: Vec<String>,
}

/// 后缀 → `.gitignore` 里的 pattern（`*.md`）。
pub fn ext_pattern(ext: &str) -> String {
    let normalized = normalize_ext(ext);
    if normalized.is_empty() || normalized == "." {
        return String::new();
    }
    format!("*{normalized}")
}

/// 把 pattern 追加进 `.gitignore`（幂等），返回真正新增的条数。
///
/// **只在文件末尾追加，原有内容逐字节不动**（v0.3.11）。旧实现把整份文件按行
/// `trim` 后 `join("\n")` 写回，会悄悄改掉用户文件里的两样东西：
/// - **行首空格**：`.gitignore` 里 `  #x` 是 pattern（匹配名为 `  #x` 的文件），
///   trim 成 `#x` 就变成注释 —— 原本被忽略的文件静默回到未跟踪状态；
/// - **行尾 CRLF**：整份文件被转成 LF，提交时是一整片假 diff（仓库是 LF，
///   但用户的 `.gitignore` 可能是 CRLF，不该被我们顺手统一）。
///
/// 幂等判据仍然按「trim 后的行」比对（`/b.ts ` 与 `/b.ts` 视为同一条）。
///
/// v0.3.17：判重改成按 [`Pattern::equivalents`] 匹配 —— 目录的 `/build/` 与 `/build`
/// 算同一条（理由见 [`Pattern`]）。同批次内部也去重，避免一次写入两行互相覆盖的 pattern。
fn append_patterns(root: &str, patterns: &[Pattern]) -> Result<usize, AppError> {
    if patterns.is_empty() {
        return Ok(0);
    }
    let file = Path::new(root).join(".gitignore");
    let existing = std::fs::read_to_string(&file).unwrap_or_default();

    let mut known: Vec<String> = existing.lines().map(|line| line.trim().to_string()).collect();
    let mut additions: Vec<&str> = Vec::new();
    for pattern in patterns {
        if pattern.text.is_empty() {
            continue;
        }
        if known
            .iter()
            .any(|line| pattern.equivalents.iter().any(|alias| alias == line))
        {
            continue;
        }
        // 替身也记进 known：这一批里若同时有 `/a` 与 `/a/`，只该留下第一条
        known.push(pattern.text.clone());
        for alias in &pattern.equivalents {
            if !known.contains(alias) {
                known.push(alias.clone());
            }
        }
        additions.push(pattern.text.as_str());
    }
    if additions.is_empty() {
        return Ok(0);
    }

    // 追加行沿用文件既有的换行风格（新文件用 LF）
    let eol = if existing.contains("\r\n") { "\r\n" } else { "\n" };
    let mut text = existing;
    if !text.is_empty() && !text.ends_with('\n') {
        text.push_str(eol);
    }
    for pattern in &additions {
        text.push_str(pattern);
        text.push_str(eol);
    }
    std::fs::write(&file, text).map_err(|e| {
        AppError::new(ErrCode::GitFailed, format!("写入 .gitignore 失败：{}", file.to_string_lossy()))
            .with_detail(e.to_string())
    })?;
    Ok(additions.len())
}

/// 该路径是否已被 git 跟踪（`ls-files --error-unmatch`）。
fn is_tracked(dir: &Path, path: &str) -> bool {
    match GitRunner::run(
        dir,
        &["ls-files", "--error-unmatch", "--", path],
        None,
        LOCAL_TIMEOUT,
    ) {
        Ok(out) => out.ok() && !out.text().is_empty(),
        Err(_) => false,
    }
}

/// `git rm --cached -r -f -- <paths…>`，按批执行。
fn rm_cached_chunked(dir: &Path, paths: &[String]) -> Result<(), AppError> {
    if paths.is_empty() {
        return Ok(());
    }
    for chunk in paths.chunks(RM_CHUNK) {
        let mut args: Vec<&str> = vec!["rm", "--cached", "-r", "-f", "--"];
        for path in chunk {
            args.push(path.as_str());
        }
        let out = GitRunner::run_write(dir, &args, None, LOCAL_TIMEOUT)?;
        if !out.ok() {
            return Err(readable_failure("停止跟踪", &out));
        }
    }
    Ok(())
}

/// 全部已跟踪文件（`ls-files -z`）。
fn tracked_files(dir: &Path) -> Vec<String> {
    match GitRunner::run(dir, &["ls-files", "-z"], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out
            .stdout
            .split('\0')
            .filter(|item| !item.is_empty())
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    }
}

/// 忽略文件 / 目录 / 后缀并停止跟踪（v0.3 新增命令；v0.3.17 补目录形态）。
pub fn ignore_paths(repo: &str, files: &[String], exts: &[String]) -> Result<StatusSnapshot, AppError> {
    let dir = repo_dir(repo)?;

    // ① 归一化入参（统一走 `normalize_rel`：反斜杠 / 前导 `./` / 尾斜杠 / 重复斜杠）
    let file_list: Vec<String> = files
        .iter()
        .map(|raw| normalize_rel(raw))
        .filter(|item| !item.is_empty() && !item.starts_with('/') && item.get(1..2) != Some(":"))
        .collect();
    let ext_list: Vec<String> = exts
        .iter()
        .map(|raw| normalize_ext(raw))
        .filter(|item| !item.is_empty() && item != ".")
        .collect();
    if file_list.is_empty() && ext_list.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "没有选中任何文件"));
    }

    // ② 生成 pattern（目录带尾斜杠，见 `dir_pattern`）
    let mut patterns: Vec<Pattern> = Vec::new();
    for path in &file_list {
        let bare = format!("/{}", escape_pattern(path.trim_start_matches('/')));
        let (pattern, is_dir) = if looks_like_dir(&dir, path) {
            (dir_pattern(path), true)
        } else {
            (file_pattern(path), false)
        };
        if pattern.is_empty() || patterns.iter().any(|item| item.text == pattern) {
            continue;
        }
        // 目录多记一条无尾斜杠形态：`/build` 已经覆盖 `/build/`，再写一遍纯属噪音
        // （详见 `Pattern` 的注释）。文件不这么做 —— 两条并不等价。
        let mut equivalents = vec![pattern.clone()];
        if is_dir && bare != pattern {
            equivalents.push(bare);
        }
        patterns.push(Pattern {
            text: pattern,
            equivalents,
        });
    }
    for ext in &ext_list {
        let pattern = ext_pattern(ext);
        if !pattern.is_empty() && !patterns.iter().any(|item| item.text == pattern) {
            patterns.push(Pattern {
                text: pattern.clone(),
                equivalents: vec![pattern],
            });
        }
    }

    // ③ 追加 .gitignore（幂等）
    let root = repo_root(&dir);
    append_patterns(&root, &patterns)?;

    // ④ 停止跟踪
    let mut to_remove: Vec<String> = Vec::new();
    for path in &file_list {
        if is_tracked(&dir, path) && !to_remove.iter().any(|item| item == path) {
            to_remove.push(path.clone());
        }
    }
    if !ext_list.is_empty() {
        let tracked = tracked_files(&dir);
        for path in tracked {
            let lower = path.to_lowercase();
            let hit = ext_list.iter().any(|ext| lower.ends_with(ext));
            if hit && !to_remove.iter().any(|item| item == &path) {
                to_remove.push(path);
            }
        }
    }
    rm_cached_chunked(&dir, &to_remove)?;

    // ⑤ 返回最新状态
    status::snapshot(&dir)
}

#[cfg(test)]
mod tests {
    use super::*;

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

    /// v0.3.0：**目录**也能忽略（目录右键菜单用）。
    ///
    /// 三个断言分别对应三件容易出错的事：
    /// 1. `.gitignore` 里写的是 `/src` —— 能覆盖整棵子树（写成 `/src/` 也匹配，
    ///    但 `src/*` 就不行，会把子目录漏掉）；
    /// 2. 已跟踪的子文件全部退出索引（靠 `rm --cached -r`，`is_tracked` 对目录
    ///    走 `ls-files --error-unmatch` 也能判真）；
    /// 3. 磁盘文件必须还在 —— 「忽略」是「不让 git 管」，不是「删掉」；
    /// 4. 兄弟目录 `keep/` 不受影响（`rm --cached` 只传该目录）；
    /// 5. pattern 是 **`/src/`**（v0.3.17 起带尾斜杠，理由见 `dir_pattern`）。
    #[test]
    fn ignore_directory_untracks_tree_but_keeps_files() {
        let dir = fixture_repo();
        std::fs::create_dir_all(dir.path().join("src/deep")).expect("mkdir");
        std::fs::create_dir_all(dir.path().join("keep")).expect("mkdir");
        std::fs::write(dir.path().join("src/a.ts"), "a\n").expect("write");
        std::fs::write(dir.path().join("src/deep/b.ts"), "b\n").expect("write");
        std::fs::write(dir.path().join("keep/keep.txt"), "k\n").expect("write");
        run_in(dir.path(), &["add", "-A"]);
        run_in(dir.path(), &["commit", "-q", "-m", "src"]);

        let repo = dir.path().to_string_lossy().to_string();
        ignore_paths(&repo, &["src".to_string()], &[]).expect("忽略目录应成功");

        let ignore = std::fs::read_to_string(dir.path().join(".gitignore")).expect("read");
        assert_eq!(ignore, "/src/\n", "目录 pattern 应是 /src/：{ignore:?}");

        let tracked = std::process::Command::new("git")
            .args(["ls-files"])
            .current_dir(dir.path())
            .output()
            .expect("ls-files");
        let text = String::from_utf8_lossy(&tracked.stdout);
        assert!(!text.contains("src/a.ts"), "子文件应退出索引：{text}");
        assert!(!text.contains("src/deep/b.ts"), "孙文件也应退出索引：{text}");
        // 只动这一个目录
        assert!(text.contains("keep/keep.txt"), "兄弟目录不该被动：{text}");

        // 文件还在磁盘上
        assert!(dir.path().join("src/a.ts").exists());
        assert!(dir.path().join("src/deep/b.ts").exists());
    }

    /// 有一个提交的夹具仓库（`a.md` 与 `b.ts` 都已跟踪）。
    fn fixture_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        run_in(dir.path(), &["init", "-q", "-b", "main"]);
        run_in(dir.path(), &["config", "user.name", "测试 用户"]);
        run_in(dir.path(), &["config", "user.email", "t@example.com"]);
        std::fs::write(dir.path().join("a.md"), "文档\n").expect("write");
        std::fs::write(dir.path().join("b.ts"), "代码\n").expect("write");
        run_in(dir.path(), &["add", "-A"]);
        run_in(dir.path(), &["commit", "-q", "-m", "init"]);
        dir
    }

    fn gitignore(dir: &tempfile::TempDir) -> String {
        std::fs::read_to_string(dir.path().join(".gitignore")).unwrap_or_default()
    }

    /// ① 忽略已跟踪改动文件 → `.gitignore` 多一行 `/<file>`、文件仍在磁盘、
    ///    该文件变成**一条待提交的删除**（`git rm --cached` 的必然结果，见交付说明）。
    #[test]
    fn ignore_tracked_file_keeps_it_on_disk() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("b.ts"), "改了\n").expect("write");

        let after = ignore_paths(&repo, &["b.ts".to_string()], &[]).expect("ignore 应成功");
        assert!(gitignore(&dir).contains("/b.ts"), "gitignore={}", gitignore(&dir));
        assert!(dir.path().join("b.ts").exists(), "磁盘文件必须保留");
        // `rm --cached` 后索引里没有 b.ts，git status 如实报「已暂存的删除」；
        // 这条记录提交一次之后，文件就彻底变成「被忽略且不在版本库」。
        let entry = after.changes.iter().find(|item| item.path == "b.ts");
        match entry {
            Some(item) => {
                assert_eq!(item.status, "D", "应是删除而不是改动：{item:?}");
                assert!(item.staged, "应已暂存：{item:?}");
            }
            None => { /* 某些 git 版本会直接不再列出，也算通过 */ }
        }
    }

    /// ② 忽略后缀 `.md` → 只对已跟踪 `.md` 生效，且 `*.md` 只写一次（重复忽略不重复写）。
    #[test]
    fn ignore_extension_is_idempotent() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();

        ignore_paths(&repo, &[], &[".md".to_string()]).expect("ignore 应成功");
        let first = gitignore(&dir);
        assert!(first.contains("*.md"), "gitignore={first}");
        assert!(dir.path().join("b.ts").exists());

        ignore_paths(&repo, &[], &["MD".to_string()]).expect("重复 ignore 应成功");
        let second = gitignore(&dir);
        assert_eq!(
            second.matches("*.md").count(),
            1,
            "`*.md` 只应出现一次：{second}"
        );
    }

    /// ①-b 追加 pattern 时**不得改写用户已有的 `.gitignore`**（行首空格 / CRLF / 末行无换行）。
    ///
    /// 这三点都是真实语义：
    /// - `  # not-a-comment` 在 gitignore 里是 **pattern**（首字符是空格，不是 `#`），
    ///   trim 后变成注释 → 原本被忽略的文件重新出现；
    /// - CRLF 被整份换成 LF → 提交时一整片假 diff；
    /// - 末行没有换行时追加，必须自己补一个，否则新 pattern 会跟旧行粘成一行。
    #[test]
    fn ignore_appends_without_rewriting_existing_lines() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        let original = "  # not-a-comment\r\nnode_modules\r\n*.log";
        std::fs::write(dir.path().join(".gitignore"), original).expect("write");

        ignore_paths(&repo, &["b.ts".to_string()], &[]).expect("ignore 应成功");

        let text = gitignore(&dir);
        assert!(text.starts_with(original), "原有内容必须逐字节保留：{text:?}");
        assert!(text.contains("\r\n/b.ts\r\n"), "追加行应沿用 CRLF 且有独立一行：{text:?}");
        assert!(!text.contains("\n# not-a-comment"), "行首空格是 pattern，不能被 trim 成注释：{text:?}");
    }

    /// ③ 忽略未跟踪文件 → 只写 `.gitignore`，不调 `rm`（文件仍在磁盘上）。
    #[test]
    fn ignore_untracked_file_only_writes_gitignore() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("temp.log"), "日志\n").expect("write");

        let after = ignore_paths(&repo, &["temp.log".to_string()], &[]).expect("ignore 应成功");
        assert!(gitignore(&dir).contains("/temp.log"));
        assert!(dir.path().join("temp.log").exists());
        assert!(!after.changes.iter().any(|item| item.path == "temp.log"));
    }

    /// ④ `.gitignore` 不存在时能创建。
    #[test]
    fn ignore_creates_gitignore_when_missing() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        assert!(gitignore(&dir).is_empty(), "夹具里还没有 .gitignore");

        ignore_paths(&repo, &["b.ts".to_string()], &[]).expect("ignore 应成功");
        assert!(gitignore(&dir).contains("/b.ts"));
    }

    #[test]
    fn normalizes_extensions_and_patterns() {
        assert_eq!(normalize_ext("md"), ".md");
        assert_eq!(normalize_ext(".MD"), ".md");
        assert_eq!(normalize_ext("  "), "");
        assert_eq!(file_pattern("src/a.md"), "/src/a.md");
        assert_eq!(file_pattern("./src\\a.md"), "/src/a.md");
        assert_eq!(ext_pattern("md"), "*.md");
    }

    /*
     * ==================== v0.3.17（计划第 17 条）：目录形态 ====================
     *
     * 三件事的验证结论都钉在这里：
     * ① 目录一律写 `/<rel>/`（`/build` 会连同名普通文件一起忽略）；
     * ② 归一化：空格 / 中文 / 前导 `./` / 尾斜杠 / 正反斜杠混用，落盘形态唯一；
     * ③ 已有 `/build` 时再点「忽略该目录」不追加 `/build/`（等价形态判重）。
     */

    /// ① 目录 pattern 的书写规则（归一化 + 转义的「输入 → 落盘行」对照表）。
    #[test]
    fn patterns_are_anchored_and_escaped() {
        // 目录：一律带尾斜杠
        assert_eq!(dir_pattern("build"), "/build/");
        assert_eq!(dir_pattern("build/"), "/build/");
        assert_eq!(dir_pattern("build///"), "/build/");
        assert_eq!(dir_pattern("./build"), "/build/");
        assert_eq!(dir_pattern(".\\build"), "/build/");
        assert_eq!(dir_pattern("  build  "), "/build/");
        // 正反斜杠混用 → 全部正斜杠
        assert_eq!(dir_pattern("src\\deep/lib"), "/src/deep/lib/");
        // 空格 / 中文原样落行（gitignore 只在**行尾**吃空格，行中间是字面量）
        assert_eq!(dir_pattern("a b/构建 输出"), "/a b/构建 输出/");
        // 通配符必须转义：不转 `/a[1]/` 会连 `a1/` 一起忽略；只转 `[` 就够
        // （没有配对 `[` 的 `]` 本身就是字面量，真 git 验过）
        assert_eq!(dir_pattern("a[1]"), "/a\\[1]/");
        assert_eq!(file_pattern("star*"), "/star\\*");
        assert_eq!(file_pattern("q?dir/x.md"), "/q\\?dir/x.md");
        // 行尾空白在归一化阶段就被剪掉（见 `normalize_rel` 的取舍说明）
        assert_eq!(file_pattern("my file "), "/my file");
        assert_eq!(dir_pattern("trail "), "/trail/");
        // 空 / 只有斜杠 / 带 `..` 的一律判空（调用方据此跳过）
        assert_eq!(dir_pattern(""), "");
        assert_eq!(dir_pattern("/"), "");
        assert_eq!(dir_pattern("../outside"), "");
    }

    /// `git check-ignore --no-index`：只看 `.gitignore` 规则，不看索引。
    ///
    /// 必须带 `--no-index`：默认行为会把**已跟踪**的文件一律报成「不忽略」，
    /// 那样这条用例永远绿，等于没测。
    fn check_ignored(repo: &Path, path: &str) -> bool {
        std::process::Command::new("git")
            .args(["check-ignore", "--no-index", "-q", path])
            .current_dir(repo)
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    /// ③ 尾斜杠的全部意义：目录 `build` 被忽略之后，把 **`build` 换成同名普通文件**，
    ///    它不该被这条规则吃掉（`/build` 会吃掉它 —— 这就是不加尾斜杠的代价）。
    #[test]
    fn dir_pattern_does_not_swallow_a_same_named_file() {
        let dir = fixture_repo();
        std::fs::create_dir_all(dir.path().join("build")).expect("mkdir");
        std::fs::write(dir.path().join("build/a.txt"), "a\n").expect("write");
        run_in(dir.path(), &["add", "-A"]);
        run_in(dir.path(), &["commit", "-q", "-m", "build"]);

        let repo = dir.path().to_string_lossy().to_string();
        ignore_paths(&repo, &["build".to_string()], &[]).expect("忽略目录应成功");
        assert_eq!(gitignore(&dir), "/build/\n");
        assert!(check_ignored(dir.path(), "build"), "目录本身应被忽略");

        // 目录没了，同名普通文件顶上
        std::fs::remove_dir_all(dir.path().join("build")).expect("rmdir");
        std::fs::write(dir.path().join("build"), "#!/bin/sh\n").expect("write");
        assert!(
            !check_ignored(dir.path(), "build"),
            "同名普通文件不该被 `/build/` 忽略"
        );

        // 换成 `/build` 就会被吃掉 —— 反向确认上面那条断言真的在测东西
        std::fs::write(dir.path().join(".gitignore"), "/build\n").expect("write");
        assert!(
            check_ignored(dir.path(), "build"),
            "`/build` 会连同名普通文件一起忽略"
        );
    }

    /// ② 目录名带空格 / 中文时落盘形态仍然可用（真 git 复核，不看字符串就算数）。
    #[test]
    fn ignore_directory_with_space_and_chinese() {
        let dir = fixture_repo();
        for name in ["构建 输出", "构建输出"] {
            std::fs::create_dir_all(dir.path().join(name)).expect("mkdir");
            std::fs::write(dir.path().join(name).join("a.md"), "a\n").expect("write");
        }
        run_in(dir.path(), &["add", "-A"]);
        run_in(dir.path(), &["commit", "-q", "-m", "zh"]);

        // 尾斜杠 + 前导 `./` 一起给，验证归一化
        let repo = dir.path().to_string_lossy().to_string();
        ignore_paths(&repo, &["./构建 输出/".to_string()], &[]).expect("忽略目录应成功");

        assert_eq!(gitignore(&dir), "/构建 输出/\n");
        assert!(check_ignored(dir.path(), "构建 输出/a.md"), "带空格的目录应被忽略");
        // 空格是字面量，不会被当成分隔符：少了空格的兄弟目录必须没事
        assert!(
            !check_ignored(dir.path(), "构建输出/a.md"),
            "不该误伤去掉空格的同名兄弟目录"
        );
    }

    /// ③ 幂等：同一次会话里连点两次只落一行，并且两次都真的「停止跟踪」。
    #[test]
    fn ignore_directory_is_idempotent() {
        let dir = fixture_repo();
        std::fs::create_dir_all(dir.path().join("dist")).expect("mkdir");
        std::fs::write(dir.path().join("dist/out.js"), "x\n").expect("write");
        run_in(dir.path(), &["add", "-A"]);
        run_in(dir.path(), &["commit", "-q", "-m", "dist"]);

        let repo = dir.path().to_string_lossy().to_string();
        ignore_paths(&repo, &["dist".to_string()], &[]).expect("第一次应成功");
        let first = gitignore(&dir);
        ignore_paths(&repo, &["dist".to_string()], &[]).expect("第二次应成功");

        assert_eq!(gitignore(&dir), first, "第二次不该动 .gitignore：{first:?}");
        assert_eq!(first.matches("/dist/").count(), 1, "只该有一行：{first:?}");
    }

    /// ③-b `.gitignore` 里已有人手写的 `/dist`（无尾斜杠）时，**不追加** `/dist/`。
    ///
    /// 为什么不追加也不掩盖意图：`/dist` 的作用域**严格包含** `/dist/`，
    /// gitignore 是叠加的（没有 `!` 取反时与顺序无关），再写一行 `/dist/` 一个像素的
    /// 行为都不会变 —— 它既不能「升级」成更严格的形态（`/dist` 那行还在），
    /// 又只是噪音。想收紧只能由用户自己删掉 `/dist`，那是编辑器该干的活，不是我们的。
    #[test]
    fn existing_slashless_line_counts_as_duplicate_for_directory() {
        let dir = fixture_repo();
        std::fs::create_dir_all(dir.path().join("dist")).expect("mkdir");
        std::fs::write(dir.path().join("dist/out.js"), "x\n").expect("write");
        run_in(dir.path(), &["add", "-A"]);
        run_in(dir.path(), &["commit", "-q", "-m", "dist"]);
        std::fs::write(dir.path().join(".gitignore"), "/dist\n").expect("write");

        let repo = dir.path().to_string_lossy().to_string();
        ignore_paths(&repo, &["dist".to_string()], &[]).expect("应成功");

        assert_eq!(gitignore(&dir), "/dist\n", "不该追加 /dist/");
        // 但「停止跟踪」照做：判重只是不写行，不是跳过动作
        let text = String::from_utf8_lossy(
            &std::process::Command::new("git")
                .args(["ls-files"])
                .current_dir(dir.path())
                .output()
                .expect("ls-files")
                .stdout,
        )
        .to_string();
        assert!(!text.contains("dist/out.js"), "仍应退出索引：{text}");
    }

    /// ④ 整个目录已从磁盘删干净（变更列表里只剩删除记录）时，仍能认出它是目录
    ///    —— 靠 `ls-files -- <rel>/` 反推，落盘仍是 `/build/`。
    #[test]
    fn deleted_directory_still_gets_trailing_slash() {
        let dir = fixture_repo();
        std::fs::create_dir_all(dir.path().join("build")).expect("mkdir");
        std::fs::write(dir.path().join("build/a.txt"), "a\n").expect("write");
        run_in(dir.path(), &["add", "-A"]);
        run_in(dir.path(), &["commit", "-q", "-m", "build"]);
        std::fs::remove_dir_all(dir.path().join("build")).expect("rmdir");

        let repo = dir.path().to_string_lossy().to_string();
        ignore_paths(&repo, &["build".to_string()], &[]).expect("应成功");

        assert_eq!(gitignore(&dir), "/build/\n");
        let text = String::from_utf8_lossy(
            &std::process::Command::new("git")
                .args(["ls-files"])
                .current_dir(dir.path())
                .output()
                .expect("ls-files")
                .stdout,
        )
        .to_string();
        assert!(!text.contains("build/a.txt"), "已删除的目录也要退出索引：{text}");
    }

    #[test]
    fn empty_input_is_rejected() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        let err = ignore_paths(&repo, &[], &[]).expect_err("应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
    }
}
