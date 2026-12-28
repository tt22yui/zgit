/**
 * ZGit · IPC 层：后端 105 条命令的类型化 `invoke` 封装 + 统一错误归一化
 *
 * 约定（架构文档 §A3）：
 * - 每条函数与 `src-tauri/src/init/app.rs` 里 `generate_handler![]` 注册的命令同名（snake_case）；
 * - 所有 reject 一律经 `normalizeError()` 转成 `AppError`，组件只 `switch (err.code)`；
 * - 入参保持 camelCase，Tauri 2 会自动映射到 Rust 的 snake_case 形参。
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { AppError, normalizeError } from './err';
import type {
  BranchDeletePreview,
  BranchSet,
  ConflictVersions,
  CredentialCheck,
  CredentialMeta,
  DeviceCodeInfo,
  DevicePollInfo,
  CredentialProbe,
  DataDirInfo,
  RemoteTags,
  CommitDetail,
  CommitResult,
  DiffPayload,
  DiffWindowRequest,
  DiffWindowResult,
  FilePreview,
  ForcePushPlan,
  ForceUpdatePlan,
  GitProbe,
  GitIdentity,
  LogPage,
  MergePreview,
  MergeResult,
  OpState,
  Prefs,
  PushContext,
  RecentRepo,
  RepoSnapshot,
  LogLevel,
  ResetMode,
  ShellKind,
  Stash,
  StashDetail,
  StashPopResult,
  StashPushResult,
  SystemCredential,
  StatusSnapshot,
  SyncOutcome,
  TabsSession,
  ToolProbeRequest,
  ToolProbeResult,
  UndoCommitResult,
  UpdateAllReport,
  UpdateInfo,
  UpdateProgress,
} from './types';

/**
 * 统一的 invoke 包装：把任何异常归一化为 `AppError`。
 * 这是整个前端**唯一**允许直接调用 `invoke` 的地方。
 */
async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw normalizeError(e);
  }
}

/** 供极少数需要拿到原始错误的场景（例如日志）复用。 */
export { AppError };

/* ==================== 1~5：环境 / 偏好 / 最近仓库 ==================== */

/** #1 `probe_git` —— 探测 git 是否可用（R-1）。失败不报错，返回 `found:false`。 */
export function probeGit(): Promise<GitProbe> {
  return call<GitProbe>('probe_git');
}

/** #2 `get_prefs` —— 读取 `%APPDATA%/zgit/prefs.json`（主题 / 最近仓库 / 分页大小）。 */
export function getPrefs(): Promise<Prefs> {
  return call<Prefs>('get_prefs');
}

/** #3 `set_prefs` —— 覆盖写入偏好。 */
export function setPrefs(prefs: Prefs): Promise<void> {
  return call<void>('set_prefs', { prefs });
}

/** #4 `list_recent_repos` —— 最近打开列表（`exists` 实时探测，`dirty` 未知时为 null）。 */
export function listRecentRepos(): Promise<RecentRepo[]> {
  return call<RecentRepo[]>('list_recent_repos');
}

/**
 * #60 `get_tabs_session` —— 读标签页会话（`prefs.json` 的 `tabsSession`）。
 *
 * 没有会话时后端返回 `null` —— 调用方据此决定是否走 `localStorage` 迁移。
 * 不抛错（读盘异常的降级在 Rust 侧已经做完了）；这里仍可能因为 IPC 本身失败而 reject。
 */
export function getTabsSession(): Promise<TabsSession | null> {
  return call<TabsSession | null>('get_tabs_session');
}

/**
 * #61 `set_tabs_session` —— 覆盖标签页会话（`null` 清空）。
 *
 * 后端只改这一个字段（不碰 `recentRepos`），值没变时不会落盘。
 * 这条命令会被 200ms debounce 之后高频调用，调用方通常不需要等它。
 */
export function setTabsSession(session: TabsSession | null): Promise<void> {
  return call<void>('set_tabs_session', { session });
}

/**
 * #42 `set_ssh_key` —— 指定 SSH 私钥（`''` = 恢复系统的 `~/.ssh` 默认查找）。
 *
 * 后端会校验「文件存在 + 内容像私钥」，不通过会抛 `PATH_MISSING` / `GIT_FAILED`。
 * 成功后立刻对所有 git 子进程生效，不必重启。
 */
/**
 * #86 `set_git_path` —— 指定 Git 可执行文件（`''` = 恢复默认，走 PATH）。
 *
 * 后端会校验「是个文件 + `--version` 跑通」，成功后**顺带清掉 git 探测缓存**，
 * 所以调用方拿到返回值后应当再 `bootstrap()` 一次（或直接 `probe_git`）让界面跟上。
 */
export function setGitPath(path: string): Promise<Prefs> {
  const trimmed = path.trim();
  return call<Prefs>('set_git_path', { path: trimmed === '' ? null : trimmed });
}

export function setSshKey(key: string): Promise<Prefs> {
  const trimmed = key.trim();
  return call<Prefs>('set_ssh_key', { key: trimmed === '' ? null : trimmed });
}

/**
 * #43 `test_ssh_key` —— 用指定私钥试连一次远端（`git ls-remote --heads <remote>`）。
 *
 * `repo` 必须是已打开的仓库目录（git 要有工作目录才能解析 remote 名）。
 */
export function testSshKey(path: string, repo: string, remote = 'origin'): Promise<string> {
  return call<string>('test_ssh_key', { path, repo, remote });
}

/**
 * #74 `probe_credential_helper` —— 本机 git 的凭据助手（登录表单下方那句提示的数据源）。
 *
 * **只读**：不改任何 git 配置，不联网。`repo` 为空时后端退回临时目录跑，
 * 读到的是全局 / 系统级配置（clone 场景还没有仓库，只能这么问）。
 * 探测失败不 reject（后端降级成「没配助手」），只有 IPC 本身挂了才会抛。
 */
export function probeCredentialHelper(repo: string | null = null): Promise<CredentialProbe> {
  return call<CredentialProbe>('probe_credential_helper', {
    repo: repo === null || repo.trim() === '' ? null : repo,
  });
}

