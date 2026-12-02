//! 应用全局状态（架构文档 §A6、§A7）。
//!
//! - `write_lock`：写命令的互斥闸门（读操作不加锁）；用 `tokio::sync::Mutex`，
//!   写命令第一步 `try_lock()`，拿不到直接 `Err(BUSY)`，**不排队**。
//! - `diff_registry`：对比窗口的标签注册表（**只有一个窗口**，窗口内多标签页；
//!   按打开顺序保存，无数量上限、不再轮换）。
//! - `prefs`：偏好缓存（`get_prefs` / `set_prefs` 走内存 + 落盘）。
//! - `git_probe`：`git --version` 探测结果缓存，进程生命周期内只探一次。
//! - `remote_tags`：`ls-remote --tags` 的结果缓存（TTL 60s）。**只有** fetch / pull / push /
//!   update_branch / update_all_branches 成功后才按仓库失效 —— 见这些命令的实现。

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tokio::sync::Mutex as AsyncMutex;
use tokio::sync::MutexGuard as AsyncMutexGuard;

use crate::error::{AppError, ErrCode};
use crate::models::{
    DiffPayload, DiffSource, DiffWindowRequest, GitProbe, Prefs, RecentRepo, RepoSnapshot,
    TabsSession,
};
use crate::prefs as prefs_store;

/// 唯一的对比窗口 label（改动前是 `diff-1`…`diff-6` 轮换，现在是单窗口 + 标签页）。
pub const DIFF_WINDOW_LABEL: &str = "diff";

/// 写操作种类（前端 `busy.kind` 的镜像；服务端 BUSY 才是最终防线）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BusyKind {
    Stage,
    Unstage,
    StageAll,
    UnstageAll,
    Commit,
    Checkout,
    CreateBranch,
    StashPush,
    StashPop,
    Fetch,
    Pull,
    Push,
    UpdateBranch,
    UpdateAll,
    Init,
    /// v0.3：放弃选中文件的更改（`restore_files`）
    Restore,
    /// v0.3：忽略文件 / 后缀并停止跟踪（`ignore_paths`）
    Ignore,
    /// v0.3：克隆仓库（`clone_repo`）
    Clone,
    /// v0.6：侧栏右键的本地增删改（重命名 / 删除分支、删除标签）
    RefEdit,
    /// v0.7：历史列表右键的提交级写操作（回滚 / 重置 / 检出 / 拣选 / 合并 / 变基…）
    HistoryOp,
    /// 冲突解决（v0.3 增量）：写盘 / 标记 / 继续 / 放弃 / 跳过
    Conflict,
}

impl BusyKind {
    /// 进行中文案（§B4「busy 期 UI 规则」）。
    pub fn label(self) -> &'static str {
        match self {
            BusyKind::Stage => "暂存中…",
            BusyKind::Unstage => "取消暂存中…",
            BusyKind::StageAll => "全部暂存中…",
            BusyKind::UnstageAll => "全部取消暂存中…",
            BusyKind::Commit => "提交中…",
            BusyKind::Checkout => "切换分支中…",
            BusyKind::CreateBranch => "创建分支中…",
            BusyKind::StashPush => "贮藏中…",
            BusyKind::StashPop => "弹出贮藏中…",
            BusyKind::Fetch => "获取中…",
            BusyKind::Pull => "拉取中…",
            BusyKind::Push => "推送中…",
            BusyKind::UpdateBranch => "更新分支中…",
            BusyKind::UpdateAll => "更新所有分支中…",
            BusyKind::Init => "初始化仓库中…",
            BusyKind::Restore => "放弃更改中…",
            BusyKind::Ignore => "忽略中…",
            BusyKind::Clone => "克隆中…",
            BusyKind::RefEdit => "处理中…",
            BusyKind::HistoryOp => "处理中…",
            BusyKind::Conflict => "处理冲突中…",
        }
    }
}

/// 一页 diff 标签。
///
/// `object`（commit hash / `stash@N` / 工作区来源为空）是**去重键**的第三段，
/// 但它不写进 `DiffPayload`：IPC 契约里 `context_label` 已经负责展示，
/// 去重纯粹是后端关注点，不该污染前后端数据结构。
#[derive(Debug, Clone)]
pub struct DiffTab {
    /// 窗口内自增 id：`tab-1`、`tab-2`…（窗口重建后从 1 重新开始）
    pub tab_id: String,
    /// 这条 diff 属于哪个仓库 / 工作副本（v0.4.12）。
    ///
    /// 去重键的**第一段**：两个仓库里的同名相对路径（`src/a.txt`）不是同一个文件，
    /// 只按 `(path, source, object)` 去重会让第二个仓库的 diff 复用到第一个的标签，
    /// 看到的是别人的内容。加进键里之后同名文件各占一个标签。
    pub repo_path: String,
    /// 这条 diff 的取数方式：git 走 `diff::build_payload`，svn 走 `svn::diff::diff`。
    ///
    /// 只有「切忽略空白 / 切全文件」的重算需要它 —— 前端点一次开关，后端要知道
    /// 该用哪条命令重算，不能一律 `git diff -w`（在工作副本上必然失败）。
    pub vcs: crate::models::Vcs,
    /// 去重键第三段（已归一化：空串存成 `None`）
    pub object: Option<String>,
    /// 真正送给前端的比对数据（`payload.tab_id` 与 `payload.label` 由注册表填好）
    pub payload: DiffPayload,
    /// 原始请求（v0.3.2）。
    ///
    /// 为什么要留着：切「忽略空白」时必须按 `git diff -w` **重算**一份新的 diff，
    /// 而这需要 repo_path / path / source / object 四件套 —— 只靠 payload 反推不出
    /// repo_path（工作区来源的 object 是 None）。存请求比事后猜便宜。
    pub request: DiffWindowRequest,
}

/// 对比窗口的标签注册表：**按打开顺序**保存全部标签，无上限、不轮换。
///
/// 语义变化（原「上限 6 + 淘汰最旧」已删除）：
/// - 窗口只有一个，标签是窗口内的页签；
/// - 关掉最后一个标签由调用方（`diff_window::close_tab`）关窗，注册表不做窗口决策。
#[derive(Debug)]
pub struct DiffRegistry {
    tabs: Vec<DiffTab>,
    next_id: u32,
}

/// 仓库的去重键：归一化路径 **再去掉尾部分隔符**（v0.4.12）。
///
/// `prefs_store::normalize_path` 只管分隔符与大小写，不管尾斜杠；而仓库路径的两种写法
/// （`D:/repo` 与 `D:/repo/`）确实会同时出现（手改会话、拖进来的目录带尾斜杠）。
/// 比对统一走这里，两处写入与查询才不会各算一套。
fn repo_key(path: &str) -> String {
    let normalized = prefs_store::normalize_path(path);
    normalized.trim_end_matches('/').to_string()
}

/// 把 `object` 归一化：`None`、`""`、纯空白都视为「没有 object」，
/// 这样工作区来源（前端可能传 `null` 也可能传空串）两种写法都能正确去重。
fn normalize_object(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|text| !text.is_empty())
}

