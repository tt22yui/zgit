//! 应用启动：`tauri::Builder` 装配、`setup` 初始化、窗口事件与**命令注册表**。
//!
//! 这个文件原来是 `lib.rs` 的下半截（`pub fn run()`），搬出来是因为它和命令实现是两件事：
//! 命令按业务域在 [`crate::commands`] 里各管一摊，这里只管「怎么把应用装起来」。
//!
//! `generate_handler![]` 的**顺序与分段注释一个字都不能改**：前端的状态机与事件归属
//! 隐式依赖这份顺序（尤其是 `fetch` 之后紧跟 `pull` 那一段，以及 `get_op_state` 收尾）。
//!
//! 注册项写成全路径（`commands::env::probe_git`）而不是裸函数名：命令散在 12 个模块里，
//! 裸名要靠 105 条 `use` 才能凑齐，反而更难看出「这条命令在哪个域」。
//! 命令的线上名字由 `#[tauri::command]` 生成的 `__tauri_command_name_*` 宏给出，
//! **与模块路径无关** —— 所以前端 `src/lib/ipc.ts` 不需要任何改动。

use tauri::Manager;

use crate::commands;
use crate::state::AppState;
use crate::{diff_window, paths, prefs, single_instance, update, window_fit};

/*
 * macOS 自建菜单：把 Edit → Select All 从「原生 selector」换成转发给前端的普通菜单项。
 *
 * 为什么不能直接用 Tauri 的 `Menu::default`：默认菜单的 Select All 是
 * `PredefinedMenuItem::select_all`，muda 把它硬绑在 `CmdOrCtrl+A` → 原生 `selectAll:`；
 * 而 macOS 的 NSMenu 在键等效阶段就消化掉了 ⌘A（早于事件进 webview），
 * 前端 `useShortcuts` 的 window keydown 永远收不到 → 变更列表的「⌘A 全选文件」失效，
 * 实际触发的是原生文本全选。
 *
 * 这里保留默认菜单的其余全部结构（App / File / Edit 的撤销·复制·粘贴 / View / Window / Help，
 * 它们的 ⌘Z/⌘C/⌘V/⌘W/⌘Q 都依赖原生 selector 才能在 webview 里生效），
 * 只把 Select All 换成自定义 `MenuItem`：⌘A 仍由菜单截获，但改为发 `menu:select-all`
 * 事件给当前聚焦窗口，由前端决定是「全选变更文件」还是「补一次原生全选文字」。
 *
 * 只在 macOS 挂菜单：Windows/Linux 上 `.menu()` 会渲染成窗口内原生菜单条，
 * 会把自定义标题栏顶掉。
 */
#[cfg(target_os = "macos")]
mod macos_menu {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
    use tauri::{AppHandle, Emitter, Manager, Wry};

    /// 自定义 Select All 菜单项的 id（`on_menu_event` 里据此分拣）。
    pub(super) const SELECT_ALL_ID: &str = "zgit-select-all";
    /// 转发给前端的事件名（前端 `ipc.onMenuSelectAll` 监听）。
    pub(super) const SELECT_ALL_EVENT: &str = "menu:select-all";

