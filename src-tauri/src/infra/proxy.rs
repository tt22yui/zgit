//! 系统代理 → git 子进程的环境变量。
//!
//! ## 为什么需要这一层
//!
//! git for Windows 的 libcurl **不读** WinINET 的「系统代理」（`Internet Settings` 里
//! `ProxyEnable/ProxyServer` 那一块）。浏览器、Electron 应用打开「使用系统代理」就能翻墙，
//! 同一个网络里 `git clone https://github.com/…` 却直连 —— 表现就是
//! `OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0`（对端一个字节没回就关连接）。
//! 用户以为「私有仓库要登录」，跑来填账号密码，而 TLS 压根没建起来。
//!
//! 另一个常见配置是 Clash 的 TUN 模式：全局路由，不需要任何代理变量。那种情况下
//! `ProxyEnable` 是 0，本模块直接不注入 —— 注入反而是错的（多绕一跳，还可能因为
//! 代理端口没在听而全盘失败）。
//!
//! ## 优先级（从高到低）
//!
//! 1. 父进程已有的 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`（含小写）：用户或 CI
//!    显式设定的一律不动，本模块整体让路；
//! 2. 注册表 `ProxyEnable = 1` 且有 `ProxyServer`：按 `ProxyServer` 注入；
//! 3. 其余（含 `ProxyEnable = 0`、非 Windows）：不注入，交给直连 / TUN。
//!
//! ## 内网怎么办
//!
//! 注入代理最怕把内网 GitLab 也塞进代理。这里把注册表里的 `ProxyOverride`
//! （就是 Windows「跳过以下列出的地址」那个框）翻译成 `NO_PROXY`，
//! 于是 `192.168.*` / `10.*` / `172.16.*`… 这些内网段照旧直连。
//! 注意 `NO_PROXY` 的语法是主机名 / 域名后缀 / CIDR，而 Windows 那边允许
//! `192.168.*` 这种「点分前缀 + 星号」，所以要做一次换算，换算不了的（如 `*.corp`）
//! 宁可丢掉也不能原样塞进去 —— curl 会把它当成一个永远不匹配的字面量。

use std::process::Command;

/// 注册表里系统代理所在的位置（HKCU，不需要管理员权限）。
#[cfg(windows)]
const INTERNET_SETTINGS: &str = r"Software\Microsoft\Windows\CurrentVersion\Internet Settings";

/// 从系统里读出来的代理配置（已规整成 curl 认的形式）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxySettings {
    /// `http://host:port` / `socks5://host:port`
    pub http: Option<String>,
    /// `https://host:port` 或 `http://host:port`（HTTPS 走 CONNECT，协议头用 http 也对）
    pub https: Option<String>,
    /// `NO_PROXY` 原文（逗号分隔，可能为空串）
    pub no_proxy: String,
}

impl ProxySettings {
    /// 两个协议都没有 → 等于没配。
    fn is_empty(&self) -> bool {
        self.http.is_none() && self.https.is_none()
    }
}

/// 读系统代理；返回 `None` 表示「不要注入」（已在环境里 / 没开 / 读不到）。
///
/// 每次联网命令都会调一次：注册表读取是进程内的 `RegGetValueW`，几十微秒，
/// 比 spawn 一个 git 便宜两三个数量级，不值得为它做缓存（缓存反而会在用户
/// 开 / 关代理后不生效）。
pub fn detect() -> Option<ProxySettings> {
    if skip_by_flag(std::env::var("ZGIT_NO_SYSTEM_PROXY").ok()) {
        return None;
    }
    if env_proxy_set() {
        return None;
    }
    let settings = platform_detect()?;
    if settings.is_empty() {
        return None;
    }
    Some(settings)
}

/// 逃生阀：`ZGIT_NO_SYSTEM_PROXY=1` 时整个模块不生效。
///
/// 为什么要有：系统代理开着但节点已经死了的时候，直连（TUN）反而能通 —— 这时
/// 注入代理会把「本来能用的 git」变成「全部失败」。用户不一定知道是这一层干的，
/// 有个环境变量能立刻摘掉，比让他去翻注册表强。
fn skip_by_flag(value: Option<String>) -> bool {
    match value {
        Some(text) => {
            let flag = text.trim();
            !flag.is_empty() && flag != "0" && !flag.eq_ignore_ascii_case("false")
        }
        None => false,
    }
}

/// 把系统代理塞进子进程环境（`NO_PROXY` 一起）。
pub fn apply(cmd: &mut Command) {
    let Some(settings) = detect() else {
        return;
    };
    apply_env(cmd, &settings);
}

