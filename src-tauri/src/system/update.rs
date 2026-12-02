//! 自动更新：从 GitHub Releases 取新版本，**原地替换 exe**。
//!
//! 通道只有一个：`https://github.com/<owner>/<repo>/releases/latest/download/latest.json`。
//! `latest.json` 与裸 exe 由 `scripts/pack.mjs` 产出、`.github/workflows/release.yml`
//! 在打 tag 时挂到 Release 上。`releases/latest/download/<asset>` 这条路径走的是
//! GitHub 的「最新正式 Release」跳转，**不经过 API**，所以不吃匿名 60 次/小时的配额。
//!
//! 为什么不用 `tauri-plugin-updater`：
//!
//! 它的 Windows 安装环节是「跑 NSIS 安装器」——安装器会按自己的默认目录装，
//! 而本程序的数据（`data/` 下的 `prefs.json`、WebView2 目录）是**跟着 exe 走**的。
//! 装了别的目录，用户下次打开看到的是空仓库列表，等于「数据丢了」。这是本项目
//! 最不能接受的结果。
//!
//! 所以这里自己做：清单 → 下载到**同目录** → 起一个替换器等旧进程退出 → 换位 → 重启。
//! exe 路径一个字节都不变，旁边的 `data/` 自然还在。
//!
//! 安全边界：清单里的 `sha256` 只防「传了一半」和「拿错了文件」，**不构成防篡改**——
//! 清单和载荷在同一个 Release 里，能改 Release 的人能同时改两者。真正的可信边界是
//! 「谁有那个仓库的写权限」，也就是 GitHub 账号本身。

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// 更新通道所在仓库（`owner/repo`）。
///
/// 换仓库时，这里和 `scripts/pack.mjs` 的 `UPDATE_REPO` **两处要一起改**：
/// 那边负责把清单里的载荷地址拼成这个仓库的 Release 下载链接，这边负责去同一条路径取。
pub const UPDATE_REPO: &str = "tt22yui/zgit_gh";

/// 清单地址。
///
/// 允许用环境变量 `ZGIT_UPDATE_BASE` 覆盖「清单所在的目录」，只为两件事：本机联调
/// （起个静态服务临时当更新源，不用真的发一个版本），以及哪天换源能应急切。
/// 正常使用别设它。
pub fn manifest_url() -> String {
    match std::env::var("ZGIT_UPDATE_BASE") {
        Ok(custom) if !custom.trim().is_empty() => {
            format!("{}/latest.json", custom.trim().trim_end_matches('/'))
        }
        _ => format!("https://github.com/{UPDATE_REPO}/releases/latest/download/latest.json"),
    }
}

/// 请求头里的 UA。GitHub 对没有 UA 的请求会直接 403，自己写一个也便于在访问日志里认出来。
const USER_AGENT: &str = concat!("ZGit/", env!("CARGO_PKG_VERSION"));

/// 更新包体积上限。
///
/// 正常包（exe + 资源）20~30MB。这里只是给「清单被写坏 / 指到一个巨大文件」
/// 一个止损点：超过就中止并删掉半成品，避免把用户磁盘写满。
const MAX_PACKAGE_BYTES: u64 = 200 * 1024 * 1024;

/// 落地文件的后缀段。
///
/// 用 `<名>.new.exe` 而不是 `<名>.exe.new`：**扩展名必须还是 `exe`**。
/// 撇开 `CreateProcess` 本身不看扩展名这件事，资源管理器、杀软、各种
/// 「用 shell 打开」的路径都会因为未知扩展名拒绝执行一个正常的 PE 文件。
/// 反正只是临时名，多一个点无所谓。
const STAGED_TAG: &str = "new";
const BACKUP_TAG: &str = "old";

/* ============================== 文件名互推 ============================== */

/// 拆出「主名 + 扩展名」，`zgit.exe` → (`zgit`, `exe`)，无扩展名时后半为 `None`。
fn split_name(path: &Path) -> (String, Option<String>) {
    let stem = path
        .file_stem()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "zgit".to_string());
    let ext = path.extension().map(|n| n.to_string_lossy().to_string());
    (stem, ext)
}

fn join_name(stem: &str, tag: Option<&str>, ext: Option<&str>) -> String {
    let mut name = stem.to_string();
    if let Some(tag) = tag {
        name.push('.');
        name.push_str(tag);
    }
    if let Some(ext) = ext {
        name.push('.');
        name.push_str(ext);
    }
    name
}

/// 某个 exe 对应的下载落地文件名：`zgit.exe` → `zgit.new.exe`。
fn staged_path(exe: &Path) -> PathBuf {
    let (stem, ext) = split_name(exe);
    exe.with_file_name(join_name(&stem, Some(STAGED_TAG), ext.as_deref()))
}

