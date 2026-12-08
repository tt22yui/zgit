//! 凭据助手探测 + 令牌写入（R-11：首次推送遇到 401 之后的那条路）。
//!
//! 背景：`GitRunner` 给每条 git 子进程都设了 `GIT_TERMINAL_PROMPT=0`（绝不卡在
//! 「Username for 'https://…'」上等输入），代价是 git 自己永远不会弹登录框。
//! 于是「首次推送 → 401 → 应用内没有任何地方能填令牌」就是一条死胡同：
//! 用户只能自己开终端。这里补上后端的两个动作，让弹窗能就地填一次令牌再重试。
//!
//! 硬约束：
//! - **只读探测**：`probe()` 只跑 `git config --get-all` / `where` / `git --exec-path`，
//!   **不改任何 git 配置**（用户的全局配置是资产，不能因为打开一次弹窗就被写东西）；
//! - **令牌不进日志**：`save()` 只把令牌写进 `git credential approve` 的 stdin；
//!   `GitRunner` 的日志只记参数（`credential approve`），失败时 `detail` 里是
//!   **stderr**，git 不会把 stdin 回显到 stderr；
//! - **ZGit 自己不落盘令牌**：写入交给系统已配置的凭据助手（GCM / manager / store / cache），
//!   这样「命令行 git 也能用」。**一个助手都没有时 `approve` 是空操作**（退出码 0、
//!   什么都不写），所以 `save()` 先确认「有助手」再动手 —— 否则就是一次假成功：
//!   用户以为登录了，重试仍然 401。前端也据此不渲染令牌表单（见 `CredentialProbe::has_helper`）。
//!
//! 已知限制：只认全局 / 仓库级 `credential.helper`，URL 级 `credential.<url>.helper`
//! 会被漏判成「没有助手」（细节见 [`read_helper`]）。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use chrono::Local;
use serde::Serialize;

use crate::error::{AppError, ErrCode};
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};
use crate::models::{CredentialMeta, Prefs};

/// 账号页最多展示多少条凭据元数据（只是防手改文件堆成几百条）。
pub const MAX_CREDENTIALS: usize = 20;

/// 在线校验的超时：够慢网握手，又不至于点一下等半分钟。
const CHECK_TIMEOUT: Duration = Duration::from_secs(8);

/// `CREATE_NO_WINDOW`：`where` 探测也别闪一下黑框（与 `git_runner` 同值）。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// `git-credential-manager` 的三种常见可执行名（Git for Windows 自带 `.exe`）。
const GCM_NAMES: [&str; 3] = [
    "git-credential-manager",
    "git-credential-manager.exe",
    "git-credential-manager-core.exe",
];

/// `probe_credential_helper` 的返回（与 `src/lib/types.ts::CredentialProbe` 逐字段一致）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialProbe {
    /// `git config --get-all credential.helper` 的原样输出：多行用 `\n` 连接，没配就是空串。
    ///
    /// **原样**返回（不做 `!` / `store --file=…` 之类参数的解析）：前端只拿它做展示，
    /// 判断「能不能存」与「是不是 GCM」分别由 `has_helper` / `has_gcm` 负责。
    pub helper: String,
    /// 有没有配置**任何**凭据助手（`store` / `cache` / `manager` 都算）。
    ///
    /// 这是「能不能存」的唯一判据：一个助手都没有时 `git credential approve` 是**空操作**
    /// （退出码 0、什么都不写），前端若照样让用户填令牌，就是一次假成功 ——
    /// 用户以为登录了，重试仍然 401。
    pub has_helper: bool,
    /// 这台机器上能不能找到 Git Credential Manager（决定弹窗里那句「令牌存哪去了」）。
    ///
    /// 与 `has_helper` 分开：`store` / `cache` 也能存，只是没有 GCM 那层加密 / 系统集成。
    pub has_gcm: bool,
}

/// 探测本机的凭据助手；`repo` 非空且确实是目录时，会连带读到该仓库的局部配置。
///
/// 不返回 `Result`：探测失败一律降级成「没配助手 / 没装 GCM」——
/// 这只是一句提示文案的数据源，不该因为它让登录表单打不开。
pub fn probe(repo: Option<&Path>) -> CredentialProbe {
    let dir = working_dir(repo);
    let helper = read_helper(&dir);
    let has_helper = !helper.trim().is_empty();
    let has_gcm = has_gcm(&helper, &dir);
    ::log::debug!("凭据助手探测：helper={helper:?} hasHelper={has_helper} hasGcm={has_gcm}");
    CredentialProbe {
        helper,
        has_helper,
        has_gcm,
    }
}

/// 把用户名 / 令牌写进系统凭据助手（`git credential approve`，不联网）。
///
/// `repo` 只作为子进程的工作目录用：`git credential approve` 不需要仓库，
/// 但在仓库里跑能顺带命中仓库级的 `credential.*` 配置（这是用户的本意）。
/// clone 场景传进来的可能是**父目录**（那时还没有仓库），空串 / 不存在则退回临时目录。
pub fn save(
    protocol: &str,
    repo: Option<&Path>,
    host: &str,
    username: &str,
    password: &str,
) -> Result<(String, String, String), AppError> {
    let (protocol, host, username, password) =
        normalize_input(protocol, host, username, password)?;
    let dir = working_dir(repo);
    /*
     * 先确认「有助手」，再写。
     *
     * 没有助手时 `git credential approve` 会**成功返回却什么都不存** —— 那种「假成功」
     * 比直接报错更糟：用户以为登录了，下一次重试还是 401，然后再登录一次……
     * 前端已经根据 `has_helper` 收起了表单，这里再兜一道（后端是唯一的写入点）。
     */
    if read_helper(&dir).trim().is_empty() {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "这台机器没有配置凭据助手，无法保存凭据",
        ));
    }
    let payload = build_payload(&protocol, &host, &username, &password);
    // 用 run_write 而不是 run：approve 要调凭据助手（可能写注册表 / `~/.git-credentials`），
    // 不是只读操作。
    let args = ["credential", "approve"];
    let out = GitRunner::run_write(&dir, &args, Some(payload.as_str()), LOCAL_TIMEOUT)?;
    if !out.ok() {
        // detail 里只有 stderr（git 不会回显 stdin），令牌不会跟着错误对象到处跑。
        return Err(GitRunner::failure("credential", &out));
    }
    // 只记「写给了谁」，不记令牌本身。
    ::log::info!(
        "凭据已提交给系统助手：{username}@{protocol}://{host}（cwd={}）",
        dir.display()
    );
    Ok((protocol, host, username))
}