/**
 * #75 `save_credential` —— 把用户名 / 访问令牌交给系统凭据助手（`git credential approve`）。
 *
 * 不联网（`approve` 只写本地助手），令牌只走 stdin：不进日志、不进错误的 `detail`。
 * `repo` 只作为子进程的工作目录（能顺带命中仓库级 `credential.*` 配置）；
 * clone 场景传父目录，空串则由后端退回临时目录。
 *
 * `protocol` 必须是远端地址里的那个（`http` / `https`）：助手的键是「协议 + 主机」，
 * 传错协议就等于写进一条没人会查的记录。
 *
 * `verified` 是「这枚令牌刚刚被验证过」的声明，只该由**网页授权**那条路传 `true`
 * （后端拿它问过 `GET /user` 才走到这里）。传了它，账号页列表一进去就是「已连接」；
 * 手填 PAT 保持默认 `false`，列表写「未验证」—— 那才是真话。
 */
export function saveCredential(
  repo: string,
  protocol: string,
  host: string,
  username: string,
  password: string,
  verified = false,
): Promise<void> {
  return call<void>('save_credential', { repo, protocol, host, username, password, verified });
}

/**
 * #87 `read_git_identity` —— 全局署名 + 当前仓库的局部覆盖（账号设置弹窗）。
 *
 * `repo` 为空时只读全局值；非空时会额外读该仓库的 `--local` 覆盖，供界面提示。
 */
export function readGitIdentity(repo: string | null = null): Promise<GitIdentity> {
  return call<GitIdentity>('read_git_identity', {
    repo: repo === null || repo.trim() === '' ? null : repo,
  });
}

/** #88 `write_git_identity` —— 写 `git config --global user.name / user.email`。 */
export function writeGitIdentity(name: string, email: string): Promise<GitIdentity> {
  return call<GitIdentity>('write_git_identity', { name, email });
}

/** #89 `list_credentials` —— 账号页的凭据元数据（不含令牌）。 */
export function listCredentials(): Promise<CredentialMeta[]> {
  return call<CredentialMeta[]>('list_credentials');
}

/** #90 `forget_credential` —— 从系统凭据助手删除一条并移除元数据，返回新列表。 */
export function forgetCredential(
  repo: string | null,
  protocol: string,
  host: string,
  username: string,
): Promise<CredentialMeta[]> {
  return call<CredentialMeta[]>('forget_credential', {
    repo: repo === null || repo.trim() === '' ? null : repo,
    protocol,
    host,
    username,
  });
}

/** #91 `check_credential` —— 测试连接（助手是否有记录 + 站点令牌是否有效）。 */
export function checkCredential(
  repo: string | null,
  protocol: string,
  host: string,
  username: string,
): Promise<CredentialCheck> {
  return call<CredentialCheck>('check_credential', {
    repo: repo === null || repo.trim() === '' ? null : repo,
    protocol,
    host,
    username,
  });
}

/**
 * #94 `scan_system_credentials` —— 扫系统凭据库里的 git 记录（账号设置「从系统凭据导入」）。
 *
 * **只读、不联网**：只回答「本机还存着哪些站点」，令牌不会返回前端。
 * `readable: false` 表示凭据管理器里有这个目标名、但读不出内容（换了助手就会这样），
 * 这种行界面上只展示、不许勾选。
 *
 * 只覆盖 Windows 凭据管理器；`store` / `cache` 这类助手扫不到，返回空数组。
 */
export function scanSystemCredentials(repo: string | null = null): Promise<SystemCredential[]> {
  return call<SystemCredential[]>('scan_system_credentials', {
    repo: repo === null || repo.trim() === '' ? null : repo,
  });
}

/**
 * #95 `import_system_credentials` —— 把选中的站点补进元数据表，返回新列表。
 *
 * 只写元数据，**不动凭据本身**（令牌本来就躺在助手那）；后端会重扫一次确认这条还在，
 * 所以传错 host 也不会凭空造出一条记录。写进去的状态是「未验证」。
 */
export function importSystemCredentials(hosts: string[]): Promise<CredentialMeta[]> {
  return call<CredentialMeta[]>('import_system_credentials', { hosts });
}

/**
 * #92 `github_device_start` —— 申请 GitHub 设备码（登录弹窗「使用网页授权」第一步）。
 *
 * 返回给用户看的 8 位码与要打开的页面；`deviceCode` 留给轮询。
 * 不联网失败会抛 `GIT_FAILED`（常见：OAuth App 没开 Device Flow）。
 */
export function githubDeviceStart(): Promise<DeviceCodeInfo> {
  return call<DeviceCodeInfo>('github_device_start');
}

/**
 * #93 `github_device_poll` —— 问一次「网页上授权好了吗」。
 *
 * `pending` 是**正常**中间态（不是错误），`slow-down` 表示该放慢轮询；
 * 后端把这两者都当正常返回，前端据此继续等，不弹错误框。
 */
export function githubDevicePoll(deviceCode: string): Promise<DevicePollInfo> {
  return call<DevicePollInfo>('github_device_poll', { deviceCode });
}

/**
 * #37 `get_remote_tags` —— 远端有哪些 tag（侧栏「本地」徽标）。
 *
 * 独立于 `get_refs`：这里会打一次网络（`git ls-remote --tags --refs`，后端 5s 超时 + 60s 缓存），
 * 所以**只在需要时调用**（打开仓库 / 刷新 / fetch / pull / push 之后），不跟着 refs 重拉。
 * 失败不会抛错，返回 `{ names: [], ok: false }`。
 */
export function getRemoteTags(path: string): Promise<RemoteTags> {
  return call<RemoteTags>('get_remote_tags', { path });
}

/**
 * #36 `get_data_dir` —— 程序数据目录（便携模式自检）。
 *
 * Windows：便携时 `path` = `<exe 目录>/data`；否则回退 `%APPDATA%/zgit`，`fallbackReason` 给原因。
 * macOS：固定 `~/Library/Application Support/zgit`（`portable` 恒为 false），
 * `fallbackReason` 说明「为什么没用便携目录」或「为什么降级到了临时目录」。
 * 设置 → 关于 用它显示路径并提供「打开目录」。
 */
export function getDataDir(): Promise<DataDirInfo> {
  return call<DataDirInfo>('get_data_dir');
}

/** #62 `get_log_level` —— 当前日志级别。 */
export function getLogLevel(): Promise<LogLevel> {
  return call<LogLevel>('get_log_level');
}

/** #63 `set_log_level` —— 切换日志级别（立刻生效，落盘到 prefs.json）。 */
export function setLogLevel(level: LogLevel): Promise<void> {
  return call<void>('set_log_level', { level });
}

/** #5 `forget_recent_repo` —— 从最近列表移除，返回移除后的列表。 */
export function forgetRecentRepo(path: string): Promise<RecentRepo[]> {
  return call<RecentRepo[]>('forget_recent_repo', { path });
}

