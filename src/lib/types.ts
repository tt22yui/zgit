/**
 * ZGit · 前后端共享数据契约（TS 侧）
 *
 * 与 `src-tauri/src/models.rs` **逐字段一致**（Rust 侧 `rename_all = "camelCase"`，
 * 因此这里全部使用 camelCase）。改动任何一侧都必须同步另一侧。
 * 字段定义来源：架构文档 §A4 + §A3.1 命令总表。
 */

/* ============================== 错误 ============================== */

/**
 * 全部错误码（**运行时**可用常量）。
 *
 * `ErrCode` 由它推导，`ERROR_INFO` 又是 `Record<ErrCode, ErrorInfo>`，
 * 因此「新增码但漏写文案」会同时被 tsc 与 `err.test.ts` 的表驱动测试挡下。
 */
export const ERR_CODES = [
  'GIT_MISSING',
  'NOT_A_REPO',
  /** 「新建仓库」选到了已经是仓库的目录：只提示，不 init、不替你打开 */
  'ALREADY_REPO',
  /** 克隆的目标目录非空（非仓库）：不是终态，问用户要不要合并式克隆 */
  'TARGET_NOT_EMPTY',
  'PATH_MISSING',
  'NO_REMOTE',
  'NO_UPSTREAM',
  'NON_FAST_FORWARD',
  'DIVERGED',
  'AUTH_REQUIRED',
  /**
   * v0.3.4：SSH 私钥没被接受（`Permission denied (publickey)`）。
   *
   * 与 `AUTH_REQUIRED` 分开：那个是「HTTP(S) 远端要令牌」，应用内填一次就能继续；
   * 这个是「这把钥匙不被接受」，只能换私钥 / 把公钥加到站点 —— 填令牌是纯无用功。
   */
  'SSH_AUTH_REQUIRED',
  'STASH_CONFLICT',
  'NOTHING_TO_COMMIT',
  'NOTHING_TO_STASH',
  'INVALID_BRANCH_NAME',
  'BRANCH_EXISTS',
  /** v0.6：删分支时发现还有没合并的提交（不是失败，是「再确认一次」） */
  'BRANCH_NOT_MERGED',
  'COMMIT_IDENTITY_MISSING',
  'TOO_LARGE',
  'TIMEOUT',
  'BUSY',
  'DIFF_WINDOW_FAILED',
  /** v0.7：工作区有未提交的改动，回滚 / 重置 / 检出 / 拣选 / 合并 / 变基被拒绝 */
  'WORKTREE_DIRTY',
  /** v0.7：写操作产生了冲突（不自动 abort，现场留给用户处理） */
  'OPERATION_CONFLICT',
  /**
   * v0.3.18：「强制推送」的 lease 过期 —— 确认之后远端又被别人改过。
   *
   * 与 `NON_FAST_FORWARD` 分开：那个码会命中 R-7 的「推送被拒绝 → 先拉取」，
   * 而强推的意图正是用本地覆盖远端，让他去「先拉取」等于把这次操作取消掉。
   * 这个码对应的话是「重新打开『强制推送』看新的远端版本」。
   */
  'LEASE_OUTDATED',
  'GIT_FAILED',
  /*
   * ==================== ⑩ SVN（docs/13 §11.6，docs/14 §2） ====================
   *
   * 追加在 `GIT_FAILED` 之后，Git 的 26 个码一个不动。
   * 这是本期**唯一**必须改的 Git 测试文件（`err.test.ts:40-41` 的两个数字 26 → 36）。
   */
  /** 未找到 svn（spawn NotFound，或 `svn --version --quiet` 退出码非 0） */
  'SVN_MISSING',
  /** 工作副本版本太旧（`E155036` / `svn upgrade`；样本未取得，两条任一命中即算） */
  'SVN_WC_NEEDS_UPGRADE',
  /** 工作副本被锁（`E155004` / `run 'svn cleanup'`） */
  'SVN_WC_LOCKED',
  /** 文件被他人锁在另一个工作副本（`E195022` / `E160037`） */
  'SVN_LOCKED_BY_OTHER',
  /** 提交时工作副本已过期（`E155011` / `E160028`）—— 停下列差异，绝不静默重试 */
  'SVN_OUT_OF_DATE',
  /** 冲突（`E155015` / `remains in conflict`，或 update 后回读 status 有 C） */
  'SVN_CONFLICT',
  /** 暂存区里有外部目录（externals）的路径 —— 本地判定，不是 stderr */
  'SVN_EXTERNALS_BLOCKED',
  /** `svn commit` 退 0 但 stdout 没有 `Committed revision N`（空集提交会静默成功） */
  'SVN_NOTHING_TO_COMMIT',
  /** 连不上服务器（`E170013` / `E175002` / `E730061` / `Unable to connect`） */
  'SVN_UNREACHABLE',
  /** 其余 svn 非零退出 */
  'SVN_FAILED',
] as const;

/** 错误码，与 `error.rs::ErrCode` 一一对应（SCREAMING_SNAKE_CASE 序列化）。 */
export type ErrCode = (typeof ERR_CODES)[number];

/** 后端统一错误对象；`detail` 保留 git stderr 原文（英文，可展开查看）。 */
export interface AppErrorDto {
  code: ErrCode;
  message: string;
  detail: string | null;
}

/* ============================ 仓库概览 ============================ */

/** `probe_git` 返回：git 探测结果（R-1）。 */
export interface GitProbe {
  found: boolean;
  /** `git version 2.55.0.windows.3` 原文；未找到时为空串 */
  version: string;
  /** git.exe 绝对路径；无法定位时为空串 */
  exePath: string;
}

/**
 * `probe_credential_helper` 返回：本机 git 的凭据助手探测结果（v0.3.4）。
 *
 * 存在的意义是一句话：登录表单**该不该出现**，以及那句「令牌存到哪去了」怎么写。
 */
