//! 偏好文件读写：`<数据目录>/prefs.json`（架构文档 §A2 / §A3.1 #2~#5）。
//!
//! 「数据目录」见 [`crate::paths`]：Windows 上可写时是 **exe 同级 `data/`**（便携模式），
//! 不可写时回退 `%APPDATA%/zgit`；macOS 上固定 `~/Library/Application Support/zgit`。
//! **没有「旧位置迁移」**（v0.3.5 删掉）：数据目录是唯一真相，删掉它 = 空启动。
//!
//! 内容只有 `theme` / `recentRepos` / `logPageSize` 三项（P0-15、P0-1、R-10）。
//! 读写都必须**容错**：文件损坏、目录不可写都不应该让应用起不来。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use chrono::{DateTime, Local};

use crate::error::{AppError, ErrCode};
use crate::models::{
    Prefs, RecentRepo, SessionTab, TabsSession, DEFAULT_LOG_PAGE_SIZE, MAX_ALIAS_CHARS,
    MAX_GROUP_CHARS, MAX_GROUPS, MAX_RECENT_REPOS, MAX_SESSION_TABS, TABS_VERSION,
};

/// 偏好目录 = 程序数据目录（`paths::data_dir()`：便携 `exe/data`，否则回退系统目录）。
pub fn prefs_dir() -> PathBuf {
    crate::paths::data_dir()
}

/// 偏好文件完整路径。
pub fn prefs_path() -> PathBuf {
    prefs_dir().join("prefs.json")
}

/// 读取偏好；任何异常都退化成默认值（`theme=dark` / 空最近列表 / 2000）。
///
/// v0.3.5 起**不再从旧位置搬 prefs.json**：软件还没上线，没有「升级上来的用户」要照顾，
/// 而那段迁移会把「删掉 data/」变成假动作（删完下次启动又搬回来）。现在数据目录唯一：
/// 文件不在 = 默认值 = 空启动。
pub fn load() -> Prefs {
    load_from(&prefs_path())
}

/// 从指定路径读取（供测试使用）。
///
/// 主文件解析失败时**再试一次 `.json.bak`**（架构 09 §1.6 的读侧兜底）：
/// 外部工具把 `prefs.json` 写成半截、或上次 rename 前恰好断电时，`.bak` 是唯一
/// 还能救回用户手打的那 8 个别名的地方 —— 回默认值等于让用户重新命名一遍。
/// 两者都不可用才回默认值（与老行为一致）。
pub fn load_from(path: &Path) -> Prefs {
    let primary = std::fs::read_to_string(path);
    match primary {
        Ok(text) => match serde_json::from_str::<Prefs>(&text) {
            Ok(prefs) => return finalize_prefs(prefs),
            Err(e) => eprintln!("[zgit] prefs.json 解析失败，尝试 .bak：{e}"),
        },
        // 文件不存在是正常情况（首次启动），不必去找 .bak
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Prefs::default(),
        Err(e) => eprintln!("[zgit] prefs.json 读取失败，尝试 .bak：{e}"),
    }

    let backup = backup_path(path);
    if let Ok(text) = std::fs::read_to_string(&backup) {
        match serde_json::from_str::<Prefs>(&text) {
            Ok(prefs) => {
                eprintln!("[zgit] 已从 {} 恢复偏好", backup.display());
                return finalize_prefs(prefs);
            }
            Err(e) => eprintln!("[zgit] {} 也解析失败：{e}", backup.display()),
        }
    }
    eprintln!("[zgit] 偏好文件不可用，改用默认值");
    Prefs::default()
}

/// 读出来之后的统一收口（主文件与 `.bak` 两条路径共用，避免两处规则分叉）。
fn finalize_prefs(mut prefs: Prefs) -> Prefs {
    prefs.theme = normalize_theme(&prefs.theme);
    if prefs.log_page_size == 0 {
        prefs.log_page_size = DEFAULT_LOG_PAGE_SIZE;
    }
    prefs.recent_repos.truncate(MAX_RECENT_REPOS);
    refresh_exists(&mut prefs.recent_repos);
    // 账号元数据同上：手改 / 老文件里若堆了一大串，收口到上限，避免设置页一次铺几百行。
    // 手改坏的条目（没 host）直接丢掉，别让它占着位置。
    prefs.credentials.retain(|meta| !meta.host.trim().is_empty());
    prefs.credentials.truncate(crate::credential::MAX_CREDENTIALS);
    // 会话也走一遍归一化：手改过 prefs.json / 老版本遗留的超长会话都能被收口，
    // 不会让前端拿到 200 个标签然后启动卡死。
    prefs.tabs_session = normalize_session(prefs.tabs_session.take());
    prefs.log_level = normalize_log_level(&prefs.log_level);
    prefs
}

/// 写回偏好（自动创建目录，UTF-8 紧凑 JSON）。
pub fn save(prefs: &Prefs) -> Result<(), AppError> {
    write_to(&prefs_path(), prefs)
}

/// `<路径>.json.tmp`（同目录，保证 rename 不跨卷）。
fn temp_path(path: &Path) -> PathBuf {
    path.with_extension("json.tmp")
}

/// `<路径>.json.bak`（上一份完整文件的副本）。
fn backup_path(path: &Path) -> PathBuf {
    path.with_extension("json.bak")
}

/// `save` 的可测内核（显式给目标路径，不读环境变量 / 不碰真实数据目录）。
///
/// **原子写**（架构 09 §1.6）：以前是 `std::fs::write` 直接覆盖，进程在写的过程中
/// 被杀 / 断电就留下一份半截 JSON —— 主题和最近仓库丢了还能重建，用户手打的别名
/// 丢了没法重建。现在按「序列化 → 写 temp + fsync → 备份旧文件 → rename」四步：
///
/// 1. **先序列化**：失败时磁盘上一个字节都不动（不会出现「文件被清空后写失败」）；
/// 2. 写 `*.json.tmp` 并 `sync_all`：rename 之前的可见文件始终是完整旧文件；
/// 3. `copy` 成 `*.json.bak`：**尽力而为**，失败只打日志（只读 / 被占用不该阻断主流程）；
/// 4. `rename` 覆盖：Windows 上 `std::fs::rename` 走 `MoveFileExW + REPLACE_EXISTING`，
///    是替换语义。被杀软 / 索引器短暂占用时重试一次（20ms），仍失败则删 tmp 并报错。
pub fn write_to(path: &Path, prefs: &Prefs) -> Result<(), AppError> {
    // 1) 先序列化：失败时磁盘上的旧文件一个字节都不动
    let text = serde_json::to_string_pretty(prefs)
        .map_err(|e| AppError::new(ErrCode::GitFailed, "偏好序列化失败").with_detail(e.to_string()))?;
    if let Some(dir) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(dir) {
            return Err(AppError::new(ErrCode::GitFailed, "无法创建偏好目录")
                .with_detail(format!("{}：{e}", dir.display())));
        }
    }

    // 2) 写 temp（同目录 → rename 不跨卷，也不会出现「半个文件被 rename 上去」）
    let tmp = temp_path(path);
    let write_tmp = || -> std::io::Result<()> {
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()
    };
    if let Err(e) = write_tmp() {
        let _ = std::fs::remove_file(&tmp);
        return Err(AppError::new(ErrCode::GitFailed, "无法写入偏好文件")
            .with_detail(format!("{}：{e}", tmp.display())));
    }

    // 3) 尽力备份旧文件，**但只在旧文件还能解析成 `Prefs` 时才备份**。
    //
    // 为什么加这道检查：主文件被外部工具写成半截时，`load_from` 会从 `.bak` 恢复；
    // 若这时用户又改了一次偏好，旧实现会把**已损坏的主文件** copy 成新的 `.bak` ——
    // 唯一的好备份被覆盖，紧接着 rename 万一失败就主备双坏、彻底没得救。
    if path.exists() {
        let healthy = std::fs::read_to_string(path)
            .ok()
            .and_then(|text| serde_json::from_str::<Prefs>(&text).ok())
            .is_some();
        if healthy {
            if let Err(e) = std::fs::copy(path, backup_path(path)) {
                eprintln!("[zgit] 备份偏好文件失败（忽略）：{e}");
            }
        } else {
            eprintln!("[zgit] 现有偏好文件无法解析，跳过备份（保留上一份 .bak）");
        }
    }

    // 4) 原子替换；失败重试一次（杀软 / 索引器短暂占用是 Windows 上的常态）
    match std::fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(first) => {
            std::thread::sleep(Duration::from_millis(20));
            match std::fs::rename(&tmp, path) {
                Ok(()) => Ok(()),
                Err(second) => {
                    let _ = std::fs::remove_file(&tmp);
                    Err(AppError::new(ErrCode::GitFailed, "无法写入偏好文件").with_detail(format!(
                        "{}：{first} / 重试：{second}",
                        path.display()
                    )))
                }
            }
        }
    }
}

/* ------------------------- 标签页会话（v0.7） ------------------------- */