/// 落地文件对应的正式文件名：`zgit.new.exe` → `zgit.exe`。
fn target_name_of(staged: &Path) -> String {
    let (stem, ext) = split_name(staged);
    let stem = stem
        .strip_suffix(&format!(".{STAGED_TAG}"))
        .unwrap_or(&stem)
        .to_string();
    join_name(&stem, None, ext.as_deref())
}

/* ============================== 清单与版本 ============================== */

/// 查清单不能等太久：用户点了「检查更新」就盯着按钮，网络不通时要尽快给个说法。
const PROBE_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug, Deserialize)]
struct Manifest {
    /// 目标版本，`0.1.9` 或 `v0.1.9` 都认
    version: String,
    /// 载荷地址。正常是绝对 `https://github.com/.../releases/download/vX.Y.Z/<file>`；
    /// 相对时按「清单所在目录」拼接（本机联调指向静态服务时用这种写法）。
    url: String,
    /// 小写十六进制，整份文件的 sha256
    sha256: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    pub_date: String,
}

/// 给前端看的更新信息。不含下载地址（那是实现细节，界面用不上）。
///
/// `rename_all = "camelCase"`：与 `models.rs` 的全部结构体、`src/lib/types.ts`
/// 的逐字段命名保持一致（`pub_date` → `pubDate`）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub current: String,
    pub notes: String,
    pub size: u64,
    /// 发布日期，原样透传（清单里通常是 RFC 3339）
    pub pub_date: String,
    /// 载荷地址，原样取自清单。内部下载用，前端不需要。
    #[serde(skip_serializing)]
    pub url: String,
    /// 清单里的 sha256，下载后比对用。同上，不发给前端。
    #[serde(skip_serializing)]
    pub sha256: String,
}

/// 把 `0.1.9` / `v0.1.9` 解析成可比较的三段数字。
///
/// 只支持三段纯数字：本项目发版就是 `0.x.y`，引 `semver` 只为这点用不值。
/// 预发布标签（`-beta`）会被忽略，`0.2.0-beta` 与 `0.2.0` 视为同版本。
pub fn parse_version(text: &str) -> Option<(u32, u32, u32)> {
    let text = text.trim().trim_start_matches(['v', 'V']);
    // 砍掉 `-beta.1` / `+build` 这类后缀
    let core = text.split(['-', '+']).next().unwrap_or("");
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().unwrap_or("0").parse().ok()?;
    let patch = parts.next().unwrap_or("0").parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// 远端是否比本地新。任一侧解析不出来就一律返回 false——宁可不更新，
/// 也不要因为一个畸形版本号把界面刷成「有新版本」。
pub fn is_newer(remote: &str, local: &str) -> bool {
    match (parse_version(remote), parse_version(local)) {
        (Some(remote), Some(local)) => remote > local,
        _ => false,
    }
}

/// 把清单文本解析成「要不要更新」。
///
/// 抽成纯函数是为了可测：`check` 要真的发 HTTP，测试里只该验证判断逻辑。
/// `relative_base` 是清单所在目录，用来补全相对地址的载荷链接。
pub fn parse_manifest(
    text: &str,
    current: &str,
    relative_base: &str,
) -> Result<Option<UpdateInfo>, String> {
    let manifest: Manifest =
        serde_json::from_str(text).map_err(|err| format!("更新清单格式不对：{err}"))?;
    if !is_newer(&manifest.version, current) {
        return Ok(None);
    }
    let url = manifest.url.trim();
    if url.is_empty() || manifest.sha256.trim().is_empty() {
        return Err("更新清单缺少 url / sha256".to_string());
    }
    let url = if url.starts_with("http://") || url.starts_with("https://") {
        url.to_string()
    } else {
        format!("{}/{}", relative_base.trim_end_matches('/'), url.trim_start_matches('/'))
    };
    /*
     * 不许「https 清单 → http 载荷」的降级。
     *
     * 生产清单一定是 https 取回来的，里面的绝对地址若退回明文，载荷就变成可被沿途
     * 替换的（sha256 能发现篡改，但那是「下载完才报错」的下下策）。本机联调走
     * `ZGIT_UPDATE_BASE`，base 本身就是 http，这条规则不拦。
     *
     * 域名白名单刻意不做：清单本来就是从固定仓库的 https 地址取的，能改清单的人
     * 也能直接换 Release 里的 exe（见文件头「安全边界」）。真正的边界是仓库写权限。
     */
    if relative_base.trim_start().starts_with("https://") && url.starts_with("http://") {
        return Err(format!("更新包地址必须使用 https（清单给出的地址：{url}）"));
    }
    Ok(Some(UpdateInfo {
        version: manifest
            .version
            .trim()
            .trim_start_matches(['v', 'V'])
            .to_string(),
        current: current.to_string(),
        notes: manifest.notes,
        size: manifest.size,
        pub_date: manifest.pub_date,
        url,
        sha256: manifest.sha256.trim().to_string(),
    }))
}

/// 清单所在目录（相对地址的基准）。
fn base_of(url: &str) -> String {
    match url.rfind('/') {
        Some(index) => url[..index].to_string(),
        None => url.to_string(),
    }
}

/// 查清单：拉 `latest.json`，判断要不要更新。
///
/// 返回 `Ok(None)` 表示「已经是最新」；取不到清单、格式不对、服务器报错都是 `Err`
/// （这些是真故障，值得告诉用户 —— 自动探测那条路会把 `Err` 静默丢掉）。
pub fn check(current: &str) -> Result<Option<UpdateInfo>, String> {
    let url = manifest_url();
    // 只查清单：8 秒全局超时（含重定向与读完 body），点一下就能有反馈。
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(PROBE_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .into();

    let mut response = agent
        .get(&url)
        .header("User-Agent", USER_AGENT)
        .call()
        .map_err(|err| format!("连不上更新通道（{url}）：{err}"))?;

    let status = response.status().as_u16();
    let text = response
        .body_mut()
        .read_to_string()
        .map_err(|err| format!("读不到更新清单：{err}"))?;

    match status {
        200 => parse_manifest(&text, current, &base_of(&url)),
        404 => Err(format!(
            "更新通道上还没有 latest.json（{url}）——可能还没发过带清单的版本"
        )),
        other => Err(format!("更新通道返回 HTTP {other}（{url}）")),
    }
}

/// 在后台线程里跑 `check`，最多等 [`PROBE_TIMEOUT`]。
///
/// 用线程而不是 async：`ureq` 是阻塞的，把它丢进 `spawn_blocking` 也照样
/// 得占一个线程，超时还得自己管。这里直接自己起线程，语义更直白。
pub fn check_with_timeout(current: String) -> Option<Result<Option<UpdateInfo>, String>> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(check(&current));
    });
    // 给一点余量：`check` 自己的 8 秒是「整个 HTTP 交换」，包括解析与重定向
    rx.recv_timeout(PROBE_TIMEOUT + Duration::from_secs(2)).ok()
}