export interface CredentialProbe {
  /**
   * `git config --get-all credential.helper` 的原样输出（多行用 `\n` 连接，空串 = 没配）。
   *
   * 前端只展示，不解析：「能不能存」「是不是 GCM」看下面两个布尔值。
   */
  helper: string;
  /**
   * 有没有配置**任何**凭据助手（`store` / `cache` / `manager` 都算）。
   *
   * 这是「能不能存」的唯一判据：一个都没有时 `git credential approve` 是空操作，
   * 让用户填令牌就是一次假成功 —— 所以为 `false` 时**不渲染令牌表单**。
   */
  hasHelper: boolean;
  /** 能否找到 Git Credential Manager（PATH 或 git 安装目录）；`store` 也算有助手但没有这层系统集成 */
  hasGcm: boolean;
}

/**
 * 账号管理 V1（v0.3.18）：提交署名。
 *
 * `name` / `email` 是**全局** `git config --global` 的值；`localName` / `localEmail`
 * 是当前仓库的 `--local` 覆盖（只用于提示，写入永远走全局）。
 */
export interface GitIdentity {
  name: string;
  email: string;
  localName: string | null;
  localEmail: string | null;
}

/** 凭据状态：已连接 / 已过期 / 未验证 / 本机已找不到。 */
export type CredentialStatus = 'ok' | 'expired' | 'unknown' | 'none';

/**
 * 一条凭据的**元数据**（不含令牌；令牌在系统凭据助手里）。
 *
 * V1 每站一把：`host` 是唯一键，重新登录会覆盖同站点的记录。
 */
export interface CredentialMeta {
  host: string;
  username: string;
  /** RFC3339 */
  addedAt: string;
  /** 最近一次在线校验时间；`null` = 从未校验 */
  checkedAt: string | null;
  status: CredentialStatus;
}

/** `check_credential` 的返回（测试连接）。 */
export interface CredentialCheck {
  /** 系统助手里是否还存着这条 */
  found: boolean;
  status: CredentialStatus;
  /** 给用户看的一句说明（网络错误 / 站点不支持校验等） */
  detail: string;
}

/** `open_repo` / `refresh_repo` 返回：首屏所需的一切。 */
export interface RepoSnapshot {
  /** 仓库根绝对路径（`rev-parse --show-toplevel` 结果，正斜杠） */
  path: string;
  /** 目录名 */
  name: string;
  gitVersion: string;
  /** 分支短名；detached 时为 "HEAD" */
  currentBranch: string;
  detached: boolean;
  /** 短 hash；空仓库时为空串 */
  headHash: string;
  ahead: number | null;
  behind: number | null;
  hasRemote: boolean;
  remotes: string[];
  /**
   * remote 名 → URL（R-11「复制仓库地址」用）。
   *
   * 后端在 `git remote` 之后补一次 `git config --get-regexp '^remote\..*\.url$'`；
   * 老版本后端没有该字段，前端一律用 `?? {}` 兜底。
   */
  remoteUrls: Record<string, string>;
  /** ISO 8601；无 FETCH_HEAD 时为 null（P1-3「从未获取」） */
  lastFetchAt: string | null;
  /** user.name 与 user.email 均已配置（R-6） */
  userConfigured: boolean;
  worktreeClean: boolean;
  changeCount: number;
  /**
   * 版本库类型（docs/14 §3.2）。缺省视为 `git` —— 老后端 / 测试夹具不带该字段。
   *
   * **判据一律写 `repo.vcs === 'svn'`**，不写 `repo.wc !== null`：
   * 前者是「模式」，后者是「数据可用性」，两者不等价。
   */
  vcs?: VcsKind;
  /** 工作副本信息；仅 `vcs === 'svn'` 时有值（Git 模式恒 `null`） */
  wc?: WcInfo | null;
}

/* ============================ 分支 / 标签 ============================ */

export interface Branch {
  name: string;
  isRemote: boolean;
  commitHash: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  isCurrent: boolean;
}

export interface Tag {
  name: string;
  commitHash: string;
  /**
   * 创建时间（ISO 8601）。轻量标签是提交时间、注解标签是 tagger 时间。
   *
   * 侧栏「按时间排序」与行尾的短时间都读它；老格式 / 特殊 ref 上是空串
   * （`lib/sort.ts` 按「未知时间」处理，排到时间序列最后）。
   */
  creatorDate: string;
}

export interface BranchSet {
  local: Branch[];
  remote: Branch[];
  tags: Tag[];
}

/**
 * 删除本地分支前的判据（`branch_delete_preview`）。
 *
 * `unmerged` 是「分支里有、当前 HEAD 里没有的提交数」——`git branch -d` 的判据就是它，
 * 与上游无关。**不能**用 `Branch.ahead` 代替：那个是相对上游算的，无上游时是 0。
 */
export interface BranchDeletePreview {
  unmerged: number;
  merged: boolean;
}

/* ============================== 提交 ============================== */

export interface Commit {
  hash: string;
  shortHash: string;
  /** 首行提交信息（%s） */
  msg: string;
  author: string;
  authorEmail: string;
  /** ISO 8601 带时区（%aI 原样），格式化只在 lib/time.ts 做 */
  ts: string;
  parents: string[];
  isMerge: boolean;
  /**
   * 是否**还没推到上游**（后端按「被查看的 ref + 其 upstream」算）。
   *
   * 无上游 / detached HEAD / git 调用失败时后端一律给 false —— 所以拿到 false
   * 只代表「没有未推送标记」，不代表一定已推送（详情面板据此区分「已推送 / 无上游」）。
   */
  unpushed: boolean;
  /**
   * 是否**已经不在任何 ref 上**（被 `reset` 从分支上摘下来、只剩 reflog 的那一截）。
   *
   * 后端用一次 `rev-list <rev> --not --all` 算出（`src-tauri/src/log.rs::mark_orphaned`）：
   * 结果集 = 「被查看的 rev 可达，但任何本地分支 / 远端分支 / 标签 / HEAD 都不可达」。
   *
   * **为什么不能只看 `unpushed`**：这些提交已经不在分支上，`rev-list <分支> --not <上游>`
   * 算不到它们 → `unpushed = false`，前端按既有规则画成实心圆点 = 「已推送、还在分支上」。
   * 实际上远端没有、分支上没有，30~90 天后会被 git gc 清掉。
   * 所以这是**与 `unpushed` 并列且优先**的一档，两个字段语义独立、互不覆盖。
   *
   * 可选（`undefined` 等同 `false`）：后端 `#[serde(default)]` 保证老版本不发这个字段
   * 也能反序列化；前端判定一律写成 `=== true`。
   */
  orphaned?: boolean;
  /**
   * 是否**不在 HEAD 的祖先链上**（v0.3.17，计划第 20 条「上方提交退后」）。
   *
   * 后端用一次 `rev-list --not HEAD --stdin` 算出（`src-tauri/src/log.rs::mark_off_chain`）：
   * 结果集 = 「本页这几条里 HEAD 走不到的那些」。
   *
   * 与 `orphaned` 的区别：reset / checkout 之后被留在上面的那几行**常常还挂在别的分支或
   * 标签上** —— 那就不算 orphaned（哪条历史都认它），但同样「不在这条路上了」。
   * 前端据此把消息降一档、泳道线压到 `--lane-un-op`，**节点保持实心**（区别只在节点形态）。
   *
   * 可选（`undefined` 等同 `false`）：后端 `#[serde(default)]`，前端一律判 `=== true`。
   */
  offChain?: boolean;
}