/* ==================== 6~7：打开 / 刷新仓库 ==================== */

/** #6 `open_repo` —— 一次完成 R-1/R-2/R-4/R-5/R-6 判定 + 首屏概览（500ms 预算）。 */
export function openRepo(path: string): Promise<RepoSnapshot> {
  return call<RepoSnapshot>('open_repo', { path });
}

/**
 * #7 `refresh_repo` —— 重拉概览（含 worktreeClean / changeCount 回填）。
 *
 * `withStatus = false`（v0.9）时不跑 status：切标签路径用它避免「status 跑两遍」，
 * `changeCount` 由随后的 `getStatus` 回填（`applyStatus` 里一并写回 repo）。
 * 缺省 `null` = 后端默认 true，老后端忽略未知参数，行为与以前一致。
 */
export function refreshRepo(path: string, withStatus: boolean | null = null): Promise<RepoSnapshot> {
  return call<RepoSnapshot>('refresh_repo', { path, withStatus });
}

/* ==================== 31：新建仓库（R-2 补充） ==================== */

/**
 * #31 `init_repo` —— 把一个文件夹变成 Git 仓库（PRD R-2「在此处初始化仓库」）。
 *
 * - 已经是仓库时**幂等**：不报错，直接返回快照（与 `openRepo` 逐字段一致）；
 * - 目标是空目录时执行 `git init`（不加 `-b main`，尊重 `init.defaultBranch`）；
 * - 路径不存在 → `PATH_MISSING`；git 报错 → `GIT_FAILED`（stderr 摘要进 `detail`）；
 * - 与其它写命令一致：后端拿不到写锁时返回 `BUSY`。
 */
export function initRepo(path: string): Promise<RepoSnapshot> {
  return call<RepoSnapshot>('init_repo', { path });
}

/* ==================== 8~13：只读数据 ==================== */

/** #8 `get_refs` —— 本地分支 / 远程分支 / 标签（单次 `for-each-ref`）。 */
export function getRefs(path: string): Promise<BranchSet> {
  return call<BranchSet>('get_refs', { path });
}

/**
 * #9 `get_log` —— 分页历史。
 * `rev` 为空时取 `--all --date-order`；`q` 非空时由 git 做 `--grep` / `--author` 两趟合并。
 *
 * `branch`（v0.9）是「被查看分支的本地名」提示：`rev` 传的是 hash，后端要靠
 * 2~3 次探测才能反查出它属于哪个分支（为了算未推送）。前端在筛选器是本地分支时
 * 直接把名字传下来，后端就 0 探测。`null` = 让后端自己查（老后端忽略该参数）。
 */
export function getLog(
  path: string,
  skip: number,
  limit: number,
  rev: string | null = null,
  q: string | null = null,
  branch: string | null = null,
  /**
   * v0.3.17（计划第 5 条）：单文件历史的目标路径（**相对仓库根**）。
   * 给定时后端只返回「碰过这个文件」的提交（`git log --follow -- <path>`）；
   * `null` = 不加路径过滤，行为与改动前逐字一致。
   */
  filePath: string | null = null,
): Promise<LogPage> {
  return call<LogPage>('get_log', { path, skip, limit, rev, q, branch, filePath });
}

/**
 * #10 `get_status` —— `status --porcelain=v2 --branch -z`（大仓库自动 `-uno` 降级）。
 *
 * `forceFull = true`：强制跑完整 status 并清除该仓库的降级标记
 * （R-10 变更页顶部提示条「点此显示」用）。
 *
 * `fast = true`（v0.9）：跳过行数统计（`add`/`del` 为 null、`countsPending = true`），
 * probe 路径用它把 `3+N` 个进程降到 1 个；行数由随后的 full 补齐。
 */
export function getStatus(
  path: string,
  forceFull: boolean | null = null,
  fast: boolean | null = null,
): Promise<StatusSnapshot> {
  return call<StatusSnapshot>('get_status', { path, forceFull, fast });
}

/**
 * #9b `get_commit_total` —— 当前分支 HEAD 可达的提交总数（v1.2.12 状态栏「共 M 个提交」）。
 *
 * 只读、不取写锁；空仓库 / 取不到后端给 0 而不是报错。`git rev-list --count HEAD`
 * 是 O(全量提交)，调用方（store）按 HEAD 缓存，只在 HEAD 变化时重查。
 */
export function getCommitTotal(path: string): Promise<number> {
  return call<number>('get_commit_total', { path });
}

/** #11 `get_commit_detail` —— 单个提交的元信息 + 变更文件清单。 */
export function getCommitDetail(path: string, hash: string): Promise<CommitDetail> {
  return call<CommitDetail>('get_commit_detail', { path, hash });
}

/** #12 `get_stash_list` —— 贮藏列表（含文件数与来源分支）。 */
export function getStashList(path: string): Promise<Stash[]> {
  return call<Stash[]>('get_stash_list', { path });
}

/** #13 `get_stash_detail` —— 单条贮藏详情 + 文件清单。 */
export function getStashDetail(path: string, index: number): Promise<StashDetail> {
  return call<StashDetail>('get_stash_detail', { path, index });
}

/**
 * #13b `read_file_preview` —— 读一个文件的**内容预览**（v0.3.1）。
 *
 * `staged = true` 读 index 里的那份（`git cat-file blob :<path>`），
 * `false` 读工作区磁盘上的那份 —— 两者可能不同，这正是「已暂存 / 未暂存」
 * 两个框各自预览的意义。
 *
 * 「读不出来」（不存在 / 没权限 / 二进制 / 太大）**不是错误**：后端返回
 * `{ kind: 'blocked', reason, message }`，界面按 `reason` 选图标。这里只有
 * 传输层 / 仓库路径问题才会 reject。
 */
export function readFilePreview(
  path: string,
  filePath: string,
  staged: boolean,
): Promise<FilePreview> {
  return call<FilePreview>('read_file_preview', { path, filePath, staged });
}

/* ==================== 14~15：diff 窗口 ==================== */

/**
 * #14 `open_diff_window` —— 构造数据并打开**唯一的**对比窗口。
 *
 * - 窗口已存在 → 后端只发 `diff:open` 事件并提权前台，返回 `tabId`（不新建窗口）；
 * - 同一 `(path, source, object)` 重复打开 → 不新增标签，返回已有 `tabId`；
 * - `windowOpened=false` 不是错误：前端用返回的 `payload` 渲染应用内浮层。
 */