/// 归一化三项输入；任何一项没法组成合法 credential 记录时返回面向用户的错误。
///
/// 单独抽成纯函数：`save` 的错误路径全在这里，可以脱离 git 单测。
///
/// 返回值第一项是归一化后的协议 —— 它必须原样回传给前端（存进元数据），
/// 否则账号页的「测试连接 / 断开」会去操作另一条凭据（`http` 与 `https` 在助手里是两条）。
pub fn normalize_input(
    protocol: &str,
    host: &str,
    username: &str,
    password: &str,
) -> Result<(String, String, String, String), AppError> {
    let protocol = normalize_protocol(protocol);
    let host = normalize_host_for(host, &protocol);
    if host.is_empty() {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "没能从远端地址里认出主机名，请到终端里配置凭据",
        ));
    }
    let username = username.trim().to_string();
    if username.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "请填写用户名"));
    }
    // 令牌常被粘成「带尾随换行」的样子：去掉首尾空白是必需的。
    let password = password.trim().to_string();
    if password.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "请填写访问令牌"));
    }
    // git 的 credential 协议是**按行**解析的：中间带换行会把后面的字段全打乱，
    // 与其写进助手一半，不如在这里拦住。
    if username.contains(['\n', '\r']) || password.contains(['\n', '\r']) {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "用户名或令牌里有换行，检查一下是不是粘贴时多带了内容",
        ));
    }
    Ok((protocol, host, username, password))
}

/// 归一化协议：只认 `http` / `https`，其余（`ssh://`、scp 风格、空串）一律按 `https` 处理。
///
/// 凭据助手是按 `protocol + host` 匹配的（GCM 在 Windows 上存成 `git:https://host`），
/// 所以「远端是 http 却按 https 存」会让每一次重试都查不到刚写进去的那条 —— 无限循环。
pub fn normalize_protocol(protocol: &str) -> String {
    if protocol.trim().eq_ignore_ascii_case("http") {
        "http".to_string()
    } else {
        "https".to_string()
    }
}

/// 某协议的默认端口；凭据匹配时默认端口不该出现（git 自己也不会带）。
fn default_port(protocol: &str) -> &'static str {
    match protocol.to_ascii_lowercase().as_str() {
        "http" => "80",
        "ssh" => "22",
        "git" => "9418",
        _ => "443",
    }
}

/// 从远端地址或用户输入里取主机名（按 `https` 的默认端口规则）。
///
/// 绝大多数调用点只关心「展示用的主机名」，真正写凭据的路径要用
/// [`normalize_host_for`]，因为 `http://host:8080` 与 `https://host` 是两条不同的凭据。
pub fn normalize_host(host: &str) -> String {
    normalize_host_for(host, "https")
}

/// 同 [`normalize_host`]，但保留**非默认端口**（`192.168.8.160:8080` 原样留着）。
///
/// 保留端口的理由：git 查凭据时 `host` 字段带端口（非默认时才带），
/// 这里若一律吃掉端口，自建服务（Mattermost/GitLab 常见 `:8080`）永远匹配不上。
pub fn normalize_host_for(host: &str, protocol: &str) -> String {
    let text = host.trim();
    if text.is_empty() {
        return String::new();
    }
    // 1. 拆协议与剩余部分（scp 风格没有 `://`）
    let (scheme, after_scheme) = match text.find("://") {
        Some(index) => (&text[..index], &text[index + 3..]),
        None => ("", text),
    };
    // 2. `git@host:path`（scp 风格）：以 `@` 后面那段为准
    let after_user = match after_scheme.rfind('@') {
        Some(index) => &after_scheme[index + 1..],
        None => after_scheme,
    };
    /*
     * 3. 取 `host[:port]` 那一段：带协议的按 `/` 切；不带协议（scp 风格或用户在账号页
     *    手敲的 `host:8080`）整段保留，交给下一步用「`:` 后面是不是纯数字」区分端口与路径。
     */
    let host_port = if scheme.is_empty() {
        after_user
    } else {
        match after_user.find('/') {
            Some(index) => &after_user[..index],
            None => after_user,
        }
    };
    let host_port = host_port.trim().trim_end_matches('.');
    // 4. `:` 后面是纯数字才是端口，否则是 scp 风格的路径（`github.com:a/b.git`）
    let (host_only, port) = match host_port.rsplit_once(':') {
        Some((head, tail))
            if !head.is_empty() && !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()) =>
        {
            (head, Some(tail))
        }
        Some((head, _)) => (head, None),
        None => (host_port, None),
    };
    /*
     * 默认端口不留：git 查凭据时的 host 不带默认端口。
     * 判断默认值要用**地址自己的协议**（`ssh://host:22`、`https://host:443`），
     * 没有协议时才用调用方给的 `protocol`（账号页手敲的主机就是这样）。
     */
    let effective = if scheme.is_empty() { protocol } else { scheme };
    let host_only = host_only.trim_end_matches('.').to_lowercase();
    match port {
        Some(port) if port != default_port(effective) => format!("{host_only}:{port}"),
        _ => host_only,
    }
}

/// 拼 `git credential approve` 的 stdin 载荷。
///
/// `protocol` 必须是远端真实的协议：GCM 把凭据存成 `git:<protocol>://<host>`，
/// 写错协议就等于写进了一条没人会查的记录（历史上这里写死 https，http 远端会无限重试）。
///
/// 结尾必须是**空行**：git 靠它确认输入结束，少了会一直等。
pub fn build_payload(protocol: &str, host: &str, username: &str, password: &str) -> String {
    format!(
        "protocol={protocol}\nhost={host}\nusername={username}\npassword={password}\n\n"
    )
}

/* ==================== 账号管理 V1：删除 / 读取 / 在线校验 ==================== */

/// 账号页「测试连接」的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialCheck {
    /// 系统助手是否还存着这个站点的凭据（`false` 时不需要再看 `status`）
    pub found: bool,
    /// `ok` / `expired` / `unknown` / `none`
    pub status: String,
    /// 给用户看的一句说明（网络错误 / 不支持校验等）
    pub detail: String,
}