export interface LogPage {
  commits: Commit[];
  /** skip + commits.length */
  totalLoaded: number;
  hasMore: boolean;
}

export type FileStatus = 'M' | 'A' | 'D' | 'R' | 'U';

export interface FileChange {
  /** 相对仓库根，`/` 分隔，UTF-8 原样 */
  path: string;
  /** 仅重命名/复制时有值 */
  origPath: string | null;
  status: FileStatus;
  /** 新增行数；null = 二进制 / 超限 / 取不到 → 渲染 `+?`，不得渲染 `+0` */
  add: number | null;
  /** 删除行数；同 add */
  del: number | null;
  binary: boolean;
  staged: boolean;
}

export interface CommitDetail {
  commit: Commit;
  files: FileChange[];
  /**
   * 提交信息正文（后端 `%b`，首行之外的其余内容，多行原样，已去掉首尾空白）。
   *
   * 与 `commit.msg`（`%s` 首行）互补：列表只显示首行，详情把整段正文接着排。
   * 没有正文时是空串（不是 null），渲染层只需判空。
   */
  body: string;
}

/* ============================== 贮藏 ============================== */

export interface Stash {
  index: number;
  msg: string;
  /** 来源分支；解析失败为空串 */
  branch: string;
  /** 基础提交短 hash */
  base: string;
  ts: string;
  fileCount: number;
}

export interface StashDetail {
  stash: Stash;
  files: FileChange[];
}

/* ============================ 工作区状态 ============================ */

export interface StatusSnapshot {
  changes: FileChange[];
  stagedCount: number;
  unstagedCount: number;
  /**
   * `git status --porcelain=v2 --branch` 里的分支头（v0.9）。
   *
   * 后端顺手带出来是为了让 `refresh_repo` 能从它派生分支 / ahead-behind，
   * 省掉三条独立探测命令。`null` / 缺省 = 没拿到（极老 git / 解析失败）。
   */
  branch?: StatusBranchInfo | null;
  /**
   * `true` = 本次是 fast 模式（跳过行数统计，`add`/`del` 为 `null`）。
   *
   * 前端据此决定要不要补一次 full status —— 行数是展示细节，不该挤在切标签的首帧路径上。
   */
  countsPending?: boolean;
}

/** `status --porcelain=v2 --branch` 的 `branch.*` 头（v0.9，与 Rust `StatusBranchInfo` 一致）。 */
export interface StatusBranchInfo {
  /** `branch.oid`（完整 hash）；unborn 仓库为 `null` */
  oid: string | null;
  /** `branch.head`；detached 时是 `(detached)` */
  head: string | null;
  /** `branch.upstream`（`origin/main`）；没有上游为 `null` */
  upstream: string | null;
  ahead: number;
  behind: number;
}

/* ============================== diff ============================== */

export type DiffSource = 'commit' | 'stash' | 'worktreeUnstaged' | 'worktreeStaged';

export interface DiffPayload {
  /** 窗口 label（固定 `diff`；浮层降级时也是这个值） */
  label: string;
  /** 窗口内的标签 id（`tab-1`、`tab-2`…，由 Rust 侧注册表自增分配） */
  tabId: string;
  path: string;
  status: FileStatus;
  source: DiffSource;
  /** 标题栏右侧上下文：「<hash> · <msg>」/「stash@{n} · <msg>」/「工作区 · 已暂存」 */
  contextLabel: string;
  /** 太大/二进制时为 null（Rust 侧截断，避免 200MB 经 IPC） */
  diffText: string | null;
  binary: boolean;
  byteSize: number;
  lineCount: number;
  truncated: boolean;
  oldLabel: string;
  newLabel: string;
  /**
   * 这份 diff 是哪一种版本库算出来的（v0.4.12）。
   *
   * 只影响窗口里两颗开关的**说明文案**（`git diff -w` vs `svn diff -x -w`）——
   * 在工作副本的对比窗口里写 git 命令是假信息。老数据缺这个键一律按 git。
   */
  vcs?: 'git' | 'svn';
  /**
   * 这份 diff 是否按「忽略空白」（`git diff -w`）算出来的（v0.3.2）。
   *
   * 由 Rust 侧权威给出：切换开关要调 `set_diff_ws` 重算，
   * **不能**在前端藏掉空白行 —— 那样 hunk 头里的行号与改动段数量都会错。
   */
  ignoreWs: boolean;
  /**
   * 这份 diff 是否按「整份文件」（`git diff -U999999`）算出来的（v0.3.10，**默认 true**）。
   *
   * 权威值同样来自 Rust：全文件的文本量随文件长度增长，越过行数上限时后端会自动
   * 退回 hunk 视图并把这个字段置 `false` —— 按钮据此显示「关」，与实际渲染一致。
   */
  fullContext: boolean;
}