export function openDiffWindow(req: DiffWindowRequest): Promise<DiffWindowResult> {
  return call<DiffWindowResult>('open_diff_window', { req });
}

/** #15a `get_diff_tabs` —— 对比窗口首帧取全部标签（按打开顺序）。 */
export function getDiffTabs(): Promise<DiffPayload[]> {
  return call<DiffPayload[]>('get_diff_tabs');
}

/**
 * #15b `close_diff_tab` —— 关闭窗口内的一个标签。
 *
 * 返回 `true` 表示注册表已空、Rust 侧已连带关窗（前端不用再做跳转）。
 */
export function closeDiffTab(tabId: string): Promise<boolean> {
  return call<boolean>('close_diff_tab', { tabId });
}

/**
 * #15c `set_diff_ws` —— 切换某个标签的「忽略空白」，按 `git diff -w` 重算并回新数据。
 *
 * 为什么必须走 IPC：`-w` 会改变 hunk 头行号与改动段数量（工具条的计数就是段数），
 * 前端藏行只能藏掉看得见的部分。
 */
export function setDiffWs(tabId: string, ignoreWs: boolean): Promise<DiffPayload> {
  return call<DiffPayload>('set_diff_ws', { tabId, ignoreWs });
}

/**
 * #15d `set_diff_full` —— 切换某个标签的「全文件」，按 `git diff -U999999` 重算并回新数据。
 *
 * 默认就是开启的（后端 `#[serde(default = "default_true")]`）；传 `false` 退回 git 的 ±3 行上下文。
 * 注意返回值里的 `fullContext` 可能是 `false` —— 大文件越过行数上限时后端会自动降级。
 */
export function setDiffFull(tabId: string, fullContext: boolean): Promise<DiffPayload> {
  return call<DiffPayload>('set_diff_full', { tabId, fullContext });
}

/* ==================== 16~19：暂存区 ==================== */

/** #16 `stage_file` —— `git add -- <file>`，返回最新 status。 */
export function stageFile(path: string, filePath: string): Promise<StatusSnapshot> {
  return call<StatusSnapshot>('stage_file', { path, filePath });
}

/** #17 `unstage_file` —— `git restore --staged -- <file>`。 */
export function unstageFile(path: string, filePath: string): Promise<StatusSnapshot> {
  return call<StatusSnapshot>('unstage_file', { path, filePath });
}

/**
 * #16b `stage_files` —— 批量暂存：后端一次 `git add -- <paths…>` + 一次 status。
 *
 * 多选 / 目录右键必须走这条：逐个调 `stageFile` 等于每个文件一次 `git add`
 * **加一次 `git status -uall`**，几百个改动时是分钟级的卡顿。
 */
export function stageFiles(path: string, files: string[]): Promise<StatusSnapshot> {
  return call<StatusSnapshot>('stage_files', { path, files });
}

/** #17b `unstage_files` —— 批量取消暂存（`git restore --staged -- <paths…>`）。 */
export function unstageFiles(path: string, files: string[]): Promise<StatusSnapshot> {
  return call<StatusSnapshot>('unstage_files', { path, files });
}

/** #18 `stage_all` —— `git add -A`。 */
export function stageAll(path: string): Promise<StatusSnapshot> {
  return call<StatusSnapshot>('stage_all', { path });
}

/** #19 `unstage_all` —— `git restore --staged .`。 */
export function unstageAll(path: string): Promise<StatusSnapshot> {
  return call<StatusSnapshot>('unstage_all', { path });
}

/* ==================== 20~25：提交与同步 ==================== */

/** #20 `commit` —— 信息经 stdin（`git commit -F -`），只提交已暂存文件。 */
export function commit(path: string, message: string): Promise<CommitResult> {
  return call<CommitResult>('commit', { path, message });
}

/** #21 `fetch` —— `git fetch --all --prune`。 */
export function fetch(path: string): Promise<SyncOutcome> {
  return call<SyncOutcome>('fetch', { path });
}

/** #22 `pull` —— `git pull --ff-only`。 */
export function pull(path: string): Promise<SyncOutcome> {
  return call<SyncOutcome>('pull', { path });
}

/**
 * #22b `pull_rebase` —— `git pull --rebase`（工具栏「拉取」菜单里的「变基更新」）。
 *
 * 与 `pull` 的差别只在本地有提交时：`--ff-only` 做不到，这条会把本地提交重放到远端
 * 最新之上（线性历史，但本地提交的 hash 会变）。冲突时后端回 `OPERATION_CONFLICT`
 * —— 那时仓库**停在 rebase 中间态**，用户还得自己 `git rebase --continue`。
 */
export function pullRebase(path: string): Promise<SyncOutcome> {
  return call<SyncOutcome>('pull_rebase', { path });
}

/**
 * #22c `pull_merge` —— `git pull --no-rebase`（工具栏「拉取」菜单里的「合并更新」）。
 *
 * 与 `pullRebase` 处理的是同一个局面（本地和远端都有新提交），只是解法不同：
 * 真合并（多一条合并提交，历史变分叉再汇合），**本地提交的 hash 一个都不变**。
 * 冲突时同样回 `OPERATION_CONFLICT` —— 仓库停在合并中间态（`MERGE_HEAD` 还在），
 * 收尾是「解决冲突后 `git commit`」而不是 `--continue`。
 */
export function pullMerge(path: string): Promise<SyncOutcome> {
  return call<SyncOutcome>('pull_merge', { path });
}

/**
 * #23 `push` —— 有 upstream 时 `git push`。
 *
 * 无 upstream（R-5 首次推送）时后端自动走 `git push -u <remote> <branch>`，
 * 并在返回的 `upstreamCreated` 上标记，前端据此在 toast 里说明已关联 upstream。
 * `hasRemote=false` → `NO_REMOTE`；非快进 → `NON_FAST_FORWARD`。
 */
export function push(path: string): Promise<SyncOutcome> {
  return call<SyncOutcome>('push', { path });
}

/** #24 `update_branch` —— 不切换分支，把指定分支快进到 upstream（P0-10）。 */
export function updateBranch(path: string, branch: string): Promise<SyncOutcome> {
  return call<SyncOutcome>('update_branch', { path, branch });
}

/** #25 `update_all_branches` —— 先 `fetch --all --prune`，再逐分支快进。 */
export function updateAllBranches(path: string): Promise<UpdateAllReport> {
  return call<UpdateAllReport>('update_all_branches', { path });
}