/// 从系统凭据助手删除一条记录（`git credential reject`）。
///
/// 只删这一条，不动仓库里的 `.git/config`；`reject` 找不到记录时 git 也返回 0，
/// 所以「断开一个本来就不存在的凭据」不算错误。
pub fn forget(
    protocol: &str,
    repo: Option<&Path>,
    host: &str,
    username: &str,
) -> Result<(), AppError> {
    let protocol = normalize_protocol(protocol);
    let host = normalize_host_for(host, &protocol);
    if host.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "请提供站点主机名"));
    }
    let username = username.trim();
    let dir = working_dir(repo);
    let payload = build_erase_payload(&protocol, &host, username);
    // `-c credential.interactive=never`：别让 GCM 因为「没找到」弹一次登录窗。
    let args = ["-c", "credential.interactive=never", "credential", "reject"];
    let out = GitRunner::run_write(&dir, &args, Some(payload.as_str()), LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("credential", &out));
    }
    ::log::info!("已请求凭据助手删除：{username}@{protocol}://{host}");
    Ok(())
}

/// `git credential reject` 的 stdin 载荷（不带密码：助手按 host + username 擦除）。
pub fn build_erase_payload(protocol: &str, host: &str, username: &str) -> String {
    format!("protocol={protocol}\nhost={host}\nusername={username}\n\n")
}

/// 从系统助手读回令牌（只用于在线校验，**绝不返回给前端、绝不写日志**）。
///
/// 返回 `Ok(None)` 表示「没有存过 / 助手读不出来」；这不算错误。
pub fn fill(
    protocol: &str,
    repo: Option<&Path>,
    host: &str,
    username: &str,
) -> Result<Option<String>, AppError> {
    let protocol = normalize_protocol(protocol);
    let host = normalize_host_for(host, &protocol);
    if host.is_empty() {
        return Ok(None);
    }
    let dir = working_dir(repo);
    let payload = build_fill_payload(&protocol, &host, username.trim());
    let args = ["-c", "credential.interactive=never", "credential", "fill"];
    let out = GitRunner::run(&dir, &args, Some(payload.as_str()), LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Ok(None);
    }
    let (_, password) = parse_fill_output(&out.stdout);
    Ok(password.filter(|value| !value.is_empty()))
}

/// `git credential fill` 的 stdin 载荷（不带密码）。
pub fn build_fill_payload(protocol: &str, host: &str, username: &str) -> String {
    format!("protocol={protocol}\nhost={host}\nusername={username}\n\n")
}

/// 解析 `git credential fill` 的 stdout（`key=value` 一行一项）。
///
/// 值里允许出现 `=`（令牌本身可能带），只按第一个 `=` 切。
pub fn parse_fill_output(text: &str) -> (Option<String>, Option<String>) {
    let mut username = None;
    let mut password = None;
    for line in text.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        match key {
            "username" => username = Some(value.trim().to_string()),
            "password" => password = Some(value.trim().to_string()),
            _ => {}
        }
    }
    (username, password)
}

/// 测试连接：先看助手有没有这条，再用站点 API 验证令牌是否还有效。
///
/// 网络失败 / 不支持的站点都归到 `unknown`，不抛错 —— 这个动作是「给个结论」，
/// 不是「必须成功」，抛错会让手机热点断一下也变成红色弹窗。
pub fn check(
    protocol: &str,
    repo: Option<&Path>,
    host: &str,
    username: &str,
) -> CredentialCheck {
    let protocol = normalize_protocol(protocol);
    let normalized = normalize_host_for(host, &protocol);
    if normalized.is_empty() {
        return CredentialCheck {
            found: false,
            status: "none".to_string(),
            detail: "请提供站点主机名".to_string(),
        };
    }
    let token = match fill(&protocol, repo, &normalized, username) {
        Ok(Some(token)) => token,
        Ok(None) => {
            return CredentialCheck {
                found: false,
                status: "none".to_string(),
                detail: "系统凭据助手里没有这个站点的记录，请重新登录".to_string(),
            };
        }
        Err(e) => {
            return CredentialCheck {
                found: false,
                status: "unknown".to_string(),
                detail: format!("读取凭据失败：{}", e.message),
            };
        }
    };
    let (status, detail) = api_check(&protocol, &normalized, &token);
    CredentialCheck {
        found: true,
        status,
        detail,
    }
}

/// 用站点 API 校验令牌；只支持 GitHub / GitLab 系 / Gitee。
///
/// `protocol` 用远端真实的那个：自建 GitLab 常常只开 http，硬拼 https 会一直「连不上」。
fn api_check(protocol: &str, host: &str, token: &str) -> (String, String) {
    let Some((base, mode)) = api_target(protocol, host) else {
        return (
            "unknown".to_string(),
            "这个站点暂不支持在线校验（凭据已保存，推送时仍会使用）".to_string(),
        );
    };
    // Gitee 只认 `access_token` query 参数（没有 Bearer / PRIVATE-TOKEN 的等价物）。
    let url = match mode {
        ApiAuth::Query => format!("{base}?access_token={}", percent_encode(token)),
        _ => base,
    };
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(CHECK_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .into();
    let mut request = agent.get(&url).header("User-Agent", "zgit");
    match mode {
        ApiAuth::Bearer => {
            let value = format!("Bearer {token}");
            request = request.header("Authorization", &value);
        }
        ApiAuth::PrivateToken => {
            request = request.header("PRIVATE-TOKEN", token);
        }
        ApiAuth::Query => {
            // 令牌已经在 URL 里
        }
    }
    let response = match request.call() {
        Ok(response) => response,
        Err(e) => {
            /*
             * Gitee 的令牌在 query 里：`ureq` 的错误 Display 可能带上完整 URL，
             * 直接塞进 `detail` 就会把令牌写进 toast / 日志。这一支只给站点名。
             */
            let detail = if mode == ApiAuth::Query {
                format!("连不上 {host}（网络错误）")
            } else {
                format!("连不上 {host}：{e}")
            };
            return ("unknown".to_string(), detail);
        }
    };
    let status = response.status().as_u16();
    match status {
        200 => ("ok".to_string(), format!("已连接 {host}")),
        401 | 403 => (
            "expired".to_string(),
            "令牌已失效或被撤销，请重新登录".to_string(),
        ),
        404 => (
            "unknown".to_string(),
            "站点接口返回 404，可能不是受支持的平台".to_string(),
        ),
        other => (
            "unknown".to_string(),
            format!("站点返回 HTTP {other}，暂时无法判断凭据状态"),
        ),
    }
}

/// API 校验的鉴权方式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ApiAuth {
    /// `Authorization: Bearer <token>`（GitHub）
    Bearer,
    /// `PRIVATE-TOKEN: <token>`（GitLab）
    PrivateToken,
    /// `?access_token=<token>`（Gitee）
    Query,
}