/* ============================== 下载与校验 ============================== */

/// exe 所在目录是否可写。
///
/// 不可写（装进了 `Program Files`、或目录受管）时连临时文件都落不下来；
/// 这时候直接说清楚，别让用户对着「拒绝访问」猜。判据复用 `paths::probe_writable`
/// （真试写一个探针文件，网络盘 / ACL 都能识别）。
fn exe_dir_writable() -> bool {
    match std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf)) {
        Some(dir) => crate::paths::probe_writable(&dir),
        None => false,
    }
}

/// 下载进度（`update:progress` 事件的载荷）。
///
/// 只带"阶段 + 已拷字节 + 总字节"这种最原始的量：百分比、MB 文案都交给前端算，
/// 免得两边各算一套再对不上。`phase` 是三段式，UI 可以据此换文案：
/// `download`（搬字节）→ `verify`（校验 sha256）→ `launch`（起替换器）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub phase: &'static str,
    pub copied: u64,
    pub total: u64,
}

/// 每搬多少字节发一次进度。256KB 是"够平滑又不刷爆 IPC"的折中：
/// 20MB 的包大约 80 次事件，肉眼是连续走的，主线程也不会被淹。
const PROGRESS_STEP: u64 = 256 * 1024;

/// 下载新 exe 到**当前 exe 同目录**的 `zgit.new.exe`，边下边算 sha256。
///
/// 直接落在程序目录而不是 `%TEMP%`：`rename` 跨卷会退化成「复制 + 删除」，
/// 既慢又不是原子的。程序目录通常就在 D 盘，而 `%TEMP%` 在 C 盘。
pub fn stage_with_progress(
    info: &UpdateInfo,
    on_progress: &mut dyn FnMut(UpdateProgress),
) -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|err| format!("取不到自身路径：{err}"))?;

    if !exe_dir_writable() {
        return Err("程序目录不可写，无法自动更新。请手动下载新版本替换".to_string());
    }

    let target = staged_path(&exe);
    download_to(&info.url, info, &target, on_progress)?;
    Ok(target)
}