/**
 * #25b `prepare_force_update` —— 强制更新的第一步：`fetch` + 算清「会丢什么」。
 *
 * 只读语义（什么都不改），但会打一次网络（要先刷新 `@{u}` 才数得准）。
 */
export function prepareForceUpdate(path: string): Promise<ForceUpdatePlan> {
  return call<ForceUpdatePlan>('prepare_force_update', { path });
}

/**
 * #25c `force_update` —— 强制更新的第二步：内部再 `fetch` 一次，然后
 * `git reset --hard @{u}`。**不 clean**：未跟踪文件保留。
 */
export function forceUpdate(path: string): Promise<SyncOutcome> {
  return call<SyncOutcome>('force_update', { path });
}

/* ============ v0.3.18：推送上下文 / 关联远端 / 强制推送 ============ */

/**
 * #25d `push_context` —— 推送按钮的数据源。
 *
 * **只读、不打网络**（后端连 `fetch` 都不跑），所以它挂在每个推送相关动作之后
 * 刷新按钮状态也不会让界面卡；后端也不拿写锁。
 *
 * 永远成功：没 remote / detached / 空仓库都回降级后的对象，由 `state` 说明情况。
 */
export function pushContext(path: string): Promise<PushContext> {
  return call<PushContext>('push_context', { path });
}

/**
 * #25e `set_upstream` —— 建立本地分支与远端分支的关联（工具栏「关联远端」）。
 *
 * `upstream` 省略时后端按 `<remote>/<branch>` 补全；`branch` 省略时用当前分支。
 * 已经是这个上游时**幂等**：直接成功，不再跑任何写命令。
 */
export function setUpstream(
  path: string,
  branch?: string,
  upstream?: string,
): Promise<SyncOutcome> {
  return call<SyncOutcome>('set_upstream', {
    path,
    branch: branch ?? null,
    upstream: upstream ?? null,
  });
}

/**
 * #25f `prepare_force_push` —— 强推第一步：`fetch` 之后算清「远端会丢什么」。
 *
 * 与 `prepareForceUpdate` 是镜像关系：那个算「远端会覆盖掉我什么」。
 * 后端持 `Fetch` 写锁，界面文案因此是「获取中…」。
 */
export function prepareForcePush(path: string): Promise<ForcePushPlan> {
  return call<ForcePushPlan>('prepare_force_push', { path });
}

/**
 * #25g `force_push` —— 强推第二步：`--force-with-lease=<ref>:<expect>` 覆盖远端。
 *
 * `expectRemoteHead` 必须是**用户在弹窗里看到的那个远端 hash**：远端在确认之后
 * 又被改过时 lease 不匹配，后端回 `LEASE_OUTDATED`（不是 `NON_FAST_FORWARD`）。
 *
 * `targetBranch` 是**远端**那条分支的短名（`ForcePushPlan.targetBranch` 或
 * `PushContext.targetBranch`）。**不要传当前分支名顶替**：本地 `main` 关联到
 * `origin/dev` 时，顶替会让这次强推去动 `origin/main`。
 *
 * `pushSha` 非空表示「把远端恢复到这个旧提交」。
 */
export function forcePush(
  path: string,
  expectRemoteHead: string,
  targetBranch: string,
  pushSha?: string,
): Promise<SyncOutcome> {
  return call<SyncOutcome>('force_push', {
    path,
    expectRemoteHead,
    targetBranch,
    pushSha: pushSha ?? null,
  });
}

/* ==================== 26~30：分支 / 贮藏 / 本机打开 ==================== */

/** #26 `checkout_branch` —— `git switch <branch>`。 */
export function checkoutBranch(path: string, branch: string): Promise<void> {
  return call<void>('checkout_branch', { path, branch });
}

/** #27 `create_branch` —— `git switch -c <name> [base]`。 */
export function createBranch(path: string, name: string, base: string | null = null): Promise<void> {
  return call<void>('create_branch', { path, name, base });
}

/* ============ v0.6：侧栏右键（标签 4 条 + 分支 3 条，见 RefContextMenu） ============ */

/** #44 `checkout_tag` —— 检出标签（结果是游离 HEAD）。 */
export function checkoutTag(path: string, tag: string): Promise<void> {
  return call<void>('checkout_tag', { path, tag });
}

/** #45 `push_tag` —— 把标签推到远端。 */
export function pushTag(path: string, tag: string, remote = 'origin'): Promise<void> {
  return call<void>('push_tag', { path, tag, remote });
}

/**
 * `override_tag` —— 用本地标签覆盖远端同名标签（`git push --force`）。
 *
 * 只服务 `TAG_EXISTS_SAME_COMMIT`：后端执行前会重新核对远端，只有两边指向同一提交
 * 才放行；远端若已指向别的提交则回 `TAG_EXISTS_OTHER_COMMIT`。
 */
export function overrideTag(path: string, tag: string, remote = 'origin'): Promise<void> {
  return call<void>('override_tag', { path, tag, remote });
}

/**
 * #45b `push_all` —— 推送**当前分支的提交 + 全部本地标签**（工具栏「推送所有」）。
 *
 * 与 #23 `push` 的差别：顺带把标签推上去；与 `--all` 的差别：不碰其他分支。
 * 返回 `SyncOutcome`（`kind: 'pushAll'`，`commitCount` = 本次推送的提交数，
 * `updatedCount` = 本次新增的标签数）。
 */
export function pushAll(path: string): Promise<SyncOutcome> {
  return call<SyncOutcome>('push_all', { path });
}

/** #46 `delete_tag` —— 删除本地标签（不碰远端）。 */
export function deleteTag(path: string, tag: string): Promise<void> {
  return call<void>('delete_tag', { path, tag });
}

/** #47 `delete_remote_tag` —— 删除远端标签（本地那份保留）。 */
export function deleteRemoteTag(path: string, tag: string, remote = 'origin'): Promise<void> {
  return call<void>('delete_remote_tag', { path, tag, remote });
}

/** #48 `rename_branch` —— 重命名本地分支（当前分支也能改，不切换）。 */
export function renameBranch(path: string, from: string, to: string): Promise<void> {
  return call<void>('rename_branch', { path, from, to });
}

/** #49 `delete_branch` —— 删除本地分支；`force=false` 时未合并的分支会被拒绝。 */
export function deleteBranch(path: string, name: string, force = false): Promise<void> {
  return call<void>('delete_branch', { path, name, force });
}