export interface DiffWindowRequest {
  repoPath: string;
  path: string;
  status: FileStatus;
  source: DiffSource;
  /** commit hash 或 `stash@3` */
  object: string | null;
  contextLabel: string;
  /** 是否忽略空白（v0.3.2，对应 `git diff -w`）；不传 = false */
  ignoreWs?: boolean;
  /**
   * 是否铺开整份文件（v0.3.10，对应 `git diff -U999999`）。
   * **不传 = true**（默认看整份文件）；只有诊断类场景才需要显式关掉。
   */
  fullContext?: boolean;
}

export interface DiffWindowResult {
  /** false 时前端用 payload 渲染应用内浮层（不额外往返，不报错） */
  windowOpened: boolean;
  /** 唯一的对比窗口 label（固定 `diff`） */
  label: string;
  /** 本次打开对应的标签 id；去重命中时是**已有**标签的 id */
  tabId: string;
  payload: DiffPayload;
}

/* ============================ 写操作结果 ============================ */

export interface CommitResult {
  /** `rev-parse --short HEAD` */
  hash: string;
  subject: string;
  filesCommitted: number;
}

export interface SyncOutcome {
  /** fetch | pull | push | updateBranch | updateAll */
  kind: string;
  updatedCount: number;
  commitCount: number;
  message: string;
  /** push 时是否顺带建立了 upstream（R-5 首次推送） */
  upstreamCreated: boolean;
  /**
   * 这次拉取发现「远端历史被改写」的分支（如 `origin/main`）。
   *
   * 判据在后端：拉取前后远端跟踪引用变了，且旧值不是新值的祖先 —— 那就是有人
   * force push 把历史抹了。正常前进不会触发（旧值一定是新值的祖先）。
   */
  rewrittenRefs?: string[];
}

export interface BranchUpdate {
  name: string;
  /** updated | upToDate | skipped | failed */
  kind: string;
  commitCount: number;
  detail: string | null;
}

export interface UpdateAllReport {
  branches: BranchUpdate[];
  updatedCount: number;
  commitCount: number;
  skipped: number;
}

export interface StashPushResult {
  files: FileChange[];
  stashIndex: number;
}

export interface StashPopResult {
  files: FileChange[];
  /** 弹出后剩余的贮藏数量 */
  remaining: number;
}

/* ---------------------- v0.1.0：分支级合并（`merge_preview` / `merge_branch`） ---------------------- */

/**
 * 合并前的双方差额（`merge_preview` 的返回，只读）。
 *
 * **方向极易搞反，字段名按 git 的区间严格对齐**（`HEAD` 永远是当前分支）：
 * - `ahead` = `HEAD..<目标>` —— 目标分支有、当前分支没有 → **这次会并入几条**；
 * - `behind` = `<目标>..HEAD` —— 当前分支有、目标分支没有 → **`> 0` 就不可能快进**
 *   （双方分叉了，git 只能生成一条合并提交）。
 *
 * 注意 `behind` 的字面容易读成「当前分支落后」：不是。它说的是「当前分支比目标多走了
 * 几步」，与 `Branch.behind`（上游比本地多的条数）方向相反 —— 判据以本注释为准。
 */
export interface MergePreview {
  ahead: number;
  behind: number;
}

/** 合并的三种结局（与 Rust `MergeResult::kind` 一一对应）。 */
export type MergeKind = 'fastForward' | 'merged' | 'upToDate';

/** 合并分支的结果（`merge_branch` 的返回）。 */
export interface MergeResult {
  /** `fastForward` 快进 / `merged` 新生成了合并提交 / `upToDate` 本来就没有可合的内容 */
  kind: MergeKind;
  /** 合并后的短 hash（7 位） */
  head: string;
  /** 快进 = 并入的条数；真合并 = 1（那条合并提交）；已最新 = 0 */
  commits: number;
}

/**
 * `open_in_shell` 的 kind（与 Rust `ShellKind` **逐字对应**，serde camelCase）。
 *
 * v0.3.17（三段式）：新增 `reveal` / `openFile` 两个**文件类** kind ——
 * 前三者的目标是**目录**（后端 `is_dir()` 判据），后两者的目标是**文件**。
 * 两侧枚举必须同步：后端反序列化收到未知 kind 会直接报错，改成运行时才发现就太晚了。
 */
export type ShellKind = 'dir' | 'term' | 'editor' | 'reveal' | 'openFile';

/* ==================== v0.3.1：文件内容预览（变更区右栏） ==================== */

/**
 * 「不能预览」的原因（与 Rust `PreviewBlock` 一一对应）。
 *
 * 前端只按它选图标与兜底文案 —— 具体那句话由后端拼好放在 `message` 里，
 * 这样「文件多大 / 为什么读不到」这类细节只有一处维护。
 */
export type PreviewBlockReason = 'binary' | 'tooLarge' | 'noPermission' | 'deleted' | 'unknown';

/** 文本预览（`kind: 'text'`）。 */
export interface PreviewText {
  /** 文件内容；超过 1MB 时是前 1MB（按 UTF-8 边界截断） */
  text: string;
  /** 文件真实字节数（不是 `text.length`） */
  byteSize: number;
  lineCount: number;
  /** 是否只读了一部分（前端上「只显示前 N 行 / 只读了前 1MB」的提示条） */
  truncated: boolean;
  /**
   * **暂存版**预览专用：工作区里这份文件在 add 之后又被改过（`git status` 的 `MM`）。
   *
   * 为什么需要它：`status.changes` 把 `MM` 归成一条 `staged: true` 的记录，预览目标
   * 因此永远指向 index —— 用户刚写进磁盘的内容够不着也没提示。为真时 `FilePreview`
   * 会给「工作区还有更新的改动 / 看工作区版本」的出口。
   *
   * 读工作区那份（`staged: false`）时恒为 `false`：那时候看到的**就是**工作区。
   */
  worktreeDiffers: boolean;
}