/// 真正搬字节的那一步：`url` → `target`，边写边算 sha256。
///
/// 和 [`stage_with_progress`] 拆开是为了可测：后者依赖 `current_exe()`，
/// 测试里没法指到临时目录，也不该真的去访问程序目录。
fn download_to(
    url: &str,
    info: &UpdateInfo,
    target: &Path,
    on_progress: &mut dyn FnMut(UpdateProgress),
) -> Result<(), String> {
    // 清单声明的体积就已经超限：连请求都不用发（也免得写一个半成品）
    if info.size > MAX_PACKAGE_BYTES {
        return Err(format!(
            "更新包过大（清单声明 {} MB，上限 {} MB），已中止",
            info.size / 1024 / 1024,
            MAX_PACKAGE_BYTES / 1024 / 1024
        ));
    }

    // 下载不能设 `timeout_global`：它把「读完 body」也算在内，20MB 的包在慢网下会被误杀。
    // 只约束「连上」和「单次读」，卡住的连接靠 `timeout_per_read` 兜底。
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_recv_response(Some(Duration::from_secs(15)))
        .timeout_per_read(Some(Duration::from_secs(30)))
        .http_status_as_error(false)
        .build()
        .into();

    let mut response = agent
        .get(url)
        .header("User-Agent", USER_AGENT)
        .call()
        .map_err(|err| format!("连不上更新包地址（{url}）：{err}"))?;

    let status = response.status().as_u16();
    if status != 200 {
        return Err(format!("下载更新包失败：HTTP {status}（{url}）"));
    }

    // 清单里写了 size 就以清单为准（它能覆盖「服务器没给 Content-Length」的情况），
    // 没写才退回到服务器声明的长度。两者都没有时进度条只能给「已下载 N MB」。
    let declared = response.body().content_length().unwrap_or(0);
    let total_size = if info.size > 0 { info.size } else { declared };

    let mut output = fs::File::create(target)
        .map_err(|err| format!("写不进程序目录 {}：{err}", target.display()))?;

    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut total = 0u64;
    // 起点先发一次：UI 立刻有 0%，不用干等第一个 256KB
    on_progress(UpdateProgress { phase: "download", copied: 0, total: total_size });
    let mut last_reported = 0u64;
    // `body_mut().as_reader()` 是 `io::Read`；出错时把半成品删掉，别留下一个坏 exe
    let mut input = response.body_mut().as_reader();
    let result = (|| -> std::io::Result<()> {
        loop {
            let read = input.read(&mut buf)?;
            if read == 0 {
                break;
            }
            total += read as u64;
            /*
             * 以**实际读到**的字节为准再判一次：清单可以不写 `size`（或写小），
             * 只信声明值等于把上限交给远端决定。
             */
            if total > MAX_PACKAGE_BYTES {
                return Err(std::io::Error::other(format!(
                    "更新包超过 {} MB 上限，已中止",
                    MAX_PACKAGE_BYTES / 1024 / 1024
                )));
            }
            hasher.update(&buf[..read]);
            output.write_all(&buf[..read])?;
            if total - last_reported >= PROGRESS_STEP {
                last_reported = total;
                on_progress(UpdateProgress {
                    phase: "download",
                    copied: total,
                    total: total_size.max(total),
                });
            }
        }
        output.flush()
    })();
    if let Err(err) = result {
        let _ = fs::remove_file(target);
        return Err(format!("下载中断：{err}"));
    }
    drop(output);

    if info.size > 0 && total != info.size {
        let _ = fs::remove_file(target);
        return Err(format!(
            "更新包大小对不上（清单 {} 字节，实际 {total} 字节），可能正在上传",
            info.size
        ));
    }
    // 字节搬完 → 切到「校验中」，最后用满格收尾（前端据此把条子画满再走重启）
    on_progress(UpdateProgress { phase: "verify", copied: total, total: total_size.max(total) });
    let actual: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if !actual.eq_ignore_ascii_case(info.sha256.trim()) {
        let _ = fs::remove_file(target);
        return Err("更新包校验失败（sha256 不符），已丢弃".to_string());
    }
    Ok(())
}

/* ============================== 换位与重启 ============================== */

/// 弹一个阻塞式提示框。替换器进程里没有 Tauri App，只能用系统 API。
#[cfg(windows)]
fn alert(title: &str, body: &str) {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONWARNING, MB_OK};

    let wide = |text: &str| -> Vec<u16> { OsStr::new(text).encode_wide().chain(Some(0)).collect() };
    let (text, caption) = (wide(body), wide(title));
    // SAFETY: 两个宽字符串都以 NUL 结尾，窗口句柄为 0 表示无父窗口。
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            caption.as_ptr(),
            MB_OK | MB_ICONWARNING,
        );
    }
}