/**
 * v1.0 `branch_delete_preview` —— 删之前问一句「这条分支有几个提交还没进当前 HEAD」。
 *
 * 只读，可在弹窗打开时随时调。`unmerged > 0` 就是 `git branch -d` 会拒绝的那种分支，
 * 弹窗据此只给「强制删除」一档。
 */
export function branchDeletePreview(path: string, name: string): Promise<BranchDeletePreview> {
  return call<BranchDeletePreview>('branch_delete_preview', { path, name });
}

/**
 * v1.0 `delete_remote_branch` —— `git push <remote> :refs/heads/<branch>`。
 *
 * **必须先删本地再调这条**（顺序错会留下「远端没了、本地还在」的中间态）。
 */
export function deleteRemoteBranch(path: string, remote: string, branch: string): Promise<void> {
  return call<void>('delete_remote_branch', { path, remote, branch });
}

/** #50 `checkout_remote_branch` —— 检出远程分支（本地没有就建跟踪分支）。 */
export function checkoutRemoteBranch(path: string, remoteRef: string): Promise<void> {
  return call<void>('checkout_remote_branch', { path, remoteRef });
}

/* ============ v0.7：历史列表右键（提交级 9 条，见 CommitContextMenu） ============ */

/**
 * #51 `create_tag` —— 在指定提交上打标签：有说明 → 附注标签，没说明 → 轻量标签。
 *
 * `message` 只在真的有内容时才进载荷：空说明时发出去的参数跟改之前**逐字相同**
 * （`{ path, tag, rev }`），轻量路径不受任何影响，也不必让后端分辨 `null` 与缺省。
 */
export function createTag(
  path: string,
  tag: string,
  rev: string,
  message?: string,
): Promise<void> {
  return call<void>('create_tag', message ? { path, tag, rev, message } : { path, tag, rev });
}

/**
 * #52 `create_patch` —— 把一条或多条提交导出成补丁到 `dir`。
 *
 * `revs` 是提交 hash 列表（**列表行序：新 → 旧**），后端按时间旧→新输出；
 * 连续线性区间走一次 `format-patch <oldest>^..<newest>`，否则逐条 `-1` 导出。
 * 返回**文件名**列表（不含目录），前端用来拼「已导出」提示。
 */
export function createPatch(path: string, revs: string[], dir: string): Promise<string[]> {
  return call<string[]>('create_patch', { path, revs, dir });
}

/**
 * #53 `revert_commit` —— `git revert --no-edit <hash>...`；冲突时返回 `OPERATION_CONFLICT`。
 *
 * `hashes` 按要回滚的顺序传（新 → 旧），中途冲突会停在半路，由用户决定继续或放弃。
 */
export function revertCommit(path: string, hashes: string[]): Promise<void> {
  return call<void>('revert_commit', { path, hashes });
}

/**
 * #54 `reset_to` —— `git reset --mixed|--hard <hash>`（v0.3.1：模式由弹窗里选）。
 *
 * `mixed` 保留工作区（差异变成「未暂存」），`hard` 连工作区一起丢弃。
 * 后端**不再**因为工作区脏而拒绝 —— 后果由弹窗里的那句红字负责讲清。
 */
export function resetTo(path: string, hash: string, mode: ResetMode): Promise<void> {
  return call<void>('reset_to', { path, hash, mode });
}

/**
 * #54b `undo_last_commit` —— 撤销最近一次提交（`git reset --soft HEAD^`）。
 *
 * 改动退回**暂存区**、工作区文件不动；初始提交会以 `GIT_FAILED` 报错。
 */
export function undoLastCommit(path: string): Promise<UndoCommitResult> {
  return call<UndoCommitResult>('undo_last_commit', { path });
}

/** #55 `checkout_commit` —— `git checkout <hash>`（结果是游离 HEAD）。 */
export function checkoutCommit(path: string, hash: string): Promise<void> {
  return call<void>('checkout_commit', { path, hash });
}

/**
 * #56 `amend_message` —— 改写某条提交的说明文字。
 *
 * `hash` 是 HEAD 时后端直接 `git commit --amend`；是祖先时
 * 「detach → amend → rebase --onto」重放后缀（工作区必须干净、后缀里不能有 merge）。
 */
export function amendMessage(path: string, hash: string, message: string): Promise<void> {
  return call<void>('amend_message', { path, hash, message });
}

/**
 * #60 `commit_message` —— 读一条提交的**完整**提交信息（`%B`：标题 + 正文）。
 *
 * 列表里的 `Commit.msg` 只有标题；「修改提交信息」弹窗必须拿全文回填，
 * 否则保存时正文会被 `--amend -m` 静默截掉。
 */
export function commitMessage(path: string, rev: string): Promise<string> {
  return call<string>('commit_message', { path, rev });
}

/** #57 `cherry_pick` —— `git cherry-pick <hash>...`（多提交按传入顺序依次拣选）。 */
export function cherryPick(path: string, hashes: string[]): Promise<void> {
  return call<void>('cherry_pick', { path, hashes });
}

/**
 * #57b `squash_commits` —— 把选中的连续提交压缩成一条新提交。
 *
 * `hashes` 按列表行序（新 → 旧）；后端校验「最新一条是 HEAD、连续线性、未推送、
 * 不含根提交」，落地是 `reset --soft <oldest>^` 再 `commit -m <message>`。
 */
export function squashCommits(path: string, hashes: string[], message: string): Promise<void> {
  return call<void>('squash_commits', { path, hashes, message });
}

/** #58 `merge_commit` —— `git merge --no-edit <hash>`。 */
export function mergeCommit(path: string, hash: string): Promise<void> {
  return call<void>('merge_commit', { path, hash });
}

/**
 * #72 `merge_preview` —— 合并前算双方差额（只读，不取写锁）。
 *
 * `name` 是侧栏里的分支名：本地 `feat` / 远端 `origin/feat`（后端按 `refs/heads/`
 * 再 `refs/remotes/` 的顺序找）。
 */
export function mergePreview(path: string, name: string): Promise<MergePreview> {
  return call<MergePreview>('merge_preview', { path, name });
}

/**
 * #73 `merge_branch` —— `git merge --no-edit <branch>`（带写锁）。
 *
 * 与 #58 的区别：按**分支名**合，提交标题留 `Merge branch 'feat'`（而不是
 * `Merge commit '<40 位 hash>'`）；`upToDate` / 冲突都不会 reject ——
 * `upToDate` 是正常返回，冲突会 reject 成 `OPERATION_CONFLICT`（仓库停在合并中间）。
 */