/** 图片预览（`kind: 'image'`）：位图走 base64，直接塞进 `data:` URL。 */
export interface PreviewImage {
  /** `image/png` 等 */
  mime: string;
  /** 标准 base64（无换行、带 `=` 填充） */
  dataBase64: string;
  byteSize: number;
  /**
   * **暂存版**预览专用：工作区里这张图在 add 之后又被改过。
   *
   * 与 `PreviewText.worktreeDiffers` 同义（同一套判据）。图片也要带：`MM` 的位图
   * 同样只有一条 `staged: true` 记录，没有它的话用户看到的是旧图且毫无出口。
   */
  worktreeDiffers: boolean;
}

/** 「不能预览」的结果（`kind: 'blocked'`）。 */
export interface PreviewBlocked {
  reason: PreviewBlockReason;
  /** 后端拼好的整句，直接展示 */
  message: string;
  byteSize: number;
}

/**
 * 单文件预览结果（tagged union，`kind` 是判别字段）。
 *
 * Rust 侧是 `#[serde(tag = "kind", rename_all = "camelCase")]`，所以三个变体
 * 的字段是**平铺**在这层对象上的（没有额外的 `text` / `image` 嵌套）。
 */
export type FilePreview =
  | ({ kind: 'text' } & PreviewText)
  | ({ kind: 'image' } & PreviewImage)
  | ({ kind: 'blocked' } & PreviewBlocked);

/* ==================== v0.3.1：重置模式 / 强制更新 / 撤销提交 ==================== */

/** `git reset` 的模式（历史右键「重置到此版本」弹窗里选）。 */
export type ResetMode = 'mixed' | 'hard';

/** 「强制更新」前的计划（`prepareForceUpdate` 的返回）。 */
export interface ForceUpdatePlan {
  /** 当前分支短名 */
  branch: string;
  /** 上游（`origin/main`） */
  upstream: string;
  /** 上游所属的 remote 名 */
  remote: string;
  /** 本地 HEAD 完整 hash */
  localHead: string;
  /** 上游 HEAD 完整 hash */
  upstreamHead: string;
  /** 会被丢掉的本地提交数 */
  discardCommits: number;
  /** 会快进/追赶的提交数 */
  behindCommits: number;
  /** 已跟踪文件的未暂存改动数 */
  dirtyFiles: number;
  /** 暂存区里的文件数 */
  stagedFiles: number;
  /** 未跟踪文件数（强制更新**不会**删除它们） */
  untrackedFiles: number;
}

/* ==================== 推送上下文 / 强制推送（v0.3.18） ==================== */

/**
 * 推送状态机。与 `src-tauri/src/git/push_ctx.rs` 文件头的判定表一一对应，
 * 也是 `lib/pushUi.ts::derivePushUi` 的唯一输入。
 *
 * 为什么不用「有没有 upstream + ahead 数」两个布尔现算：那套算法分不清
 * `newBranch`（从没推过）和 `upstreamDeleted`（推过、远端被删了）——
 * 两者的下一步动作完全不同（一个去发布，一个去重建）。
 */
export type PushStateKind =
  | 'noRemote'
  | 'detached'
  | 'newBranch'
  | 'upstreamDeleted'
  | 'needsLink'
  | 'synced'
  | 'ahead'
  | 'behind'
  | 'diverged';

/**
 * 远端跟踪引用「上一次是怎么变的」——用来提示「远端被别人强推过」。
 *
 * 不改变 `state`：强推过的分支可能刚好「领先 0 / 落后 0」，看起来一切正常，
 * 但历史已经不是原来那条了。
 */
export interface RemoteRewrite {
  source: 'push' | 'fetch' | 'unknown';
  /** 最近一次变动时间（ISO8601），取不到为 null */
  at: string | null;
  /** 被覆盖前的远端值；reflog 取不到时为空串 */
  from: string;
  /** 当前远端值 */
  to: string;
}

/** `pushContext` 返回：**只读**、不打网络，任何情况下都是成功响应（失败即降级）。 */
export interface PushContext {
  branch: string;
  remote: string;
  hasRemote: boolean;
  detached: boolean;
  state: PushStateKind;
  localHead: string;
  remoteHead: string;
  upstreamConfigured: boolean;
  upstream: string;
  /**
   * 上游对应的**远端分支短名**（`origin/dev` → `dev`）。
   *
   * 与 `branch` 不是一回事：本地 `main` 可以关联到 `origin/dev`，而「强推覆盖哪条
   * 远端 ref」的答案是 `dev`。状态栏「恢复到 <sha>」没有 `ForcePushPlan` 可依，
   * 只能从这里拿，所以它必须由后端给准 —— 前端按斜杠猜会在 remote 名带斜杠时猜错。
   */
  targetBranch: string;
  ahead: number;
  behind: number;
  /** 上一次从远端拉回这条分支的时间 */
  lastFetchAt: string | null;
  rewrite: RemoteRewrite | null;
}

/** `prepareForcePush` 返回：fetch 之后算出的「会覆盖掉远端什么」。 */
export interface ForcePushPlan {
  branch: string;
  remote: string;
  upstream: string;
  /** **远端**的目标分支短名（`dev`）—— 上游与本地分支异名时它才是落点 */
  targetBranch: string;
  /** `--force-with-lease` 的键（`refs/heads/<targetBranch>`） */
  leaseRef: string;
  localHead: string;
  remoteHead: string;
  aheadCommits: number;
  /** 会被覆盖掉的远端提交数 */
  lostCommits: number;
  /** 远端是本地祖先 → 普通推送就够，不需要强推 */
  fastForward: boolean;
}

/** 撤销最近一次提交的结果（`undoLastCommit` 的返回）。 */
export interface UndoCommitResult {
  /** 被撤销提交的完整 hash */
  hash: string;
  shortHash: string;
  /** 被撤销提交的首行信息 */
  subject: string;
  /** 撤销后 HEAD 指向（原 HEAD 的父提交） */
  newHead: string;
  /** 退回暂存区的文件数 */
  restoredFiles: number;
}

/* ============================== 偏好 ============================== */

/**
 * 实际生效的主题（`auto` 解析后落成这三者之一）。
 *
 * - `light` = 石墨（冷灰底，原来的纯白已按「降亮」方案压掉）
 * - `warm`  = 暖沙（暖灰纸感，第三套，2026-11-10 新增）
 * - `dark`  = 深色
 */