impl DiffRegistry {
    /// 新建空注册表（第一个标签是 `tab-1`）。
    pub fn new() -> Self {
        Self { tabs: Vec::new(), next_id: 1 }
    }

    /// 追加一个标签，返回分配到的 `tab-N`。
    ///
    /// `request` 只用于去重与「重算」（不进 payload）；`payload.tab_id` / `payload.label`
    /// 会被这里覆写成权威值，调用方不用自己拼。
    pub fn insert(
        &mut self,
        mut payload: DiffPayload,
        request: DiffWindowRequest,
        vcs: crate::models::Vcs,
    ) -> String {
        let tab_id = format!("tab-{}", self.next_id.max(1));
        self.next_id = self.next_id.saturating_add(1);
        payload.tab_id = tab_id.clone();
        payload.label = DIFF_WINDOW_LABEL.to_string();
        let object = normalize_object(request.object.as_deref()).map(str::to_string);
        let repo_path = repo_key(&request.repo_path);
        self.tabs.push(DiffTab { tab_id: tab_id.clone(), repo_path, vcs, object, payload, request });
        tab_id
    }

    /// 某个标签的取数方式（重算时要按它分派）。
    pub fn vcs_of(&self, tab_id: &str) -> Option<crate::models::Vcs> {
        self.tabs.iter().find(|tab| tab.tab_id == tab_id).map(|tab| tab.vcs)
    }

    /// 去重 + 追加，**在同一个锁里完成**（v0.4.12）。
    ///
    /// 为什么不能「先 `find_duplicate` 再 `insert`」：两次调用各拿一次锁，中间那段空档
    /// 足够让另一次打开插进来 —— 双击文件会发两条 `svn_diff`/`open_diff_window`，
    /// 两条都会 miss 去重、各插一个标签（同一个文件两个 tab），随后关掉其中一个，
    /// 后端仍认为「还有标签」不肯关窗，用户看到的就是「点了 × 没反应」。
    ///
    /// 返回 `(tab_id, payload, created)`：`created = false` 表示命中了已有标签。
    pub fn insert_unique(
        &mut self,
        payload: DiffPayload,
        request: DiffWindowRequest,
        vcs: crate::models::Vcs,
    ) -> (String, DiffPayload, bool) {
        let duplicate = self.find_duplicate(
            &request.repo_path,
            &payload.path,
            payload.source,
            request.object.as_deref(),
        );
        if let Some(tab_id) = duplicate {
            if let Some(existing) = self.get(&tab_id).cloned() {
                return (tab_id, existing, false);
            }
        }
        let tab_id = self.insert(payload, request, vcs);
        match self.get(&tab_id).cloned() {
            Some(stored) => (tab_id, stored, true),
            // 刚插进去就取不到：只可能是逻辑错，返回一个可用形状让上层降级
            None => (tab_id.clone(), DiffPayload::default(), false),
        }
    }

    /// 取某个标签的原始请求（重算 diff 用；调用方要 clone 出来，别在锁里跑 git）。
    pub fn request_of(&self, tab_id: &str) -> Option<DiffWindowRequest> {
        self.tabs.iter().find(|tab| tab.tab_id == tab_id).map(|tab| tab.request.clone())
    }

    /// 用重算结果替换某个标签的 payload（`tab_id` / `label` 由注册表保持权威）。
    ///
    /// 替换后**不改变顺序**、不改变 `next_id`：用户在切「忽略空白」时标签不该跳位。
    pub fn replace_payload(&mut self, tab_id: &str, payload: &DiffPayload) -> Option<DiffPayload> {
        let tab = self.tabs.iter_mut().find(|tab| tab.tab_id == tab_id)?;
        let mut next = payload.clone();
        next.tab_id = tab.tab_id.clone();
        next.label = DIFF_WINDOW_LABEL.to_string();
        let old = std::mem::replace(&mut tab.payload, next.clone());
        tab.request.ignore_ws = next.ignore_ws;
        // v0.3.10：全文件开关也要回写 —— 退回 hunk 视图时 `next.full_context` 是 `false`，
        // 请求跟着降级，否则下一次重算又会去尝试全文件（白跑一次大 diff）。
        tab.request.full_context = next.full_context;
        Some(old)
    }

    /// 去重：同一 `(仓库, path, source, object)` 已经开过 → 返回已有标签 id。
    ///
    /// 纯函数式查询，不修改状态，可单测（不需要真窗口）。
    /// v0.4.12 起第一段是**仓库**：两个仓库的同名相对路径不是同一个文件。
    pub fn find_duplicate(
        &self,
        repo_path: &str,
        path: &str,
        source: DiffSource,
        object: Option<&str>,
    ) -> Option<String> {
        let wanted = normalize_object(object);
        let wanted_repo = repo_key(repo_path);
        self.tabs
            .iter()
            .find(|tab| {
                tab.repo_path == wanted_repo
                    && tab.payload.path == path
                    && tab.payload.source == source
                    && normalize_object(tab.object.as_deref()) == wanted
            })
            .map(|tab| tab.tab_id.clone())
    }

    /// 按标签 id 取比对数据。
    pub fn get(&self, tab_id: &str) -> Option<&DiffPayload> {
        self.tabs.iter().find(|tab| tab.tab_id == tab_id).map(|tab| &tab.payload)
    }

    /// 移除一个标签（关闭页签 / 清空窗口时调用），返回被移除的数据。
    pub fn remove(&mut self, tab_id: &str) -> Option<DiffPayload> {
        let index = self.tabs.iter().position(|tab| tab.tab_id == tab_id)?;
        Some(self.tabs.remove(index).payload)
    }

    /// 全部标签（**保持打开顺序**），供窗口首帧 `get_diff_tabs` 使用。
    pub fn all(&self) -> Vec<DiffPayload> {
        self.tabs.iter().map(|tab| tab.payload.clone()).collect()
    }

    /// 清空全部标签（用户点 × 关窗时由 `on_window_event` 调用）。
    pub fn clear(&mut self) {
        self.tabs.clear();
    }

    /// 当前标签数。
    pub fn len(&self) -> usize {
        self.tabs.len()
    }

    /// 是否没有任何标签（关掉最后一个标签时要连带关窗）。
    pub fn is_empty(&self) -> bool {
        self.tabs.is_empty()
    }

    /// 当前所有标签 id（保持顺序；测试与排查用）。
    pub fn tab_ids(&self) -> Vec<String> {
        self.tabs.iter().map(|tab| tab.tab_id.clone()).collect()
    }
}

impl Default for DiffRegistry {
    /// 与 `DiffRegistry::new()` 等价（`next_id` 必须从 1 开始，不能用 `0`）。
    fn default() -> Self {
        Self::new()
    }
}