/// `apply` 的纯函数部分（便于单测，不碰注册表）。
fn apply_env(cmd: &mut Command, settings: &ProxySettings) {
    /*
     * 只用大写拼法：Windows 的进程环境是一张**忽略大小写**的表，`HTTP_PROXY` 与
     * `http_proxy` 是同一个键（`Command::env` 后写的那次会覆盖前一次），
     * 而 curl 在 Windows 上按不区分大小写的方式读，两种拼法都能取到。
     * 写成两遍只会让 `get_envs()` 里出现一次「神秘消失」，没有任何实际收益。
     */
    if let Some(http) = &settings.http {
        cmd.env("HTTP_PROXY", http);
    }
    if let Some(https) = &settings.https {
        cmd.env("HTTPS_PROXY", https);
    }
    if !settings.no_proxy.is_empty() {
        cmd.env("NO_PROXY", &settings.no_proxy);
    }
}

/// 父进程是不是已经自己配了代理。
///
/// `NO_PROXY` 不算：它只是白名单，单独出现说明不了「有代理可用」。
fn env_proxy_set() -> bool {
    const KEYS: &[&str] = &[
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ];
    KEYS.iter().any(|key| {
        std::env::var_os(key)
            .map(|value| !value.to_string_lossy().trim().is_empty())
            .unwrap_or(false)
    })
}

/// 解析注册表 `ProxyServer`：
///
/// - 单值 `127.0.0.1:7897` → http / https 都用它；
/// - 分协议 `http=127.0.0.1:7897;https=127.0.0.1:7897;socks=127.0.0.1:7890` → 各取各的；
/// - `ftp=` 之类我们不关心的协议直接忽略。
///
/// 返回值已补上协议头（`normalize`），可以直接喂给 curl。
pub fn parse_proxy_server(raw: &str) -> (Option<String>, Option<String>) {
    let text = raw.trim();
    if text.is_empty() {
        return (None, None);
    }
    if !text.contains('=') {
        let value = normalize(text);
        return (Some(value.clone()), Some(value));
    }
    let mut http: Option<String> = None;
    let mut https: Option<String> = None;
    for part in text.split(';') {
        let Some((scheme, value)) = part.split_once('=') else {
            continue;
        };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        match scheme.trim().to_ascii_lowercase().as_str() {
            "http" => http = Some(normalize(value)),
            "https" => https = Some(normalize(value)),
            // Windows 的 `socks=` 不分 4/5，curl 认 `socks5://`
            "socks" => {
                let merged = format!("socks5://{}", value.trim_end_matches('/'));
                http.get_or_insert_with(|| merged.clone());
                https.get_or_insert(merged);
            }
            _ => {}
        }
    }
    // 只写了 `http=` 时，HTTPS 也走同一个入口（CONNECT 隧道）
    if https.is_none() {
        https = http.clone();
    }
    if http.is_none() {
        http = https.clone();
    }
    (http, https)
}

/// 补协议头：`127.0.0.1:7897` → `http://127.0.0.1:7897`。
fn normalize(value: &str) -> String {
    let text = value.trim().trim_end_matches('/');
    if text.contains("://") {
        text.to_string()
    } else {
        format!("http://{text}")
    }
}