export type Theme = 'dark' | 'light' | 'warm';

export interface RecentRepo {
  path: string;
  name: string;
  /** 路径当前是否可读（P0-1 失效置灰） */
  exists: boolean;
  /** 脏净状态点；null = 未知（未探测） */
  dirty: boolean | null;
  /** ISO 8601 最近打开时间 */
  openedAt: string;
}

/**
 * `get_data_dir` 返回：程序数据实际落在哪（便携模式自检）。
 *
 * `portable === true` 表示就在 exe 同级 `data/` 下——拷走整个程序目录即带走全部数据
 * （**只有 Windows 可能为 true**；macOS 固定 `~/Library/Application Support/zgit`）；
 * 否则 `fallbackReason` 说明原因（例如装在 `C:/Program Files` 里不可写）。
 */
/**
 * `get_remote_tags` 返回：远端有哪些 tag（侧栏给「仅本地存在」的 tag 打「本地」标）。
 *
 * `ok === false` 表示**没能确认**（没有 remote / 离线 / 超时）——
 * 此时一律不显示徽标：宁可不显示，也不要误标。
 */
export interface RemoteTags {
  names: string[];
  ok: boolean;
}

/** 日志级别（`prefs.json` 的 `logLevel`，正式版默认 `off`）。 */
export type LogLevel = 'off' | 'error' | 'info' | 'debug';

export interface DataDirInfo {
  /** 数据根目录（正斜杠；prefs.json 就在这里） */
  path: string;
  /** WebView2 的用户数据目录（`<path>/webview`，其中含前端 localStorage） */
  webviewPath: string;
  /** 日志目录（`<path>/logs`，`zgit.log` 所在处） */
  logPath: string;
  portable: boolean;
  fallbackReason: string | null;
}

export interface Prefs {
  theme: Theme;
  recentRepos: RecentRepo[];
  /** 历史分页大小，默认 2000（R-10） */
  logPageSize: number;
  /** 指定的 SSH 私钥路径（null = 用系统 `~/.ssh` 默认查找，v0.6） */
  sshKey: string | null;
  /**
   * 指定的 Git 可执行文件（null / 空 = 用 PATH 里的 `git`，v0.3.9）。
   *
   * 存在理由：Git 装在非默认位置时 `git --version` 探测必然失败，
   * 界面会卡在「未找到 Git」出不来；设置里指一个 exe 是唯一出路。
   */
  gitPath?: string | null;
  /**
   * 标签页会话（v0.7 从 `localStorage` 迁到 `prefs.json`）。
   *
   * `set_prefs` 不写这个字段（Rust 用 `update_prefs` 单独维护），
   * 前端读它只是为了对齐类型；真正的读写走 `get_tabs_session` / `set_tabs_session`。
   */
  tabsSession?: TabsSession | null;
}

/* ==================== 标签页会话（prefs.json） ==================== */

/**
 * 一条标签的持久化信息（对应 Rust `models::SessionTab`）。
 *
 * v0.9 扩了 `alias` / `group` / `pin`（PRD ALS/GRP/PIN，架构 09 §1.3）。三条硬约束：
 * 1. 三个新字段都**可空**：老会话（只有 `path` + `name`）读出来一律是 `null`，不丢标签；
 * 2. `v` 保持 1 不升版本：新版本写出的会话被老版本读到，最坏只忽略新字段（PRD D-5）；
 * 3. **身份只有 `path`**（D-7）：别名 / 分组 / 固定都不参与判等。
 */
export interface SessionTab {
  /** 仓库根（正斜杠、真实大小写）。**唯一的身份字段** */
  path: string;
  /** 目录名兜底；有别名时仍保留原名（ALS-04 副行要用） */
  name: string;
  /** 别名；trim 后 1–20 字符。`null` = 无别名（回落 `name`） */
  alias: string | null;
  /** 所属分组名；`null` = 未分组。非空时**必须**能在 `groups` 里找到（读时自动补登记） */
  group: string | null;
  /**
   * 固定序号（1,2,3… 会话内单调递增，**不是时间戳**）；`null` = 未固定。
   *
   * 同时表达「是否固定」与「固定先后」（PRD T-03：固定区按固定先后排）。
   */
  pin: number | null;
}

/**
 * 整个标签页会话（对应 Rust `models::TabsSession`）。
 *
 * 落 `prefs.json` 而不是 `localStorage`：`localStorage` 按 origin 隔离，
 * 换 dev 端口 / 换 WebView2 用户数据目录就全丢（v0.5 的 bug 就是这么来的）。
 */
export interface TabsSession {
  /** 结构版本；只认 1（其它一律当「没有会话」） */
  v: 1;
  /** 按打开顺序排列（旧的在前） */
  tabs: SessionTab[];
  /** 关闭时激活的标签；可能不在 `tabs` 里（读的时候归一化） */
  active: string | null;
  /**
   * 分组名列表：**数组顺序 = 创建顺序**（PRD 4.3：分组按创建先后排，不按名称）。
   *
   * 为什么必须单独存：空分组要保留（GRP-02② / GRP-04），而空分组按定义
   * 没有任何标签能承载它 —— 只靠 `SessionTab.group` 存不下来。
   */
  groups: string[];
}

/* ==================== 自动更新 ==================== */

/**
 * 更新清单里给用户看的那部分（`check_update` 的返回值 / `update-available` 事件载荷）。
 *
 * 后端**不返回路径**：共享目录的位置是本机部署细节，界面用不上；
 * 载荷文件名与 `sha256` 也留在 Rust 侧（`#[serde(skip_serializing)]`），前端拿不到。
 */
export interface UpdateInfo {
  /** 目标版本，已去掉 `v` 前缀 */
  version: string;
  /** 当前版本（= 编译进 exe 的 `CARGO_PKG_VERSION`） */
  current: string;
  /** 发版说明，可能为空 */
  notes: string;
  /** 更新包字节数，0 表示清单里没写 */
  size: number;
  /** 发布日期，原样透传清单里的字符串（通常是 RFC 3339） */
  pubDate: string;
}