/// 站点 → 用户信息接口。未知站点返回 `None`（不做猜测）。
///
/// GitHub / Gitee 只走 https（它们没有 http 入口）；GitLab 系按传入的协议拼。
fn api_target(protocol: &str, host: &str) -> Option<(String, ApiAuth)> {
    if host == "github.com" {
        return Some(("https://api.github.com/user".to_string(), ApiAuth::Bearer));
    }
    if host == "gitee.com" {
        return Some((
            "https://gitee.com/api/v5/user".to_string(),
            ApiAuth::Query,
        ));
    }
    if host == "gitlab.com" || host == "jihulab.com" || host.contains("gitlab") {
        return Some((
            format!("{protocol}://{host}/api/v4/user"),
            ApiAuth::PrivateToken,
        ));
    }
    None
}

/// 把令牌拼进 query 时用的最小百分号编码（Gitee 只接受 `access_token` 参数）。
fn percent_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/* ==================== 从系统凭据库导入（只补元数据，不搬令牌） ==================== */

/// 系统凭据库里扫到的一条 git 记录（**不含令牌**）。
///
/// 它只是「本机还存着这个站点」的凭证（字面意思），用来把元数据表补全；
/// 令牌本来就躺在助手里，导入动作不搬运任何密钥。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemCredential {
    /// `http` / `https`
    pub protocol: String,
    /// 归一化后的主机名（非默认端口会带上，如 `192.168.8.160:8080`）
    pub host: String,
    /// 助手回显的用户名；读不出来时是空串（GCM 不总是回显）
    pub username: String,
    /// 能不能真的用 `git credential fill` 换回令牌。
    ///
    /// `false` 的行前端只展示、不许勾选：勾了也只会得到一条「未验证、点开就说没找到」的记录。
    pub readable: bool,
}

/// 从 `cmdkey /list` 的输出里抠出 git 的凭据目标（`git:<protocol>://<host>`）。
///
/// 为什么不按行、不按「目标:」前缀解析：`cmdkey` 用**控制台代码页**输出，中文 Windows 上是
/// GBK，按 UTF-8 解会把「目标:」变成乱码。但目标名本身是纯 ASCII，换任何代码页都原样保留
/// —— 所以只认这段模式，别的字节一概不管（本机实测四条全中，乱码也不影响）。
///
/// 同一台机器上 `http` 与 `https` 可能各存一份，而元数据表按 **host 唯一**
/// （见 [`upsert_meta_with`]），所以这里就合并掉：优先留 `https` 那条。
pub fn parse_cmdkey_targets(text: &str) -> Vec<(String, String)> {
    let bytes = text.as_bytes();
    let mut out: Vec<(String, String)> = Vec::new();
    let mut consumed = 0usize;
    for (start, _) in text.match_indices("git:") {
        if start < consumed {
            continue;
        }
        // `digit:` 这类假命中：前一个字符是字母数字就跳过
        if start > 0 && bytes[start - 1].is_ascii_alphanumeric() {
            continue;
        }
        let tail = &text[start + 4..];
        let end = tail
            .find(|ch: char| {
                !(ch.is_ascii_alphanumeric() || matches!(ch, ':' | '/' | '.' | '-' | '_' | '@' | '[' | ']'))
            })
            .unwrap_or(tail.len());
        consumed = start + 4 + end;
        // 没有 `://` 的目标不是 URL 形态（`git:something`），跳过
        let Some((scheme, host_port)) = tail[..end].split_once("://") else {
            continue;
        };
        let protocol = normalize_protocol(scheme);
        let host = normalize_host_for(host_port, &protocol);
        if host.is_empty() {
            continue;
        }
        match out.iter_mut().find(|(_, seen)| seen.eq_ignore_ascii_case(&host)) {
            Some(slot) => {
                if protocol == "https" {
                    slot.0 = protocol;
                }
            }
            None => out.push((protocol, host)),
        }
    }
    out
}

/// 扫系统凭据库里的 git 记录（**只读、不联网、不改任何 git 配置**）。
///
/// Windows 走 `cmdkey /list` + `git credential fill`；其它平台返回空 —— macOS 的
/// `osxkeychain` 没有枚举接口（`security dump-keychain` 要用户逐条点授权），
/// Linux 的 Secret Service 同理，为一份「列表好看」换一串授权弹窗不划算。
#[cfg(windows)]
pub fn scan_system(repo: Option<&Path>) -> Vec<SystemCredential> {
    let targets = parse_cmdkey_targets(&list_credential_targets());
    ::log::debug!("系统凭据库扫到 {} 条 git 记录", targets.len());
    targets
        .into_iter()
        .map(|(protocol, host)| {
            let (username, readable) = fill_pair(&protocol, repo, &host);
            SystemCredential {
                protocol,
                host,
                username,
                readable,
            }
        })
        .collect()
}

#[cfg(not(windows))]
pub fn scan_system(_repo: Option<&Path>) -> Vec<SystemCredential> {
    Vec::new()
}