/// 应用共享状态。
pub struct AppState {
    /// 写命令互斥锁；`Some(kind)` 表示有写操作正在执行
    pub write_lock: AsyncMutex<Option<BusyKind>>,
    prefs: Mutex<Prefs>,
    /// 偏好「改 + 写盘」的串行化锁（架构 09 §1.6）。
    ///
    /// 为什么需要它：`update_prefs` 是「持锁改 → 解锁 → 写盘」。三条 IPC 并发时
    /// （**`set_tabs_session` 与 `forget_recent_repo` 是最常见的一对**，v0.9 起
    /// `set_log_level` 也是同一面的第三个写者）可以出现 A 先克隆、B 后克隆、
    /// B 先写、A 后写 → 磁盘**回退到 A 的旧值**（用户的别名或最近列表凭空少一条）。
    /// 加一把独立锁，把「克隆 → 改 → 写盘」整段变成临界区（单次 1~2ms，可忽略）。
    ///
    /// **锁顺序固定为 `save_lock → prefs`**：本文件里任何路径都不允许在持有 `prefs`
    /// 锁的情况下去拿 `save_lock`（否则会与这里的顺序相反，形成死锁）。
    save_lock: Mutex<()>,
    diff_registry: Mutex<DiffRegistry>,
    git_probe: Mutex<Option<GitProbe>>,
    /// 远端 tag 集合缓存：仓库归一化路径 → 条目（成功结果 / 失败标记）
    remote_tags: Mutex<HashMap<String, RemoteTagsEntry>>,
}

/// 远端 tag 缓存的一条记录（v0.9 T05a，架构 09 §3.2 L4④）。
///
/// 为什么要记「失败」：离线 / 远端不可达时，`ls-remote` 每次都要等超时才返回，
/// 而切标签会频繁问同一个问题 —— 不缓存失败就会在离线下反复打网络，切换越来越卡。
/// 失败的 TTL 更短（30s），网络一恢复就自愈。
#[derive(Debug, Clone)]
enum RemoteTagsEntry {
    /// 查到了（可能是空列表）
    Ok { at: Instant, names: Vec<String> },
    /// 上次查询失败（离线 / 无 remote / 超时）——只记时间，不记原因（界面不需要）
    Failed { at: Instant },
}

/// 远端 tag 缓存的存活时间。
///
/// 300s（v0.9 从 60s 放宽）：一次 `ls-remote` 是网络往返，用户不会每分钟关心
/// 「远端有没有这个 tag」；而这段时间内做过的 push/fetch 会**主动失效**，
/// 所以不会出现「刚推完还显示『本地』」。放宽的依据是「切标签不该打网络」
/// ——5 分钟足以覆盖一段连续操作。
pub const REMOTE_TAGS_TTL: Duration = Duration::from_secs(300);

/// **失败**结果的存活时间：比成功短得多，网络恢复后最多 30s 就自愈。
pub const REMOTE_TAGS_NEGATIVE_TTL: Duration = Duration::from_secs(30);

/// 缓存是否还有效（抽成纯函数，单测不必真的 sleep 30s / 300s）。
fn fresh(elapsed: Duration, ttl: Duration) -> bool {
    elapsed <= ttl
}

impl AppState {
    /// 启动时构造：读一次 prefs.json。
    pub fn new() -> Self {
        let prefs = prefs_store::load();
        // 私钥路径是「整进程一份」的配置，git 子进程通过全局槽读取（见 `ssh` 模块的说明）。
        // 启动时**只接受仍然有效的路径**：文件被删/改名后不该让每次 push 都报一个
        // 莫名其妙的 ssh 错误，静默回退到系统默认查找更符合预期。
        let ssh_key = prefs
            .ssh_key
            .as_deref()
            .and_then(|key| crate::ssh::validate(key).ok());
        crate::ssh::set_key(ssh_key);
        // Git 路径同理：**只接受仍然有效的 exe**。装完 Git 又卸载、或把 portable 目录
        // 挪走之后，不该让每次 git 调用都报「这个文件跑不起来」，静默回退到 PATH 更符合预期。
        let git_path = prefs
            .git_path
            .as_deref()
            .and_then(|path| crate::git_path::validate(path).ok());
        crate::git_path::set(git_path);
        // 巨大工作区判定跨启动记住：否则每次开 App 的首次打开都要重新吃满一次
        // `--untracked-files=all`（`status.rs` 里「超过 3s 才置标记、且只对下一次生效」）。
        Self {
            write_lock: AsyncMutex::new(None),
            prefs: Mutex::new(prefs),
            save_lock: Mutex::new(()),
            diff_registry: Mutex::new(DiffRegistry::new()),
            git_probe: Mutex::new(None),
            remote_tags: Mutex::new(HashMap::new()),
        }
    }