export function mergeBranch(path: string, name: string): Promise<MergeResult> {
  return call<MergeResult>('merge_branch', { path, name });
}

/** #59 `rebase_onto` —— `git rebase <hash>`。 */
export function rebaseOnto(path: string, hash: string): Promise<void> {
  return call<void>('rebase_onto', { path, hash });
}

/** #28 `stash_push` —— `git stash push -u -m <msg>`。 */
export function stashPush(path: string, message: string): Promise<StashPushResult> {
  return call<StashPushResult>('stash_push', { path, message });
}

/** #29 `stash_pop` —— `git stash pop stash@{n}`；冲突时贮藏保留（R-8）。 */
export function stashPop(path: string, index: number): Promise<StashPopResult> {
  return call<StashPopResult>('stash_pop', { path, index });
}

/** `stash_apply` —— `git stash apply stash@{n}`：恢复但**保留**贮藏。 */
export function stashApply(path: string, index: number): Promise<StashPopResult> {
  return call<StashPopResult>('stash_apply', { path, index });
}

/** `stash_drop` —— `git stash drop stash@{n}`。 */
export function stashDrop(path: string, index: number): Promise<void> {
  return call<void>('stash_drop', { path, index });
}

/** `stash_clear` —— `git stash clear`，清空全部贮藏。 */
export function stashClear(path: string): Promise<void> {
  return call<void>('stash_clear', { path });
}

/** `stash_rename` —— 重命名贮藏（后端重建 commit，**改名后会移到 `stash@{0}`**）。 */
export function stashRename(path: string, index: number, message: string): Promise<void> {
  return call<void>('stash_rename', { path, index, message });
}

/**
 * #30 `open_in_shell` —— 资源管理器 / 终端 / 编辑器（P0-12、R-9）。
 *
 * v0.3.17（三段式）：`kind` 多了 `'reveal'` / `'openFile'` 两个**文件类**取值，
 * `path` 指向文件而不是目录（后端 `shell::open` 的存在性判据按 kind 分叉）。
 * 命令签名与入参结构一个字没变 —— 只是既有枚举多两档，没有新增 IPC 命令。
 */
export function openInShell(path: string, kind: ShellKind, program: string | null = null): Promise<void> {
  return call<void>('open_in_shell', { path, kind, program });
}

/* ==================== 32~35：v0.3 新增能力 ==================== */

/**
 * #32 `restore_files` —— 放弃选中文件的更改。
 *
 * 后端把「已跟踪」与「未跟踪」分开处理：前者 `restore --source=HEAD --staged --worktree`，
 * 后者 `clean -f -d -- <paths>`；返回最新 `StatusSnapshot`。
 */
export function restoreFiles(path: string, files: string[]): Promise<StatusSnapshot> {
  return call<StatusSnapshot>('restore_files', { path, files });
}

/** #33 `stash_push_paths` —— 按路径贮藏（`stash push -u -m <msg> -- <paths>`）。 */
export function stashPushPaths(
  path: string,
  files: string[],
  message: string,
): Promise<StashPushResult> {
  return call<StashPushResult>('stash_push_paths', { path, files, message });
}

/**
 * #34 `ignore_paths` —— 忽略文件 / 后缀并停止跟踪。
 *
 * `files` 与 `exts` 二选一非空（也可同时给）。磁盘文件**不动**，只写 `.gitignore` + `rm --cached`。
 */
export function ignorePaths(
  path: string,
  files: string[],
  exts: string[],
): Promise<StatusSnapshot> {
  return call<StatusSnapshot>('ignore_paths', { path, files, exts });
}

/**
 * #35 `clone_repo` —— 克隆仓库。
 *
/**
 * `parentDir` 是**父目录**，目标目录名由后端从地址解析；成功后进「最近仓库」并返回快照。
 *
 * `mergeNonEmpty`：目标目录存在且非空时怎么办。
 * - `false`（默认）→ 后端返回 `TARGET_NOT_EMPTY`，前端弹确认，让用户决定；
 * - `true` → 走合并式克隆（clone 到临时目录 → 同名保留本地 → 挪 `.git`），
 *   因为 `git clone` 自己拒绝非空目标，这一步是应用层合成的。
 */
export function cloneRepo(
  url: string,
  parentDir: string,
  mergeNonEmpty = false,
): Promise<RepoSnapshot> {
  return call<RepoSnapshot>('clone_repo', { url, parentDir, mergeNonEmpty });
}

/* ==================== 38~41：自动更新 ==================== */
// 清单与载荷放在 GitHub Releases 上，Rust 侧直接发 HTTP；
// 前端只负责触发和展示。**绝不在后台自动下载安装** —— 用户点了才动。

/**
 * #38 `app_version` —— 程序版本（编译期 `CARGO_PKG_VERSION`）。
 *
 * 状态栏与「设置 → 关于」都用它：前端不再写死版本号（写死过 `v0.1.0`，
 * 实际版本早就不是它了）。
 */
export function appVersion(): Promise<string> {
  return call<string>('app_version');
}

/**
 * #42 `probe_tools` —— 「工具」页：一次批量问「本机装了什么」（v1.3）。
 *
 * 为什么是**一条**命令而不是三个 `probe_editor` / `probe_files_mgr` / `probe_shell`：
 * 设置页一打开就要知道三组的结果，拆成三条只会多两次 IPC 往返与三份几乎相同的
 * 错误处理。请求里带着候选表（前端是唯一真相源），后端只做「碰盘 + 逐条回答」。
 *
 * 永远不 reject（后端保证）：探不到就是 `path: ''`。「没装某个编辑器」是正常结论，
 * 不是错误 —— 让它抛错会让设置页因为一个没装的 Sublime 而整页空白。
 */
export function probeTools(items: ToolProbeRequest[]): Promise<ToolProbeResult[]> {
  return call<ToolProbeResult[]>('probe_tools', { items });
}

/**
 * #39 `check_update` —— 立即查一次。返回 `null` 表示已经是最新版本。
 *
 * 网络不通 / 仓库还没发过带清单的版本时**抛错**（调用方决定是静默还是提示）；
 * 只有用户主动打开「设置 → 关于」才会调这里，启动时不再自动探测。
 */
export async function checkUpdate(): Promise<UpdateInfo | null> {
  try {
    return await call<UpdateInfo | null>('check_update');
  } catch (e) {
    throw liftUpdateError(e);
  }
}