/// 只凭 `protocol + host` 从助手读回（用户名, 是否能读到令牌）。
///
/// 与 [`fill`] 的区别：这里**不知道用户名**（系统凭据库里可能存着任意账号），
/// 所以载荷里不写 `username` 行 —— `git credential fill` 会把匹配到的那条的 username
/// 一起回显（2026-12-08 本机实测：只喂 protocol / host，两者都能拿到）。
///
/// 令牌读出来只为证明「这条真能读」，**当场丢弃**：不进返回值、不进日志、不进错误。
fn fill_pair(protocol: &str, repo: Option<&Path>, host: &str) -> (String, bool) {
    let dir = working_dir(repo);
    // 结尾的空行是 git 认「输入结束」的标记，少了会一直等
    let payload = format!("protocol={protocol}\nhost={host}\n\n");
    let args = ["-c", "credential.interactive=never", "credential", "fill"];
    let Ok(out) = GitRunner::run(&dir, &args, Some(payload.as_str()), LOCAL_TIMEOUT) else {
        return (String::new(), false);
    };
    if !out.ok() {
        return (String::new(), false);
    }
    let (username, password) = parse_fill_output(&out.stdout);
    let readable = password.is_some_and(|value| !value.is_empty());
    (username.unwrap_or_default(), readable)
}

/// `cmdkey /list` 的 stdout（按 lossy UTF-8 解，中文头部会成为乱码，不影响目标名）。
///
/// 失败一律降级成空串：这只是「能不能多导几条」的锦上添花，不该让设置页报错。
#[cfg(windows)]
fn list_credential_targets() -> String {
    use std::os::windows::process::CommandExt;

    let mut cmd = Command::new("cmdkey");
    cmd.arg("/list");
    // 不读 stdin：这个命令从不提问，但保险一点不继承父进程的管道
    cmd.stdin(Stdio::null());
    // 与 `where` 探测同值：控制台程序不给这个 flag 会闪一下黑框
    cmd.creation_flags(CREATE_NO_WINDOW);
    match cmd.output() {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout).into_owned(),
        Ok(out) => {
            ::log::debug!(
                "cmdkey /list 退出码 {:?}（视为没有可导入的记录）",
                out.status.code()
            );
            String::new()
        }
        Err(e) => {
            ::log::warn!("跑 cmdkey 失败（视为没有可导入的记录）：{e}");
            String::new()
        }
    }
}

/* ==================== 凭据元数据（prefs.json，不含令牌） ==================== */

/// 保存成功后记一条元数据；同一 host 只保留最新一条（V1 = 每站一把）。
///
/// `protocol` 一起存下来：账号页的「测试连接 / 断开」要拿它去定位助手里的那条记录，
/// 少了它就只能猜 https —— 自建 http 服务会「测试连接说没找到、断开删不掉」。
pub fn upsert_meta(prefs: &mut Prefs, protocol: &str, host: &str, username: &str) {
    upsert_meta_with(prefs, protocol, host, username, false);
}

/// 保存时这条凭据**刚刚被验证过**（Device Flow 拿这枚令牌问过 `/user`）：直接记成 `ok`。
///
/// 为什么要单开一个入口：账号页的状态徽标读的是「上次校验结果」，而 `upsert_meta` 只能写
/// `unknown` —— 手填 PAT 时我们确实不知道它有没有效，写 `unknown` 是诚实的。
///
/// 但网页授权回来的令牌不是猜的：拿不到 `/user` 的 `login` 就不会走到保存这一步（见
/// `github_device::poll_device_flow`）。这时候还写 `unknown`，用户看到的就是
/// 「明明刚授权成功，列表却写着未验证，非得点一次测试连接才变色」—— 明明刚验过，却让他再验一遍。
pub fn upsert_verified_meta(prefs: &mut Prefs, protocol: &str, host: &str, username: &str) {
    upsert_meta_with(prefs, protocol, host, username, true);
}

fn upsert_meta_with(
    prefs: &mut Prefs,
    protocol: &str,
    host: &str,
    username: &str,
    verified: bool,
) {
    let protocol = normalize_protocol(protocol);
    let host = normalize_host_for(host, &protocol);
    if host.is_empty() {
        return;
    }
    prefs
        .credentials
        .retain(|meta| !meta.host.eq_ignore_ascii_case(&host));
    let now = Local::now().to_rfc3339();
    prefs.credentials.push(CredentialMeta {
        protocol,
        host,
        username: username.trim().to_string(),
        added_at: now.clone(),
        // 只有「当场验过」才敢填检查时间：填了就等于替用户宣布「这个时间点是好的」
        checked_at: if verified { Some(now) } else { None },
        status: if verified { "ok".to_string() } else { "unknown".to_string() },
    });
    let overflow = prefs.credentials.len().saturating_sub(MAX_CREDENTIALS);
    if overflow > 0 {
        prefs.credentials.drain(0..overflow);
    }
}

/// 删掉某个站点的元数据；返回是否真的删了。
pub fn remove_meta(prefs: &mut Prefs, host: &str) -> bool {
    let host = normalize_host(host);
    if host.is_empty() {
        return false;
    }
    let before = prefs.credentials.len();
    prefs
        .credentials
        .retain(|meta| !meta.host.eq_ignore_ascii_case(&host));
    prefs.credentials.len() != before
}

/// 记录一次校验结果（`status` + `checkedAt`）；站点不在列表里时返回 `false`。
pub fn mark_meta(prefs: &mut Prefs, host: &str, status: &str) -> bool {
    let host = normalize_host(host);
    let Some(meta) = prefs
        .credentials
        .iter_mut()
        .find(|meta| meta.host.eq_ignore_ascii_case(&host))
    else {
        return false;
    };
    meta.status = status.to_string();
    meta.checked_at = Some(Local::now().to_rfc3339());
    true
}

/// 读一条元数据（命令层拼返回值时用）。
pub fn meta_of(prefs: &Prefs, host: &str) -> Option<CredentialMeta> {
    let host = normalize_host(host);
    prefs
        .credentials
        .iter()
        .find(|meta| meta.host.eq_ignore_ascii_case(&host))
        .cloned()
}

/// 子进程的工作目录：仓库在就用仓库，否则退回临时目录（`git credential` 不需要仓库）。
fn working_dir(repo: Option<&Path>) -> PathBuf {
    match repo {
        Some(path) if path.is_dir() => path.to_path_buf(),
        _ => std::env::temp_dir(),
    }
}