    /// 构造 macOS 菜单：镜像 `Menu::default`，仅替换 Edit → Select All。
    pub(super) fn build(app: &AppHandle<Wry>) -> tauri::Result<Menu<Wry>> {
        let pkg = app.package_info();
        let about = AboutMetadata {
            name: Some(pkg.name.clone()),
            version: Some(pkg.version.to_string()),
            copyright: app.config().bundle.copyright.clone(),
            authors: app.config().bundle.publisher.clone().map(|p| vec![p]),
            ..Default::default()
        };

        let app_menu = Submenu::with_items(
            app,
            pkg.name.clone(),
            true,
            &[
                &PredefinedMenuItem::about(app, None, Some(about))?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::services(app, None)?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::hide(app, None)?,
                &PredefinedMenuItem::hide_others(app, None)?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::quit(app, None)?,
            ],
        )?;

        let file_menu = Submenu::with_items(
            app,
            "File",
            true,
            &[&PredefinedMenuItem::close_window(app, None)?],
        )?;

        // 关键的一行：普通 MenuItem + CmdOrCtrl+A，不绑原生 `selectAll:`。
        let select_all = MenuItem::with_id(
            app,
            SELECT_ALL_ID,
            "Select All",
            true,
            Some("CmdOrCtrl+A"),
        )?;
        let edit_menu = Submenu::with_items(
            app,
            "Edit",
            true,
            &[
                &PredefinedMenuItem::undo(app, None)?,
                &PredefinedMenuItem::redo(app, None)?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::cut(app, None)?,
                &PredefinedMenuItem::copy(app, None)?,
                &PredefinedMenuItem::paste(app, None)?,
                &PredefinedMenuItem::separator(app)?,
                &select_all,
            ],
        )?;

        let view_menu = Submenu::with_items(
            app,
            "View",
            true,
            &[&PredefinedMenuItem::fullscreen(app, None)?],
        )?;

        let window_menu = Submenu::with_items(
            app,
            "Window",
            true,
            &[
                &PredefinedMenuItem::minimize(app, None)?,
                &PredefinedMenuItem::maximize(app, None)?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::close_window(app, None)?,
            ],
        )?;

        let help_menu = Submenu::with_items(app, "Help", true, &[])?;

        Menu::with_items(
            app,
            &[
                &app_menu,
                &file_menu,
                &edit_menu,
                &view_menu,
                &window_menu,
                &help_menu,
            ],
        )
    }

    /// 菜单事件分拣：自定义 Select All 被触发 → 通知**当前聚焦窗口**的前端。
    ///
    /// 为什么只发给聚焦窗口：主窗口上的 `useShortcuts` 监听是全局的，
    /// 若广播出去，用户在对比窗口按 ⌘A 会把后台主窗口的变更列表也全选一遍。
    /// 找不到聚焦窗口（切换瞬间）时兜底发主窗口，宁可多一次也不丢按键。
    pub(super) fn on_menu_event(app: &AppHandle<Wry>, event: &tauri::menu::MenuEvent) {
        if event.id() != SELECT_ALL_ID {
            return;
        }
        let windows = app.webview_windows();
        let target = windows
            .values()
            .find(|window| window.is_focused().unwrap_or(false))
            .or_else(|| windows.get("main"));
        if let Some(window) = target {
            let _ = window.emit(SELECT_ALL_EVENT, ());
        }
    }
}