/// 校验 + 归一化一份「可能来自旧版本 / 手改过」的会话。
///
/// **本函数是落盘侧的唯一权威**（架构 09 §1.5 的规则表）；前端 `lib/session.ts::sanitizeSession`
/// 按同一张表实现，两侧跑同一份 `lib/__fixtures__/session-cases.json` 防漂移。
///
/// 顺序（**不能调换**，否则幂等性/兼容性都会破）：
/// 1. `None` / `v != 1` → `None`（老结构直接丢弃，不当成空会话 —— 空会话也会占一行 JSON）；
/// 2. 丢掉空路径的脏条目；
/// 3. 同一个仓库（Windows 大小写 / 分隔符都算同一个）只留**第一条**；
/// 4. 超过 [`MAX_SESSION_TABS`] 条 → 保留**最近**的（尾部），并保证 `active` 一定在列；
/// 5. `active` 不在 `tabs` 里 → `None`（由前端决定回退到第一个）；
/// 6. 别名 / 分组 / 分组列表 / 固定序号四条新规则（见 [`normalize_tab_meta`]）。
pub fn normalize_session(raw: Option<TabsSession>) -> Option<TabsSession> {
    let mut session = raw?;
    if session.v != TABS_VERSION {
        return None;
    }
    session.tabs.retain(|tab| !trim_label(&tab.path).is_empty());
    // `path` / `name` 与别名 / 分组名用**同一套**裁剪口径（`trim_label`，与前端
    // `sanitizeSession` 同口径）：不裁剪会让「手改出一格空格」变成两个不同仓库，
    // `active` 也匹配不上；`name` 清空后回落到路径末段，标签条上才不会出现无名标签。
    // 用 `trim_label` 而不是 `str::trim`：后者不认识 U+FEFF，前端 `trim()` 认识 ——
    // 同一份 `"\u{FEFF} 仓库名"` 会在两端算出不同的名字。
    for tab in session.tabs.iter_mut() {
        tab.path = trim_label(&tab.path).to_string();
        let name = trim_label(&tab.name);
        tab.name = if name.is_empty() { base_name(&tab.path) } else { name.to_string() };
    }
    // 去重：与前端 `sanitizeSession` 的 `seen` 集合同口径（留第一条，保持打开顺序）。
    // 不去重会让磁盘上的 12 条窗口里混进重复路径，用户实际能恢复的仓库就少于 12 个。
    let mut seen: Vec<String> = Vec::with_capacity(session.tabs.len());
    session.tabs.retain(|tab| {
        let key = normalize_path(&tab.path);
        if seen.contains(&key) {
            return false;
        }
        seen.push(key);
        true
    });
    if session.tabs.is_empty() {
        return None;
    }

    // `active` 也 trim 后再匹配：手改过的 JSON 里带一格空格很常见，
    // 不 trim 就会「标签在、active 却认不出来」（前端同口径）。
    let active_path = session.active.clone().map(|want| trim_label(&want).to_string());
    // `active` 必须能在 `tabs` 里按「归一化路径」找到，否则回填成 `tabs` 里的原样拼写；
    // 找不到就置 None（与前端一致）。
    let active = match active_path {
        Some(want) => session
            .tabs
            .iter()
            .find(|tab| same_path(&tab.path, &want))
            .map(|tab| tab.path.clone()),
        None => None,
    };

    let tabs = trim_tabs(&session.tabs, active.as_deref());
    // 规则 6：必须**排在截断之后** —— 被截掉的标签不该再往 `groups` 里登记分组。
    let mut groups = normalize_groups(session.groups);
    let tabs = normalize_tab_meta(tabs, &mut groups);
    Some(TabsSession { v: TABS_VERSION, tabs, active, groups })
}

/// 对每条标签的 `alias` / `group` / `pin` 与整份 `groups` 做归一化（架构 09 §1.5 规则 5~8）。
///
/// - `alias`：trim；空 → `None`；按**字符**截 [`MAX_ALIAS_CHARS`]（不是字节：中英混排时
///   按字节截会把一个汉字砍成半个，落盘后 JSON 里出现替换符）；
/// - `groups`：逐项 trim、丢空、忽略大小写去重保留首次拼写、每项截 [`MAX_GROUP_CHARS`]、
///   总上限 [`MAX_GROUPS`]；
/// - `group`：trim；空 → `None`；不在 `groups` 里 → **补登记到末尾**（宁可多一个分组名，
///   也不让归属凭空消失）；登记不进去（已满 24）→ `None`。命中的分组名改写成
///   **登记时的拼写** —— 前端色条按 `groups.indexOf(name)` 取色，拼写不一致就取不到色；
/// - `pin`：非法值（`None`）保留；其余按 `(pin 升序, tab 原序)` 稳定排序后重编号 `1..n`。
///   重编号是为了让「固定先后」永远可比较，同时把重复值收口 —— 这也是幂等性的前提。
fn normalize_tab_meta(mut tabs: Vec<SessionTab>, groups: &mut Vec<String>) -> Vec<SessionTab> {
    for tab in tabs.iter_mut() {
        tab.alias = normalize_alias(tab.alias.take());
        tab.group = normalize_tab_group(tab.group.take(), groups);
    }
    let pins: Vec<Option<u32>> = tabs.iter().map(|tab| tab.pin).collect();
    let renumbered = renumber_pins(&pins);
    for (tab, pin) in tabs.iter_mut().zip(renumbered) {
        tab.pin = pin;
    }
    tabs
}