#[cfg(not(windows))]
fn alert(title: &str, body: &str) {
    eprintln!("{title}: {body}");
}

/// 起替换器：新 exe 以 `--apply-update <当前 pid>` 自我启动，本进程随后退出。
///
/// 不自替换是因为 Windows 不允许覆盖一个正在运行的 exe；但**允许重命名**
/// 一个正在运行的 exe，所以替换器可以先等旧进程死透，再改名换位。
pub fn launch_replacer(staged: &Path) -> Result<(), String> {
    let pid = std::process::id();
    let mut command = std::process::Command::new(staged);
    command.arg("--apply-update").arg(pid.to_string());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW：debug 构建带控制台，不加会闪一个黑框
        command.creation_flags(0x0800_0000);
    }
    command
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("启动替换器失败：{err}"))
}

/// 等旧进程退出。
#[cfg(windows)]
fn wait_for_exit(pid: u32) {
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};
    /// `SYNCHRONIZE`，winnt.h 里的常量值
    const SYNCHRONIZE: u32 = 0x0010_0000;
    /// `INFINITE`
    const INFINITE: u32 = 0xFFFF_FFFF;

    if pid == 0 {
        return;
    }
    // SAFETY: 只是拿一个同步句柄，不会碰对方的内存。拿不到（进程已退出/无权限）就
    // 直接往下走——反正换位时会重试。
    let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
    if !handle.is_null() {
        // SAFETY: 句柄有效，无限等待直到对方退出。返回码不影响后续流程。
        unsafe {
            WaitForSingleObject(handle, INFINITE);
        }
        // 故意不关句柄：进程马上就要 exit，交给系统回收，少一条错误路径。
    }
    // 句柄关闭后系统还可能留着文件句柄一小会儿，给个缓冲
    std::thread::sleep(Duration::from_millis(150));
}

#[cfg(not(windows))]
fn wait_for_exit(_pid: u32) {}

/// 把 `zgit.new.exe` 换成 `zgit.exe`。返回换位后的正式路径。
///
/// 顺序是「先备份、再换位」，任何一步失败都尽量把现场还原成能用的状态：
/// 最坏情况下用户手上还有一个 `zgit.old.exe`，手动改个名就能回去。
pub fn swap(staged: &Path) -> Result<PathBuf, String> {
    let dir = staged.parent().ok_or_else(|| "取不到程序目录".to_string())?;
    // 正式名由落地名反推（去掉 `.new` 段），这样用户把程序改过名也不会被改回默认名。
    let target_name = target_name_of(staged);
    let (stem, ext) = split_name(Path::new(&target_name));
    let backup = dir.join(join_name(&stem, Some(BACKUP_TAG), ext.as_deref()));
    let target = dir.join(&target_name);

    // 上一轮留下的备份先清掉。删不掉不算错——可能正被别的进程占着。
    let _ = fs::remove_file(&backup);

    let had_target = target.exists();
    if had_target {
        fs::rename(&target, &backup).map_err(|err| format!("备份旧版本失败：{err}"))?;
    }

    // 旧进程刚退出时，文件句柄可能还没完全释放，rename 会短暂报「拒绝访问」。
    // 重试几次比直接失败体面得多。
    let mut last = None;
    for attempt in 0..8 {
        match fs::rename(staged, &target) {
            Ok(()) => {
                let _ = fs::remove_file(&backup);
                return Ok(target);
            }
            Err(err) => {
                last = Some(err);
                std::thread::sleep(Duration::from_millis(120 + attempt * 60));
            }
        }
    }

    // 换位失败：把备份改回去，至少保证用户还能打开程序。
    if had_target {
        let _ = fs::rename(&backup, &target);
    }
    Err(format!(
        "替换失败：{}",
        last.map(|e| e.to_string()).unwrap_or_default()
    ))
}

/// 启动换位后的正式 exe。
pub fn relaunch(target: &Path) -> Result<(), String> {
    let mut command = std::process::Command::new(target);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("启动新版本失败：{err}"))
}

/// 「重启程序」：先起一个替身进程，由它等本进程退出后再把 exe 拉起来。
///
/// 不能直接 `spawn` 自己：单实例互斥体（如果以后加了）或 WebView2 用户数据目录
/// 这时还在本进程手里，新进程会撞车 → 用户看到的会是「点了重启，程序没了」。
///
/// 和更新走的是同一套「等旧进程退出再拉起」的思路，只是不换文件。
pub fn restart() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|err| format!("取不到自身路径：{err}"))?;
    let mut command = std::process::Command::new(&exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
        .arg("--relaunch")
        .arg(std::process::id().to_string())
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("拉起重启进程失败：{err}"))
}