/** 更新下载进度（`update:progress` 事件的载荷，Rust 侧 `update::UpdateProgress`）。 */
export interface UpdateProgress {
  /** `download` 搬字节 → `verify` 校验 sha256 → `launch` 起替换器等重启 */
  phase: 'download' | 'verify' | 'launch';
  /** 已拷字节 */
  copied: number;
  /** 总字节；清单里没写 size 时是实际拷到的量（此时前端没有确定百分比） */
  total: number;
}

/* ==================== 冲突解决（v0.3 增量） ==================== */

/**
 * 仓库停在哪种中间态。
 *
 * `idle` = 没有进行中的操作；四种分别对应 `.git/MERGE_HEAD` /
 * `rebase-merge|rebase-apply` / `CHERRY_PICK_HEAD` / `REVERT_HEAD`。
 * **`kind` 决定 ours/theirs 的语义**：变基时 stage2 是目标分支、stage3 是被重放的
 * 提交，与合并相反 —— 界面必须按 kind 显示具体指向（§4.3）。
 *
 * `unmerged` = **不是任何多步操作的中途，但索引里还有未合并项**：`git stash pop` /
 * `stash apply` 撞车（「贮藏并更新」恢复改动那一步）、`merge --squash` 撞车、
 * `apply --3way` 都只往 index 写 stage 1/2/3，**不写**中间态文件。它与上面四种的
 * 区别是**没有任何收尾动作**（`supports` 三项全 false）：收尾就是「把文件都
 * `git add` 完」，索引变干净后后端直接回到 `idle`。
 */
export type OpKind = 'idle' | 'merging' | 'rebasing' | 'cherryPicking' | 'reverting' | 'unmerged';

/** 多提交操作（变基 / 拣选 / 反转）进行到第几个。 */
export interface OpStep {
  index: number;
  total: number;
  /** 当前重放/拣选的提交短 hash；取不到为空串 */
  hash: string;
}

/** 该操作支持哪些收尾动作（合并没有 `skip`）。 */
export interface OpSupports {
  continueOp: boolean;
  abortOp: boolean;
  skipOp: boolean;
}

/** git 的 unmerged 两位码（与 `git status --porcelain` 同义）。 */
export type ConflictCode = 'UU' | 'AA' | 'DU' | 'UD' | 'AU' | 'UA' | 'DD';

/** 清单里的一个冲突文件。`resolved` 由 `git ls-files -u` 是否还有该路径决定。 */
export interface ConflictFile {
  path: string;
  code: ConflictCode;
  baseExists: boolean;
  oursExists: boolean;
  theirsExists: boolean;
  binary: boolean;
  resolved: boolean;
}

/**
 * 冲突某一侧的提交信息（只用于合并态的「来源」一行）。
 *
 * 后端只在 `kind === 'merging'` 时给值：合并的 ours / theirs 是两个已经存在的
 * 分支尖端，各自稳定指向一条提交；变基 / 拣选的 ours / theirs 是重放过程中的
 * 临时两方，没有「一条提交」可指（那里的进度看 `OpState.step`）。
 */
export interface MergeSide {
  /** 短 hash（7 位） */
  hash: string;
  /** 作者名（`git log --format=%an`） */
  author: string;
  /**
   * 作者时间，**ISO 8601 带时区**（`git log --format=%aI` 原样，
   * 形如 `2026-07-15T14:09:43+08:00`）；怎么显示由前端决定。
   */
  date: string;
}

/** `get_op_state` 的返回：状态 + 冲突清单（一条命令给全，首屏不闪）。 */
export interface OpState {
  kind: OpKind;
  from: string;
  onto: string;
  /** 合并态：当前分支（ours 侧）的提交信息；其它中间态为 null */
  oursTip?: MergeSide | null;
  /** 合并态：被合并进来的分支（theirs 侧）的提交信息；其它中间态为 null */
  theirsTip?: MergeSide | null;
  step: OpStep | null;
  files: ConflictFile[];
  supports: OpSupports;
  unresolved: number;
}

/** 冲突标记切出来的一块（字节区间 + 两侧内容 + 真实行号）。 */
export interface ConflictBlock {
  start: number;
  end: number;
  ours: string[];
  theirs: string[];
  /** diff3 风格才有；两方冲突时为 null */
  base: string[] | null;
  oursStart: number;
  theirsStart: number;
}

/** 一个冲突文件的三段内容 + 工作区原文 + 块。 */
export interface ConflictVersions {
  path: string;
  base: string | null;
  ours: string | null;
  theirs: string | null;
  /** 工作区当前内容（可能还带冲突标记） */
  result: string;
  binary: boolean;
  blocks: ConflictBlock[];
}

/* ============================== 拉取受阻 ============================== */

/**
 * 「拉取受阻」需要用户选一条路时的事实快照（`PullBlockedModal` 的唯一输入）。
 *
 * 为什么不是一个字符串 reason 就够：弹窗要**用数字说话**（本地 3 个、远端 5 个），
 * 而这些数字在打开的那一刻就已经算出来了 —— 让弹窗自己去 store 里翻，等于把
 * 「拉取为什么失败」和「弹窗怎么渲染」又拆成两处判据，迟早对不上。
 *
 * `reason` 只有四种：`--ff-only` 走不通、且**存在两条以上不同出路**的那四种。
 * 认证失败 / 纯网络错误不在这里 —— 它们没有「路」可选，仍走普通错误弹窗。
 */
export interface PullBlockedInfo {
  reason: 'diverged' | 'dirty' | 'midOp' | 'upstreamGone';
  /** 本地未推送的提交数（diverged / upstreamGone） */
  ahead?: number;
  /** 远端比本地多的提交数（diverged；拿不到时为 null） */
  behind?: number | null;
  /** 挡住这次拉取的文件（dirty） */
  files?: string[];
  /** 停在中间态的动词（midOp）：合并 / 变基 / 拣选 / 反转 / 解冲突 */
  verb?: string;
  /**
   * 这一态有没有「放弃」这个出路（midOp）。
   *
   * `unmerged`（索引里有未合并项，典型是贮藏恢复撞车）为 `false`：`git stash pop`
   * 不是一次可放弃的操作，没有 `--abort` 可跑。弹窗据此把「放弃这次…」藏掉 ——
   * 只在「选了能改变结果」时才给选项。
   */
  abortable?: boolean;
  /** 中间态进度（midOp） */
  step?: OpStep | null;
  /** 中间态未解决文件数（midOp） */
  unresolved?: number;
  /** 失效的上游名（upstreamGone），如 `origin/feat` */
  upstream?: string;
}