/**
 * #40 `install_update` —— 下载 + 校验 + 起替换器。成功返回新版本号。
 *
 * 返回后**必须**紧接着调 `quitApp`：替换器在等本进程退出，退出它才换位。
 * 前端的做法是先播 1 秒左右的「正在重启」提示再退出，否则窗口会凭空消失。
 */
export async function installUpdate(): Promise<string> {
  try {
    return await call<string>('install_update');
  } catch (e) {
    throw liftUpdateError(e);
  }
}

/**
 * 更新链路的命令（`check_update` / `install_update`）在 Rust 侧返回 `Result<_, String>`，
 * reject 出来的是**已经面向用户的中文原因**（超时 / 连不上 / 校验失败…）。
 *
 * 但 `normalizeError` 会把纯字符串降级成 `AppError('GIT_FAILED', '操作失败', 原文)`，
 * 原文只进 `detail`，而 `errorText` 只读 `message` → 最后的 toast 显示成
 * 「git 命令执行失败」，真正的原因一个字都看不见。更新和 git 无关，这里把原文提回主文案。
 */
function liftUpdateError(err: unknown): AppError {
  const appErr = err instanceof AppError ? err : normalizeError(err);
  if (appErr.message === '操作失败' && appErr.detail !== null && appErr.detail.trim() !== '') {
    return new AppError(appErr.code, appErr.detail);
  }
  return appErr;
}

/**
 * 订阅更新下载进度（`update:progress`）。
 *
 * 只在 `install_update` 执行期间有事件：每搬 256KB 一条，最后一条是 `verify`。
 * 非 Tauri 环境静默降级（返回空取消函数），和 `onUpdateAvailable` 同款处理。
 */
export function onUpdateProgress(handler: (progress: UpdateProgress) => void): () => void {
  let unlisten: (() => void) | undefined;
  let dropped = false;
  void listen<UpdateProgress>('update:progress', (event) => handler(event.payload))
    .then((fn) => {
      if (dropped) {
        fn();
      } else {
        unlisten = fn;
      }
    })
    .catch(() => {
      // 非 Tauri 环境 / 事件系统不可用：静默降级
    });
  return () => {
    dropped = true;
    unlisten?.();
  };
}

/**
 * 订阅 macOS 原生菜单「Select All」（⌘A）被触发的事件（`menu:select-all`）。
 *
 * 为什么需要它：macOS 上 Tauri 的默认菜单把 Edit → Select All 绑在原生的
 * `selectAll:` selector 上，NSMenu 的键等效会在按键进入 webview 之前就消化掉 ⌘A，
 * 前端的 keydown 永远收不到。我们在 macOS 自建菜单里把 Select All 换成普通菜单项，
 * Rust 侧再把点击 / 快捷键转发成这个事件，由 `useShortcuts` 决定是「全选变更文件」
 * 还是「补一次原生全选文字」。
 *
 * 只由 macOS 端的自建菜单 emit；Windows 上永远收不到，但订阅本身无害
 * （非 Tauri 环境静默降级，返回空取消函数）。
 */
export function onMenuSelectAll(handler: () => void): () => void {
  let unlisten: (() => void) | undefined;
  let dropped = false;
  void listen('menu:select-all', () => handler())
    .then((fn) => {
      if (dropped) {
        fn();
      } else {
        unlisten = fn;
      }
    })
    .catch(() => {
      // 非 Tauri 环境 / 事件系统不可用：静默降级
    });
  return () => {
    dropped = true;
    unlisten?.();
  };
}

/** #41 `quit_app` —— 交棒给替换器（走 Tauri 的正常退出流程）。 */
export function quitApp(): Promise<void> {
  return call<void>('quit_app');
}

/**
 * 订阅「发现新版本」事件（`update-available`）。
 *
 * v1.1.5 起 Rust 侧不再发这个事件（启动探测已移除），当前**没有调用方**；
 * 保留它是为了让「以后要不要做后台提示」这个决定只改一处，不用重新接一遍监听逻辑。
 * 真接回来之前，这里收到的事件只可能来自手动调试。
 *
 * 非 Tauri 环境（浏览器预览 / jsdom）返回空函数；`listen` 在组件卸载前
 * 才 resolve 的竞态也一并处理掉（否则监听器会泄漏）。
 */
export function onUpdateAvailable(handler: (info: UpdateInfo) => void): () => void {
  let unlisten: (() => void) | undefined;
  let dropped = false;
  void listen<UpdateInfo>('update-available', (event) => handler(event.payload))
    .then((fn) => {
      if (dropped) {
        fn();
      } else {
        unlisten = fn;
      }
    })
    .catch(() => {
      // 非 Tauri 环境 / 事件系统不可用：静默降级，不影响其它功能
    });
  return () => {
    dropped = true;
    unlisten?.();
  };
}

/* ==================== 冲突解决（v0.3 增量） ==================== */

/** #64 `get_op_state` —— 中间态 + 冲突清单（只读，不取写锁）。 */
export function getOpState(path: string): Promise<OpState> {
  return call<OpState>('get_op_state', { path });
}

/** #65 `read_conflict_versions` —— 三段内容 + 工作区原文 + 块。 */
export function readConflictVersions(path: string, filePath: string): Promise<ConflictVersions> {
  return call<ConflictVersions>('read_conflict_versions', { path, filePath });
}

/** #66 `save_resolution` —— 写盘；`mark` 时顺带 `git add`。返回最新状态。 */
export function saveResolution(
  path: string,
  filePath: string,
  content: string,
  mark = false,
): Promise<OpState> {
  return call<OpState>('save_resolution', { path, filePath, content, mark });
}

/** #67 `mark_resolved` —— 只做 `git add`。 */
export function markResolved(path: string, filePath: string): Promise<OpState> {
  return call<OpState>('mark_resolved', { path, filePath });
}

/** #68 `mark_unresolved` —— `git checkout -m`，重新生成冲突标记（会覆盖当前内容）。 */
export function markUnresolved(path: string, filePath: string): Promise<OpState> {
  return call<OpState>('mark_unresolved', { path, filePath });
}

/** #69 `continue_op` —— `--continue`。 */
export function continueOp(path: string): Promise<OpState> {
  return call<OpState>('continue_op', { path });
}

/** #70 `abort_op` —— `--abort`。 */
export function abortOp(path: string): Promise<OpState> {
  return call<OpState>('abort_op', { path });
}

/** #71 `skip_op` —— `--skip`（仅变基 / 拣选 / 反转）。 */
export function skipOp(path: string): Promise<OpState> {
  return call<OpState>('skip_op', { path });
}