/// `--relaunch <pid>`：等旧进程退出，再把同一个 exe 启动起来。
pub fn run_relauncher(wait_pid: u32) {
    wait_for_exit(wait_pid);

    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    if let Err(err) = relaunch(&exe) {
        alert(
            "ZGit · 重启失败",
            &format!("{err}\n\n请手动打开：\n{}", exe.display()),
        );
    }
    std::process::exit(0);
}

/// `--apply-update <pid>` 的完整流程。只在替换器进程里跑，不初始化任何状态。
///
/// 这个进程**必须跳过后续的所有初始化**（`paths::init_webview_env` 之前就 return），
/// 它要做的是等旧进程退出，此时数据目录还被对方锁着。
pub fn run_replacer(wait_pid: u32) {
    wait_for_exit(wait_pid);

    let staged = match std::env::current_exe() {
        Ok(path) => path,
        Err(err) => {
            alert("ZGit · 更新失败", &format!("取不到自身路径：{err}"));
            std::process::exit(1);
        }
    };

    match swap(&staged) {
        Ok(target) => {
            if let Err(err) = relaunch(&target) {
                alert(
                    "ZGit · 更新完成但启动失败",
                    &format!("{err}\n\n请手动打开：\n{}", target.display()),
                );
            }
        }
        Err(err) => {
            let target_name = target_name_of(&staged);
            let (stem, ext) = split_name(Path::new(&target_name));
            let backup_name = join_name(&stem, Some(BACKUP_TAG), ext.as_deref());
            alert(
                "ZGit · 更新失败",
                &format!(
                    "{err}\n\n原版本没有被破坏，重新打开原来的 exe 即可。\n\
                     也可以把程序目录里的 {backup_name} 改名为 {target_name} 手动恢复。"
                ),
            );
        }
    }
    std::process::exit(0);
}