/// 解析注册表 `ProxyOverride`（Windows「跳过以下列出的地址」）→ `NO_PROXY`。
///
/// 换算规则：
/// - `<local>`：语义是「不含点的主机名都直连」，curl 表达不了，丢掉；
/// - `192.168.*` → `192.168.0.0/16`；`10.*` → `10.0.0.0/8`；`127.*` → `127.0.0.0/8`；
///   `172.16.*`…`172.31.*` → `172.16.0.0/12`（这个网段是连续的一段，合成一条）；
/// - 其它带 `*` 的（`*.corp.example`）：curl 的 `NO_PROXY` 不支持部分通配，丢掉；
/// - 其余原样子保留（`localhost` / `git.corp.example`）。
///
/// 结尾固定带上 `localhost,127.0.0.1,::1`：本机服务永远不该走代理。
pub fn parse_override(raw: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut private_172 = false;
    for part in raw.split(';') {
        let item = part.trim();
        if item.is_empty() || item.eq_ignore_ascii_case("<local>") {
            continue;
        }
        let mapped = match item.to_ascii_lowercase().as_str() {
            "127.*" | "127.0.0.1" => Some("127.0.0.0/8".to_string()),
            "10.*" => Some("10.0.0.0/8".to_string()),
            "192.168.*" => Some("192.168.0.0/16".to_string()),
            // 172.16.* … 172.31.* 是同一个 /12，只留一条
            other if other.starts_with("172.") && other.ends_with(".*") => {
                let second = other
                    .trim_start_matches("172.")
                    .trim_end_matches(".*")
                    .parse::<u8>()
                    .ok();
                match second {
                    Some(16..=31) => {
                        if private_172 {
                            None
                        } else {
                            private_172 = true;
                            Some("172.16.0.0/12".to_string())
                        }
                    }
                    _ => None,
                }
            }
            _ => {
                if item.contains('*') {
                    None
                } else {
                    Some(item.to_string())
                }
            }
        };
        if let Some(value) = mapped {
            if !out.iter().any(|existing| existing == &value) {
                out.push(value);
            }
        }
    }
    for local in ["localhost", "127.0.0.1", "::1"] {
        // 已经有 127.0.0.0/8 时不再列 127.0.0.1（重复项只会让 NO_PROXY 变长）
        if local == "127.0.0.1" && out.iter().any(|existing| existing == "127.0.0.0/8") {
            continue;
        }
        if !out.iter().any(|existing| existing == local) {
            out.push(local.to_string());
        }
    }
    out.join(",")
}

#[cfg(windows)]
fn platform_detect() -> Option<ProxySettings> {
    let enabled = read_dword("ProxyEnable").unwrap_or(0);
    if enabled != 1 {
        return None;
    }
    let server = read_string("ProxyServer")?;
    let (http, https) = parse_proxy_server(&server);
    let no_proxy = parse_override(&read_string("ProxyOverride").unwrap_or_default());
    Some(ProxySettings { http, https, no_proxy })
}

#[cfg(not(windows))]
fn platform_detect() -> Option<ProxySettings> {
    // macOS / Linux 没有统一的「系统代理」可读（GNOME / KDE / macOS 各一套），
    // 而这两个平台上的用户本来就用 `HTTPS_PROXY` 环境变量，交给 `env_proxy_set` 处理。
    None
}

#[cfg(windows)]
fn read_string(name: &str) -> Option<String> {
    let buffer = read_raw(name, REG_SZ_FLAGS, 512)?;
    let wide: Vec<u16> = buffer
        .chunks_exact(2)
        .map(|pair| u16::from_ne_bytes([pair[0], pair[1]]))
        .collect();
    let text: String = String::from_utf16_lossy(&wide);
    let trimmed = text.trim_matches('\0').trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

#[cfg(windows)]
fn read_dword(name: &str) -> Option<u32> {
    let buffer = read_raw(name, REG_DWORD_FLAGS, 4)?;
    if buffer.len() < 4 {
        return None;
    }
    Some(u32::from_ne_bytes([buffer[0], buffer[1], buffer[2], buffer[3]]))
}

#[cfg(windows)]
const REG_SZ_FLAGS: u32 = 2; // RRF_RT_REG_SZ
#[cfg(windows)]
const REG_DWORD_FLAGS: u32 = 16; // RRF_RT_REG_DWORD

#[cfg(windows)]
fn read_raw(name: &str, flags: u32, bytes: usize) -> Option<Vec<u8>> {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER};
    let sub_key = wide(INTERNET_SETTINGS);
    let value_name = wide(name);
    let mut buffer = vec![0u8; bytes];
    let mut size = bytes as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            sub_key.as_ptr(),
            value_name.as_ptr(),
            flags,
            std::ptr::null_mut(),
            buffer.as_mut_ptr() as *mut core::ffi::c_void,
            &mut size,
        )
    };
    // 0 = ERROR_SUCCESS；值不存在（ERROR_FILE_NOT_FOUND）时只是「没配」，不算错
    if status != 0 {
        return None;
    }
    buffer.truncate(size as usize);
    Some(buffer)
}