/// 标签文案（别名 / 分组名）的裁剪口径，**与前端 `lib/tabs.ts::trimLabel` 逐字符对齐**。
///
/// 两个标准库在这里正好相反：
/// - JS 的 `String.prototype.trim` 去掉 U+FEFF（BOM），但**保留** U+0085（NEL）；
/// - Rust 的 `char::is_whitespace` 把 NEL 算空白，却不认识 FEFF。
///
/// 不统一的话，同一份 `"\u{FEFF} 前端 "` 在 Rust 上留着 BOM、在 TS 上被剪掉 ——
/// 别名长度（截 20 / 16 字符）与「同名去重」的结果都会不一致。
/// 统一成「去 Unicode 空白 + FEFF，但**不**去 NEL」。
fn trim_label(text: &str) -> &str {
    text.trim_matches(|c: char| c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{0085}'))
}

/// 别名归一化：trim → 空归 `None` → 按字符截 [`MAX_ALIAS_CHARS`]。
pub fn normalize_alias(raw: Option<String>) -> Option<String> {
    let text = trim_label(&raw?).to_string();
    if text.is_empty() {
        return None;
    }
    Some(truncate_chars(&text, MAX_ALIAS_CHARS))
}

/// `groups` 归一化：trim、丢空、忽略大小写去重（保留首次拼写）、截 [`MAX_GROUP_CHARS`]、
/// 总上限 [`MAX_GROUPS`]。
pub fn normalize_groups(raw: Vec<String>) -> Vec<String> {
    let mut result: Vec<String> = Vec::with_capacity(raw.len().min(MAX_GROUPS));
    for item in raw {
        let text = trim_label(&item);
        if text.is_empty() {
            continue;
        }
        let text = truncate_chars(text, MAX_GROUP_CHARS);
        // 忽略大小写去重：`FrontEnd` 与 `frontend` 是同一个分组（PRD 1.1 的「名字即稳定键」）
        if result.iter().any(|existing| same_group_name(existing, &text)) {
            continue;
        }
        if result.len() >= MAX_GROUPS {
            break;
        }
        result.push(text);
    }
    result
}

/// 一条标签的 `group` 归一化 + **孤儿补登记**（会就地改 `groups`）。
fn normalize_tab_group(raw: Option<String>, groups: &mut Vec<String>) -> Option<String> {
    let text = trim_label(&raw?).to_string();
    if text.is_empty() {
        return None;
    }
    let text = truncate_chars(&text, MAX_GROUP_CHARS);
    // 命中已登记的分组 → 用登记的拼写（忽略大小写匹配，拼写以「首次登记」为准）
    if let Some(existing) = groups.iter().find(|item| same_group_name(item, &text)) {
        return Some(existing.clone());
    }
    if groups.len() >= MAX_GROUPS {
        // 登记不进去就别硬塞归属，否则前端会出现「指向不存在分组的标签」
        return None;
    }
    groups.push(text.clone());
    Some(text)
}

/// 固定序号重编号：按 `(pin 升序, 原序)` 稳定排序后重新编号 `1..n`，未固定的保持 `None`。
///
/// 重复值（手改 / 老版本并发写）不报错，按出现顺序依次给号 —— 用户看到的是
/// 「固定区里还是这两张，顺序没变」，而不是一个错误提示。
fn renumber_pins(pins: &[Option<u32>]) -> Vec<Option<u32>> {
    let mut order: Vec<usize> = pins
        .iter()
        .enumerate()
        .filter(|(_, pin)| pin.is_some())
        .map(|(index, _)| index)
        .collect();
    order.sort_by_key(|index| (pins[*index].unwrap_or(0), *index));
    let mut result: Vec<Option<u32>> = vec![None; pins.len()];
    for (rank, index) in order.into_iter().enumerate() {
        result[index] = Some(rank as u32 + 1);
    }
    result
}

/// 路径末段（`D:/a/b` → `b`），与前端 `lib/session.ts::baseName` 同口径。
///
/// 只用于「会话里 `name` 是空串」的兜底：标签条上不能出现一张没有名字的标签。
pub fn base_name(path: &str) -> String {
    // 先把分隔符统一成正斜杠再切（`replace` 的结果要活到 `parts` 用完）
    let normalized = path.replace('\\', "/");
    let parts: Vec<&str> = normalized
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    match parts.last() {
        Some(last) => (*last).to_string(),
        // 全是分隔符（`"///"`）→ 原样返回，至少不是空串
        None => path.to_string(),
    }
}

/// 按**字符**（不是字节）截断。
fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

/// 分组名是否同名（忽略大小写；两侧都已 trim）。
fn same_group_name(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

/// 截断到 [`MAX_SESSION_TABS`] 条：保留最近打开的，并把 `active` 保进来。
///
/// 与前端 `trimTabs` 同一套规则：`active` 落在被丢掉的老标签里时，放到最前、挤掉窗口里最老的一条。
pub fn trim_tabs(tabs: &[SessionTab], active: Option<&str>) -> Vec<SessionTab> {
    if tabs.len() <= MAX_SESSION_TABS {
        return tabs.to_vec();
    }
    let limited = tabs[tabs.len() - MAX_SESSION_TABS..].to_vec();
    let Some(active) = active else {
        return limited;
    };
    if limited.iter().any(|tab| same_path(&tab.path, active)) {
        return limited;
    }
    let Some(active_tab) = tabs.iter().find(|tab| same_path(&tab.path, active)) else {
        return limited;
    };
    // 保 active：放在最前，挤掉窗口里最老的一条
    let mut result = Vec::with_capacity(MAX_SESSION_TABS);
    result.push(active_tab.clone());
    result.extend(limited.into_iter().skip(1));
    result
}

/// 把会话写进偏好（纯函数，`AppState::set_tabs_session` 与单测共用）。
///
/// 返回**是否真的变了**：这条命令会被前端高频调用（每次开关 / 切换标签），
/// 值没变就不落盘 —— 与 `replace_ssh_key` 的幂等做法一致。
pub fn assign_session(prefs: &mut Prefs, session: Option<TabsSession>) -> bool {
    let normalized = normalize_session(session);
    if prefs.tabs_session == normalized {
        return false;
    }
    prefs.tabs_session = normalized;
    true
}

/// `set_prefs` 落盘前对会话字段的合并策略（`AppState::replace_prefs` 用）。
///
/// `set_prefs` 的调用方（老前端 / 手工构造的 `Prefs`）通常**不带** `tabsSession`，
/// 整份覆盖会把它冲成 `null` —— 那就等于又一次「重启后标签全丢」。
///
/// v0.9 起 `keep_session` 还要防**另一种**覆盖（架构 09 §1.8）：调用方带了一份**合法但没元数据**
/// 的会话（只有 `{path,name}`，例如 `log_level` 那条路径上的老前端载荷）时，
/// 老实现 `normalize(incoming).or(existing)` 会直接取 `incoming`，把用户手打的别名冲掉。规则改为：
///
/// 1. `incoming` 归一化后**自带元数据**（任一 tab 有 alias/group/pin，或 `groups` 非空）→ 用 `incoming`；
/// 2. 否则若 `existing` 有元数据**且两者 path 集合完全相同** → 用 `existing`
///    （保住元数据，但不复活已被关掉的标签：path 集合不同就说明用户真的改过标签集）；
/// 3. 其余 → `incoming.or(existing)`（老行为，显式覆盖仍然生效）。
///
/// 抽成纯函数是为了能单测（`replace_prefs` 本身要读真实数据目录，不适合单测）。
pub fn keep_session(incoming: Option<TabsSession>, existing: Option<TabsSession>) -> Option<TabsSession> {
    let normalized = normalize_session(incoming);
    if let (Some(next), Some(prev)) = (normalized.as_ref(), existing.as_ref()) {
        if session_has_meta(next) {
            return normalized;
        }
        if session_has_meta(prev) && same_tab_set(next, prev) {
            return Some(prev.clone());
        }
    }
    normalized.or(existing)
}

/// 这份会话自带任何标签元数据吗（别名 / 分组 / 固定 / 分组列表）。
fn session_has_meta(session: &TabsSession) -> bool {
    !session.groups.is_empty()
        || session
            .tabs
            .iter()
            .any(|tab| tab.alias.is_some() || tab.group.is_some() || tab.pin.is_some())
}

/// 两份会话的 tab 集合是否**完全一致**（按归一化路径比较多重集合；归一化后已无重复）。
fn same_tab_set(a: &TabsSession, b: &TabsSession) -> bool {
    if a.tabs.len() != b.tabs.len() {
        return false;
    }
    a.tabs
        .iter()
        .all(|tab| b.tabs.iter().any(|other| same_path(&other.path, &tab.path)))
}

/// 日志级别归一化：只认四个值；空串 / 手改错的键回到「构建默认值」
/// （开发版 `debug`、正式版 `off`），而不是静默变成 `off` 或 `debug`。
pub fn normalize_log_level(level: &str) -> String {
    match level {
        "off" | "error" | "info" | "debug" => level.to_string(),
        _ => crate::models::default_log_level(),
    }
}

/// 把偏好里的字符串映射成 `log::LevelFilter`。
///
/// 非法值一律按 `Info` 处理（[`normalize_log_level`] 已经挡过一次，这里是兜底）：
/// 宁可多记几条，也不要因为一个手改坏的键让整个日志系统静默失效。
///
/// 放在 `prefs` 而不是命令层：`app::run()` 建 logger 之前要用它定下启动时的级别，
/// 而那时命令层还没被调用过 —— 只有一个副本才不会出现「启动按 A 表、切级别按 B 表」。
pub(crate) fn level_filter(name: &str) -> ::log::LevelFilter {
    match name {
        "off" => ::log::LevelFilter::Off,
        "error" => ::log::LevelFilter::Error,
        "debug" => ::log::LevelFilter::Debug,
        _ => ::log::LevelFilter::Info,
    }
}

/// 主题值归一化（auto / dark / light / warm，其余一律 dark）。
///
/// 主题的唯一权威在前端的 `localStorage`（见 `src/lib/prefs.ts`），这个字段只是
/// 早期版本的遗留镜像；但 `set_prefs` 仍会过一遍这里 —— 不认识 `warm` 的话，
/// 前端一旦回读就会把「暖沙」静默改成深色。
pub fn normalize_theme(theme: &str) -> String {
    match theme {
        // v0.3.9（计划第 11 条）：'auto' 必须原样存盘回读 —— 归一成 dark 的话，
        // Rust 侧的镜像会永远写回 dark，前端下次同步就把「跟随系统」改掉了。
        "auto" => "auto".to_string(),
        "light" => "light".to_string(),
        "warm" => "warm".to_string(),
        _ => "dark".to_string(),
    }
}

/// 当前时间的 ISO 8601 字符串（带本地时区）。
pub fn now_iso() -> String {
    let now: DateTime<Local> = SystemTime::now().into();
    now.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// 把某个仓库提到最近列表最前面（去重，最多 12 条）。
pub fn touch_recent(prefs: &mut Prefs, path: &str, name: &str, dirty: Option<bool>) {
    let opened_at = now_iso();
    prefs.recent_repos.retain(|r| !same_path(&r.path, path));
    prefs.recent_repos.insert(
        0,
        RecentRepo {
            path: path.to_string(),
            name: name.to_string(),
            exists: Path::new(path).is_dir(),
            dirty,
            opened_at,
        },
    );
    prefs.recent_repos.truncate(MAX_RECENT_REPOS);
}

/// 从最近列表移除（返回是否真的移除了）。
pub fn forget(recents: &mut Vec<RecentRepo>, path: &str) -> bool {
    let before = recents.len();
    recents.retain(|r| !same_path(&r.path, path));
    recents.len() != before
}

/// 刷新 `exists` 字段（每次列出来时都按磁盘实际情况校正）。
pub fn refresh_exists(recents: &mut [RecentRepo]) {
    for repo in recents.iter_mut() {
        repo.exists = Path::new(&repo.path).is_dir();
    }
}

/// 路径比较：**Win / macOS** 下大小写不敏感（NTFS / APFS 默认不区分），分隔符统一成 `/`。
pub fn same_path(a: &str, b: &str) -> bool {
    normalize_path(a) == normalize_path(b)
}

/// 本平台路径是否折叠大小写（NTFS / APFS 默认不区分，ext4 区分）。
///
/// 与前端 `src/lib/paths.ts::foldsCase` **一一对应**：两侧同一条规则，
/// 只因为「编译期常量」与「运行期 UA」两种拿法而各写一次。
const CASE_INSENSITIVE_PATHS: bool = cfg!(any(windows, target_os = "macos"));

/// 归一化路径（`\` → `/`，去尾斜杠，**按平台**折叠大小写）。
///
/// v0.3.17：折叠口径原来是 `cfg!(windows)`，于是 mac 上 Rust 与前端 TS 对「同一个
/// 仓库」给出两种答案（TS 折、Rust 不折）。实际影响被 TS 侧的先手去重吃掉了，但同一
/// 件事留两套真相迟早出事 —— 现在两侧都按「win + mac 折、linux 不折」。
///
/// 实现全在 [`normalize_path_impl`]（大小写折叠是**参数**，所以两支在任意平台都能单测）。
pub fn normalize_path(path: &str) -> String {
    normalize_path_impl(path, CASE_INSENSITIVE_PATHS)
}

/// 归一化的唯一实现：`\` → `/` → 去尾斜杠（**根路径保住**）→ 可选折叠大小写。
///
/// `case_insensitive` 为什么是参数而不是在这里读 `cfg!`：mac 的 APFS 规则在 Windows /
/// Linux 的 CI 上跑不到，抽成参数才能三支都断言（见 `tests::normalize_path_case_folding`）。
///
/// 既有的边界口径**一个字没改**（本轮只搬不改）：`/` 不会被削成空串；`C:/` 会被削成
/// `C:`（与前端 `normalizeRepoPath` 保留 `C:/` 有微差 —— 那是另一笔债，见维护者台账）。
fn normalize_path_impl(path: &str, case_insensitive: bool) -> String {
    let mut text = path.replace('\\', "/");
    while text.len() > 1 && text.ends_with('/') {
        text.pop();
    }
    if case_insensitive {
        text.to_lowercase()
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_level_only_accepts_four_values() {
        // 合法值原样保留
        for level in ["off", "error", "info", "debug"] {
            assert_eq!(normalize_log_level(level), level);
        }
        // 空串 / 手改错的键 → 回到「构建默认值」（开发版 debug、正式版 off），
        // 而不是被静默改成某一个固定值
        let fallback = crate::models::default_log_level();
        for bad in ["", "  ", "verbose", "OFF"] {
            assert_eq!(normalize_log_level(bad), fallback, "输入 {bad:?}");
        }
    }

    #[test]
    fn default_prefs_are_sane() {
        let prefs = Prefs::default();
        // v0.3.9（计划第 11 条）：出厂默认改为「跟随系统」
        assert_eq!(prefs.theme, "auto");
        assert_eq!(prefs.log_page_size, DEFAULT_LOG_PAGE_SIZE);
        assert!(prefs.recent_repos.is_empty());
    }

    #[test]
    fn missing_file_falls_back_to_default() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("nope.json");
        let prefs = load_from(&path);
        // v0.3.9（计划第 11 条）：缺文件 → 默认值，「主题」的默认是 auto
        assert_eq!(prefs.theme, "auto");
    }

    #[test]
    fn broken_json_falls_back_to_default() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        std::fs::write(&path, "{ not json").expect("write");
        let prefs = load_from(&path);
        assert_eq!(prefs.log_page_size, DEFAULT_LOG_PAGE_SIZE);
    }

    #[test]
    fn round_trips_through_json() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        let mut prefs = Prefs::default();
        prefs.theme = "light".to_string();
        touch_recent(&mut prefs, "D:/tmp/repo", "repo", Some(true));
        std::fs::write(&path, serde_json::to_string(&prefs).expect("ser")).expect("write");

        let loaded = load_from(&path);
        assert_eq!(loaded.theme, "light");
        assert_eq!(loaded.recent_repos.len(), 1);
        assert_eq!(loaded.recent_repos[0].name, "repo");
        assert_eq!(loaded.recent_repos[0].dirty, Some(true));
    }

    #[test]
    fn touch_recent_dedupes_and_keeps_newest_first() {
        let mut prefs = Prefs::default();
        touch_recent(&mut prefs, "D:/a", "a", None);
        touch_recent(&mut prefs, "D:/b", "b", None);
        touch_recent(&mut prefs, "D:/a", "a", Some(false));
        assert_eq!(prefs.recent_repos.len(), 2);
        assert_eq!(prefs.recent_repos[0].path, "D:/a");
        assert_eq!(prefs.recent_repos[0].dirty, Some(false));
    }

    #[test]
    fn recent_list_is_capped() {
        let mut prefs = Prefs::default();
        for i in 0..(MAX_RECENT_REPOS + 5) {
            touch_recent(&mut prefs, &format!("D:/repo{i}"), &format!("repo{i}"), None);
        }
        assert_eq!(prefs.recent_repos.len(), MAX_RECENT_REPOS);
        assert_eq!(prefs.recent_repos[0].name, format!("repo{}", MAX_RECENT_REPOS + 4));
    }

    #[test]
    fn forget_removes_matching_path_only() {
        let mut prefs = Prefs::default();
        touch_recent(&mut prefs, "D:/a", "a", None);
        touch_recent(&mut prefs, "D:/b", "b", None);
        assert!(forget(&mut prefs.recent_repos, "D:\\a"));
        assert_eq!(prefs.recent_repos.len(), 1);
        assert!(!forget(&mut prefs.recent_repos, "D:/zzz"));
    }

    #[test]
    fn prefs_dir_follows_data_dir() {
        // 便携 / 回退都由 paths 决定，这里只确认两者是同一个目录
        assert_eq!(prefs_dir(), crate::paths::data_dir());
        assert_eq!(prefs_path(), crate::paths::data_dir().join("prefs.json"));
    }

    #[test]
    fn theme_is_normalized() {
        assert_eq!(normalize_theme("light"), "light");
        assert_eq!(normalize_theme("DARK"), "dark");
        assert_eq!(normalize_theme("blue"), "dark");
        // v2026-11-10：第三套主题（暖沙）必须能存盘回读，否则前端回读时会静默变深色
        assert_eq!(normalize_theme("warm"), "warm");
        // v0.3.9：'auto' 是合法值且必须原样回读（否则前端「跟随系统」会被镜像改成深色）
        assert_eq!(normalize_theme("auto"), "auto");
        assert_eq!(normalize_theme("AUTO"), "dark", "白名单是精确匹配，大小写不宽容");
        assert_eq!(normalize_theme("WARM"), "dark", "白名单是精确匹配，大小写不宽容");
    }

    /* ------------------- 标签页会话（v0.7 从 localStorage 迁入） ------------------- */

    fn tab(index: usize) -> SessionTab {
        SessionTab {
            path: format!("D:/repo-{index}"),
            name: format!("repo-{index}"),
            ..Default::default()
        }
    }

    /// 造一条只有 `path` / `name` 的标签（老格式）。
    fn plain(path: &str, name: &str) -> SessionTab {
        SessionTab {
            path: path.to_string(),
            name: name.to_string(),
            ..Default::default()
        }
    }

    /// 造一份会话（`groups` 显式给，其余按 v1）。
    fn session_of(tabs: Vec<SessionTab>, active: Option<&str>, groups: Vec<&str>) -> TabsSession {
        TabsSession {
            v: TABS_VERSION,
            tabs,
            active: active.map(str::to_string),
            groups: groups.into_iter().map(str::to_string).collect(),
        }
    }

    #[test]
    fn session_with_unknown_version_is_ignored() {
        // v != 1：当成「没有会话」，而不是当成空会话落盘
        let mut raw = session_of(vec![tab(0)], Some("D:/repo-0"), Vec::new());
        raw.v = 2;
        assert!(normalize_session(Some(raw)).is_none());

        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        std::fs::write(
            &path,
            r#"{"theme":"dark","recentRepos":[],"logPageSize":2000,"tabsSession":{"v":2,"tabs":[{"path":"D:/a","name":"a"}],"active":null}}"#,
        )
        .expect("write");
        assert!(load_from(&path).tabs_session.is_none(), "不认识的版本必须被丢弃");
    }

    #[test]
    fn session_is_capped_to_twelve_and_keeps_active() {
        // 13 条，active 是被截断规则最先丢掉的那条（最老的）→ 仍必须保住
        let tabs: Vec<SessionTab> = (0..(MAX_SESSION_TABS + 1)).map(tab).collect();
        let active = tabs[0].path.clone();
        let normalized = normalize_session(Some(session_of(tabs, Some(&active), Vec::new())))
            .expect("会话应保留");

        assert_eq!(normalized.tabs.len(), MAX_SESSION_TABS);
        assert_eq!(normalized.active.as_deref(), Some(active.as_str()));
        assert!(
            normalized.tabs.iter().any(|item| item.path == active),
            "active 必须仍在 tabs 里"
        );
        // 最近打开的那条一定在（截断保留尾部窗口）
        assert!(normalized
            .tabs
            .iter()
            .any(|item| item.path == format!("D:/repo-{MAX_SESSION_TABS}")));

        // 落盘后仍然只有 12 条（`write_to` + `load_from` 两个方向都收口）
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        let mut prefs = Prefs::default();
        prefs.tabs_session = Some(normalized);
        write_to(&path, &prefs).expect("write");
        let loaded = load_from(&path).tabs_session.expect("回读应有会话");
        assert_eq!(loaded.tabs.len(), MAX_SESSION_TABS);
        assert_eq!(loaded.active.as_deref(), Some(active.as_str()));
    }

    #[test]
    fn clearing_session_persists_none() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        let mut prefs = Prefs::default();
        prefs.tabs_session = Some(session_of(vec![tab(0), tab(1)], Some("D:/repo-1"), Vec::new()));
        write_to(&path, &prefs).expect("write");
        assert!(load_from(&path).tabs_session.is_some());

        // `set_tabs_session(null)` 的等价操作
        assert!(assign_session(&mut prefs, None), "清空必须被视为一次变更");
        write_to(&path, &prefs).expect("write");
        assert!(load_from(&path).tabs_session.is_none(), "清空后磁盘上不应再有会话");
    }

    #[test]
    fn legacy_prefs_without_tabs_session_still_parses() {
        // 老 prefs.json 没有 tabsSession 键：不能解析失败（否则主题也会被冲成默认值）
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        std::fs::write(&path, r#"{"theme":"light","recentRepos":[],"logPageSize":500}"#).expect("write");
        let loaded = load_from(&path);
        assert_eq!(loaded.theme, "light");
        assert_eq!(loaded.log_page_size, 500);
        assert!(loaded.tabs_session.is_none());
    }

    #[test]
    fn assigning_same_session_is_a_noop() {
        let mut prefs = Prefs::default();
        let session = session_of(vec![tab(0)], Some("D:/repo-0"), Vec::new());
        assert!(assign_session(&mut prefs, Some(session.clone())), "第一次写入是变更");
        assert!(!assign_session(&mut prefs, Some(session)), "值没变就不该落盘");
    }

    #[test]
    fn session_active_is_rebound_to_stored_spelling() {
        // `active` 与 `tabs` 里的路径分隔符不同 → 认成同一个，回填原样拼写
        // （这里刻意不用「大小写不同」：那在 Linux/macOS 上确实是两个目录，
        //   大小写那一半由 `case_insensitive_paths_dedupe_on_windows` 覆盖）
        let session = normalize_session(Some(session_of(
            vec![plain("D:/Repo/A", "A")],
            Some("D:\\Repo\\A"),
            Vec::new(),
        )))
        .expect("会话应保留");
        assert_eq!(session.active.as_deref(), Some("D:/Repo/A"));

        // 完全找不到 → None
        let ghost = normalize_session(Some(session_of(vec![tab(0)], Some("D:/ghost"), Vec::new())))
            .expect("会话应保留");
        assert!(ghost.active.is_none());
    }

    #[test]
    fn session_without_tabs_is_treated_as_absent() {
        let empty = session_of(Vec::new(), None, Vec::new());
        assert!(normalize_session(Some(empty)).is_none(), "空会话不该占一行 JSON");
        // 脏条目（空路径）同样被丢弃
        let dirty = session_of(vec![plain("   ", "x"), tab(1)], None, Vec::new());
        let cleaned = normalize_session(Some(dirty)).expect("还有一条有效标签");
        assert_eq!(cleaned.tabs.len(), 1);
    }

    /// 归一化的三支：折叠成立 / 不折叠成立 / 折叠只动大小写不动其它口径（v0.3.17）。
    ///
    /// 为什么必须测 `normalize_path_impl`：`normalize_path` 只会走**当前平台**那一支，
    /// mac 的 APFS 规则在 Windows / Linux 上永远走不到。把 `case_insensitive` 变成参数
    /// 之后，三支在任意平台都能断言。
    #[test]
    fn normalize_path_case_folding_is_a_parameter() {
        // 1. 折叠（Windows NTFS / macOS APFS 口径）：大小写不同 → 同一个键
        assert_eq!(
            normalize_path_impl("D:/Work/Repo", true),
            normalize_path_impl("d:/work/repo", true),
            "折叠时必须归一成同一个键"
        );
        assert_eq!(normalize_path_impl("D:/Work/Repo", true), "d:/work/repo");

        // 2. 不折叠（Linux ext4 口径）：`A/B` 与 `a/b` 是两个目录
        assert_ne!(
            normalize_path_impl("A/B", false),
            normalize_path_impl("a/b", false),
            "不折叠时大小写必须原样保留"
        );
        assert_eq!(normalize_path_impl("A/B", false), "A/B");

        // 3. 折叠只影响大小写，不影响分隔符 / 尾斜杠 / 根路径（既有口径，本轮一个字没改）
        assert_eq!(normalize_path_impl("D:\\a\\b\\", true), "d:/a/b");
        assert_eq!(normalize_path_impl("D:\\a\\b\\", false), "D:/a/b");
        assert_eq!(normalize_path_impl("/", true), "/", "POSIX 根不能被削成空串");
        assert_eq!(normalize_path_impl("/", false), "/");
        // `C:/` 仍被削成 `C:` —— 既有行为，本轮不动（与前端保留 `C:/` 的微差是另一笔债）
        assert_eq!(normalize_path_impl("C:/", true), "c:");
        assert_eq!(normalize_path_impl("C:/", false), "C:");

        // 薄壳与实现同源：平台口径只由 `CASE_INSENSITIVE_PATHS` 一处决定
        assert_eq!(
            normalize_path("D:/Work/Repo"),
            normalize_path_impl("D:/Work/Repo", CASE_INSENSITIVE_PATHS)
        );
    }

    /// 大小写去重（PRD D-7）：**Windows 与 macOS 上成立**（NTFS / APFS 默认不区分）。
    ///
    /// v0.3.17 之前折叠口径是 `cfg!(windows)`，于是 mac 上 Rust 会保留两条而前端 TS
    /// 合并成一条 —— 同一件事两套真相。现在 `normalize_path` 是
    /// `any(windows, macos)`，本用例的 `cfg` 跟着放宽到同一组平台（Linux 上仍跳过：
    /// ext4 上它们真是两个目录）。大小写这部分仍不能进跨平台共享 fixture（会随平台变）。
    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn case_insensitive_paths_dedupe_on_windows() {
        let dirty = session_of(
            vec![
                plain("D:\\Work\\Repo", "Repo"),
                plain("d:/work/repo", "repo"),
                plain("D:/work/repo/", "repo2"),
            ],
            Some("d:/work/repo"),
            Vec::new(),
        );
        let cleaned = normalize_session(Some(dirty)).expect("会话应保留");
        assert_eq!(cleaned.tabs.len(), 1, "同一个仓库不同大小写必须合并成一条");
        assert_eq!(cleaned.tabs[0].path, "D:\\Work\\Repo", "留第一条（含原样拼写）");
        assert_eq!(cleaned.active.as_deref(), Some("D:\\Work\\Repo"));
    }

    #[test]
    fn duplicate_paths_collapse_to_one() {
        // 同一个仓库用不同分隔符 / 尾斜杠塞了 3 遍 → 只留第一条
        // （同样只用分隔符差异：大小写差异在 Linux 上不是同一个目录，见上一条说明）
        let dirty = session_of(
            vec![
                plain("D:/Repo/A", "A"),
                plain("D:\\Repo\\A", "a"),
                plain("D:/Repo/A/", "A2"),
                tab(1),
            ],
            Some("D:\\Repo\\A"),
            Vec::new(),
        );
        let cleaned = normalize_session(Some(dirty)).expect("会话应保留");
        assert_eq!(cleaned.tabs.len(), 2, "重复仓库必须合并成一条");
        assert_eq!(cleaned.tabs[0].path, "D:/Repo/A", "留第一条（含原样拼写）");
        assert_eq!(cleaned.tabs[1].path, "D:/repo-1");
        // active 仍绑定到那条保留下来、被合并掉的仓库上
        assert_eq!(cleaned.active.as_deref(), Some("D:/Repo/A"));
    }

    #[test]
    fn set_prefs_without_session_keeps_existing_one() {
        // 场景：用户先在设置页改主题（`set_prefs` 的载荷里没有 tabsSession），
        // 磁盘上原有的会话不能被冲成 null。
        let existing = normalize_session(Some(session_of(
            vec![tab(0), tab(1)],
            Some("D:/repo-1"),
            Vec::new(),
        )))
        .expect("会话应保留");

        // 1) 载荷完全不带会话 → 保留已有
        assert_eq!(keep_session(None, Some(existing.clone())), Some(existing.clone()));
        // 2) 载荷带了空会话 / 不认识的版本 → 同样保留（这两种都「不是一份有效会话」）
        assert_eq!(
            keep_session(Some(session_of(Vec::new(), None, Vec::new())), Some(existing.clone())),
            Some(existing.clone())
        );
        let mut bad_version = session_of(vec![tab(5)], None, Vec::new());
        bad_version.v = 99;
        assert_eq!(
            keep_session(Some(bad_version), Some(existing.clone())),
            Some(existing.clone())
        );
        // 3) 载荷带了合法会话 → 以载荷为准（显式覆盖仍然生效）
        let incoming = session_of(vec![tab(7)], Some("D:/repo-7"), Vec::new());
        assert_eq!(
            keep_session(Some(incoming.clone()), Some(existing)),
            normalize_session(Some(incoming))
        );
        // 4) 内存里本来就没有会话 → 仍然是 None（不会凭空造出来）
        assert_eq!(keep_session(None, None), None);
    }

    #[test]
    fn cleared_session_is_not_resurrected_by_set_prefs() {
        // 用户关完标签 → 磁盘上是 null；之后设置页写偏好不能把旧会话「变回来」
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        let mut prefs = Prefs::default();
        prefs.tabs_session = None;
        write_to(&path, &prefs).expect("write");

        let loaded = load_from(&path);
        assert!(loaded.tabs_session.is_none());
        assert!(keep_session(None, loaded.tabs_session).is_none());
    }

    /* ------------------ v0.9：别名 / 分组 / 固定（T01） ------------------ */

    #[test]
    fn old_json_without_metadata_is_written_back_byte_identical() {
        // 架构 09 §1.2：**没有任何元数据时，落盘 JSON 与今天逐字节相同** ——
        // 老版本读到的是一份它完全认识的旧文件，比「靠忽略未知字段」更强。
        let old = r#"{"v":1,"tabs":[{"path":"D:/a","name":"a"},{"path":"D:/b","name":"b"}],"active":"D:/b"}"#;
        let parsed: TabsSession = serde_json::from_str(old).expect("老 JSON 必须能解析");
        let normalized = normalize_session(Some(parsed)).expect("会话应保留");
        assert_eq!(
            serde_json::to_string(&normalized).expect("序列化"),
            old,
            "无元数据时序列化结果必须与老格式逐字节一致"
        );
    }

    #[test]
    fn legacy_json_directly_read_gives_all_null() {
        // 老会话（只有 path/name）直读：缺 alias/group/pin 按「无别名 / 未分组 / 未固定」，
        // 不报错、不丢标签（PRD D-4 / D-10）
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        std::fs::write(
            &path,
            r#"{"theme":"dark","recentRepos":[],"logPageSize":2000,"tabsSession":{"v":1,"tabs":[{"path":"D:/a","name":"a"}],"active":"D:/a"}}"#,
        )
        .expect("write");
        let session = load_from(&path).tabs_session.expect("会话应保留");
        assert_eq!(session.tabs.len(), 1);
        assert!(session.tabs[0].alias.is_none());
        assert!(session.tabs[0].group.is_none());
        assert!(session.tabs[0].pin.is_none());
        assert!(session.groups.is_empty());
    }

    #[test]
    fn log_level_and_tab_metadata_coexist_in_legacy_json() {
        // 961 行的老 `prefs.json`：既没有 logLevel、也没有 alias/group/pin/  groups。
        // 两者互不干扰：logLevel 走 default_log_level()，标签元数据全 None。
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        std::fs::write(
            &path,
            r#"{"theme":"light","recentRepos":[],"logPageSize":500,"tabsSession":{"v":1,"tabs":[{"path":"D:/a","name":"a"}],"active":null}}"#,
        )
        .expect("write");
        let loaded = load_from(&path);
        assert_eq!(loaded.log_level, crate::models::default_log_level());
        let session = loaded.tabs_session.expect("会话应保留");
        assert!(session.tabs[0].alias.is_none() && session.tabs[0].group.is_none());
        assert!(session.tabs[0].pin.is_none() && session.groups.is_empty());
    }

    #[test]
    fn alias_is_truncated_by_char_count_not_bytes() {
        // 21 个 ASCII 字符 → 截到 20
        let ascii = "a".repeat(MAX_ALIAS_CHARS + 1);
        assert_eq!(
            normalize_alias(Some(ascii)),
            Some("a".repeat(MAX_ALIAS_CHARS)),
            "21 字符必须截到 20"
        );
        // 21 个汉字同样截到 20（按字节截会砍出半个汉字）
        let han = "别".repeat(MAX_ALIAS_CHARS + 1);
        let expected = "别".repeat(MAX_ALIAS_CHARS);
        assert_eq!(normalize_alias(Some(han)), Some(expected));
        // 纯空白 → None（清空别名 = 回落目录名），首尾空格被 trim
        assert_eq!(normalize_alias(Some("   ".to_string())), None);
        assert_eq!(normalize_alias(Some("  api  ".to_string())), Some("api".to_string()));
        assert_eq!(normalize_alias(None), None);
    }

    #[test]
    fn groups_are_trimmed_deduped_and_capped() {
        // trim / 丢空 / 忽略大小写去重保留首次拼写 / 截 16 字符
        let raw = vec![
            "  前端  ".to_string(),
            String::new(),
            "   ".to_string(),
            "FrontEnd".to_string(),
            "frontend".to_string(),
            "verylonggroupname12345".to_string(),
        ];
        let groups = normalize_groups(raw);
        assert_eq!(
            groups,
            vec!["前端".to_string(), "FrontEnd".to_string(), "verylonggroupnam".to_string()]
        );

        // 总上限 24：超出的部分被丢弃
        let many: Vec<String> = (0..(MAX_GROUPS + 5)).map(|i| format!("g{i:02}")).collect();
        assert_eq!(normalize_groups(many).len(), MAX_GROUPS);
    }

    #[test]
    fn orphan_group_is_registered_at_tail() {
        let normalized = normalize_session(Some(session_of(
            vec![
                SessionTab {
                    path: "D:/a".to_string(),
                    name: "a".to_string(),
                    group: Some("  前端  ".to_string()),
                    ..Default::default()
                },
                plain("D:/b", "b"),
            ],
            None,
            vec!["后端"],
        )))
        .expect("会话应保留");
        assert_eq!(normalized.groups, vec!["后端".to_string(), "前端".to_string()]);
        assert_eq!(normalized.tabs[0].group.as_deref(), Some("前端"));

        // 分组已满 24 个 → 登记不进去，归属置 None（不留指向不存在分组的标签）
        let full: Vec<String> = (0..MAX_GROUPS).map(|i| format!("g{i:02}")).collect();
        let overflow = normalize_session(Some(TabsSession {
            v: TABS_VERSION,
            tabs: vec![SessionTab {
                path: "D:/a".to_string(),
                name: "a".to_string(),
                group: Some("extra".to_string()),
                ..Default::default()
            }],
            active: None,
            groups: full.clone(),
        }))
        .expect("会话应保留");
        assert!(overflow.tabs[0].group.is_none());
        assert_eq!(overflow.groups.len(), MAX_GROUPS);
    }

    #[test]
    fn group_spelling_follows_registered_one() {
        // 标签写 `frontend`、登记里是 `FrontEnd` → 归属改写成登记的拼写
        // （前端色条按 `groups.indexOf(name)` 取色，拼写不一致就取不到）
        let normalized = normalize_session(Some(session_of(
            vec![SessionTab {
                path: "D:/a".to_string(),
                name: "a".to_string(),
                group: Some("frontend".to_string()),
                ..Default::default()
            }],
            None,
            vec!["FrontEnd"],
        )))
        .expect("会话应保留");
        assert_eq!(normalized.tabs[0].group.as_deref(), Some("FrontEnd"));
    }

    #[test]
    fn pins_are_renumbered_by_pin_then_original_order() {
        // 重复值按出现顺序给号；非法值（0 / 负数 / 小数）落成 None 由反序列化负责
        let normalized = normalize_session(Some(session_of(
            vec![
                SessionTab { pin: Some(3), ..tab(0) },
                SessionTab { pin: Some(1), ..tab(1) },
                SessionTab { pin: Some(3), ..tab(2) },
                tab(3),
            ],
            None,
            Vec::new(),
        )))
        .expect("会话应保留");
        let pins: Vec<Option<u32>> = normalized.tabs.iter().map(|item| item.pin).collect();
        // b(1) → 1；a(3, 原序 0) → 2；c(3, 原序 2) → 3；未固定的仍 None
        assert_eq!(pins, vec![Some(2), Some(1), Some(3), None]);
        // tabs 自身的顺序不变（`openTabs` 是「打开顺序」的唯一真值）
        assert_eq!(normalized.tabs[0].path, "D:/repo-0");
    }

    #[test]
    fn normalize_session_is_idempotent() {
        let inputs = vec![
            // 21 字符别名 + 孤儿分组 + 乱序重复 pin 一起来
            session_of(
                vec![
                    SessionTab {
                        path: "D:/a".to_string(),
                        name: "a".to_string(),
                        alias: Some("abcdefghijklmnopqrstu".to_string()),
                        group: Some("  前端 ".to_string()),
                        pin: Some(9),
                    },
                    SessionTab {
                        path: "d:\\A".to_string(),
                        name: "a2".to_string(),
                        pin: Some(9),
                        ..Default::default()
                    },
                    tab(2),
                ],
                Some("d:\\a"),
                vec![" 前端 ", "frontend", ""],
            ),
            // 只有元数据、没有别的花样
            session_of(
                vec![SessionTab {
                    group: Some("g".to_string()),
                    ..tab(0)
                }],
                None,
                Vec::new(),
            ),
            // 13 条 + 元数据（截断发生在元数据规则之前，第二轮不能再变）
            session_of((0..(MAX_SESSION_TABS + 1)).map(tab).collect(), Some("D:/repo-0"), Vec::new()),
        ];
        for (index, input) in inputs.into_iter().enumerate() {
            let once = normalize_session(Some(input)).expect("会话应保留");
            let twice = normalize_session(Some(once.clone())).expect("会话应保留");
            assert_eq!(once, twice, "第 {index} 组输入不幂等");
        }
    }

    #[test]
    fn keep_session_protects_metadata_from_shell_payload() {
        // existing 有别名/分组/固定；载荷只有 {path,name}（老前端 / log_level 那条路径）
        let existing = normalize_session(Some(TabsSession {
            v: TABS_VERSION,
            tabs: vec![
                SessionTab {
                    alias: Some("payment-api".to_string()),
                    group: Some("前端".to_string()),
                    pin: Some(1),
                    ..tab(0)
                },
                tab(1),
            ],
            active: Some("D:/repo-1".to_string()),
            groups: vec!["前端".to_string()],
        }))
        .expect("会话应保留");

        // 1) 空壳载荷 + 完全相同的 path 集合 → 保住元数据（不复活别的标签也成立）
        let shell = session_of(vec![tab(0), tab(1)], Some("D:/repo-1"), Vec::new());
        assert_eq!(keep_session(Some(shell), Some(existing.clone())), Some(existing.clone()));

        // 2) 空壳载荷但 path 集合不同 → 用载荷（用户真的关掉/加过标签，不能把旧的拿回来）
        let other = session_of(vec![tab(0)], Some("D:/repo-0"), Vec::new());
        assert_eq!(
            keep_session(Some(other.clone()), Some(existing.clone())),
            normalize_session(Some(other))
        );

        // 3) 载荷自带元数据 → 用载荷（显式改别名/固定必须生效）
        let rich = TabsSession {
            v: TABS_VERSION,
            tabs: vec![SessionTab {
                alias: Some("web-console".to_string()),
                ..tab(0)
            }],
            active: Some("D:/repo-0".to_string()),
            groups: vec!["后端".to_string()],
        };
        assert_eq!(
            keep_session(Some(rich.clone()), Some(existing)),
            normalize_session(Some(rich))
        );
    }

    /* ------------------------ 原子写 / .bak 兜底 ------------------------ */

    #[test]
    fn atomic_write_leaves_a_backup_copy() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        let mut prefs = Prefs::default();
        prefs.theme = "light".to_string();
        write_to(&path, &prefs).expect("第一次写");
        // 第一次写之前没有旧文件 → 不该凭空造 .bak
        assert!(!backup_path(&path).exists(), "没有旧文件时不该有 .bak");

        prefs.theme = "dark".to_string();
        write_to(&path, &prefs).expect("第二次写");
        assert!(backup_path(&path).exists(), "覆盖前应留下 .bak");
        // .bak 是**上一份**完整文件
        let backup = load_from(&backup_path(&path));
        assert_eq!(backup.theme, "light");
        // tmp 不应残留
        assert!(!temp_path(&path).exists());
    }

    #[test]
    fn broken_main_file_falls_back_to_backup() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        let mut prefs = Prefs::default();
        prefs.theme = "light".to_string();
        prefs.tabs_session = Some(session_of(vec![tab(0)], Some("D:/repo-0"), Vec::new()));
        write_to(&path, &prefs).expect("第一次写");
        // 第二次写才会生成 .bak（内容是上面那份）
        write_to(&path, &prefs).expect("第二次写");

        // 模拟外部工具把主文件写成半截
        std::fs::write(&path, r#"{"theme":"lig"#).expect("写坏");
        let loaded = load_from(&path);
        assert_eq!(loaded.theme, "light", "主文件坏了必须从 .bak 恢复");
        assert!(loaded.tabs_session.is_some());
    }

    #[test]
    fn both_files_broken_falls_back_to_default() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        std::fs::write(&path, "{ not json").expect("写坏");
        std::fs::write(backup_path(&path), "{ also not json").expect("写坏");
        let loaded = load_from(&path);
        // v0.3.9：两份都坏 → 回落默认值，主题默认是 auto
        assert_eq!(loaded.theme, "auto");
        assert!(loaded.tabs_session.is_none());
    }

    #[test]
    fn failed_rename_leaves_no_temp_file() {
        // 目标路径上放一个**目录**：rename 必然失败 → 必须删掉 tmp 并返回错误，
        // 且不能破坏已有的东西（这里是那个目录）。
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        std::fs::create_dir(&path).expect("造目录占位");
        let result = write_to(&path, &Prefs::default());
        assert!(result.is_err(), "rename 失败必须报错，而不是静默成功");
        assert!(path.is_dir(), "原路径上的东西不能被破坏");
        assert!(!temp_path(&path).exists(), "失败后不该留下 .tmp");
    }

    #[test]
    fn backup_is_not_overwritten_by_a_broken_primary() {
        // 主文件坏 → load 从 .bak 恢复 → 用户又改一次偏好（save）。
        // 旧实现会把**坏的**主文件 copy 成新 .bak，好备份就没了；现在必须跳过备份。
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        let good = {
            let mut prefs = Prefs::default();
            prefs.theme = "light".to_string();
            prefs
        };
        write_to(&path, &good).expect("第一次写");
        // 第二次写才会生成 .bak（内容是上面那份 theme=light）
        write_to(&path, &good).expect("第二次写");
        assert_eq!(load_from(&backup_path(&path)).theme, "light");

        // 外部把主文件写成半截
        std::fs::write(&path, r#"{"theme":"lig"#).expect("写坏");
        assert_eq!(load_from(&path).theme, "light", "应已从 .bak 恢复");

        // 再存一次（比如用户刚从设置里改了主题）→ .bak 必须仍是那份**好**的旧文件
        let mut next = good.clone();
        next.theme = "dark".to_string();
        write_to(&path, &next).expect("写到坏主文件之上");
        assert_eq!(load_from(&path).theme, "dark", "主文件应被新内容替换");
        assert_eq!(
            load_from(&backup_path(&path)).theme,
            "light",
            "坏的旧主文件不能覆盖掉可用的 .bak"
        );
    }

    #[test]
    fn path_and_name_use_the_same_whitespace_set_as_labels() {
        // `path` / `name` 与别名 / 分组名走**同一套**裁剪口径：
        // FEFF（BOM）要剪掉、NEL(U+0085) 保留 —— 正是 JS `trim()` 与 Rust `str::trim()`
        // 分歧的两个字符。不统一的话同一份手改 JSON 在两端会得到不同的标签名 / 不同的仓库身份。
        let cleaned = normalize_session(Some(session_of(
            vec![
                plain("\u{FEFF} D:/work/api \u{FEFF}", "\u{FEFF} 仓库名 \u{FEFF}"),
                plain("\u{0085}D:/work/nel", "\u{0085}仓库名"),
            ],
            Some("\u{FEFF} D:/work/api \u{FEFF}"),
            Vec::new(),
        )))
        .expect("会话应保留");

        assert_eq!(cleaned.tabs[0].path, "D:/work/api", "path 的 BOM 要剪掉");
        assert_eq!(cleaned.tabs[0].name, "仓库名", "name 的 BOM 要剪掉");
        // NEL 两侧都保留（前端 `\s` 不含 NEL、Rust 侧显式排除 NEL）
        assert_eq!(cleaned.tabs[1].path, "\u{0085}D:/work/nel");
        assert_eq!(cleaned.tabs[1].name, "\u{0085}仓库名");
        // active 走同一口径，必须能匹配上（带 BOM 的拼写也要认出来）
        assert_eq!(cleaned.active.as_deref(), Some("D:/work/api"));

        // name 只有 BOM / 空白 → 仍回落到路径末段
        let blank = normalize_session(Some(session_of(
            vec![plain("D:/work/docs", "\u{FEFF}   ")],
            None,
            Vec::new(),
        )))
        .expect("会话应保留");
        assert_eq!(blank.tabs[0].name, "docs");
    }

    #[test]
    fn label_trim_matches_frontend_whitespace_set() {
        // JS 的 `trim()` 去 U+FEFF（BOM）但保留 U+0085（NEL）；Rust 的 `is_whitespace()`
        // 正好相反。两侧统一成「去空白 + FEFF，不去 NEL」，否则同一份文案两端算出不同结果。
        assert_eq!(
            normalize_alias(Some("\u{FEFF}  payment-api \u{FEFF}".to_string())),
            Some("payment-api".to_string()),
            "BOM 必须被剪掉"
        );
        assert_eq!(
            normalize_alias(Some("\u{0085}alias".to_string())),
            Some("\u{0085}alias".to_string()),
            "NEL 不剪（与前端一致）"
        );

        let mut groups: Vec<String> = Vec::new();
        assert_eq!(
            normalize_tab_group(Some("\u{FEFF} 前端 \u{FEFF}".to_string()), &mut groups),
            Some("前端".to_string())
        );
        assert_eq!(groups, vec!["前端".to_string()]);
        assert_eq!(
            normalize_groups(vec!["\u{FEFF} 前端 \u{FEFF}".to_string()]),
            vec!["前端".to_string()]
        );
        // NEL 开头的分组名保留 NEL，且和「无 NEL」的版本不算同一个分组
        assert_eq!(
            normalize_groups(vec![
                "\u{0085}前端".to_string(),
                "前端".to_string()
            ]),
            vec!["\u{0085}前端".to_string(), "前端".to_string()]
        );
    }

    /* ------------------ 坏条目 / 空格 / pin 的双端对齐 ------------------ */

    #[test]
    fn broken_tab_entries_do_not_invalidate_whole_prefs() {
        // `tabs` 里混进坏条目（非对象、缺 path、path 类型不对）时，
        // **只丢那一条**：theme / recentRepos / logPageSize 必须完好无损（D-10 的本意）。
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        std::fs::write(
            &path,
            r#"{"theme":"light","logPageSize":500,"recentRepos":[{"path":"D:/keep","name":"keep","exists":true,"dirty":null,"openedAt":"2026-01-01T00:00:00Z"}],
                "tabsSession":{"v":1,"tabs":[42,{"name":"没有 path"},{"path":42,"name":"类型不对"},{"path":"D:/ok","name":"ok"}],"active":"D:/ok"}}"#,
        )
        .expect("write");

        let loaded = load_from(&path);
        assert_eq!(loaded.theme, "light", "主题不能被一条坏标签连累");
        assert_eq!(loaded.log_page_size, 500);
        assert_eq!(loaded.recent_repos.len(), 1);
        let session = loaded.tabs_session.expect("会话应保留");
        assert_eq!(session.tabs.len(), 1, "只保留合法的那一条");
        assert_eq!(session.tabs[0].path, "D:/ok");
        assert_eq!(session.active.as_deref(), Some("D:/ok"));
    }

    #[test]
    fn bad_name_and_active_types_only_drop_that_field() {
        // `name` 类型不对 → 回落路径末段（标签不能消失）；`active` 类型不对 → 没有激活标签。
        // 两处都必须和前端 `sanitizeSession` 一致，否则差分里会出现「一侧少一条标签」。
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        std::fs::write(
            &path,
            r#"{"theme":"dark","recentRepos":[],"logPageSize":2000,"tabsSession":{"v":1,"tabs":[{"path":"D:/a","name":42}],"active":42}}"#,
        )
        .expect("write");
        let session = load_from(&path).tabs_session.expect("会话应保留");
        assert_eq!(session.tabs.len(), 1, "name 类型错不能把标签整条丢掉");
        assert_eq!(session.tabs[0].name, "a", "name 回落路径末段");
        assert!(session.active.is_none(), "active 类型错只让「没有激活标签」");
    }

    #[test]
    fn broken_tabs_session_does_not_invalidate_whole_prefs() {
        // `tabsSession` 结构坏了（不是对象 / 是数组 / `v` 是字符串）时，
        // **只让会话变 None**，theme / recentRepos / logPageSize 必须原样保留。
        // 背景：`TabsSession.v` 是严格 `u32`，从前一个 `"v": "1"` 就能把整份 prefs 打回默认值。
        let cases = [
            r#""x""#,
            "[]",
            r#"{"v":"1","tabs":[{"path":"D:/a","name":"a"}],"active":null}"#,
            r#"{"tabs":[]}"#,
        ];
        for payload in cases {
            let dir = tempfile::tempdir().expect("tempdir");
            let path = dir.path().join("prefs.json");
            std::fs::write(
                &path,
                format!(
                    r#"{{"theme":"light","logPageSize":500,"recentRepos":[{{"path":"D:/keep","name":"keep","exists":true,"dirty":null,"openedAt":"2026-01-01T00:00:00Z"}}],"tabsSession":{payload}}}"#
                ),
            )
            .expect("write");

            let loaded = load_from(&path);
            assert_eq!(loaded.theme, "light", "输入 {payload} 时主题被冲掉了");
            assert_eq!(loaded.log_page_size, 500, "输入 {payload} 时日志分页被冲掉了");
            assert_eq!(loaded.recent_repos.len(), 1, "输入 {payload} 时最近仓库被冲掉了");
            assert!(loaded.tabs_session.is_none(), "输入 {payload} 时应只剩「没有会话」");
        }
    }

    #[test]
    fn window_maximized_defaults_false_and_round_trips() {
        // v0.4.11：老 prefs.json 没有这个键 → 必须是「不最大化」，不能让整份解析失败。
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("prefs.json");
        std::fs::write(&path, r#"{"theme":"dark","logPageSize":2000,"recentRepos":[]}"#).expect("write");
        assert!(!load_from(&path).window_maximized, "缺键时默认不最大化");
        assert_eq!(load_from(&path).theme, "dark", "缺这个键不能把主题也冲掉");

        std::fs::write(
            &path,
            r#"{"theme":"dark","logPageSize":2000,"recentRepos":[],"windowMaximized":true}"#,
        )
        .expect("write");
        assert!(load_from(&path).window_maximized, "写了 true 就必须读回 true");
    }

    #[test]
    fn path_is_trimmed_and_name_falls_back_to_directory() {
        // 与前端 `sanitizeSession` 同口径：path trim 后再判空 / 去重 / 匹配 active；
        // name trim 后为空 → 回落路径末段（标签条上不能出现无名标签）。
        let cleaned = normalize_session(Some(session_of(
            vec![
                plain("  D:/work/api  ", "   "),
                plain("D:/work/api", "重复但拼写不同"),
                plain("D:\\work\\web", "  web  "),
            ],
            Some("  D:/work/api  "),
            Vec::new(),
        )))
        .expect("会话应保留");

        assert_eq!(cleaned.tabs.len(), 2, "trim 后同一条路径必须去重");
        assert_eq!(cleaned.tabs[0].path, "D:/work/api", "存进去的路径必须是 trim 过的");
        assert_eq!(cleaned.tabs[0].name, "api", "空 name 回落路径末段");
        assert_eq!(cleaned.tabs[1].name, "web", "name 也要 trim");
        assert_eq!(cleaned.active.as_deref(), Some("D:/work/api"), "active 带空格也要匹配上");
    }

    /// `active` 的大小写差异要认出来（v0.3.17：Windows **与 macOS** 都折叠，Linux 不折）。
    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn active_matches_tab_ignoring_case_on_windows() {
        // 非 Win/mac 的路径是区分大小写的，只有 NTFS / APFS 才做小写归一
        let cleaned = normalize_session(Some(session_of(
            vec![plain("D:/work/api", "api")],
            Some("d:/work/api"),
            Vec::new(),
        )))
        .expect("会话应保留");
        assert_eq!(cleaned.active.as_deref(), Some("D:/work/api"));
    }

    #[test]
    fn pin_accepts_integral_floats_and_clamps_to_u32() {
        // `1.0` / `1e2` / `1e21` 是「整数值的 number」：前端 JSON.parse 拿到的就是整数，
        // Rust 侧不能因为 `as_u64()` 拿不到就判 None（双端差分就是从这个缺口来的）。
        let raw: TabsSession = serde_json::from_value(serde_json::json!({
            "v": 1,
            "tabs": [
                { "path": "D:/a", "name": "a", "pin": 1e21 },
                { "path": "D:/b", "name": "b", "pin": 1e10 },
                { "path": "D:/c", "name": "c", "pin": 1.0 },
                { "path": "D:/d", "name": "d", "pin": 1e2 },
                { "path": "D:/e", "name": "e", "pin": 1.5 }
            ],
            "active": null
        }))
        .expect("整数值的浮点写法必须能解析");

        let normalized = normalize_session(Some(raw)).expect("会话应保留");
        let pins: Vec<Option<u32>> = normalized.tabs.iter().map(|tab| tab.pin).collect();
        // 1e21 与 1e10 都 clamp 到 u32::MAX → 相等 → 按原序给号；c(1) → 1、d(100) → 2；
        // 1.5 不是整数值 → None
        assert_eq!(pins, vec![Some(3), Some(4), Some(1), Some(2), None]);

        // 幂等：clamp 之后的重编号不能被再跑一遍弄乱
        let again = normalize_session(Some(normalized.clone())).expect("会话应保留");
        assert_eq!(again, normalized);
    }

    /* ---------------------- 共享 fixture（与 TS 同一份） ---------------------- */

    #[derive(serde::Deserialize)]
    struct FixtureCase {
        name: String,
        input: serde_json::Value,
        expect: serde_json::Value,
    }

    /// 与前端 `lib/__tests__` 用的**是同一份文件**：任一侧改规则而另一侧没改，测试立刻红。
    #[test]
    fn shared_fixture_cases_match_normalize_session() {
        // 不用 `../../`：本文件在 `src/zgit/`，相对深度会落到 `src-tauri/src/` 而找不到夹具；
        // 以 manifest 目录（`src-tauri/`）为锚点，与文件自身位置解耦。
        let cases: Vec<FixtureCase> = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../src/lib/__fixtures__/session-cases.json"
        )))
        .expect("fixture 应是合法 JSON");
        assert!(cases.len() >= 15, "fixture 用例数不该少于 15（实际 {}）", cases.len());
        for case in cases {
            let raw: Option<TabsSession> = serde_json::from_value(case.input).ok().flatten();
            let expected: TabsSession =
                serde_json::from_value(case.expect).expect("expect 应是合法 TabsSession");
            assert_eq!(
                normalize_session(raw),
                Some(expected),
                "fixture 用例「{}」不匹配",
                case.name
            );
        }
    }
}