    /// 进入一个写操作：`try_lock` 成功则占用锁并记录 kind，失败立即 `Err(BUSY)`（不排队）。
    ///
    /// 返回的 `WriteToken` 在 drop 时清空 busy 并释放锁（含错误路径），
    /// 因此写命令只需 `let _token = state.try_begin_write(kind)?;` 一行。
    pub fn try_begin_write(&self, kind: BusyKind) -> Result<WriteToken<'_>, AppError> {
        let mut guard = self.write_lock.try_lock().map_err(|_| {
            AppError::new(ErrCode::Busy, "另一个操作正在进行中，请等它完成后再试")
        })?;
        *guard = Some(kind);
        Ok(WriteToken { guard })
    }

    /* ----------------------------- 偏好 ----------------------------- */

    /// 取一份偏好副本。
    pub fn prefs(&self) -> Prefs {
        self.lock_prefs().clone()
    }

    /// 修改偏好并落盘。
    ///
    /// **整段持 `save_lock`**（从克隆前一直到 `save` 返回）：否则并发调用会乱序落盘。
    /// 这条函数是 `set_tabs_session` / `forget_recent_repo` / `set_log_level` /
    /// `set_ssh_key` / `remember` 的共同入口，锁加在这里就全覆盖了。
    ///
    /// ⚠️ **`mutator` 内禁止回调 `self`**（例如 `self.prefs()` / 再调 `update_prefs`）：
    /// 本函数已按 `save_lock → prefs` 的顺序持有两把锁，`std::sync::Mutex` 不可重入，
    /// 在 mutator 里再拿 `prefs` 会**自死锁**（进程卡住、界面无响应，而且没有任何报错）。
    pub fn update_prefs<F>(&self, mutator: F) -> Result<Prefs, AppError>
    where
        F: FnOnce(&mut Prefs),
    {
        let _saving = self.lock_save();
        let snapshot = {
            let mut guard = self.lock_prefs();
            mutator(&mut guard);
            guard.clone()
        };
        prefs_store::save(&snapshot)?;
        Ok(snapshot)
    }

    /// `update_prefs` 的变体：mutator 返回 `false` 表示「没有实际变更」→ **跳过写盘**。
    ///
    /// 「比较 + 赋值」必须在同一个临界区里（`save_lock` 内）：锁外先比较、再进
    /// `update_prefs` 赋值是 check-then-act —— 中间别的写者（`forget_recent_repo` /
    /// `set_log_level`）改了 prefs，A 就会拿旧快照把它覆盖回去。
    ///
    /// 同样禁止在 mutator 里回调 `self`（见 `update_prefs` 的死锁说明）。
    fn update_prefs_if_changed<F>(&self, mutator: F) -> Result<bool, AppError>
    where
        F: FnOnce(&mut Prefs) -> bool,
    {
        let _saving = self.lock_save();
        let (snapshot, changed) = {
            let mut guard = self.lock_prefs();
            let changed = mutator(&mut guard);
            (guard.clone(), changed)
        };
        if !changed {
            return Ok(false);
        }
        prefs_store::save(&snapshot)?;
        Ok(true)
    }

    /// 直接覆盖偏好（`set_prefs` 命令用）。
    ///
    /// 与 `update_prefs` 共用同一把 `save_lock`：`replace_prefs` 里「读 existing 会话 →
    /// 合并 → 写内存 → 写盘」必须是一个整体，否则别的写者能在中间插进来把会话冲掉。
    ///
    /// ⚠️ 这不是「完全覆盖」：`tabs_session` / `credentials` / `window_maximized` 是**后端独占**的字段，
    /// 前端那份 `Prefs` 里没有它们（序列化后是 `None` / 空 vec），整份覆盖会静默清空。
    pub fn replace_prefs(&self, mut prefs: Prefs) -> Result<Prefs, AppError> {
        let _saving = self.lock_save();
        prefs.theme = prefs_store::normalize_theme(&prefs.theme);
        if prefs.log_page_size == 0 {
            prefs.log_page_size = crate::models::DEFAULT_LOG_PAGE_SIZE;
        }
        prefs.ssh_key = crate::ssh::normalize(prefs.ssh_key);
        // 会话只由 `set_tabs_session` 维护：`set_prefs` 的调用方（老前端 / 手工构造的 Prefs）
        // 通常不带这个字段，整份覆盖会把它冲成 null —— 那就等于又一次「重启后标签全丢」。
        // 合并规则见 `prefs_store::keep_session`（纯函数，有单测）。
        prefs.tabs_session = prefs_store::keep_session(prefs.tabs_session.take(), self.prefs().tabs_session);
        // 凭据元数据只由账号命令维护（前端 `Prefs` 里没有对应输入），整份覆盖会清空它。
        prefs.credentials = self.prefs().credentials;
        // 窗口最大化状态只由 `on_window_event` 在关闭时写（v0.4.11）：前端同样不知道这个字段，
        // 整份覆盖会把它冲成 false —— 那就等于「最大化一次，重启又变回小窗」。
        prefs.window_maximized = self.prefs().window_maximized;
        prefs_store::refresh_exists(&mut prefs.recent_repos);
        {
            let mut guard = self.lock_prefs();
            *guard = prefs.clone();
        }
        crate::ssh::set_key(prefs.ssh_key.clone());
        // 同款：整份覆盖也可能带新的 gitPath（前端 `set_prefs` 会把镜像一起送回来）
        crate::git_path::set(
            prefs
                .git_path
                .as_deref()
                .and_then(|path| crate::git_path::validate(path).ok()),
        );
        prefs_store::save(&prefs)?;
        Ok(prefs)
    }

    /// 只改 SSH 私钥（`set_ssh_key` 命令用）：校验 → 落盘 → 立刻作用于后续 git 子进程。
    ///
    /// 与 `replace_prefs` 分开是因为前端只知道自己那份 `localStorage` 偏好，
    /// 整份覆盖会把 Rust 侧的 `recentRepos` 冲掉。
    pub fn replace_ssh_key(&self, key: Option<String>) -> Result<Prefs, AppError> {
        let normalized = match crate::ssh::normalize(key) {
            Some(path) => Some(crate::ssh::validate(&path)?),
            None => None,
        };
        let current = self.prefs().ssh_key.clone();
        if current == normalized {
            // 幂等：前端每次启动都会同步一次，没变就不写盘
            return Ok(self.prefs());
        }
        let updated = self.update_prefs(|prefs| {
            prefs.ssh_key = normalized.clone();
        })?;
        crate::ssh::set_key(normalized);
        Ok(updated)
    }

    /// 只改 Git 可执行文件路径（`set_git_path` 命令用）：校验 → 落盘 → 清探测缓存。
    ///
    /// 为什么必须**清缓存**：`probe_git` 的结果是 `Mutex<Option<GitProbe>>` 缓存的，
    /// 不清的话「设好新路径 → 重新探测」还会拿到旧结果，界面就停在「未找到 Git」上
    /// —— 用户会以为设置没生效。
    ///
    /// `None` / 空串 = 恢复默认（走 PATH）。与 `replace_ssh_key` 一样是幂等的：
    /// 值没变就直接返回，不写盘。
    pub fn replace_git_path(&self, path: Option<String>) -> Result<Prefs, AppError> {
        let normalized = match crate::git_path::normalize(path) {
            Some(candidate) => Some(crate::git_path::validate(&candidate)?),
            None => None,
        };
        let current = self.prefs().git_path.clone();
        if current == normalized {
            return Ok(self.prefs());
        }
        let updated = self.update_prefs(|prefs| {
            prefs.git_path = normalized.clone();
        })?;
        crate::git_path::set(normalized);
        self.clear_probe();
        Ok(updated)
    }

    /// 最近打开列表（`exists` 实时校正）。
    pub fn recent_repos(&self) -> Vec<RecentRepo> {
        let mut recents = self.lock_prefs().recent_repos.clone();
        prefs_store::refresh_exists(&mut recents);
        recents
    }

    /// 只改标签页会话（`set_tabs_session` 命令用）。
    ///
    /// **必须走 `update_prefs`（只改这一个字段），不能用 `replace_prefs`** ——
    /// 前端只知道它自己那份会话，整份覆盖会把 Rust 侧的 `recentRepos` 冲掉。
    /// 这条命令会被前端高频调用（开关 / 切换标签，200ms debounce 后落一次），
    /// 所以值没变就直接返回、不写盘（与 `replace_ssh_key` 的幂等做法一致）。
    pub fn set_tabs_session(&self, session: Option<TabsSession>) -> Result<(), AppError> {
        let normalized = prefs_store::normalize_session(session);
        // 快路径（锁外）：值没变就不进临界区。会话是高频写入，这条占绝大多数。
        if self.prefs().tabs_session == normalized {
            return Ok(());
        }
        // 慢路径：**比较与赋值都在 `save_lock` 内**。锁外「比较 → 赋值」是 check-then-act，
        // 中间可能被 `forget_recent_repo` / `set_log_level` 插进来，那样这里会拿旧快照
        // 把它们刚写的东西覆盖掉。相等就当作没变（不写盘）。
        self.update_prefs_if_changed(|prefs| {
            if prefs.tabs_session == normalized {
                return false;
            }
            prefs.tabs_session = normalized;
            true
        })?;
        Ok(())
    }

    /// 从最近列表移除并落盘。
    pub fn forget_recent(&self, path: &str) -> Result<Vec<RecentRepo>, AppError> {
        let updated = self.update_prefs(|prefs| {
            prefs_store::forget(&mut prefs.recent_repos, path);
        })?;
        Ok(updated.recent_repos)
    }

    /// 打开/刷新仓库后记住它（含脏净状态点）。
    pub fn remember(&self, snapshot: &RepoSnapshot) {
        let dirty = Some(!snapshot.worktree_clean);
        if let Err(e) = self.update_prefs(|prefs| {
            prefs_store::touch_recent(prefs, &snapshot.path, &snapshot.name, dirty);
        }) {
            // 记不住最近列表不影响主流程
            eprintln!("[zgit] 更新最近仓库失败：{}", e.message);
        }
    }

    /* --------------------------- diff 注册表 --------------------------- */

    /// 拿 diff 注册表的锁。
    pub fn diff_registry(&self) -> MutexGuard<'_, DiffRegistry> {
        self.diff_registry.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /* ---------------------------- 大工作区 ---------------------------- */

    /// 读远端 tag 缓存：命中（且未过期）返回 `Some(names)`。
    pub fn cached_remote_tags(&self, repo: &str) -> Option<Vec<String>> {
        let key = prefs_store::normalize_path(repo);
        let guard = self.remote_tags.lock().unwrap_or_else(|e| e.into_inner());
        match guard.get(&key)? {
            RemoteTagsEntry::Ok { at, names } => {
                fresh(at.elapsed(), REMOTE_TAGS_TTL).then(|| names.clone())
            }
            RemoteTagsEntry::Failed { .. } => None,
        }
    }

    /// 该仓库是否有**尚未过期**的失败记录（此时应当直接回 `ok:false`，不再打网络）。
    pub fn remote_tags_failed(&self, repo: &str) -> bool {
        let key = prefs_store::normalize_path(repo);
        let guard = self.remote_tags.lock().unwrap_or_else(|e| e.into_inner());
        match guard.get(&key) {
            Some(RemoteTagsEntry::Failed { at }) => fresh(at.elapsed(), REMOTE_TAGS_NEGATIVE_TTL),
            _ => false,
        }
    }

    /// 写入远端 tag 缓存。
    pub fn store_remote_tags(&self, repo: &str, names: &[String]) {
        let key = prefs_store::normalize_path(repo);
        let mut guard = self.remote_tags.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(key, RemoteTagsEntry::Ok { at: Instant::now(), names: names.to_vec() });
    }

    /// 记一次「查询失败」的负缓存（30s 内不再打网络）。
    pub fn store_remote_tags_failure(&self, repo: &str) {
        let key = prefs_store::normalize_path(repo);
        let mut guard = self.remote_tags.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(key, RemoteTagsEntry::Failed { at: Instant::now() });
    }

    /// 失效某个仓库的远端 tag 缓存（fetch / pull / push / update_* 之后调用）。
    pub fn invalidate_remote_tags(&self, repo: &str) {
        let key = prefs_store::normalize_path(repo);
        let mut guard = self.remote_tags.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&key);
    }

    /// 当前缓存条目数（仅供单测/诊断）。
    pub fn remote_tags_cache_len(&self) -> usize {
        self.remote_tags.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    /* ----------------------------- git 探测 ----------------------------- */

    /// 已缓存的探测结果。
    pub fn cached_probe(&self) -> Option<GitProbe> {
        self.lock_probe().clone()
    }

    /// 缓存探测结果。
    pub fn cache_probe(&self, probe: &GitProbe) {
        *self.lock_probe() = Some(probe.clone());
    }

    /// 按 `prefs.git_path` 重新播种进程级 git 路径（v0.3.9 修复，QA 缺陷 1）。
    ///
    /// 调用点是 `probe_git` 的**缓存未命中**分支：那正是「这次真的要重新探测」的时刻。
    /// 启动时播种可能因为「当时文件不可读」而退回 `None`，这里补一次读盘即可让
    /// 「重新检测」在盘恢复后立刻生效，不必重启。
    pub fn reseed_git_path(&self) {
        let candidate = self.prefs().git_path;
        crate::git_path::reseed(candidate.as_deref());
    }

    /// 丢掉缓存的探测结果（v0.3.9）。
    ///
    /// 目前唯一调用方是 `set_git_path`：换了 git 可执行文件之后，缓存里那份
    /// 「找不到 git」必须作废，否则下一次 `probe_git` 还会返回旧结论。
    pub fn clear_probe(&self) {
        *self.lock_probe() = None;
    }

    /* ------------------------------ 内部 ------------------------------ */

    fn lock_prefs(&self) -> MutexGuard<'_, Prefs> {
        self.prefs.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 拿偏好写盘锁。**必须在拿 `prefs` 锁之前调用**（锁顺序：`save_lock → prefs`）。
    fn lock_save(&self) -> MutexGuard<'_, ()> {
        self.save_lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_probe(&self) -> MutexGuard<'_, Option<GitProbe>> {
        self.git_probe.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

/// 写操作令牌：持有 `write_lock`，drop 时清空 busy 状态并释放锁。
pub struct WriteToken<'a> {
    guard: AsyncMutexGuard<'a, Option<BusyKind>>,
}