/// 启动时清理上一轮可能残留的下载文件。
///
/// **只删 `*.new.exe`，不删 `*.old.exe`**：后者是用户的回滚保险。
/// 万一是新版本自己有问题（比如 WebView2 起不来），把 `.old.exe` 改个名就能回去；
/// 启动时顺手删掉等于把这条退路堵死。它要到下一次更新时才被覆盖。
pub fn cleanup_leftovers() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let _ = fs::remove_file(staged_path(&exe));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    #[test]
    fn parse_version_accepts_common_forms() {
        assert_eq!(parse_version("0.1.9"), Some((0, 1, 9)));
        assert_eq!(parse_version("v0.1.9"), Some((0, 1, 9)));
        assert_eq!(parse_version(" V1.2.3 "), Some((1, 2, 3)));
        assert_eq!(parse_version("1.2"), Some((1, 2, 0)));
        assert_eq!(parse_version("1"), Some((1, 0, 0)));
        assert_eq!(parse_version("1.2.3.4"), None);
        assert_eq!(parse_version("abc"), None);
    }

    #[test]
    fn prerelease_tags_are_ignored() {
        assert_eq!(parse_version("0.2.0-beta.1"), Some((0, 2, 0)));
        assert!(!is_newer("0.2.0-beta", "0.2.0"));
    }

    #[test]
    fn is_newer_compares_numerically() {
        assert!(is_newer("0.1.9", "0.1.8"));
        assert!(!is_newer("0.1.8", "0.1.9"));
        assert!(!is_newer("0.1.8", "0.1.8"));
        // 位数不同也要按数值比，不能按字符串比（"0.1.10" 比 "0.1.9" 新）
        assert!(is_newer("0.1.10", "0.1.9"));
        assert!(!is_newer("garbage", "0.1.8"));
    }

    const MANIFEST_URL: &str = "https://github.com/o/r/releases/download/v0.1.9/zgit-v0.1.9-win64.exe";

    fn manifest_text(url: &str, size: u64) -> String {
        format!(
            r#"{{"version":"0.1.9","url":"{url}","sha256":"ABC","size":{size},"notes":"修了个 bug"}}"#
        )
    }

    #[test]
    fn manifest_decides_update() {
        let text = manifest_text(MANIFEST_URL, 10);
        let base = "https://github.com/o/r/releases/latest/download";

        let found = parse_manifest(&text, "0.1.8", base).unwrap().expect("should report an update");
        assert_eq!(found.version, "0.1.9");
        assert_eq!(found.notes, "修了个 bug");
        assert_eq!(found.url, MANIFEST_URL, "absolute url must be used as-is");
        assert!(parse_manifest(&text, "0.1.9", base).unwrap().is_none(), "same version must not update");
        assert!(parse_manifest(&text, "1.0.0", base).unwrap().is_none(), "local newer must not downgrade");
    }

    #[test]
    fn relative_url_is_resolved_against_manifest_dir() {
        // 本机联调时清单里写裸文件名，靠 base 补全
        let text = manifest_text("zgit-v0.1.9-win64.exe", 10);
        let found = parse_manifest(&text, "0.1.8", "http://127.0.0.1:8080/updates/")
            .unwrap()
            .unwrap();
        assert_eq!(found.url, "http://127.0.0.1:8080/updates/zgit-v0.1.9-win64.exe");
    }

    /// 生产清单走 https，就不许把载荷指回明文 http（协议降级）。
    #[test]
    fn https_manifest_rejects_http_payload() {
        let text = manifest_text("http://mirror.example/zgit.exe", 10);
        let err = parse_manifest(&text, "0.1.8", "https://github.com/o/r/releases/latest/download")
            .unwrap_err();
        assert!(err.contains("https"), "应明确说清要 https：{err}");
    }

    /// 本机联调（`ZGIT_UPDATE_BASE` 给的是 http）不受上面那条影响。
    #[test]
    fn local_http_base_still_allows_http_payload() {
        let text = manifest_text("http://127.0.0.1:8080/zgit.exe", 10);
        let found = parse_manifest(&text, "0.1.8", "http://127.0.0.1:8080/updates")
            .unwrap()
            .expect("联调地址应放行");
        assert_eq!(found.url, "http://127.0.0.1:8080/zgit.exe");
    }

    /// 清单声明超限：连请求都不发就能拒掉（这里给一个必然连不上的地址，
    /// 若实现真的去连了，用例会因为网络错误而失败在别的分支上）。
    #[test]
    fn oversized_package_is_rejected_before_download() {
        let dir = scratch("oversize");
        let mut info = info_for("http://127.0.0.1:1/zgit.exe", b"x", "00");
        info.size = MAX_PACKAGE_BYTES + 1;
        let mut report = |_progress: UpdateProgress| {};
        let err = download_to(&info.url, &info, &dir.join("a.exe"), &mut report).unwrap_err();
        assert!(err.contains("过大"), "应提示体积超限：{err}");
        assert!(!dir.join("a.exe").exists(), "不该留下半成品");
    }

    #[test]
    fn manifest_without_url_or_sha_is_rejected() {
        let base = "https://example.invalid/dl";
        let no_url = r#"{"version":"0.1.9","url":"","sha256":"ABC"}"#;
        assert!(parse_manifest(no_url, "0.1.8", base).unwrap_err().contains("缺少"));
        let no_sha = r#"{"version":"0.1.9","url":"a.exe","sha256":""}"#;
        assert!(parse_manifest(no_sha, "0.1.8", base).unwrap_err().contains("缺少"));
        let broken = r#"{"version":0.1.9}"#;
        assert!(parse_manifest(broken, "0.1.8", base).unwrap_err().contains("格式不对"));
    }

    /// 起一个只回一次的极简 HTTP 服务器，返回 `(url, join handle)`。
    ///
    /// 为什么要真起服务器：下载这一步的核心是「流式读 + 边读边算 sha」，用 `Vec<u8>`
    /// 直接喂进去就测不到 `as_reader` 那层。用 `TcpListener` 而不是引测试框架，
    /// 是为了不给 dev-dependencies 再加一个 HTTP server。
    fn serve_once(status: u16, body: Vec<u8>) -> (String, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let Ok((stream, _)) = listener.accept() else {
                return;
            };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            // 读到空行 = 请求头结束，此时才回响应（不回的话 curl/ureq 会一直等）
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap_or(0) > 0 {
                if line == "\r\n" {
                    break;
                }
                line.clear();
            }
            let mut out = stream;
            let head = format!(
                "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = out.write_all(head.as_bytes());
            let _ = out.write_all(&body);
            let _ = out.flush();
        });
        (format!("http://{addr}"), handle)
    }

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("zgit-update-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
    }

    fn info_for(url: &str, payload: &[u8], sha: &str) -> UpdateInfo {
        UpdateInfo {
            version: "0.1.9".to_string(),
            current: "0.1.8".to_string(),
            notes: String::new(),
            size: payload.len() as u64,
            pub_date: String::new(),
            url: url.to_string(),
            sha256: sha.to_string(),
        }
    }

    #[test]
    fn download_rejects_bad_checksum_and_keeps_nothing() {
        let dir = scratch("download");
        let payload = b"fake-exe-bytes".to_vec();
        let target = dir.join("zgit.new.exe");

        let (url, handle) = serve_once(200, payload.clone());
        let good = info_for(&url, &payload, &sha256_hex(&payload));
        download_to(&url, &good, &target, &mut |_| {}).unwrap();
        handle.join().unwrap();
        assert_eq!(fs::read(&target).unwrap(), payload, "content must match byte for byte");

        // sha 不符：必须拒绝，而且不能留下半成品
        let (url, handle) = serve_once(200, payload.clone());
        let bad = UpdateInfo { sha256: "0".repeat(64), ..good.clone() };
        let err = download_to(&url, &bad, &target, &mut |_| {}).unwrap_err();
        handle.join().unwrap();
        assert!(err.contains("校验失败"), "actual: {err}");
        assert!(!target.exists(), "rejected payload must not stay in program dir");

        // 大小不符：同样拒绝
        let (url, handle) = serve_once(200, payload.clone());
        let wrong_size = UpdateInfo { size: 999, ..info_for(&url, &payload, &sha256_hex(&payload)) };
        assert!(download_to(&url, &wrong_size, &target, &mut |_| {}).is_err());
        handle.join().unwrap();
        assert!(!target.exists());

        // 404：报 HTTP 码，不落地
        let (url, handle) = serve_once(404, b"missing".to_vec());
        let not_found = info_for(&url, &payload, &sha256_hex(&payload));
        let err = download_to(&url, &not_found, &target, &mut |_| {}).unwrap_err();
        handle.join().unwrap();
        assert!(err.contains("404"), "actual: {err}");
        assert!(!target.exists());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn download_reports_monotonic_progress_and_ends_with_verify() {
        let dir = scratch("progress");
        // 1.2MB 的假包：跨过好几个 PROGRESS_STEP，能验证"中间是否在报"
        let payload: Vec<u8> = (0..1_200_000u32).map(|i| (i % 251) as u8).collect();
        let target = dir.join("zgit.new.exe");
        let sha = sha256_hex(&payload);

        let (url, handle) = serve_once(200, payload.clone());
        let info = info_for(&url, &payload, &sha);

        let mut seen: Vec<(&'static str, u64, u64)> = Vec::new();
        download_to(&url, &info, &target, &mut |p| {
            seen.push((p.phase, p.copied, p.total));
        })
        .unwrap();
        handle.join().unwrap();

        // 起点 0%：界面不用干等第一个 256KB
        assert_eq!(seen.first().map(|p| p.1), Some(0), "第一条必须是 0 字节");
        // 单调不减，否则进度条会往回跳
        assert!(
            seen.windows(2).all(|w| w[0].1 <= w[1].1),
            "copied 必须单调不减: {seen:?}"
        );
        // 至少 3 条下载进度（起点 + 中间）
        assert!(
            seen.iter().filter(|p| p.0 == "download").count() >= 3,
            "下载阶段事件太少: {seen:?}"
        );
        // 收尾是 verify + 满格，前端据此画满条子再走"准备重启"
        let last = seen.last().unwrap();
        assert_eq!(last.0, "verify");
        assert_eq!(last.1, payload.len() as u64);
        assert_eq!(last.2, payload.len() as u64);

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn swap_keeps_original_name_and_drops_backup() {
        let dir = scratch("swap");
        let exe = dir.join("ZGit.exe");
        fs::write(&exe, b"old-version").unwrap();
        let staged = staged_path(&exe);
        assert_eq!(staged.file_name().unwrap(), "ZGit.new.exe", "staged name must keep .exe");
        fs::write(&staged, b"new-version").unwrap();

        let target = swap(&staged).unwrap();
        assert_eq!(target, exe, "final name must keep the user's name");
        assert_eq!(fs::read(&exe).unwrap(), b"new-version");
        assert!(!dir.join("ZGit.old.exe").exists(), "backup must be removed on success");
        assert!(!staged.exists(), "staged file has been moved into place");

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn staged_and_target_names_round_trip() {
        for (exe, staged) in [("zgit.exe", "zgit.new.exe"), ("ZGit.exe", "ZGit.new.exe")] {
            let path = staged_path(Path::new(exe));
            assert_eq!(path.file_name().unwrap(), staged, "staged from {exe}");
            assert_eq!(target_name_of(Path::new(staged)), exe, "target from {staged}");
        }
    }

    #[test]
    fn swap_works_without_existing_exe() {
        let dir = scratch("swap-fresh");
        let exe = dir.join("zgit.exe");
        let staged = staged_path(&exe);
        fs::write(&staged, b"new-version").unwrap();

        let target = swap(&staged).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new-version");

        fs::remove_dir_all(&dir).unwrap();
    }
}