/* ==================== ⑩ SVN（docs/13 §11.3，docs/14 §2） ==================== */
/*
 * 逐字段对齐 `src-tauri/src/model/models.rs` 的 ⑩ 区。
 * 每条的「证据」都指向 docs/13 §11.1 的真实样本（本机 svn 1.14.5）。
 */

/** 版本库类型。 */
export type VcsKind = 'git' | 'svn';

/** `probe_svn` 返回：本机 svn 是否可用（失败即 `found:false`，同 `probe_git`）。 */
export interface SvnProbe {
  found: boolean;
  /** `svn --version --quiet` 的单行输出（如 `1.14.5`）；未找到时为空串 */
  version: string;
  /** 可执行文件路径；本版恒为空串（svn 走 PATH） */
  exePath: string;
}

/**
 * `probe_vcs` 返回：这个目录该按哪种仓库打开（docs/14 §3.4.1 的三步判定）。
 *
 * `vcs: 'git'` 是 `git rev-parse --show-toplevel` 成功；`'svn'` 是
 * `svn info --show-item wc-root` 成功；都失败才是 `'none'`。
 * **绝不能**靠「目录里有没有 `.git`」判 —— 那会让所有从子目录打开的 Git 用户
 * 突然打不开仓库（docs/14 §7-11）。
 */
export interface VcsProbe {
  vcs: 'git' | 'svn' | 'none';
  gitRoot: string;
  svnRoot: string;
  alsoGit: boolean;
  alsoSvn: boolean;
  needsUpgrade: boolean;
}

/** 工作副本信息（`svn info --xml` + `svnversion` + `propget svn:externals -R`）。 */
export interface WcInfo {
  /** 打开目录的绝对路径；**不是** WC root */
  path: string;
  /** `<wcroot-abspath>` —— 所有 svn 命令的 cwd */
  wcRoot: string;
  url: string;
  /** `^/trunk` —— 分支目录推断的唯一输入 */
  relativeUrl: string;
  repoRoot: string;
  repoUuid: string;
  /** `<entry revision>` = BASE */
  revision: number;
  lastChangedRev: number;
  lastChangedAuthor: string;
  /** ISO 8601 UTC 原样 */
  lastChangedAt: string;
  /** `svnversion` 原样：`7` / `3M` / `3:5M` */
  versionRaw: string;
  mixed: boolean;
  /** 末尾是 `M` —— **不得**把它当版本号的一部分渲染 */
  hasLocalMods: boolean;
  svnVersion: string;
  /** `trunk` / `branches/x` / `tags/y`；推断失败为 `null` */
  branchDir: string | null;
  externalsDirs: string[];
}

/** 仓库锁（`<repos-status><lock>`，仅 `-u` 且他人持锁时出现）。 */
export interface SvnLockInfo {
  owner: string;
  comment: string;
  created: string;
  token: string;
}

/** 一条工作副本改动（`svn status --xml` 的 `<entry>`）。 */
export interface SvnChange {
  path: string;
  item: string;
  props: string;
  /** `-1` = 未版本化 */
  revision: number;
  /** `M` / `A` / `D` / `C` / `?` / `!` */
  status: string;
  /** 已暂存 = 在客户端清单里（后端恒 false，由 `reconcileSvnStage` 回填） */
  staged: boolean;
  /** `-1` = 取不到（`!` / `D`） */
  size: number;
  mtimeMs: number;
  isDir: boolean;
  treeConflicted: boolean;
  outOfDate: boolean;
  lock: SvnLockInfo | null;
  conflictCopies: string[];
  add: number | null;
  del: number | null;
  binary: boolean;
}

/** `get_svn_status` 返回。 */
export interface SvnStatusSnapshot {
  changes: SvnChange[];
  wcVersion: string;
  serverRevision: number | null;
  /** = D-2 的文件条目数（F 区「已暂存 N」与 D-3 副文案同源） */
  pendingCount: number;
  unversionedCount: number;
  externalsBlocked: boolean;
}

/** 一条历史提交（`svn log --xml -v` 的 `<logentry>`）。 */
export interface Revision {
  revision: number;
  author: string;
  /** ISO 8601 UTC 原样 */
  ts: string;
  /** 首行给列表，全文给 E 区 */
  msg: string;
  files: SvnChange[];
}

/** `get_svn_log` 返回（分页游标是 `-r N:1 -l L`，不是 `--skip`）。 */
export interface SvnLogPage {
  revisions: Revision[];
  totalLoaded: number;
  hasMore: boolean;
  oldestLoaded: number;
}

/** `get_svn_revision` 返回。 */
export interface SvnRevisionDetail {
  revision: Revision;
  /** 提交信息正文（首行之后的内容） */
  body: string;
}

/** `svn_commit` 返回。**没有 `Committed revision` 就不是成功**（退出码 0 也可能是假成功）。 */
export interface SvnCommitResult {
  revision: number;
  filesCommitted: number;
  conflicts: string[];
}

/** `svn_update` 返回。 */
export interface SvnUpdateReport {
  fromRevision: string;
  toRevision: number;
  /** 命中「At revision」→ 前端 toast「已经是最新的（rN）」 */
  upToDate: boolean;
  updated: number;
  added: number;
  deleted: number;
  conflicted: number;
  /** `C` 行路径；非空即提示去终端处理（本轮不接管冲突） */
  conflicts: string[];
  /** 逐行字母命中过的全部路径（§11.9 规则 2 用它把已暂存项移回未暂存） */
  touched: string[];
  currentFile: string;
  done: number;
}