impl Drop for WriteToken<'_> {
    fn drop(&mut self) {
        *self.guard = None;
    }
}

/// 判断路径是否存在且是目录（开仓库前的快速失败）。
pub fn ensure_dir(path: &str) -> Result<(), AppError> {
    if Path::new(path).is_dir() {
        Ok(())
    } else {
        Err(AppError::path_missing(path))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::DiffSource;

    fn payload(path: &str) -> DiffPayload {
        DiffPayload {
            path: path.to_string(),
            source: DiffSource::WorktreeUnstaged,
            diff_text: Some("@@ -1 +1 @@".to_string()),
            ..DiffPayload::default()
        }
    }

    /// 与 payload 配套的原始请求（v0.3.2：注册表要存它才能重算 diff）。
    fn request(path: &str, object: Option<&str>) -> DiffWindowRequest {
        DiffWindowRequest {
            repo_path: "D:/tmp/repo".to_string(),
            path: path.to_string(),
            status: "M".to_string(),
            source: DiffSource::WorktreeUnstaged,
            object: object.map(str::to_string),
            context_label: String::new(),
            ignore_ws: false,
            full_context: true,
        }
    }

    /// 用例专用构造器：只带一份给定偏好，不读盘、不碰真实 `prefs.json`。
    ///
    /// `AppState::new()` 会读真实数据目录，用它写用例会污染开发机的偏好文件。
    #[cfg(test)]
    fn with_prefs(prefs: Prefs) -> AppState {
        AppState {
            write_lock: AsyncMutex::new(None),
            prefs: Mutex::new(prefs),
            save_lock: Mutex::new(()),
            diff_registry: Mutex::new(DiffRegistry::new()),
            git_probe: Mutex::new(None),
            remote_tags: Mutex::new(HashMap::new()),
        }
    }

    /// QA 缺陷 1 的回归（与 `git_path::tests::reseed_recovers_after_failed_startup` 成对）：
    /// 全局槽为空（启动播种失败）+ 预ferences 里有有效路径 → 重新播种后槽里是那个路径。
    ///
    /// 这正是 `probe_git` 缓存未命中分支做的两件事（读 prefs → `git_path::set`），
    /// 也是「点重新检测就能恢复、不用重启」的机制本身。
    #[test]
    fn reseed_git_path_recovers_from_prefs() {
        let _global = crate::git_path::global_guard();
        let Some(exe) = crate::git_path::real_git_exe() else {
            eprintln!("跳过 reseed_git_path_recovers_from_prefs：PATH 里找不到 git");
            return;
        };

        // 启动那一刻播种失败 → 全局为空
        crate::git_path::set(None);
        let state = with_prefs(Prefs {
            git_path: Some(exe.clone()),
            ..Prefs::default()
        });
        assert!(state.cached_probe().is_none(), "前提：缓存未命中才会走到重新播种");

        state.reseed_git_path();
        assert_eq!(
            crate::git_path::get(),
            Some(exe),
            "盘恢复后「重新检测」必须能按 prefs 里的路径恢复"
        );

        crate::git_path::set(None);
    }

    #[test]
    fn registry_assigns_incrementing_tab_ids() {
        let mut registry = DiffRegistry::new();
        let first = registry.insert(payload("a.txt"), request("a.txt", None), crate::models::Vcs::Git);
        let second = registry.insert(payload("b.txt"), request("b.txt", None), crate::models::Vcs::Git);
        let third = registry.insert(payload("c.txt"), request("c.txt", None), crate::models::Vcs::Git);
        assert_eq!(first, "tab-1");
        assert_eq!(second, "tab-2");
        assert_eq!(third, "tab-3");
        // 注册表权威覆写 label / tab_id
        let stored = registry.get("tab-1").expect("tab-1 应存在");
        assert_eq!(stored.path, "a.txt");
        assert_eq!(stored.tab_id, "tab-1");
        assert_eq!(stored.label, DIFF_WINDOW_LABEL);
        // 顺序即插入顺序
        assert_eq!(registry.tab_ids(), vec!["tab-1", "tab-2", "tab-3"]);
    }

    #[test]
    fn find_duplicate_hits_same_path_source_object() {
        let mut registry = DiffRegistry::new();
        let tab_id =
            registry.insert(payload("a.txt"), request("a.txt", Some("c41e8d0")), crate::models::Vcs::Git);
        assert_eq!(
            registry.find_duplicate("D:/tmp/repo", "a.txt", DiffSource::WorktreeUnstaged, Some("c41e8d0")),
            Some(tab_id.clone())
        );
        // 空白 object 与 None 等价：工作区来源两种写法都命中去重
        let worktree = registry.insert(payload("b.txt"), request("b.txt", None), crate::models::Vcs::Git);
        assert_eq!(
            registry.find_duplicate("D:/tmp/repo", "b.txt", DiffSource::WorktreeUnstaged, Some("   ")),
            Some(worktree)
        );
    }

    /// `insert_unique` 必须原子：同一个文件连开两次（双击文件会连发两条命令）
    /// 只能有一个标签 —— 两个标签会让「关掉一个还剩一个同名的」，用户以为没关掉。
    #[test]
    fn insert_unique_keeps_one_tab_per_file() {
        let mut registry = DiffRegistry::new();
        let (first, _, created_first) = registry.insert_unique(
            payload("a.txt"),
            request("a.txt", None),
            crate::models::Vcs::Git,
        );
        let (second, _, created_second) = registry.insert_unique(
            payload("a.txt"),
            request("a.txt", None),
            crate::models::Vcs::Git,
        );
        assert!(created_first, "第一次是新建");
        assert!(!created_second, "第二次必须命中去重");
        assert_eq!(first, second);
        assert_eq!(registry.len(), 1, "同一个文件只能有一个标签");

        // 不同来源 / 不同 object 仍各占一页
        let (third, _, created_third) = registry.insert_unique(
            payload("a.txt"),
            request("a.txt", Some("114")),
            crate::models::Vcs::Git,
        );
        assert!(created_third);
        assert_ne!(third, first);
        assert_eq!(registry.len(), 2);
    }

    /// v0.4.12：去重键第一段是**仓库** —— 两个仓库里的同名相对路径不是同一个文件。
    ///
    /// 只按 `(path, source, object)` 去重时，第二个仓库的 `src/a.txt` 会命中第一个仓库
    /// 已经开过的标签，用户看到的是**别人仓库的内容**（同名但不同文件）。
    #[test]
    fn find_duplicate_is_scoped_to_repo() {
        let mut registry = DiffRegistry::new();
        let tab_id = registry.insert(payload("src/a.txt"), request("src/a.txt", None), crate::models::Vcs::Git);

        // 同一个仓库 → 命中
        assert_eq!(
            registry.find_duplicate("D:/tmp/repo", "src/a.txt", DiffSource::WorktreeUnstaged, None),
            Some(tab_id.clone())
        );
        // 另一个仓库的同名路径 → 不命中
        assert_eq!(
            registry.find_duplicate("D:/tmp/other", "src/a.txt", DiffSource::WorktreeUnstaged, None),
            None
        );
        // 大小写写法不同仍算同一个仓库（Windows / macOS 的 `normalize_path` 折叠大小写）
        #[cfg(windows)]
        assert_eq!(
            registry.find_duplicate("D:/TMP/Repo", "src/a.txt", DiffSource::WorktreeUnstaged, None),
            Some(tab_id.clone())
        );
        // 类型也要能被查出来（重算按它分派）
        assert_eq!(registry.vcs_of(&tab_id), Some(crate::models::Vcs::Git));
    }

    #[test]
    fn find_duplicate_misses_on_other_object_or_source() {
        let mut registry = DiffRegistry::new();
        registry.insert(payload("a.txt"), request("a.txt", Some("c41e8d0")), crate::models::Vcs::Git);
        // 同文件不同 object（另一个提交）→ 不命中
        assert_eq!(
            registry.find_duplicate("D:/tmp/repo", "a.txt", DiffSource::WorktreeUnstaged, Some("9b43b16")),
            None
        );
        // 同文件不同来源 → 不命中
        assert_eq!(
            registry.find_duplicate("D:/tmp/repo", "a.txt", DiffSource::Commit, Some("c41e8d0")),
            None
        );
        // 完全没打开过的文件 → 不命中
        assert_eq!(registry.find_duplicate("D:/tmp/repo", "zz.txt", DiffSource::WorktreeUnstaged, None), None);
    }

    /// v0.3.2：`replace_payload` 只换数据，不动 id / label / 顺序，并把 ignore_ws 记进请求。
    #[test]
    fn replace_payload_keeps_identity_and_request() {
        let mut registry = DiffRegistry::new();
        let tab_id = registry.insert(payload("a.txt"), request("a.txt", None), crate::models::Vcs::Git);
        registry.insert(payload("b.txt"), request("b.txt", None), crate::models::Vcs::Git);

        let mut next = payload("a.txt");
        next.ignore_ws = true;
        next.diff_text = Some("@@ -1 +1 @@ 忽略空白".to_string());
        let old = registry.replace_payload(&tab_id, &next).expect("替换应成功");
        assert!(!old.ignore_ws);

        let stored = registry.get(&tab_id).expect("tab 应还在");
        assert!(stored.ignore_ws);
        assert_eq!(stored.tab_id, tab_id);
        assert_eq!(stored.label, DIFF_WINDOW_LABEL);
        // 顺序不变：切开关不该让标签跳位
        assert_eq!(registry.tab_ids(), vec!["tab-1", "tab-2"]);
        // 请求里的开关跟着更新 —— 下次重算才不会又回到旧值
        assert!(registry.request_of(&tab_id).expect("请求应存在").ignore_ws);
        // 去重仍按「路径 + 来源 + object」命中（与开关无关）
        assert_eq!(
            registry.find_duplicate("D:/tmp/repo", "a.txt", DiffSource::WorktreeUnstaged, None),
            Some(tab_id)
        );
        // 未知 id → None，不 panic
        assert!(registry.replace_payload("tab-99", &next).is_none());
        assert!(registry.request_of("tab-99").is_none());
    }

    #[test]
    fn remove_keeps_remaining_order() {
        let mut registry = DiffRegistry::new();
        for name in ["a.txt", "b.txt", "c.txt"] {
            registry.insert(payload(name), request(name, None), crate::models::Vcs::Git);
        }
        let removed = registry.remove("tab-2").expect("tab-2 应存在");
        assert_eq!(removed.path, "b.txt");
        assert_eq!(registry.len(), 2);
        // 顺序保持：tab-1 在 tab-3 之前，且 tab-2 已消失
        assert_eq!(registry.tab_ids(), vec!["tab-1", "tab-3"]);
        assert_eq!(
            registry.all().iter().map(|item| item.path.as_str()).collect::<Vec<_>>(),
            vec!["a.txt", "c.txt"]
        );
        // 重复移除 / 不存在的 id → None
        assert!(registry.remove("tab-2").is_none());
    }

    #[test]
    fn clear_drops_every_tab() {
        let mut registry = DiffRegistry::new();
        registry.insert(payload("a.txt"), request("a.txt", None), crate::models::Vcs::Git);
        registry.insert(payload("b.txt"), request("b.txt", None), crate::models::Vcs::Git);
        assert!(!registry.is_empty());
        registry.clear();
        assert!(registry.is_empty());
        assert_eq!(registry.len(), 0);
        assert!(registry.all().is_empty());
    }

    #[test]
    fn busy_kind_labels_are_chinese() {
        assert_eq!(BusyKind::Push.label(), "推送中…");
        assert_eq!(BusyKind::Commit.label(), "提交中…");
    }

    /// 凡是经 `AppState` **读写盘上 prefs.json** 的用例，都要先拿这把进程内锁。
    ///
    /// `cargo test --lib` 是**一个进程里多线程**跑 380+ 条用例，而 `prefs.json` 只有一份
    /// （路径由 `paths::plan()` 的 `OnceLock` 定死）。两条用例交错时：A 刚写进去，
    /// B 的 `replace_prefs` 就整份覆盖掉，A 回头 `load_from` 读到旧值 —— 先是 macOS CI
    /// 上这么红过一次，之后 `replace_prefs` 的保留字段用例都靠它串行。
    ///
    /// 用静态锁而不是 `--test-threads=1`：只串起这几条，其余三百多条照旧并行。
    /// 锁被毒化时取回内部值即可——这里要的是**串行**，不是共享数据的一致性。
    fn disk_guard() -> MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 老 `prefs.json`（没有 `gitPath` 键）**必须**还能解析（v0.3.9，QA 补）。
    ///
    /// 同理：少一个 `#[serde(default)]`，整份偏好解析失败 →
    /// 回默认值 → 主题、最近仓库、标签会话一起丢，用户看到的是「升级后设置全没了」。
    /// 造的是**真实的老格式**（v0.3.8 及以前的键集合，不含任何 v0.3.9 新键）。
    #[test]
    fn legacy_prefs_json_without_git_path_still_parses() {
        let legacy = r#"{
            "theme": "warm",
            "recentRepos": [{"path": "D:/repo", "name": "repo", "exists": true, "openedAt": "2026-11-01T09:00:00+08:00"}],
            "logPageSize": 500,
            "sshKey": "C:/Users/dev/.ssh/id_ed25519",
            "logLevel": "info"
        }"#;
        let prefs: Prefs = serde_json::from_str(legacy).expect("老 prefs.json 必须能解析");
        assert_eq!(prefs.git_path, None, "缺键 → None（= 用 PATH 里的 git）");
        // 关键：不是「解析失败回默认」，其它字段必须原样读出来
        assert_eq!(prefs.theme, "warm");
        assert_eq!(prefs.log_page_size, 500);
        assert_eq!(prefs.recent_repos.len(), 1);
        assert_eq!(prefs.ssh_key.as_deref(), Some("C:/Users/dev/.ssh/id_ed25519"));

        // 反方向：写出去的键名是 camelCase 的 `gitPath`
        let text = serde_json::to_string(&Prefs::default()).expect("序列化不应失败");
        assert!(text.contains("\"gitPath\""), "实际 JSON：{text}");
    }

    /// `set_git_path`（v0.3.9，计划第 9 条）：校验 → 落盘 → **清探测缓存**。
    ///
    /// 清缓存是这条命令的要点：`probe_git` 的结果被 `Mutex<Option<GitProbe>>` 缓存着，
    /// 不清的话「设好新路径 → 再探测」还是旧结论，用户会以为设置没生效。
    #[test]
    fn replace_git_path_persists_and_clears_probe_cache() {
        let _disk = disk_guard();
        let _global = crate::git_path::global_guard();
        let Some(exe) = crate::git_path::real_git_exe() else {
            eprintln!("跳过 replace_git_path_persists_and_clears_probe_cache：PATH 里找不到 git");
            return;
        };

        let state = AppState::new();
        // 先摆成「找不到 git」——这正是用户看到「未找到 Git」那一页时的缓存内容
        state.cache_probe(&GitProbe { found: false, version: String::new(), exe_path: String::new() });
        assert!(state.cached_probe().is_some(), "前提：缓存里有一条「找不到 git」");

        let updated = state.replace_git_path(Some(format!("  {exe}  "))).expect("有效路径应被接受");
        assert_eq!(updated.git_path.as_deref(), Some(exe.as_str()), "返回值要带归一化后的路径");
        assert!(state.cached_probe().is_none(), "换 git 之后探测缓存必须作废，否则界面不走新路径");
        assert_eq!(crate::git_path::program(), exe, "进程级全局路径要立刻生效（不必重启）");

        // 落盘：重启后仍然生效（启动时 `AppState::new` 从这份文件播种）
        let on_disk = prefs_store::load_from(&prefs_store::prefs_path());
        assert_eq!(on_disk.git_path.as_deref(), Some(exe.as_str()), "必须写进 prefs.json");

        // 空串 = 恢复默认：回到 PATH 里的 `git`
        let reset = state.replace_git_path(Some("   ".to_string())).expect("空串应等价于恢复默认");
        assert_eq!(reset.git_path, None);
        assert_eq!(crate::git_path::program(), "git", "清空后必须退回 PATH");
        let on_disk = prefs_store::load_from(&prefs_store::prefs_path());
        assert_eq!(on_disk.git_path, None, "恢复默认也要落盘");
    }

    /// 校验失败的三条路径：偏好不动、全局程序名不动（v0.3.9，QA 补）。
    ///
    /// 「不写进偏好」比报错更重要：写进去之后每次启动都会拿一个坏路径去 spawn 每条
    /// git 命令，用户看到的是「所有操作都失败」，却不知道是自己填错了。
    #[test]
    fn replace_git_path_rejects_bad_input_without_touching_prefs() {
        let _disk = disk_guard();
        let _global = crate::git_path::global_guard();
        let state = AppState::new();
        let before = state.prefs();
        let program_before = crate::git_path::program();

        // 1) 不存在的路径
        let err = state
            .replace_git_path(Some("D:/definitely/not/here/git.exe".to_string()))
            .expect_err("不存在的路径必须被拒绝");
        assert_eq!(err.code, ErrCode::PathMissing);

        // 2) 目录
        let dir = tempfile::tempdir().expect("tempdir");
        let err = state
            .replace_git_path(Some(dir.path().to_string_lossy().to_string()))
            .expect_err("目录必须被拒绝");
        assert_eq!(err.code, ErrCode::PathMissing);

        // 3) 存在但不是 git
        let fake = dir.path().join("not-git.txt");
        std::fs::write(&fake, b"not git\n").expect("写临时文件");
        let err = state
            .replace_git_path(Some(fake.to_string_lossy().to_string()))
            .expect_err("非 git 文件必须被拒绝");
        assert_eq!(err.code, ErrCode::GitFailed);

        assert_eq!(state.prefs().git_path, before.git_path, "失败不能改偏好（内存）");
        let on_disk = prefs_store::load_from(&prefs_store::prefs_path());
        assert_eq!(on_disk.git_path, before.git_path, "失败不能改偏好（磁盘）");
        assert_eq!(
            crate::git_path::program(),
            program_before,
            "失败不能把全局程序名改成坏路径"
        );
    }

    /// 同款：`window_maximized` 也是后端独占字段（v0.4.11）。
    ///
    /// 前端 `set_prefs` 送回来的那份里没有这个键（反序列化是 `false`），若不保留，
    /// 用户「最大化着退出」之后随便改一次主题就会把它冲成 false —— 下次启动又变回小窗，
    /// 而且查不出来是哪一步抹掉的。
    #[test]
    fn replace_prefs_keeps_backend_owned_window_maximized() {
        let _disk = disk_guard();
        let state = AppState::new();
        // 模拟「关闭窗口时记下：是最大化」
        state
            .update_prefs(|prefs| {
                prefs.window_maximized = true;
            })
            .expect("update_prefs 应成功");

        let incoming = Prefs { theme: "light".to_string(), window_maximized: false, ..Prefs::default() };
        let applied = state.replace_prefs(incoming).expect("set_prefs 应成功");
        assert!(applied.window_maximized, "内存副本必须保留最大化标记");

        let on_disk = prefs_store::load_from(&prefs_store::prefs_path());
        assert!(on_disk.window_maximized, "落盘后仍必须保留（否则重启又变回小窗）");
        assert_eq!(on_disk.theme, "light", "其它字段照常覆盖");
    }

    #[test]
    fn ensure_dir_rejects_missing_path() {
        let err = ensure_dir("D:/definitely/not/here").expect_err("应失败");
        assert_eq!(err.code, crate::error::ErrCode::PathMissing);
    }

    /* ------------- v0.9 T05a：远端 tag 缓存（300s + 30s 负缓存） ------------- */

    #[test]
    fn ttl_windows_are_300s_and_30s() {
        assert_eq!(REMOTE_TAGS_TTL, Duration::from_secs(300), "成功结果 5 分钟");
        assert_eq!(REMOTE_TAGS_NEGATIVE_TTL, Duration::from_secs(30), "失败只缓存 30s");
        // 纯函数判据：边界值算「仍有效」，超一点就算过期
        assert!(fresh(Duration::from_secs(300), REMOTE_TAGS_TTL));
        assert!(!fresh(Duration::from_secs(301), REMOTE_TAGS_TTL));
        assert!(fresh(Duration::from_secs(29), REMOTE_TAGS_NEGATIVE_TTL));
        assert!(!fresh(Duration::from_secs(31), REMOTE_TAGS_NEGATIVE_TTL));
    }

    /// 失败也缓存：连续两次失败查询，第二次不该再打网络。
    ///
    /// 「不打网络」在命令层的表现就是 `remote_tags_failed` 为 true ——
    /// `get_remote_tags` 在它命中时直接回 `ok:false`（不起进程、不发请求）。
    #[test]
    fn negative_cache_short_circuits_retries() {
        let state = AppState::new();
        let repo = "D:/cache-test/repo";

        // 一开始：既没有结果也没有失败记录
        assert!(state.cached_remote_tags(repo).is_none());
        assert!(!state.remote_tags_failed(repo));

        state.store_remote_tags_failure(repo);
        assert!(state.remote_tags_failed(repo), "30s 内应当命中负缓存");
        assert!(state.cached_remote_tags(repo).is_none(), "失败不能被当成空结果");

        // 后来查成功了 → 失败标记必须让位（否则「刚恢复网络仍然显示查不到」）
        state.store_remote_tags(repo, &["v1".to_string()]);
        assert!(!state.remote_tags_failed(repo));
        assert_eq!(state.cached_remote_tags(repo), Some(vec!["v1".to_string()]));

        // 主动失效（fetch/push 之后）两种条目都要被清掉
        state.invalidate_remote_tags(repo);
        assert!(state.cached_remote_tags(repo).is_none());
        assert!(!state.remote_tags_failed(repo));
        assert_eq!(state.remote_tags_cache_len(), 0);
    }

    #[test]
    fn path_normalization_applies_to_the_cache_key() {
        let state = AppState::new();
        state.store_remote_tags("D:/Repo", &["v1".to_string()]);
        // 尾斜杠在所有平台都会被归一化掉
        assert_eq!(state.cached_remote_tags("D:/Repo/"), Some(vec!["v1".to_string()]));
        // 大小写归一化只在 **Win / macOS** 发生（`normalize_path` 读 `CASE_INSENSITIVE_PATHS`）；
        // 这正是 APFS 的事实，所以 mac 上 `d:/repo` 也命中同一个缓存键 —— 断言仍留在 Windows
        // 分支里，是因为本机 CI 只有 Windows，mac 那一支由 `prefs::tests` 的参数化用例覆盖。
        #[cfg(windows)]
        assert_eq!(state.cached_remote_tags("d:/repo"), Some(vec!["v1".to_string()]));
    }
}