/// 读 `credential.helper`（多行用 `\n` 连接）。键不存在时 git 退出码是 1，那不是错误。
///
/// **已知限制（v0.3.4，暂不修）**：只看全局 / 仓库级的 `credential.helper`，
/// **不看 URL 级**的 `credential.<url>.helper` —— 只配了 URL 级 `store` 的机器会被判成
/// 「没有助手」（前端因此不显示令牌表单，用户还有「打开终端」这条出路）。
/// 后续若要支持，需按当前 remote 的 host 再查一次 `credential.https://<host>.helper`。
fn read_helper(dir: &Path) -> String {
    let args = ["config", "--get-all", "credential.helper"];
    match GitRunner::run(dir, &args, None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out.lines().collect::<Vec<_>>().join("\n"),
        Ok(out) => {
            ::log::debug!("git config credential.helper 退出码 {}（视为未配置）", out.code);
            String::new()
        }
        Err(e) => {
            ::log::warn!("读 credential.helper 失败（视为未配置）：{}", e.message);
            String::new()
        }
    }
}

/// 能不能找到 GCM。三条判据按代价从低到高：
/// ① 配置里的 `manager*`（配了就是装了）、② PATH 上的可执行名、
/// ③ git 自己的执行目录（Git for Windows 把 GCM 放在那里，PATH 里常常看不到）。
fn has_gcm(helper: &str, dir: &Path) -> bool {
    if helper.to_lowercase().contains("manager") {
        return true;
    }
    if GCM_NAMES.iter().any(|name| on_path(name)) {
        return true;
    }
    match exec_path(dir) {
        Some(base) => GCM_NAMES.iter().any(|name| base.join(name).is_file()),
        None => false,
    }
}