#[cfg(windows)]
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_single_proxy_server() {
        let (http, https) = parse_proxy_server("127.0.0.1:7897");
        assert_eq!(http.as_deref(), Some("http://127.0.0.1:7897"));
        assert_eq!(https.as_deref(), Some("http://127.0.0.1:7897"));
    }

    #[test]
    fn parses_per_scheme_proxy_server() {
        let (http, https) = parse_proxy_server("http=127.0.0.1:7897; https=127.0.0.1:8443;ftp=1.2.3.4:21");
        assert_eq!(http.as_deref(), Some("http://127.0.0.1:7897"));
        assert_eq!(https.as_deref(), Some("http://127.0.0.1:8443"));
    }

    #[test]
    fn http_only_still_covers_https() {
        // 只配了 http= 时 HTTPS 也走同一个入口，否则 github 这类纯 https 站点等于没代理
        let (http, https) = parse_proxy_server("http=127.0.0.1:7897");
        assert_eq!(http.as_deref(), Some("http://127.0.0.1:7897"));
        assert_eq!(https.as_deref(), Some("http://127.0.0.1:7897"));
    }

    #[test]
    fn parses_socks_proxy_server() {
        let (http, https) = parse_proxy_server("socks=127.0.0.1:7890");
        assert_eq!(http.as_deref(), Some("socks5://127.0.0.1:7890"));
        assert_eq!(https.as_deref(), Some("socks5://127.0.0.1:7890"));
    }

    #[test]
    fn ignores_empty_proxy_server() {
        assert_eq!(parse_proxy_server("   "), (None, None));
    }

    /// 用户机器上的真实 `ProxyOverride`（Clash 写入的那一份）。
    ///
    /// 内网段必须被翻译成 CIDR，否则公司 GitLab（192.168.8.160）会被塞进代理，直接失败。
    #[test]
    fn translates_real_proxy_override() {
        let raw = "localhost;127.*;192.168.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;\
                   172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;\
                   172.31.*;<local>";
        let list = parse_override(raw);
        let items: Vec<&str> = list.split(',').collect();
        assert!(items.contains(&"localhost"), "list={list}");
        assert!(items.contains(&"127.0.0.0/8"), "list={list}");
        assert!(items.contains(&"192.168.0.0/16"), "list={list}");
        assert!(items.contains(&"10.0.0.0/8"), "list={list}");
        // 172.16~31 合成一条，不能连着出现两次
        assert_eq!(items.iter().filter(|item| **item == "172.16.0.0/12").count(), 1, "list={list}");
        // `<local>` 与星号通配不能原样出去（curl 会当成永不匹配的字面量）
        assert!(!list.contains("<local>"), "list={list}");
        assert!(!list.contains('*'), "list={list}");
    }

    #[test]
    fn keeps_plain_hosts_and_drops_wildcards() {
        let list = parse_override("git.corp.example;*.internal;127.0.0.1");
        assert_eq!(list, "git.corp.example,127.0.0.0/8,localhost,::1");
        // 空 override 也要有本机白名单
        assert_eq!(parse_override(""), "localhost,127.0.0.1,::1");
    }

    #[test]
    fn applies_env_with_all_keys() {
        let mut cmd = Command::new("git");
        apply_env(&mut cmd, &ProxySettings {
            http: Some("http://127.0.0.1:7897".into()),
            https: Some("http://127.0.0.1:7897".into()),
            no_proxy: "localhost,192.168.0.0/16".into(),
        });
        let pairs: Vec<(String, String)> = cmd
            .get_envs()
            .map(|(key, value)| {
                (
                    key.to_string_lossy().to_string(),
                    value.unwrap_or_default().to_string_lossy().to_string(),
                )
            })
            .collect();
        // Windows 的环境变量名忽略大小写，所以每种只需要一个拼法
        for key in ["HTTP_PROXY", "HTTPS_PROXY"] {
            assert!(
                pairs.iter().any(|(name, value)| name == key && value == "http://127.0.0.1:7897"),
                "缺少 {key}：{pairs:?}"
            );
        }
        assert!(
            pairs
                .iter()
                .any(|(name, value)| name == "NO_PROXY" && value.contains("192.168.0.0/16")),
            "缺少 NO_PROXY：{pairs:?}"
        );
    }

    #[test]
    fn skips_apply_when_nothing_configured() {
        let mut cmd = Command::new("git");
        apply_env(&mut cmd, &ProxySettings { http: None, https: None, no_proxy: String::new() });
        assert_eq!(cmd.get_envs().count(), 0);
    }

    /// 逃生阀的判定：`1` / `true` 关掉；`0` / `false` / 空 / 没设 都当没说。
    #[test]
    fn reads_escape_flag() {
        assert!(skip_by_flag(Some("1".into())));
        assert!(skip_by_flag(Some("true".into())));
        assert!(skip_by_flag(Some(" on ".into())));
        assert!(!skip_by_flag(Some("0".into())));
        assert!(!skip_by_flag(Some("false".into())));
        assert!(!skip_by_flag(Some("   ".into())));
        assert!(!skip_by_flag(None));
    }
}