/// 构造 Tauri 应用并运行。
pub fn run() {
    // 替换器模式：**必须排在任何初始化之前**（尤其是 `paths::init_webview_env`）。
    //
    // 它要做的第一件事是「等旧进程退出」，而旧进程此刻正握着 WebView2 用户数据目录
    // 和 `data/prefs.json`；这里一上来就去建目录 / 开窗口，会和对方抢同一批文件。
    let args: Vec<String> = std::env::args().collect();
    if let Some(index) = args.iter().position(|arg| arg == "--apply-update") {
        let pid = args
            .get(index + 1)
            .and_then(|text| text.parse::<u32>().ok())
            .unwrap_or(0);
        // macOS：`--apply-update <pid> <目标 .app 路径>`；Windows 没有第三个参数
        let target_bundle = args.get(index + 2).map(std::path::PathBuf::from);
        update::run_replacer(pid, target_bundle);
        return;
    }

    // 重启替身：同样排在最前面。它只做「等旧进程退出 → 拉起原 exe」，不换文件。
    if let Some(index) = args.iter().position(|arg| arg == "--relaunch") {
        let pid = args
            .get(index + 1)
            .and_then(|text| text.parse::<u32>().ok())
            .unwrap_or(0);
        update::run_relauncher(pid);
        return;
    }

    /*
     * v0.3.17（计划散条「只支持一个窗口启动」）：单实例检测。
     *
     * 位置很关键 —— 必须排在 `paths::init_webview_env()` 与 `tauri::Builder` **之前**：
     * 两个进程一旦都去碰 WebView2 用户数据目录（`localStorage` 就落在那里）或
     * `data/prefs.json`，问题就已经发生了（前者起不来 / 缓存写坏，后者整份覆盖）。
     * 也必须在上面两个 `--apply-update` / `--relaunch` 分支**之后**：那两个是替身进程，
     * 它们存在的意义就是「等旧进程退出」，本身不该被单实例规则挡住。
     *
     * 退出码取 **0**：用户点图标想要的结果（看到应用）已经由已开窗口满足，这不是失败；
     * 非 0 会让 Windows 错误报告 / 一些启动器把一次正常双击当成崩溃来上报。
     */
    match single_instance::acquire() {
        Ok(Some(guard)) => single_instance::hold(guard),
        Ok(None) => {
            // 只把已有窗口拉到前台，**不弹任何提示**：用户双击图标期待的就是「看到应用」，
            // 一个还要点「确定」才能关掉的消息框纯属多余的一步（2026-11-24 去掉）。
            // 机制：写聚焦信号 → 已跑实例的轮询线程（400ms）消费后 unminimize + show + set_focus。
            let _ = single_instance::request_focus();
            std::process::exit(0);
        }
        Err(e) => {
            // 锁文件建不出来（只读目录 / 权限 / 文件系统不支持锁）不该挡启动：
            // 降级成「不检测」，与改动前逐字一致。此时 logger 还没建，只能打 stderr。
            eprintln!("[zgit] 单实例检测不可用（降级为允许并存）：{e}");
        }
    }

    // ⚠️ 这一行必须排在 `tauri::Builder` **之前**（严格说要在任何窗口被创建之前）：
    // WebView2 只在**首次创建用户数据目录**时读 `WEBVIEW2_USER_DATA_FOLDER`，
    // 而 `Builder::run()` 会立刻创建主窗口 → 创建 WebView2 → 定下目录。
    // 放到 `setup()` 里就已经晚了（目录已经定成默认的 `%LOCALAPPDATA%\com.zgit.app`）。
    // 作用：让前端 `localStorage`（`zgit.prefs.v1` 等）也落进便携数据目录。
    paths::init_webview_env();

    // 日志级别来自 prefs.json（正式版默认 `off`，开发版默认 `debug`）。
    // 必须在建 logger 之前设好：启动那几行信息本身就是按这个级别决定要不要写的。
    let level = prefs::level_filter(&prefs::load().log_level);
    ::log::set_max_level(level);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // 日志：Rust 与前端共用 `log` facade，落到 `<数据目录>/logs/zgit.log`。
        //
        // 三个非默认值都是有原因的：
        // - `Folder` 而不是 `LogDir`：便携模式下日志必须跟着 `data/` 走（见 `paths::log_dir`）；
        // - `UseLocal`：默认是 UTC，排查时和本地时间对不上，日志等于白记；
        // - `max_file_size` + `KeepAll`：默认到上限会**丢弃**旧文件，出问题的那次往往
        //   正好被丢掉；这里改成轮转保留（清理靠启动时的 `trim_logs`）。
        .plugin(
            tauri_plugin_log::Builder::new()
                // 不清空默认目标的话，插件还会往 `%LOCALAPPDATA%/<bundle-id>/logs` 写一份，
                // 便携模式下等于日志散在两处（搬家后只剩一半）。这里只要 stdout + data/logs。
                .clear_targets()
                .target(tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout))
                .target(tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Folder {
                    path: paths::log_dir(),
                    file_name: Some("zgit".to_string()),
                }))
                .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                .max_file_size(5 * 1024 * 1024)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepAll)
                // 插件内部不过滤（给到 Debug），真正生效的阈值由 `log::set_max_level` 决定。
                // 原因：日志级别可以在设置里随时切换，而这里的 filter 是建站时定死的 ——
                // 若在这里写 Info，用户把级别调到 debug 也不会多出一条。
                .level(::log::LevelFilter::Debug)
                // 自己的代码开到 Debug：排障时不用改一行代码重新构建。
                // ⚠️ 这里的名字必须是 **crate 名 `zgit_lib`**（见 Cargo.toml `[lib] name`），
                // 不是二进制名 `zgit`：日志的 target 就是 crate/module 路径，
                // 写成 "zgit" 一条都匹配不上，Debug 会静默失效（日志里看到的目标是
                // `[zgit_lib]`，以此为准）。
                .level_for("zgit_lib", ::log::LevelFilter::Debug)
                .build(),
        );

    // macOS：挂自建菜单（见文件上方 `macos_menu` 的说明）。
    // 不挂默认菜单 —— 默认菜单的 Edit → Select All 会抢走 ⌘A，前端收不到 keydown。
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(|app| macos_menu::build(app))
        .on_menu_event(|app, event| macos_menu::on_menu_event(app, &event));

    builder
        .manage(AppState::new())
        .invoke_handler(tauri::generate_handler![
            // 1~5 环境与偏好
            commands::env::probe_git,
            commands::env::get_prefs,
            commands::env::set_prefs,
            commands::env::list_recent_repos,
            commands::env::forget_recent_repo,
            // 6~7 仓库概览
            commands::repo::open_repo,
            commands::repo::refresh_repo,
            // 8~13 只读数据
            commands::read::get_refs,
            commands::read::get_log,
            commands::read::get_status,
            // 9b 当前分支总提交数（v1.2.12 状态栏「共 M 个提交」）
            commands::read::get_commit_total,
            commands::read::get_commit_detail,
            commands::read::get_stash_list,
            commands::read::get_stash_detail,
            // 13b 文件内容预览（v0.3.1：只读，不取写锁）
            commands::read::read_file_preview,
            // 14~15 diff
            commands::diff_window::open_diff_window,
            commands::diff_window::get_diff_tabs,
            commands::diff_window::close_diff_tab,
            // 15c 比对窗口「忽略空白」（git diff -w 重算）
            commands::diff_window::set_diff_ws,
            // 15d 比对窗口「全文件」（git diff -U999999 重算，v0.3.10 起默认开启）
            commands::diff_window::set_diff_full,
            // 16~20 暂存与提交
            commands::stage::stage_file,
            commands::stage::unstage_file,
            commands::stage::stage_files,
            commands::stage::unstage_files,
            commands::stage::stage_all,
            commands::stage::unstage_all,
            commands::stage::commit,
            // 21~25 同步
            commands::sync::fetch,
            commands::sync::pull,
            // 25a 工具栏「变基更新」：git pull --rebase
            commands::sync::pull_rebase,
            // 25a' 工具栏「合并更新」：git pull --no-rebase
            commands::sync::pull_merge,
            commands::sync::push,
            commands::sync::update_branch,
            commands::sync::update_all_branches,
            // 25b~25c 强制更新（先 fetch 算计划，再 fetch + reset --hard @{u}）
            commands::sync::prepare_force_update,
            commands::sync::force_update,
            // 25d~25g v0.3.18 推送上下文 / 关联远端 / 强制推送
            //   （push_context 只读不打网络，所以它一个写锁都不拿）
            commands::sync::push_context,
            commands::sync::set_upstream,
            commands::sync::prepare_force_push,
            commands::sync::force_push,
            // 26~27 分支
            commands::branch::checkout_branch,
            commands::branch::create_branch,
            // 28~29 贮藏
            commands::stash::stash_push,
            commands::stash::stash_pop,
            // 贮藏右键菜单（恢复 / 删除 / 清空 / 重命名）
            commands::stash::stash_apply,
            commands::stash::stash_drop,
            commands::stash::stash_clear,
            commands::stash::stash_rename,
            // 30 本机打开
            commands::system::open_in_shell,
            // 31 新建仓库（R-2：git init）
            commands::repo::init_repo,
            // 32~35 v0.3 新增能力（放弃更改 / 按路径贮藏 / 忽略并停止跟踪 / 克隆）
            commands::stage::restore_files,
            commands::stash::stash_push_paths,
            commands::stage::ignore_paths,
            commands::repo::clone_repo,
            // 36 便携模式：数据目录自检（设置 → 关于）
            commands::system::get_data_dir,
            // 37 远端 tag 集合（侧栏标签行的「本地」徽标）
            commands::read::get_remote_tags,
            // 38~41 自动更新（app_version / 查 / 下 / 交棒退出）
            commands::system::app_version,
            commands::system::check_update,
            commands::system::install_update,
            commands::system::quit_app,
            // 42~43 SSH 私钥（设置 → Git：指定私钥 / 试连远端）
            commands::env::set_ssh_key,
            commands::env::set_git_path,
            commands::env::test_ssh_key,
            // 42b v1.3 设置 → 工具：批量探测本机装了哪些预设程序（只读，不取锁）
            commands::system::probe_tools,
            // 74~75 v0.3.4 凭据登录（AUTH_REQUIRED 弹窗里的内联表单：
            //        探测助手 → 存令牌 → 重跑刚才失败的那次推送）
            commands::env::probe_credential_helper,
            commands::env::save_credential,
            // 87~91 v0.3.18 账号管理 V1（设置 → 账号：署名 / 凭据列表 / 测试 / 断开）
            commands::env::read_git_identity,
            commands::env::write_git_identity,
            commands::env::list_credentials,
            commands::env::forget_credential,
            commands::env::check_credential,
            // 94~95 账号页「从系统凭据导入」（读数只为补元数据，令牌不出后端）
            commands::env::scan_system_credentials,
            commands::env::import_system_credentials,
            // 92~93 v1.2.x GitHub Device Flow（登录弹窗「使用网页授权」）
            commands::env::github_device_start,
            commands::env::github_device_poll,
            // 44~50 侧栏右键：标签检出 / 推送 / 删除，分支改名 / 删除 / 检出远端
            commands::branch::checkout_tag,
            commands::branch::push_tag,
            commands::branch::override_tag,
            // 工具栏「推送标签…」：一次推全部本地标签
            commands::sync::push_all,
            commands::branch::delete_tag,
            commands::branch::delete_remote_tag,
            commands::branch::rename_branch,
            commands::branch::delete_branch,
            // v1.0 删除分支弹窗：删前判据 + 同时删远端（必须本地先删成功）
            commands::branch::branch_delete_preview,
            commands::branch::delete_remote_branch,
            commands::branch::checkout_remote_branch,
            // 51~59 历史列表右键：提交级写操作
            commands::history::create_tag,
            commands::history::create_patch,
            commands::history::revert_commit,
            commands::history::reset_to,
            // 54b 撤销最近一次提交（reset --soft HEAD^）
            commands::history::undo_last_commit,
            commands::history::checkout_commit,
            commands::history::amend_message,
            commands::history::commit_message,
            commands::history::cherry_pick,
            commands::history::squash_commits,
            commands::history::merge_commit,
            // 72~73 v0.1.0 侧栏右键「合并到当前分支」（按分支名合，带预览）
            commands::history::merge_preview,
            commands::history::merge_branch,
            commands::history::rebase_onto,
            // 60~61 v0.7 标签页会话（从 localStorage 迁到 prefs.json：
            //         localStorage 按 origin 隔离，换 dev 端口就丢）
            commands::prefs::get_tabs_session,
            commands::prefs::set_tabs_session,
            // 62~63 日志级别（设置 → 关于）
            commands::prefs::get_log_level,
            commands::prefs::set_log_level,
            // 64~71 冲突解决
            commands::conflict::get_op_state,
            commands::conflict::read_conflict_versions,
            commands::conflict::save_resolution,
            commands::conflict::mark_resolved,
            commands::conflict::mark_unresolved,
            commands::conflict::continue_op,
            commands::conflict::abort_op,
            commands::conflict::skip_op,
        ])
        .setup(|app| {
            // 启动的第一件事：把「这次跑在哪个数据目录、为什么」写进日志。
            // 便携模式 / 回退系统目录 / TODO 环境变量覆盖，这三者的差异只有这里能看出来，
            // 而后续所有「设置丢了」「找不到仓库」的问题都要先看这一行。
            let data = paths::describe();
            ::log::info!(
                "zgit {} 启动 · 数据目录={} · portable={} · 日志={}{}",
                env!("CARGO_PKG_VERSION"),
                data.path,
                data.portable,
                data.log_path,
                data.fallback_reason
                    .as_deref()
                    .map(|r| format!(" · 回退原因={r}"))
                    .unwrap_or_default()
            );
            paths::trim_logs(&paths::log_dir(), 20 * 1024 * 1024);

            // v0.3.17：第二个进程会被锁挡在门外，但它留了一个「请聚焦」的信号文件 ——
            // 这里起一个 400ms 的轮询线程把它消费掉（见 `single_instance` 模块头）。
            single_instance::watch_focus_requests(app.handle().clone());

            // DPI：配置里的 1440×900 是逻辑像素，在 125%/150% 缩放下可能超出屏幕。
            // 这里按当前显示器工作区收口，避免窗口底部被任务栏/屏幕边缘裁掉。
            if let Some(window) = app.get_webview_window("main") {
                window_fit::apply(
                    &window,
                    window_fit::MAIN_DESIRED,
                    window_fit::MAIN_MIN,
                    window_fit::MAIN_FLOOR,
                    // 主窗口固定落在主显示器：多屏环境下窗口刚创建时位置不确定，
                    // 交给 window.center() 会被摆到副屏（本机实测跑到 x=1971）。
                    None,
                );

                /*
                 * v0.4.11：上次退出时是最大化 → 这次直接最大化。
                 *
                 * 先 `apply` 再 `maximize`：`apply` 负责最小尺寸与「小屏收口」，
                 * 最大化只是覆盖显示状态；反过来做会让最小尺寸按最大化后的尺寸重算。
                 * 只恢复**最大化**这一位（见 `Prefs.window_maximized` 的注释）：
                 * 位置/尺寸不落盘，换屏不会跑偏，用户关掉重开就回到默认居中。
                 */
                if app.state::<AppState>().prefs().window_maximized {
                    let _ = window.maximize();
                }

                // 窗口在 tauri.conf.json 里是 `visible: false`：等前端把首帧画完再显示，
                // 避免 WebView2 先刷一帧白底（暗色下就是启动闪白）。显示动作由
                // src/lib/window.ts::revealWindow 发起，这里只做兜底 ——
                // 前端若因为脚本异常没能调用，1.2 秒后强制显示，绝不留下"启动了但看不见"的窗口。
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(1200));
                    if matches!(window.is_visible(), Ok(false)) {
                        let _ = window.show();
                    }
                });
            }

            // 上一轮更新可能留下 `zgit.new.exe`（崩溃、断电、或用户手动改名）。
            // **只清新包，不删 `.old.exe`** —— 那是用户的回滚保险，详见 `update::cleanup_leftovers`。
            update::cleanup_leftovers();

            /*
             * 启动时**不再自动探测新版本**。
             *
             * 以前这里会等 30 秒、后台查一次 GitHub 清单并 emit `update-available`，
             * 由状态栏 / 标题栏红点提示。v1.1.5 起更新改成纯手动（只在「设置 → 关于」里查），
             * 没有消费者的事件只剩一次白跑的网络请求，还会让常驻的标题栏长期挂一颗红点。
             * `check_update` / `install_update` 两条命令保留，设置页仍然能用。
             */

            Ok(())
        })
        .on_window_event(|window, event| {
            // v0.4.11：关闭主窗口前记下「是不是最大化」。只记这一位 ——
            // 位置与尺寸落盘会在换显示器 / 拔副屏 / 改缩放之后把窗口丢到屏幕外。
            // `is_maximized()` 必须在窗口还活着的时候问：`Destroyed` 之后就拿不到了。
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { .. } = event {
                    let maximized = window.is_maximized().unwrap_or(false);
                    if let Some(state) = window.app_handle().try_state::<AppState>() {
                        let _ = state.update_prefs(|prefs| {
                            prefs.window_maximized = maximized;
                        });
                    }
                }
            }

            // 跨显示器拖动 / 系统改缩放：重新收口最小尺寸，只在超出工作区时收缩
            if matches!(event, tauri::WindowEvent::ScaleFactorChanged { .. }) {
                let label = window.label().to_string();
                if label == "main" {
                    window_fit::clamp_main(window.app_handle(), &label);
                } else if diff_window::is_diff_label(&label) {
                    if let Some(wv) = window.app_handle().get_webview_window(&label) {
                        window_fit::clamp(
                            &wv,
                            window_fit::DIFF_DESIRED,
                            window_fit::DIFF_MIN,
                            window_fit::DIFF_FLOOR,
                        );
                    }
                }
            }

            // 对比窗口被关掉（用户点 × / Esc / 关掉最后一个标签）→ 清空全部标签，
            // 下次点文件重新建窗
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let label = window.label().to_string();
                if diff_window::is_diff_label(&label) {
                    if let Some(state) = window.app_handle().try_state::<AppState>() {
                        diff_window::forget_all(state.inner());
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("启动 泽吉 失败");
}