/// `git --exec-path`：git 自己的执行目录（失败 → `None`，不影响探测结论）。
fn exec_path(dir: &Path) -> Option<PathBuf> {
    let out = GitRunner::run(dir, &["--exec-path"], None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() {
        return None;
    }
    let text = out.text();
    if text.is_empty() {
        None
    } else {
        Some(PathBuf::from(text))
    }
}

/// 可执行文件是否在 PATH 上（Windows 用 `where`，其它平台用 `which`）。
#[cfg(windows)]
fn on_path(name: &str) -> bool {
    use std::os::windows::process::CommandExt;

    let mut cmd = Command::new("where");
    cmd.arg(name);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    cmd.creation_flags(CREATE_NO_WINDOW);
    matches!(cmd.status(), Ok(status) if status.success())
}

/// 可执行文件是否在 PATH 上（Windows 用 `where`，其它平台用 `which`）。
#[cfg(not(windows))]
fn on_path(name: &str) -> bool {
    let mut cmd = Command::new("which");
    cmd.arg(name);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    matches!(cmd.status(), Ok(status) if status.success())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 在系统临时目录跑，避免依赖具体仓库路径。
    fn temp_dir() -> PathBuf {
        std::env::temp_dir()
    }

    #[test]
    fn normalize_host_handles_every_remote_url_shape() {
        // https，无凭据信息
        assert_eq!(normalize_host("https://github.com/a/b.git"), "github.com");
        // https + userinfo + 端口 + 尾斜杠
        assert_eq!(normalize_host("https://user@github.com:443/a/b/"), "github.com");
        // scp 风格（ssh 远端，`:` 后面是路径不是端口）
        assert_eq!(normalize_host("git@github.com:a/b.git"), "github.com");
        // ssh:// + 端口
        assert_eq!(normalize_host("ssh://git@github.com:22/a/b.git"), "github.com");
        // 用户只给了主机
        assert_eq!(normalize_host("  Gitee.com.  "), "gitee.com");
        // 空
        assert_eq!(normalize_host("   "), "");
    }

    /// 非默认端口必须留着：git 查凭据时 `host` 是带端口的，吃掉端口就永远匹配不上。
    #[test]
    fn normalize_host_keeps_non_default_port() {
        assert_eq!(
            normalize_host_for("http://192.168.8.160:8080/a/b.git", "http"),
            "192.168.8.160:8080"
        );
        // 默认端口去掉（与 git 自己的规范化一致）
        assert_eq!(normalize_host_for("http://host:80/a", "http"), "host");
        assert_eq!(normalize_host_for("https://host:443/a", "https"), "host");
        // 端口换了协议就成了「非默认」
        assert_eq!(normalize_host_for("http://host:443/a", "http"), "host:443");
    }

    #[test]
    fn normalize_protocol_falls_back_to_https() {
        assert_eq!(normalize_protocol("http"), "http");
        assert_eq!(normalize_protocol(" HTTP "), "http");
        assert_eq!(normalize_protocol("https"), "https");
        // ssh / 空串 / 乱七八糟的输入一律按 https（v1 的行为）
        assert_eq!(normalize_protocol("ssh"), "https");
        assert_eq!(normalize_protocol(""), "https");
    }

    #[test]
    fn normalize_input_rejects_incomplete_fields() {
        assert_eq!(
            normalize_input("https", "", "u", "t").unwrap_err().code,
            ErrCode::GitFailed
        );
        assert!(normalize_input("https", "github.com", "  ", "t")
            .unwrap_err()
            .message
            .contains("用户名"));
        assert!(normalize_input("https", "github.com", "u", "  ")
            .unwrap_err()
            .message
            .contains("令牌"));
        // 中间带换行会让 credential 协议的字段错位，必须拦住
        assert!(normalize_input("https", "github.com", "u", "a\nb").is_err());
    }

    #[test]
    fn normalize_input_trims_and_normalizes() {
        let (protocol, host, user, token) =
            normalize_input("HTTP", " http://GitHub.com/ ", " me ", " ghp_xxx\n").expect("应通过");
        // 协议必须原样带出来（元数据 / 后续 fill、reject 都靠它定位那条凭据）
        assert_eq!(protocol, "http");
        assert_eq!(host, "github.com");
        assert_eq!(user, "me");
        // 粘进来的尾随换行被去掉（否则协议里会多一行，git 直接读错）
        assert_eq!(token, "ghp_xxx");
    }

    #[test]
    fn payload_is_line_based_and_ends_with_blank_line() {
        let text = build_payload("https", "github.com", "me", "ghp_xxx");
        assert_eq!(
            text,
            "protocol=https\nhost=github.com\nusername=me\npassword=ghp_xxx\n\n"
        );
        // 结尾必须是空行：少了 git 会一直等输入
        assert!(text.ends_with("\n\n"));
    }

    /// 回归：协议写死 https 时，`http://` 远端存进去的凭据永远查不到（克隆弹窗无限循环）。
    #[test]
    fn payload_uses_the_real_protocol_of_the_remote() {
        let text = build_payload("http", "192.168.8.160", "me", "glpat_x");
        assert!(text.starts_with("protocol=http\n"));
        assert!(text.contains("host=192.168.8.160\n"));
    }

    /// 探测不该 panic、也不该因为「没配助手」而报错 —— 它只是一句提示文案的数据源。
    ///
    /// `has_helper` 必须与 `helper` 严格自洽：前端就是靠它决定「渲不渲染令牌表单」的，
    /// 判错一次（空 helper 却报 has_helper=true）就会让用户填完令牌得到一次假成功。
    #[test]
    fn probe_degrades_gracefully_in_a_plain_directory() {
        let dir = temp_dir();
        let result = probe(Some(dir.as_path()));
        assert_eq!(result.has_helper, !result.helper.trim().is_empty());
        assert!(result.helper.is_empty() || !result.helper.starts_with(' '));
        let _ = result.has_gcm;
    }

    /// 没有助手时 `save` 必须**明确拒绝**，而不是让 `git credential approve` 空跑成功。
    ///
    /// 这条守的是 QA 提的「假成功」：返回 `Ok` 但令牌没地方存 = 用户登录了也没用。
    /// 用 `-c credential.helper=` 等同的「空配置」无法在进程里构造，所以这里直接断言
    /// 「本机若没配助手就必须报错」—— 配了助手的机器上这条自动跳过（不写用户的凭据库）。
    #[test]
    fn save_refuses_when_no_helper_is_configured() {
        let dir = temp_dir();
        if !read_helper(&dir).trim().is_empty() {
            return; // 本机配了助手：跳过，避免真的往系统凭据库里写测试数据
        }
        let err = save("https", Some(dir.as_path()), "example.com", "u", "t").unwrap_err();
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("没有配置凭据助手"), "{}", err.message);
    }

    /// 工作目录解析：仓库在就用仓库，不存在就退回临时目录（不报错）。
    #[test]
    fn working_dir_falls_back_to_temp() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(working_dir(Some(dir.path())), dir.path());
        assert_eq!(working_dir(Some(Path::new("D:/nope/not-a-dir"))), std::env::temp_dir());
        assert_eq!(working_dir(None), std::env::temp_dir());
    }

    /// 配置里写着 `manager-core` 一类时直接认定「有 GCM」，不必真去扫 PATH。
    #[test]
    fn helper_text_mentioning_manager_counts_as_gcm() {
        assert!(has_gcm("manager", &temp_dir()));
        assert!(has_gcm("manager-core\nstore", &temp_dir()));
        // 明确的非 GCM 助手不该被误判成 GCM（除非机器上真的装了 —— 那种情况跳过断言）
        if !GCM_NAMES.iter().any(|name| on_path(name)) {
            assert!(!has_gcm("store", &temp_dir()) || exec_path(&temp_dir()).is_some());
        }
    }

    /* -------------------- v0.3.18 · 账号管理 V1 -------------------- */

    #[test]
    fn fill_payload_has_no_password_and_ends_with_blank_line() {
        let text = build_fill_payload("https", "github.com", "me");
        assert_eq!(text, "protocol=https\nhost=github.com\nusername=me\n\n");
        assert!(!text.contains("password="));
        assert!(text.ends_with("\n\n"));
    }

    #[test]
    fn erase_payload_matches_credential_protocol() {
        let text = build_erase_payload("https", "gitee.com", "me");
        assert_eq!(text, "protocol=https\nhost=gitee.com\nusername=me\n\n");
        assert!(text.ends_with("\n\n"));
        // http 站点要删的是另一条记录，协议必须跟着走
        assert!(build_erase_payload("http", "h", "me").starts_with("protocol=http\n"));
    }

    #[test]
    fn parse_fill_output_keeps_equals_signs_in_token() {
        let (user, pass) = parse_fill_output(
            "protocol=https\nhost=github.com\nusername=me\npassword=ghp_ab=c=d\n",
        );
        assert_eq!(user.as_deref(), Some("me"));
        // 令牌里允许有 `=`（base64 形状），只按第一个 `=` 切
        assert_eq!(pass.as_deref(), Some("ghp_ab=c=d"));
    }

    #[test]
    fn parse_fill_output_returns_none_when_helper_prints_nothing() {
        assert_eq!(parse_fill_output(""), (None, None));
        let (user, pass) = parse_fill_output("protocol=https\nhost=github.com\n");
        assert!(user.is_none());
        assert!(pass.is_none());
    }

    #[test]
    fn api_target_covers_three_supported_platforms() {
        assert!(matches!(
            api_target("https", "github.com"),
            Some((_, ApiAuth::Bearer))
        ));
        assert!(matches!(
            api_target("https", "gitee.com"),
            Some((_, ApiAuth::Query))
        ));
        assert!(matches!(
            api_target("https", "gitlab.com"),
            Some((_, ApiAuth::PrivateToken))
        ));
        assert!(matches!(
            api_target("https", "jihulab.com"),
            Some((_, ApiAuth::PrivateToken))
        ));
        assert!(matches!(api_target("https", "git.example.com"), None));
        // 自建 GitLab 常常只开 http：接口地址要跟着协议走，否则永远「连不上」
        assert_eq!(
            api_target("http", "gitlab.corp.lan").map(|item| item.0),
            Some("http://gitlab.corp.lan/api/v4/user".to_string())
        );
    }

    #[test]
    fn percent_encode_keeps_url_safe_chars_and_escapes_others() {
        assert_eq!(percent_encode("ghp_ab-c.d~e"), "ghp_ab-c.d~e");
        assert_eq!(percent_encode("a b&c"), "a%20b%26c");
    }

    #[test]
    fn check_on_unknown_host_does_not_guess() {
        // 不支持校验的站点：不联网，直接给 unknown；这条同时保证不会误把 token 发出去
        let result = api_check("https", "git.example.com", "secret");
        assert_eq!(result.0, "unknown");
        assert!(result.1.contains("不支持在线校验"));
    }

    #[test]
    fn check_with_empty_host_reports_none_without_touching_git() {
        let result = check("https", None, "   ", "me");
        assert!(!result.found);
        assert_eq!(result.status, "none");
    }

    #[test]
    fn forget_rejects_empty_host_before_running_git() {
        let err = forget("https", None, "  ", "me").unwrap_err();
        assert!(err.message.contains("主机名"));
    }

    #[test]
    fn meta_upsert_keeps_one_entry_per_host() {
        let mut prefs = Prefs::default();
        upsert_meta(&mut prefs, "https", "https://GitHub.com/a/b", "old");
        upsert_meta(&mut prefs, "https", "github.com", "new");
        assert_eq!(prefs.credentials.len(), 1);
        assert_eq!(prefs.credentials[0].protocol, "https");
        assert_eq!(prefs.credentials[0].host, "github.com");
        assert_eq!(prefs.credentials[0].username, "new");
        assert_eq!(prefs.credentials[0].status, "unknown");
        assert!(prefs.credentials[0].checked_at.is_none());
    }

    /// 网页授权回来的凭据是**当场验过**的：一存进去就该是「已连接」，不该让用户
    /// 再点一次「测试连接」才变色（v1.2.x 实机反馈）。
    #[test]
    fn verified_upsert_starts_as_connected() {
        let mut prefs = Prefs::default();
        upsert_verified_meta(&mut prefs, "https", "github.com", "tt22yui");
        assert_eq!(prefs.credentials[0].status, "ok");
        assert!(prefs.credentials[0].checked_at.is_some());
        assert_eq!(prefs.credentials[0].username, "tt22yui");
        // 仍然是每站一条：验证过的记录也走同一套去重
        upsert_verified_meta(&mut prefs, "https", "github.com", "tt22yui");
        assert_eq!(prefs.credentials.len(), 1);
    }

    /// 协议要跟着元数据一起存：账号页「测试连接 / 断开」靠它定位助手里的那条。
    #[test]
    fn meta_keeps_the_protocol_of_the_saved_credential() {
        let mut prefs = Prefs::default();
        upsert_meta(&mut prefs, "http", "192.168.8.160:8080", "me");
        assert_eq!(prefs.credentials[0].protocol, "http");
        assert_eq!(prefs.credentials[0].host, "192.168.8.160:8080");
    }

    #[test]
    fn meta_mark_and_remove_round_trip() {
        let mut prefs = Prefs::default();
        upsert_meta(&mut prefs, "https", "gitee.com", "me");
        assert!(mark_meta(&mut prefs, "gitee.com", "ok"));
        assert_eq!(meta_of(&prefs, "gitee.com").unwrap().status, "ok");
        assert!(meta_of(&prefs, "gitee.com").unwrap().checked_at.is_some());
        assert!(remove_meta(&mut prefs, "gitee.com"));
        assert!(meta_of(&prefs, "gitee.com").is_none());
        assert!(!remove_meta(&mut prefs, "gitee.com"));
    }

    #[test]
    fn meta_upsert_caps_the_list() {
        let mut prefs = Prefs::default();
        for index in 0..(MAX_CREDENTIALS + 5) {
            upsert_meta(&mut prefs, "https", &format!("host{index}.example.com"), "me");
        }
        assert_eq!(prefs.credentials.len(), MAX_CREDENTIALS);
        // 丢的是最旧的（队头），最新的那条一定还在
        assert_eq!(
            prefs.credentials.last().unwrap().host,
            format!("host{}.example.com", MAX_CREDENTIALS + 4)
        );
    }

    #[test]
    fn meta_deserializes_with_missing_fields() {
        // 手改坏的 prefs.json 不能把整份偏好打回默认值：每个字段都有兜底。
        let meta: CredentialMeta = serde_json::from_str(r#"{"status":"ok"}"#).expect("应能解析");
        assert_eq!(meta.protocol, "https");
        assert_eq!(meta.host, "");
        assert_eq!(meta.username, "");
        assert_eq!(meta.added_at, "");
        assert_eq!(meta.checked_at, None);
        assert_eq!(meta.status, "ok");
    }

    #[test]
    fn parse_cmdkey_targets_reads_localized_output() {
        // 中文 Windows 的真实形态：前缀是控制台代码页的乱码（GBK 按 UTF-8 解 → U+FFFD），
        // 目标名是纯 ASCII —— 解析只认那段模式，所以乱码不影响。
        let text = "\u{FFFD}\u{FFFD}: LegacyGeneric:target=git:https://github.com\r\n\
                    \u{FFFD}\u{FFFD}: LegacyGeneric:target=git:http://192.168.8.160\r\n\
                    \u{FFFD}\u{FFFD}: Domain:target=TERMSRV/192.168.8.155\r\n";
        assert_eq!(
            parse_cmdkey_targets(text),
            vec![
                ("https".to_string(), "github.com".to_string()),
                ("http".to_string(), "192.168.8.160".to_string()),
            ]
        );
    }

    #[test]
    fn parse_cmdkey_targets_prefers_https_per_host() {
        // http / https 在助手里是两条记录，但元数据表按 host 唯一 —— 合并时留 https
        let text = "target=git:http://gitlab.local\ntarget=git:https://gitlab.local";
        assert_eq!(
            parse_cmdkey_targets(text),
            vec![("https".to_string(), "gitlab.local".to_string())]
        );
    }

    #[test]
    fn parse_cmdkey_targets_keeps_non_default_port() {
        // 自建服务常见 `:8443`：吃了端口就再也匹配不上助手里那条
        assert_eq!(
            parse_cmdkey_targets("target=git:https://gitlab.local:8443"),
            vec![("https".to_string(), "gitlab.local:8443".to_string())]
        );
    }

    #[test]
    fn parse_cmdkey_targets_ignores_noise() {
        assert!(parse_cmdkey_targets("").is_empty());
        // 非 git 的凭据（远程桌面、微软账号…）
        assert!(parse_cmdkey_targets("target=Domain:target=192.168.8.20").is_empty());
        // 假命中：`digit:` 里也含 `git:`，靠前一个字符是字母数字排除
        assert!(parse_cmdkey_targets("target=LegacyGeneric:target=digit:7").is_empty());
        // 不是 URL 形态，没有 `://`
        assert!(parse_cmdkey_targets("target=git:something").is_empty());
    }
}
