/**
 * 组件测试用的「假 git 后端」：mock `@tauri-apps/api/core` 的 `invoke`。
 *
 * 设计目标：
 * - **真跑 store 动作**：组件测试里点「暂存」，走的是 `store.stageFile()` → `ipc.stageFile()`
 *   的真实链路，只在最底层的 `invoke` 处被拦截，所以能同时验证 UI 与 IPC 参数；
 * - **有状态**：`stage_file` 真的会把文件标记为 staged，`commit` 真的会清空暂存区，
 *   这样「行从未暂存框移到已暂存框」「提交后留在原页签、已暂存清空」这类断言才有意义；
 * - **可注入失败**：`failOnce('push', 'NON_FAST_FORWARD')` 让某条命令抛指定错误码，
 *   用来验证 R-7 弹窗而不是 toast。
 */
import { invoke } from '@tauri-apps/api/core';
import { vi } from 'vitest';

import type { StatusBranchInfo } from '../lib/types';
import type {
  Branch,
  ConflictVersions,
  CredentialProbe,
  DataDirInfo as DataDirInfoOpts,
  RecentRepo,
  BranchSet,
  Commit,
  CommitDetail,
  ErrCode,
  FileChange,
  FilePreview,
  ForcePushPlan,
  ForceUpdatePlan,
  MergePreview,
  MergeResult,
  OpState,
  PushContext,
  RepoSnapshot,
  Stash,
  StatusSnapshot,
  StashPopResult,
  SyncOutcome,
  TabsSession,
  TagConflictInfo,
  ToolProbeRequest,
  ToolProbeResult,
  UndoCommitResult,
  UpdateAllReport,
} from '../lib/types';

/** 被 mock 的 `invoke`（类型见 `@tauri-apps/api/core`）。 */
export const invokeMock = vi.mocked(invoke);

/** 一次调用的记录（命令名 + 入参），用于断言「点暂存真的调了 stage_file」。 */
export interface InvokeCall {
  cmd: string;
  args: Record<string, unknown> | undefined;
}

export interface MockGitOptions {
  /** 初始工作区改动（`staged` 决定它落在哪个框） */
  files?: FileChange[];
  /** R-6：身份是否已配置 */
  userConfigured?: boolean;
  /** R-5：是否有 remote */
  hasRemote?: boolean;
  /**
   * GitHub Device Flow 的轮询状态序列（`github_device_poll` 依次返回，用完后重复最后一个）。
   *
   * 默认 `['ok']`：一次就拿到令牌。用例可以给 `['pending','ok']` 验证「等待中不弹错」，
   * 或 `['expired']` 验证「码过期后给重新获取的入口」。
   */
  devicePolls?: Array<'pending' | 'slow-down' | 'ok' | 'expired' | 'denied' | 'error'>;
  /**
   * 远端地址（默认 `https://github.com/example/fake-repo.git`）。
   *
   * 登录表单要按远端真实协议写凭据：`http` 站点按 `https` 存会「存成功但查不到」，
   * 用例靠这个参数构造 http 远端。
   */
  remoteUrl?: string;
  /** R-4：是否游离 HEAD */
  detached?: boolean;
  /** 当前分支领先上游几个提交 */
  ahead?: number;
  /**
   * v0.3.3：`pull` 回包里的「远端历史被改写」分支（如 `origin/main`）。
   *
   * 后端只在拉取那一瞬间判断得出来（靠拉取前后远端跟踪引用的祖先关系），
   * 假后端没有真实 git，就由用例直接指定这次「发现」了什么。
   */
  pullRewritten?: string[];
  /** 当前分支是否有 upstream */
  hasUpstream?: boolean;
  /** 贮藏列表 */
  stashes?: Stash[];
  /** 提交历史 */
  log?: Commit[];
  /** `get_commit_total` 的返回（v1.2.12）；不传 = 已加载的 `log.length`（夹具里就是总数） */
  commitTotal?: number;
  /**
   * HEAD 提交的正文（`commit_message` 返回「标题 + 空行 + 正文」）。
   *
   * 真实仓库里 `Commit.msg` 只有标题（`%s`），正文只有 `commit_message`（`%B`）拿得到——
   * 「改提交信息不能丢正文」的用例靠它。
   */
  commitBody?: string;
  /** `update_all_branches` 的返回（默认 1 个分支快进 2 个提交） */
  updateAll?: UpdateAllReport;
  /**
   * `open_repo` 的「路径归一化」映射：请求 A → 返回 B。
   *
   * 用来模拟后端把 `d://tmp//REPO-A` 归一化成 `D:/tmp/repo-a` 这类拼写差异
   * （P3：`addTab` 必须沿用已有标签的原样拼写）。
   */
  alias?: Record<string, string>;
  /**
   * `get_status` 返回的 `branch.*` 头（v0.9 T05b 用）。
   *
   * 不传 → `branch: null`（旧行为）。探针用例靠它构造「HEAD 变了 / 没变」，
   * 并验证 `patchRepoFromStatus` 的回填。
   */
  statusBranch?: StatusBranchInfo | null;
  /** `get_data_dir` 是否报告「便携模式」（默认 true） */
  portable?: boolean;
  /** `list_recent_repos` 的返回（默认空；「没有会话时打开最近仓库」的用例需要它） */
  recentRepos?: RecentRepo[];
  /**
   * `get_remote_tags` 的返回（默认 `{ names: [], ok: false }` = 未知）。
   *
   * 侧栏「本地」徽标的用例用它：`ok:true` + 缺某个 tag → 该行打标。
   */
  remoteTags?: { names: string[]; ok: boolean };
  /** 按仓库路径给不同的远端 tag 集合（多标签用例需要区分 A/B 的答案） */
  remoteTagsByPath?: Record<string, { names: string[]; ok: boolean }>;
  /**
   * 哪些提交是「未推送」的（按 hash 或消息片段匹配）。
   *
   * 真实后端按 `rev-list <ref> --not <upstream>` 算；测试里直接点名，
   * 省掉为每个用例搭 bare 远端。
   */
  unpushed?: string[];
  /**
   * 初始标签页会话（`get_tabs_session` 的返回，默认 `null`）。
   *
   * 会话已从 `localStorage` 迁到 `prefs.json`，所以「上次留下的标签组」现在要靠它注入；
   * `set_tabs_session` 会真的改掉这份内存副本，`loadSession()` 因此能读到最新值。
   */
  tabsSession?: TabsSession | null;
  /**
   * `read_file_preview` 的返回（默认一段文本）。
   *
   * 传函数可以按 `(filePath, staged)` 给不同答案 —— 「暂存版 / 工作区版内容不同」
   * 这类用例需要它。
   */
  preview?: FilePreview | ((filePath: string, staged: boolean) => FilePreview);
  /** `prepare_force_update` 的返回（默认「丢 1 条、落后 2 条、两处脏改动」） */
  forceUpdatePlan?: ForceUpdatePlan;
  /**
   * v0.3.18：`push_context` 的返回（默认「有上游、领先 2 个提交」）。
   *
   * 推送按钮的文案 / 可点性全由这份上下文决定，所以「发布分支 / 关联远端 / 强推过」
   * 这些局面的用例都靠它注入。**必须给默认值**：`invokeMock` 对没 mock 的命令直接抛
   * `GIT_FAILED`，`loadPushCtx()` 会在每次推送成功后被调用 —— 不给默认值会让
   * 所有既有推送用例一起变红。
   */
  pushCtx?: Partial<PushContext>;
  /**
   * 按仓库路径给不同的 `push_context`（多标签用例需要区分 A / B 的答案）。
   *
   * 「切标签之后推送上下文有没有跟着换」必须两边给出**不同**的 state 才测得出来：
   * 都用同一个答案时，不刷新和刷新了长得一模一样。
   */
  pushCtxByPath?: Record<string, Partial<PushContext>>;
  /**
   * `set_upstream` 回包的覆盖（默认按「远端已有这条分支」作答：0 提交 / 0 更新）。
   *
   * 后端两条路径的回包数量不一样：`branch --set-upstream-to` 是 `0 / 0`，
   * `push -u` 是 `updatedCount=1` + 推上去的提交数。前端 `setUpstream` 的**成功副文案**
   * 就按这个数量分档（「只改了跟踪关系，去点获取更新」vs「分支已在远端建立」），
   * 所以这条要可注入才测得出来。
   */
  setUpstreamReply?: Partial<SyncOutcome>;
  /** v0.3.18：`prepare_force_push` 的返回（默认「远端会丢 1 条、本地领先 2 条」） */
  forcePushPlan?: ForcePushPlan;
  /** `undo_last_commit` 的返回（默认撤销 HEAD，2 个文件退回暂存区） */
  undoResult?: UndoCommitResult;
  /**
   * 本地标签名（`get_refs` 的 `tags`，默认空数组）。
   *
   * 「推送所有」的数量文案要数标签，`push_all` 的 mock 直接按这个数组长度作答。
   */
  tags?: string[];
  /**
   * v0.1.0：`merge_preview` 的返回（默认「并入 2 条、当前分支独有 1 条」= 会生成合并提交）。
   *
   * 弹窗的四态各要一份数字，所以做成可注入而不是写死。
   */
  mergePreview?: MergePreview;
  /** v0.1.0：`merge_branch` 的返回（默认一次真合并：新生成 1 条合并提交） */
  mergeResult?: MergeResult;
  /**
   * v0.1.0：`get_op_state` 的返回（默认 `idle`）。
   *
   * 状态栏与冲突视图的用例需要「仓库停在合并中间」这一态。
   */
  opState?: OpState;
  /**
   * v0.1.0：`continue_op` 的返回（默认 `idle` = 继续成功、中间态结束）。
   *
   * 语义提醒：`continue_op` 之后仓库就**不再**停在中间态了，所以默认是 idle 而不是
   * `options.opState`。只有「变基还有下一个提交」这种真的停在半路的场景才需要注入它
   * （那时也不会回到变更页，`refreshOpState` 应该继续把人留在冲突视图）。
   */
  continueResult?: OpState;
  /**
   * v0.1.0：`abort_op` 的返回（默认 `idle` = 放弃成功后没有中间态）。
   *
   * 与 `opState` 分开：用例常常需要「放弃**前**是 merging、放弃**后**是 idle」，
   * 一个字段表达不了两个时刻。`abort_op` 一旦被调用，`get_op_state` 也改报这个值。
   */
  abortResult?: OpState;
  /**
   * v0.3.4：`probe_credential_helper` 的返回（登录表单下方那句「令牌存哪去了」）。
   *
   * 默认 `{ helper: 'manager', hasHelper: true, hasGcm: true }` = 装了 GCM 的普通 Windows 机器；
   * 「没有助手」的分支用 `{ helper: '', hasHelper: false, hasGcm: false }`（那时表单不出现）。
   */
  credentialProbe?: CredentialProbe;
  /**
   * v0.3.14：`branch_delete_preview` 的返回（删除分支弹窗的判据）。
   *
   * 默认 `{ unmerged: 0, merged: true }` = 已合并、`git branch -d` 会放行；
   * 给 `{ unmerged: 2, merged: false }` 就得到「只剩强制删除」那一屏。
   */
  deletePreview?: { unmerged: number; merged: boolean };
  /**
   * v1.3：`probe_tools` 的返回（设置 → 工具「只列本机装了的」）。
   *
   * 不传时**把所有候选的第一个路径都当作存在** —— 假后端等价于「这台机器什么都装了」，
   * 既有用例（点「Sublime Text」之类）因此照旧能点到。要测过滤效果就显式给一份，
   * 只列出想让它「装了」的那几项。
   */
  toolProbes?: { kind: string; key: string; path: string }[];
  /**
   * `get_refs` 的覆盖（本地 / 远端分支）。
   *
   * 「上游已经失效」这一现场的形状在这里是注定的：本地分支的 `upstream` 还指着
   * `origin/master`，而 `remote` 里只剩 `origin/main`（`master` 已被改名 / 删除，
   * `git for-each-ref` 输出 `...|origin/master|gone|...`）。默认那份「本地 main 关联
   * origin/main」构造不出这个局面，所以整份覆盖，不做合并。
   */
  branches?: { local?: Branch[]; remote?: Branch[] };
  /**
   * 「fetch 之后远端引用变了」：`update_all_branches` 一旦被调用，`get_refs` 就改答这一份。
   *
   * `branches` 是**安装时**捕获的常量，用例根本观测不到「fetch 回来的新引用有没有落进
   * 界面数据片」——「获取更新只 fetch 了、但 refs / log / status 一样没刷新」这种回归
   * 因此会假绿（QA 的变异测试正是这么把 `applyRepo` + `reload*` 删掉还全绿的）。
   *
   * 传一份「快进之后」的整份覆盖即可，字段语义与 `branches` 完全相同（没传的那半仍走
   * `branches` / 默认）。触发点只挂在 `update_all_branches` 上：它内部第一步就是
   * `git fetch --all --prune`，契约上「拉完多出一条远端分支」正是这次 fetch 的结果。
   */
  branchesAfterFetch?: { local?: Branch[]; remote?: Branch[] };
  /**
   * 「fetch 之后仓库概览变了」：`update_all_branches` 跑过之后，`refresh_repo` 的返回多出这些字段。
   *
   * 与 `branchesAfterFetch` 配套，用来观测 `applyRepo`：`applyRepo` 只往 `repo` 这个数据片
   * 写真值，而 `snapshot()` 默认每次都返回同一份，所以「refresh_repo 调了、但结果没落进
   * store」这种回归**在旧 mock 里根本看不出来**（QA 变异 M8 把 `applyRepo` 删掉仍全绿）。
   *
   * 最自然的一个字段是 `lastFetchAt`（状态栏「上次获取」）：「获取更新」跑完之后它必须变 ——
   * 这是用户点这颗按钮最直接该看到的东西。
   */
  repoAfterFetch?: Partial<RepoSnapshot>;
  /**
   * 每条命令的**副作用钩子**：在 handler 算出结果之后、`invoke` 返回之前同步调用。
   *
   * 用来观测「这条 IPC 还挂在半路」那一瞬的 store 状态。典型是 `update_all_branches`
   * 里采样 `busy`：v1.2.11 的「降级路径期间仍占着 busy」只有在**这次 IPC 尚未 resolve**
   * 时才测得准 —— 等 `await syncPull()` 回来再看，`busy` 早被收干净了，断言等于空转
   * （QA 的变异 M5 提前清掉 busy，那种写法一条都不会红）。
   *
   * 钩子不返回值（`invoke` 仍返回 handler 的结果）、不吞异常（抛出来就是这次 IPC 失败）。
   */
  hooks?: Partial<Record<string, (args?: Record<string, unknown>) => void>>;
}

export interface MockGit {
  /** 全部 invoke 记录 */
  calls: InvokeCall[];
  /** 某条命令被调用的次数 */
  count: (cmd: string) => number;
  /** 某条命令最后一次的入参 */
  lastArgs: (cmd: string) => Record<string, unknown> | undefined;
  /** 让某条命令**下一次**调用时抛出指定错误码（之后恢复正常） */
  failOnce: (cmd: string, code: ErrCode, detail?: string) => void;
  /** 同 `failOnce`，但可以带上 `message` / `tagConflict`（标签冲突弹窗要用结构化载荷） */
  failOnceError: (
    cmd: string,
    error: { code: ErrCode; message?: string; detail?: string; tagConflict?: TagConflictInfo },
  ) => void;
  /** 让某条命令**接下来 N 次**调用都抛错（`failOnce` 只能挡一次，这里补上连续失败） */
  failTimes: (cmd: string, times: number, code: ErrCode, detail?: string) => void;
  /** 当前工作区的文件列表（断言迁移用） */
  files: () => FileChange[];
  /** 当前「落盘」的标签页会话（`get_tabs_session` 现在会返回的那份） */
  tabsSession: () => TabsSession | null;
  /** 改 `get_status` 的 `branch.*` 头（用例中途模拟 HEAD 变了 / 没变） */
  setStatusBranch: (branch: StatusBranchInfo | null) => void;
}

/** 默认提交历史（线性 3 条，与真实仓库形状一致）。 */
function defaultLog(): Commit[] {
  return [
    {
      hash: '9b43b16aa',
      shortHash: '9b43b16',
      msg: 'feat: ZGit 一期原型（可交互 HTML）',
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: '2026-10-26T19:43:00+08:00',
      parents: ['21f0e08aa'],
      isMerge: false,
      unpushed: false,
    },
    {
      hash: '21f0e08aa',
      shortHash: '21f0e08',
      msg: 'chore: 忽略构建/渲染临时产物',
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: '2026-10-26T19:40:00+08:00',
      parents: ['e73d7aaaa'],
      isMerge: false,
      unpushed: false,
    },
    {
      hash: 'e73d7aaaa',
      shortHash: 'e73d7aa',
      msg: 'docs: Git 客户端设计方案与一期交付物',
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: '2026-10-25T18:00:00+08:00',
      parents: [],
      isMerge: false,
      unpushed: false,
    },
  ];
}

/** 构造一个文件改动。 */
export function change(path: string, staged: boolean, status: FileChange['status'] = 'M'): FileChange {
  return { path, origPath: null, status, add: 12, del: 3, binary: false, staged };
}

/**
 * 默认的文本预览（暂存版与工作区版内容不同，便于断言「读的是哪一份」）。
 *
 * `worktreeDiffers` 默认 false；`MM`（add 之后再改）的用例用 `options.preview`
 * 传自己的工厂函数打开它。
 */
export function textPreview(
  filePath: string,
  staged: boolean,
  worktreeDiffers = false,
): FilePreview {
  const body = staged ? `暂存版：${filePath}\n` : `工作区版：${filePath}\n`;
  return {
    kind: 'text',
    text: body,
    byteSize: body.length,
    lineCount: 1,
    truncated: false,
    worktreeDiffers: staged && worktreeDiffers,
  };
}

/** 空中间态（`get_op_state` 的默认答案：没有进行中的操作）。 */
export function idleOpState(): OpState {
  return {
    kind: 'idle',
    from: '',
    onto: '',
    step: null,
    files: [],
    supports: { continueOp: false, abortOp: false, skipOp: false },
    unresolved: 0,
  };
}

/**
 * 「仓库停在合并中间，`paths` 这几个文件还没解决」。
 *
 * 状态栏的「合并中 · N 个未解决」与冲突视图的收尾按钮都靠它构造前提 ——
 * 真实后端这两种信息来自同一条 `get_op_state`。
 *
 * `oursTip` / `theirsTip` 是固定假数据（形状与真实后端逐字段一致）：
 * 冲突视图的「来源」行要显示 `名字（本地） 作者 时间 → 短 hash`，
 * 这里让两侧能看出区别（不同 hash / 不同时间），又不依赖当前系统时间。
 */
export function mergingOpState(paths: string[] = ['a.txt']): OpState {
  return {
    kind: 'merging',
    from: 'feat',
    onto: 'main',
    // ours = 当前分支（main）尖端
    oursTip: {
      hash: '33f3dc7',
      author: 'Jane.Doe',
      date: '2026-07-15T14:09:43+08:00',
    },
    // theirs = 被合并进来的分支（feat）尖端
    theirsTip: {
      hash: 'c94feb1',
      author: 'Jane.Doe',
      date: '2026-07-14T09:31:05+08:00',
    },
    step: null,
    files: paths.map((path) => ({
      path,
      code: 'UU',
      baseExists: true,
      oursExists: true,
      theirsExists: true,
      binary: false,
      resolved: false,
    })),
    // 合并没有「跳过这个提交」
    supports: { continueOp: true, abortOp: true, skipOp: false },
    unresolved: paths.length,
  };
}

/**
 * 「索引里有未合并项，但不是任何多步操作的中途」（`kind: 'unmerged'`）。
 *
 * 真实来源是「贮藏并更新」恢复改动那一步：`git stash pop` 冲撞**不写** `MERGE_HEAD`，
 * 后端只能靠 `git ls-files -u` 认出来（`conflict.rs::KIND_UNMERGED`）。
 *
 * `supports` 三项全 false 是这一态的关键差异：没有 `--continue / --abort / --skip`
 * 可言，收尾就是「把文件都 `git add` 完」，索引干净后后端直接回到 `idle`。
 * 冲突视图因此**不该**渲染继续 / 放弃 / 跳过按钮。
 */
export function unmergedOpState(paths: string[] = ['a.txt']): OpState {
  return {
    kind: 'unmerged',
    // 贮藏不是一条分支：「从哪来」空着，「到哪去」是当前分支
    from: '',
    onto: 'main',
    step: null,
    files: paths.map((path) => ({
      path,
      code: 'UU',
      baseExists: true,
      oursExists: true,
      theirsExists: true,
      binary: false,
      resolved: false,
    })),
    supports: { continueOp: false, abortOp: false, skipOp: false },
    unresolved: paths.length,
  };
}

/** 把 Tauri 的 `InvokeArgs`（可能是二进制）收敛成普通对象；测试里只传对象。 */
function toRecord(args: unknown): Record<string, unknown> | undefined {  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  return undefined;
}

/**
 * 安装假后端并返回控制器。
 *
 * 调用前必须在测试文件顶部 `vi.mock('@tauri-apps/api/core')`（见各测试文件）。
 */
export function installMockGit(options: MockGitOptions = {}): MockGit {
  const files: FileChange[] = (options.files ?? []).map((file) => ({ ...file }));
  const stashes: Stash[] = [...(options.stashes ?? [])];
  const log: Commit[] = [...(options.log ?? defaultLog())];
  const repoPath = 'D:/tmp/fake-repo';
  const calls: InvokeCall[] = [];
  const failures = new Map<
    string,
    { code: ErrCode; detail?: string; message?: string; tagConflict?: TagConflictInfo; remaining: number }
  >();
  // 标签页会话是有状态的一份内存副本（`set_tabs_session` 真的改它）
  let tabsSession: TabsSession | null = options.tabsSession ?? null;
  // `get_status` 的 branch 头可以在用例中途改（模拟 HEAD 变了）
  let statusBranch: StatusBranchInfo | null = options.statusBranch ?? null;
  /**
   * `abort_op` 是否已经跑过。
   *
   * 假后端必须**有状态**：放弃成功之后仓库就没有中间态了，`get_op_state` 再报
   * `merging` 会让「放弃 → 回变更页」这条路径永远走不完（收尾时会再探一次，
   * 又被打回冲突视图）。真实后端的 `--abort` 就是把 `.git/MERGE_HEAD` 删掉。
   */
  let aborted = false;
  /**
   * `update_all_branches`（内部第一步就是 `git fetch --all --prune`）是否已经跑过。
   *
   * 只用作 `options.branchesAfterFetch` 的开关：没传那份覆盖时这个标记不起任何作用，
   * 既有用例的默认行为一字不变。
   */
  let fetched = false;

  const currentBranch = (): Branch => ({
    name: 'main',
    isRemote: false,
    commitHash: log[0]?.hash ?? '',
    upstream: options.hasUpstream === false ? null : 'origin/main',
    ahead: options.ahead ?? 0,
    behind: 0,
    isCurrent: true,
  });

  const branches = (): BranchSet => ({
    /**
     * `options.branches` 给的是**整份**覆盖（不是合并）：
     * 「上游失效」那组用例要的正是「本地 master 关联 origin/master，远端只剩 origin/main」
     * 这种形状，默认那份本地 main + origin/main 拼不出来。
     *
     * `branchesAfterFetch` 同理，只是它**要等 `update_all_branches` 跑过**才生效 ——
     * 那是「fetch 前 / fetch 后」两个时刻的差别，不是另一份配置。
     */
    local: (fetched ? options.branchesAfterFetch?.local : undefined) ??
      options.branches?.local ?? [currentBranch()],
    remote:
      (fetched ? options.branchesAfterFetch?.remote : undefined) ??
      options.branches?.remote ??
      (options.hasRemote === false
        ? []
        : [
            {
              name: 'origin/main',
              isRemote: true,
              commitHash: '21f0e08aa',
              upstream: null,
              ahead: 0,
              behind: 0,
              isCurrent: false,
            },
          ]),
    tags: (options.tags ?? []).map((name, index) => ({
      name,
      commitHash: log[0]?.hash ?? '9b43b16aa',
      // 逐条错开时间：侧栏默认「时间 新→旧」，同一秒的两条会让顺序不可复现
      creatorDate: `2026-01-0${(index % 9) + 1}T00:00:00+08:00`,
    })),
  });

  /**
   * `get_status` 的实现（v0.9：支持 `fast`）。
   *
   * `fast` 时按后端语义返回「不算行数」：`add/del = null`、`countsPending = true`
   * （有改动时）。探针用例要靠它验证 `mergeCounts` 不把行数闪成 `+?`。
   */
  const status = (args?: Record<string, unknown>): StatusSnapshot => {
    const fast = args?.['fast'] === true;
    return {
      changes: files.map((file) => (fast ? { ...file, add: null, del: null, binary: false } : { ...file })),
      stagedCount: files.filter((file) => file.staged).length,
      unstagedCount: files.filter((file) => !file.staged).length,
      branch: statusBranch,
      countsPending: fast && files.length > 0,
    };
  };

  /** 取路径最后一段（`open_repo` / `refresh_repo` 按入参返回，便于多仓库用例）。 */
  const nameOf = (path: string): string => {
    const parts = path.replace(/\\/g, '/').split('/').filter((item) => item !== '');
    return parts.length === 0 ? path : (parts[parts.length - 1] as string);
  };

  /* Device Flow 的轮询队列：每次 `github_device_poll` 取一个，取完停在最后一个。 */
  const devicePolls: Array<'pending' | 'slow-down' | 'ok' | 'expired' | 'denied' | 'error'> = [
    ...(options.devicePolls ?? ['ok' as const]),
  ];

  const snapshot = (path: string = repoPath): RepoSnapshot => ({
    path,
    name: nameOf(path),
    gitVersion: 'git version 2.55.0.windows.3',
    currentBranch: 'main',
    detached: options.detached ?? false,
    /*
     * 与真后端同形：`repo.rs::head_group` 取 `rev-parse --short HEAD`，是 **7 位短 hash**。
     * 这里若抄成 `log[0].hash`（完整 hash），任何「短 hash 与完整 hash 直接全等」的写法都会
     * 在单测里假装通过、真机永远为假（v0.3.12 的 HEAD 竖条就是这么漏掉的）。
     */
    headHash: log[0]?.shortHash ?? '',
    ahead: options.ahead ?? 0,
    behind: 0,
    hasRemote: options.hasRemote ?? true,
    remotes: options.hasRemote === false ? [] : ['origin'],
    // R-11：remote 名 → URL（后端 `git config --get-regexp '^remote\..*\.url$'` 的结果）
    remoteUrls:
      options.hasRemote === false
        ? {}
        : { origin: options.remoteUrl ?? 'https://github.com/example/fake-repo.git' },
    lastFetchAt: '2026-10-28T10:00:00+08:00',
    userConfigured: options.userConfigured ?? true,
    worktreeClean: files.length === 0,
    changeCount: files.length,
    // 「fetch 之后」那份概览（不传 = 与 fetch 前完全一样，既有用例不受影响）
    ...(fetched ? options.repoAfterFetch : undefined),
  });

  const outcome = (kind: string, extra: Partial<SyncOutcome> = {}): SyncOutcome => ({
    kind,
    updatedCount: 0,
    commitCount: 0,
    message: '',
    upstreamCreated: false,
    ...extra,
  });

  /** v0.3.9：设置里指定的 git 可执行文件（`set_git_path` 写入，`get_prefs` 读出）。 */
  let gitPath: string | null = null;

  const handlers: Record<string, (args?: Record<string, unknown>) => unknown> = {
    probe_git: () => ({ found: true, version: 'git version 2.55.0.windows.3', exePath: 'C:/git/git.exe' }),
    get_prefs: () => ({
      theme: 'dark',
      recentRepos: [],
      logPageSize: 2000,
      sshKey: null,
      // v0.3.9：Git 可执行文件路径（空 = 走 PATH）
      gitPath,
    }),
    /*
     * #86 `set_git_path`（v0.3.9）：真实后端会校验 exe 并清探测缓存，假后端只回写字段。
     * 回包形状与 `Prefs` 一致，调用方（设置弹窗）会从 `gitPath` 里读归一化后的值。
     */
    set_git_path: (args) => {
      const raw = args?.['path'];
      gitPath = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
      return { theme: 'dark', recentRepos: [], logPageSize: 2000, sshKey: null, gitPath };
    },
    get_data_dir: (): DataDirInfoOpts => ({
      path: 'D:/portable/data',
      webviewPath: 'D:/portable/data/webview',
      logPath: 'D:/portable/data/logs',
      portable: options.portable ?? true,
      fallbackReason: (options.portable ?? true) ? null : '程序目录不可写：C:/Program Files/ZGit/data',
    }),
    get_remote_tags: (args) => {
      const path = String(args?.['path'] ?? '');
      return (
        options.remoteTagsByPath?.[path] ??
        options.remoteTags ?? { names: [], ok: false }
      );
    },
    set_prefs: () => undefined,
    /* -------- 标签页会话（prefs.json；默认没有会话） -------- */
    get_tabs_session: () => tabsSession,
    set_tabs_session: (args) => {
      // 真实后端会把 `null` 当成「清空」，这里保持一致
      tabsSession = (args?.['session'] as TabsSession | null | undefined) ?? null;
      return undefined;
    },
    list_recent_repos: () => options.recentRepos ?? [],
    forget_recent_repo: () => [],
    open_repo: (args) => {
      const asked = String(args?.['path'] ?? repoPath);
      return snapshot(options.alias?.[asked] ?? asked);
    },
    refresh_repo: (args) => snapshot(String(args?.['path'] ?? repoPath)),
    /**
     * #31：`git init` —— 返回与 `open_repo` 同形的快照（路径写入 `init_repo` 的入参）。
     *
     * 注意：真实后端 v0.1.5 起**不再幂等**——目录已是仓库时返回 `ALREADY_REPO`
     * （「新建」入口只做新建这一件事，不替用户打开）。这里默认返回成功，
     * 代表「空目录 init」这条正常路径；要测 ALREADY_REPO 用
     * `mock.failOnce('init_repo', 'ALREADY_REPO')`。
     */
    init_repo: (args) => ({
      ...snapshot(),
      path: String(args?.['path'] ?? repoPath),
      name: 'new-repo',
      currentBranch: 'main',
      headHash: '',
      ahead: 0,
      behind: 0,
      hasRemote: false,
      remotes: [],
      remoteUrls: {},
      lastFetchAt: null,
      changeCount: 0,
      worktreeClean: true,
    }),
    get_refs: branches,
    get_log: () => {
      const marks = options.unpushed ?? [];
      const commits = log.map((commit) => ({
        ...commit,
        unpushed: marks.some((mark) => commit.hash.includes(mark) || commit.msg.includes(mark)),
      }));
      return { commits, totalLoaded: commits.length, hasMore: false };
    },
    /*
     * v1.2.12：当前分支总提交数（状态栏「共 M 个提交」）。
     * 默认给已加载的 log 条数（测试夹具里就是总数），要单独测大仓库 / 空仓库用 `commitTotal`。
     */
    get_commit_total: () => options.commitTotal ?? log.length,
    get_status: (args) => status(args),
    get_commit_detail: (args) => {
      const hash = String(args?.['hash'] ?? '');
      const commit = log.find((item) => item.hash === hash) ?? log[0];
      const detail: CommitDetail = {
        commit: commit as Commit,
        files: [change('src/App.tsx', false)],
        // v0.3.10：详情带正文（`%b`）。假后端只有一份正文可给，与 `commit_message` 共用
        body: options.commitBody ?? '',
      };
      return detail;
    },
    get_stash_list: () => stashes,
    get_stash_detail: (args) => {
      const index = Number(args?.['index'] ?? 0);
      return { stash: stashes[index], files: [change('src/old.ts', false)] };
    },
    /* -------- 暂存区：真的改状态 -------- */
    stage_file: (args) => {
      const filePath = String(args?.['filePath'] ?? '');
      for (const file of files) {
        if (file.path === filePath) {
          file.staged = true;
        }
      }
      return status();
    },
    unstage_file: (args) => {
      const filePath = String(args?.['filePath'] ?? '');
      for (const file of files) {
        if (file.path === filePath) {
          file.staged = false;
        }
      }
      return status();
    },
    /** #16b 批量暂存：一次调用改一批（真后端一次 `git add -- <paths…>` + 一次 status）。 */
    stage_files: (args) => {
      const list = (args?.['files'] as string[] | undefined) ?? [];
      for (const file of files) {
        if (list.includes(file.path)) {
          file.staged = true;
        }
      }
      return status();
    },
    /** #17b 批量取消暂存。 */
    unstage_files: (args) => {
      const list = (args?.['files'] as string[] | undefined) ?? [];
      for (const file of files) {
        if (list.includes(file.path)) {
          file.staged = false;
        }
      }
      return status();
    },
    stage_all: () => {
      for (const file of files) {
        file.staged = true;
      }
      return status();
    },
    unstage_all: () => {
      for (const file of files) {
        file.staged = false;
      }
      return status();
    },
    /* -------- 提交 / 同步 -------- */
    commit: () => {
      const committed = files.filter((file) => file.staged).length;
      for (let index = files.length - 1; index >= 0; index -= 1) {
        if (files[index]?.staged === true) {
          files.splice(index, 1);
        }
      }
      log.unshift({
        hash: 'newcomm1',
        shortHash: 'newcomm',
        msg: 'feat: 新提交',
        author: 'tianlan',
        authorEmail: 'tianlan@example.com',
        ts: '2026-10-29T09:00:00+08:00',
        parents: ['9b43b16aa'],
        isMerge: false,
        unpushed: false,
      });
      return { hash: 'newcomm1', subject: 'feat: 新提交', filesCommitted: committed };
    },
    push: () => outcome('push', { commitCount: options.ahead ?? 0, message: '已推送 1 个提交' }),
    pull: () => outcome('pull', { rewrittenRefs: options.pullRewritten ?? [] }),
    /**
     * 工具栏「变基更新」：`git pull --rebase`。
     *
     * 默认按「1 个本地提交被重放到 origin/main 之上」作答 —— 变基成功时
     * `updatedCount=1`（HEAD 动了）而 `commitCount` 只数**远端新到**的提交（这里是 0），
     * 前端据此选 toast 的级别，用例也能断言「调的是 pull_rebase 而不是 pull」。
     */
    pull_rebase: () =>
      outcome('pull', { updatedCount: 1, commitCount: 0, message: '已把 1 个本地提交变基到 origin/main' }),
    /**
     * 工具栏「合并更新」：`git pull --no-rebase`。
     *
     * 默认按「真合并」作答 —— `updatedCount=1`、`commitCount` 是远端带回来的提交数，
     * 文案里明说多了一条合并提交。用例可借此断言「调的是 pull_merge 而不是
     * pull / pull_rebase」，以及 toast 用的是后端文案。
     */
    pull_merge: () =>
      outcome('pull', {
        updatedCount: 1,
        commitCount: 2,
        message: '已合并 2 个提交（origin/main），生成了一条合并提交',
      }),
    fetch: () => outcome('fetch'),
    update_branch: () => outcome('updateBranch', { commitCount: 2, message: 'main 已快进 2 个提交' }),
    update_all_branches: (): UpdateAllReport => {
      // 它内部第一步就是 `git fetch --all --prune` → 之后的 `get_refs` 改答「fetch 之后」那份
      fetched = true;
      return (
        options.updateAll ?? {
          branches: [{ name: 'main', kind: 'updated', commitCount: 2, detail: null }],
          updatedCount: 1,
          commitCount: 2,
          skipped: 0,
        }
      );
    },
    checkout_branch: () => undefined,
    create_branch: () => undefined,
    stash_push: () => {
      const count = files.length;
      stashes.unshift({
        index: 0,
        msg: 'WIP on main: 9b43b16',
        branch: 'main',
        base: '9b43b16',
        ts: '2026-10-29T09:00:00+08:00',
        fileCount: count,
      });
      files.splice(0, files.length);
      return { files: [], stashIndex: 0 };
    },
    stash_pop: () => ({ files: [], remaining: 0 }),
    /*
     * v0.3.1 收口：`stash_apply` / `stash_drop` / `stash_clear` / `stash_rename` 此前
     * **一个 handler 都没有**。缺 handler 时 `invoke` 直接抛「未 mock 的命令」，于是
     * 用例只能验「被 bgSync 挡下（IPC 0 次）」那一侧 —— 反向的「没被挡时确实发命令」
     * 写不出来，命令名写错（`stash_apply` 误写成 `stash_pop`）也永远发现不了。
     * 返回形状照 `stash_push` / `stash_pop`：`stash_apply` 回 `StashPopResult`，其余 void。
     */
    stash_apply: (args): StashPopResult => {
      // 与 `stash_pop` 的唯一区别：贮藏**保留**着，所以 remaining 不减
      const index = Number(args?.['index'] ?? 0);
      const target = stashes[index];
      return {
        files: target === undefined ? [] : [change('src/old.ts', false)],
        remaining: stashes.length,
      };
    },
    stash_drop: (args) => {
      const index = Number(args?.['index'] ?? 0);
      if (index >= 0 && index < stashes.length) {
        stashes.splice(index, 1);
      }
      return undefined;
    },
    stash_clear: () => {
      stashes.splice(0, stashes.length);
      return undefined;
    },
    stash_rename: (args) => {
      const index = Number(args?.['index'] ?? 0);
      const message = String(args?.['message'] ?? '');
      const target = stashes[index];
      if (target !== undefined && message !== '') {
        // git 的语义：改名是「重建一条 stash」→ 挪到 stash@{0}
        stashes.splice(index, 1);
        stashes.unshift({ ...target, index: 0, msg: message });
      }
      return undefined;
    },
    /* -------- v0.3 新增命令 -------- */
    restore_files: (args) => {
      const list = (args?.['files'] as string[] | undefined) ?? [];
      for (let index = files.length - 1; index >= 0; index -= 1) {
        const path = files[index]?.path ?? '';
        if (list.includes(path)) {
          files.splice(index, 1);
        }
      }
      return status();
    },
    ignore_paths: (args) => {
      const list = (args?.['files'] as string[] | undefined) ?? [];
      for (const ext of (args?.['exts'] as string[] | undefined) ?? []) {
        for (let index = files.length - 1; index >= 0; index -= 1) {
          if ((files[index]?.path ?? '').toLowerCase().endsWith(ext)) {
            files.splice(index, 1);
          }
        }
      }
      for (let index = files.length - 1; index >= 0; index -= 1) {
        const path = files[index]?.path ?? '';
        // v0.3.17：`files` 里也可能是**目录**（右键「忽略该目录」），按前缀展开，
        // 与后端 `ignore_paths` 一致 —— 只认完全相同的那一条会把整棵树漏掉，
        // 组件测试就会看到「忽略目录后子文件还在」这种假红。
        if (list.some((item) => item === path || path.startsWith(`${item}/`))) {
          files.splice(index, 1);
        }
      }
      return status();
    },
    stash_push_paths: (args) => {
      const list = (args?.['files'] as string[] | undefined) ?? [];
      const chosen = files.filter((file) => list.includes(file.path));
      stashes.unshift({
        index: 0,
        msg: String(args?.['message'] ?? 'WIP on main'),
        branch: 'main',
        base: '9b43b16',
        ts: '2026-10-29T09:00:00+08:00',
        fileCount: chosen.length,
      });
      for (let index = files.length - 1; index >= 0; index -= 1) {
        if (list.includes(files[index]?.path ?? '')) {
          files.splice(index, 1);
        }
      }
      return { files: chosen, stashIndex: 0 };
    },
    /*
     * GitHub Device Flow（v1.2.x）。interval 故意给 0.02 秒：前端按它定时轮询，
     * 用真实默认值 5 秒会让用例白等 5 秒。
     */
    github_device_start: () => ({
      userCode: 'WDJB-MJHT',
      verificationUri: 'https://github.com/login/device',
      deviceCode: 'device-code',
      interval: 0.02,
      expiresIn: 900,
    }),
    github_device_poll: () => {
      const status = devicePolls.length > 1 ? (devicePolls.shift() as string) : (devicePolls[0] ?? 'ok');
      const base = { status, token: null, username: null, interval: null } as Record<string, unknown>;
      switch (status) {
        case 'ok':
          return {
            ...base,
            token: 'gho_test_token',
            username: 'tt22yui',
            detail: '授权成功',
          };
        case 'pending':
          return { ...base, detail: '等待你在网页上确认' };
        case 'slow-down':
          return { ...base, detail: '轮询太快，已放慢', interval: 5 };
        case 'expired':
          return { ...base, detail: '这个码过期了，重新获取一个' };
        case 'denied':
          return { ...base, detail: '你取消了授权，可以重新来一次' };
        default:
          return { ...base, detail: '授权失败' };
      }
    },
    clone_repo: (args) => {
      const parent = String(args?.['parentDir'] ?? '');
      const url = String(args?.['url'] ?? 'repo.git');
      const last = url.trim().replace(/\/+$/, '').split(/[/:]/).pop() ?? 'repo';
      const name = last.replace(/\.git$/, '');
      const path = `${parent}/${name}`;
      return { ...snapshot(path), changeCount: 0, worktreeClean: true, hasRemote: true };
    },
    open_in_shell: () => undefined,
    open_diff_window: () => ({
      // 组件测试里默认走「窗口开不起来 → 浮层降级」分支（不需要真窗口）
      windowOpened: false,
      label: 'diff',
      tabId: 'tab-1',
      payload: {
        label: 'diff',
        tabId: 'tab-1',
        path: 'src/app.ts',
        status: 'M',
        source: 'worktreeUnstaged',
        contextLabel: '工作区 · 未暂存',
        diffText: '@@ -1,2 +1,2 @@\n ctx\n-old\n+new',
        binary: false,
        byteSize: 64,
        lineCount: 3,
        truncated: false,
        oldLabel: 'a/src/app.ts',
        newLabel: 'b/src/app.ts',
        ignoreWs: false,
        fullContext: true,
      },
    }),
    get_diff_tabs: () => [],
    close_diff_tab: () => true,
    // v0.6 SSH 私钥：把入参原样回显成「生效值」，便于断言 UI 提交的路径
    set_ssh_key: (args) => ({
      theme: 'dark',
      recentRepos: [],
      logPageSize: 2000,
      sshKey: (args?.['key'] as string | null | undefined) ?? null,
    }),
    // v0.6 侧栏右键：标签 4 条 + 分支 3 条（默认都成功，用例只断言调了谁、参数是什么）
    checkout_tag: () => undefined,
    push_tag: () => undefined,
    override_tag: () => undefined,
    /**
     * 工具栏「推送所有」：当前分支的提交 + 全部本地标签。
     *
     * 返回 `SyncOutcome`（`kind: 'pushAll'`）。默认按「`options.ahead` 个提交 + 本地
     * 全部标签都推上去了」作答，用例既能断言调用次数，也能断言成功文案。
     */
    push_all: (): SyncOutcome => {
      const tags = (options.tags ?? []).length;
      const commits = options.ahead ?? 0;
      const message =
        commits > 0 && tags > 0
          ? `已推送 ${commits} 个提交、${tags} 个标签`
          : commits > 0
            ? `已推送 ${commits} 个提交`
            : tags > 0
              ? `已推送 ${tags} 个标签`
              : '没有需要推送的内容';
      return outcome('pushAll', {
        updatedCount: tags,
        commitCount: commits,
        message,
      });
    },
    delete_tag: () => undefined,
    delete_remote_tag: () => undefined,
    rename_branch: () => undefined,
    delete_branch: () => undefined,
    /**
     * v0.3.14：删除分支弹窗的判据（`rev-list --count HEAD..<branch>`）。
     *
     * 默认「已合并、0 个未合并提交」——弹窗因此给两档、安全带推荐；
     * 未合并的分支用 `deletePreview: { unmerged: 2, merged: false }`，弹窗只剩强制一档。
     * 注入失败用 `failOnce('branch_delete_preview', …)`，弹窗会退化成「—」。
     */
    branch_delete_preview: () => options.deletePreview ?? { unmerged: 0, merged: true },
    delete_remote_branch: () => undefined,
    checkout_remote_branch: () => undefined,
    // v0.7 历史右键：提交级 9 条（默认成功；冲突 / 脏工作区用 failOnce 注入）
    create_tag: () => undefined,
    create_patch: (args) => {
      // 真实后端返回补丁文件名列表（按旧→新）；这里按 hash 拼稳定的名字
      const raw = args?.['revs'];
      const revs = Array.isArray(raw)
        ? raw.map((item) => String(item))
        : [String(args?.['rev'] ?? '0000000')];
      return revs.map(
        (rev, index) => `${String(index + 1).padStart(4, '0')}-${rev.slice(0, 7)}.patch`,
      );
    },
    revert_commit: () => undefined,
    /**
     * v0.3.1：`reset_to` 多了 `mode`（`mixed` / `hard`）。
     *
     * 假后端不改状态（用例断言的是「传了什么」，用 `lastArgs('reset_to')` 取），
     * 这里只需要「多余的参数不会让它报错」。
     */
    reset_to: () => undefined,
    // v0.3.1：文件内容预览（默认一段文本；按需用 `options.preview` 覆盖）
    read_file_preview: (args) => {
      const filePath = String(args?.['filePath'] ?? '');
      const staged = args?.['staged'] === true;
      if (typeof options.preview === 'function') {
        return options.preview(filePath, staged);
      }
      return options.preview ?? textPreview(filePath, staged);
    },
    // v0.3.1：强制更新的两步（plan 只读，force 真的动）
    prepare_force_update: (): ForceUpdatePlan =>
      options.forceUpdatePlan ?? {
        branch: 'main',
        upstream: 'origin/main',
        remote: 'origin',
        localHead: '9b43b16aa0',
        upstreamHead: '21f0e08aa0',
        discardCommits: 1,
        behindCommits: 2,
        dirtyFiles: 1,
        stagedFiles: 2,
        untrackedFiles: 3,
      },
    force_update: () => outcome('forceUpdate', { commitCount: 2, message: '已对齐到 origin/main' }),
    /*
     * v0.3.18：推送上下文 / 关联远端 / 强制推送的 4 条。
     *
     * `push_context` 的默认值必须**跟着 `hasRemote` / `detached` / `hasUpstream` 走**，
     * 不能写死「领先 2 个」：v0.3.18 之后推送按钮完全由它渲染，写死会让
     * 「无上游 → 发布分支」「游离 HEAD → 禁用」这些既有用例在假后端里就判错局面
     * （假后端说「有上游、领先 2」，组件于是正确地写成「推送」—— 用例红得莫名其妙）。
     */
    push_context: (args): PushContext => {
      const asked = String(args?.['path'] ?? '');
      const hasRemote = options.hasRemote ?? true;
      const detached = options.detached ?? false;
      const configured = options.hasUpstream !== false;
      const fallback = (): Partial<PushContext> => {
        if (!hasRemote) {
          return { state: 'noRemote', hasRemote: false, remote: '', upstream: '', upstreamConfigured: false };
        }
        if (detached) {
          return { state: 'detached', detached: true, branch: '', upstream: '', upstreamConfigured: false };
        }
        if (!configured) {
          return {
            state: 'newBranch',
            upstream: '',
            upstreamConfigured: false,
            remoteHead: '',
            ahead: options.ahead ?? 2,
          };
        }
        return { state: 'ahead', ahead: options.ahead ?? 2 };
      };
      return {
        branch: 'main',
        remote: 'origin',
        hasRemote,
        detached,
        state: 'ahead' as PushContext['state'],
        localHead: '9b43b16aa0',
        remoteHead: '21f0e08aa0',
        upstreamConfigured: configured,
        upstream: 'origin/main',
        targetBranch: 'main',
        ahead: options.ahead ?? 2,
        behind: 0,
        lastFetchAt: '2026-10-28T10:00:00+08:00',
        rewrite: null,
        ...fallback(),
        ...options.pushCtx,
        ...(options.pushCtxByPath?.[asked] ?? {}),
      };
    },
    /**
     * 关联上游（`set_upstream`）。
     *
     * 真实后端按「远端那条 ref 在不在」决定跑 `branch --set-upstream-to` 还是 `push -u`，
     * 回包里的数量也随之不同（前者 0/0，后者 updatedCount=1 + 提交数）。假后端没有 ref，
     * 默认按「远端已有 → 纯改配置」（0/0）；要看「走了 push -u」那一档时用
     * `options.setUpstreamReply` 覆盖。
     *
     * 上游名回显进 message：用例因此既能断言 `lastArgs('set_upstream')` 的
     * `branch` / `upstream`（`PullBlockedModal` 走通的凭据：不传 upstream 等于
     * 「在远端补一条同名分支」），也能断言 toast。
     */
    set_upstream: (args) => {
      const upstream = typeof args?.['upstream'] === 'string' ? (args['upstream'] as string) : '';
      const base = {
        updatedCount: 0,
        commitCount: 0,
        upstreamCreated: true,
        message: upstream === '' ? '已关联到 origin/main' : `已关联到 ${upstream}`,
      };
      return outcome('setUpstream', { ...base, ...options.setUpstreamReply });
    },
    prepare_force_push: (): ForcePushPlan =>
      options.forcePushPlan ?? {
        branch: 'main',
        remote: 'origin',
        upstream: 'origin/main',
        targetBranch: 'main',
        leaseRef: 'refs/heads/main',
        localHead: '9b43b16aa0',
        remoteHead: '21f0e08aa0',
        aheadCommits: 2,
        lostCommits: 1,
        fastForward: false,
      },
    force_push: () =>
      outcome('forcePush', {
        updatedCount: 1,
        commitCount: 2,
        rewrittenRefs: ['origin/main'],
        message: '已用本地覆盖 origin/main',
      }),
    // v0.3.1：撤销最近一次提交（默认撤销 HEAD）
    undo_last_commit: (): UndoCommitResult => {
      const head = log[0];
      const parent = log[1];
      if (head !== undefined && parent !== undefined) {
        log.shift();
      }
      return (
        options.undoResult ?? {
          hash: head?.hash ?? '9b43b16aa',
          shortHash: head?.shortHash ?? '9b43b16',
          subject: head?.msg ?? '',
          newHead: parent?.hash ?? '21f0e08aa',
          restoredFiles: 2,
        }
      );
    },
    checkout_commit: () => undefined,
    amend_message: (args) => {
      // 真的改掉最新提交的消息，这样「改完列表跟着变」的断言才成立
      const message = String(args?.['message'] ?? '');
      const head = log[0];
      if (head !== undefined) {
        head.msg = message;
        /*
         * v0.3.9（计划第 15 条）：amend 在真实 git 里会**重写**这条提交，hash 必然变。
         * 假后端不改 hash 的话，「amend 之后 `repo.headHash` 有没有跟上」这类回归
         * 永远测不出来（那正是「未推送状态不对」的根因）。
         *
         * 形状保持不变（40 位仍是 40 位、7 位短 hash 仍是 7 位）。
         *
         * **必须同时动到前 7 位**：`repo.headHash` 现在是短 hash（与真后端同形），
         * 只翻末位的话短 hash 一个字都不变，`headHash` 跟着换的回归就测不出来了。
         */
        const flip = (ch: string): string => (ch === 'f' ? 'e' : 'f');
        head.hash = `${head.hash.slice(0, 6)}${flip(head.hash[6] ?? '0')}${head.hash.slice(7)}`;
        head.hash = head.hash.slice(0, -1) + flip(head.hash.slice(-1));
        // 短 hash 必须是新 hash 的**前缀**（`isHeadCommit` 的游离 HEAD 分支靠前缀判）
        head.shortHash = head.hash.slice(0, 7);
        /*
         * 新的提交**不在上游**上（这正是「amend 已推送的提交之后，本地就多出一条未推送」
         * 的真实语义），所以给它打上 unpushed 标记。
         */
        const marks = options.unpushed ?? [];
        marks.push(head.shortHash);
        options.unpushed = marks;
      }
      return undefined;
    },
    // `commit_message` 读的是全文（`%B`）：标题 + 可选正文，供「修改提交信息」弹窗回填
    commit_message: (args) => {
      const rev = String(args?.['rev'] ?? '');
      const target = log.find((item) => item.hash === rev);
      const subject = target?.msg ?? '';
      if (target === undefined || options.commitBody === undefined) {
        return subject;
      }
      return `${subject}\n\n${options.commitBody}`;
    },
    cherry_pick: () => undefined,
    squash_commits: () => undefined,
    merge_commit: () => undefined,
    // v0.1.0 分支级合并：预览默认「并入 2 条 + 当前分支独有 1 条」（会生成合并提交）
    merge_preview: (): MergePreview =>
      options.mergePreview ?? { ahead: 2, behind: 1 },
    merge_branch: (): MergeResult =>
      options.mergeResult ?? { kind: 'merged', head: '9b43b16', commits: 1 },
    // v0.1.0 中间态：默认空闲；冲突视图 / 状态栏的用例注入「停在合并中间」
    get_op_state: (): OpState =>
      aborted ? (options.abortResult ?? idleOpState()) : (options.opState ?? idleOpState()),
    /**
     * 继续（`--continue`）成功 = **中间态结束**，所以默认返回 idle，
     * 而不是「继续之前」的 merging —— 返回 merging 会让「继续成功后回到变更页」
     * 这类用例假失败（`refreshOpState` 又把它打回冲突视图）。
     * 需要「还有下一个提交」的场景用 `continueResult` 显式注入。
     */
    continue_op: (): OpState => options.continueResult ?? idleOpState(),
    abort_op: (): OpState => {
      aborted = true;
      return options.abortResult ?? idleOpState();
    },
    // 冲突视图首屏会读第一个冲突文件；给一份「带标记的文本」让它能正常渲染
    read_conflict_versions: (args): ConflictVersions => {
      const path = String(args?.['path'] ?? '');
      const result = '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feat\n';
      return {
        path,
        base: 'base\n',
        ours: 'ours\n',
        theirs: 'theirs\n',
        result,
        binary: false,
        blocks: [
          { start: 0, end: result.length, ours: ['ours'], theirs: ['theirs'], base: null, oursStart: 2, theirsStart: 4 },
        ],
      };
    },
    rebase_onto: () => undefined,
    test_ssh_key: () => '认证通过：origin 有 1 个分支',
    /* -------- v0.3.4 凭据登录（AUTH_REQUIRED 弹窗里的内联表单） -------- */
    /**
     * 默认「装了 GCM 的普通机器」：`manager` + PATH 上有 GCM → 三个字段都真。
     *
     * 「没有助手」的分支用 `{ helper: '', hasHelper: false, hasGcm: false }` ——
     * 那是**唯一**会让令牌表单不出现的组合（`approve` 在无助手时是空操作）。
     */
    probe_credential_helper: (): CredentialProbe =>
      options.credentialProbe ?? { helper: 'manager', hasHelper: true, hasGcm: true },
    /**
     * `save_credential` 默认成功。
     *
     * 真后端把令牌写进系统助手后什么都不返回；假后端也不保留令牌（用例只断言
     * 「调了、参数对」——`lastArgs('save_credential')` 拿得到 host / username / password）。
     * 要测「存不进去」用 `failOnce('save_credential', 'GIT_FAILED')`。
     */
    save_credential: () => undefined,
    /**
     * v1.3 设置 → 工具：批量探测本机装了哪些预设（只读）。
     *
     * 默认按**请求里每个候选表的第一条**作答 —— 假后端等价于「这台机器什么都装了」，
     * 于是既有用例（点「Sublime Text」之类）照旧点得到。
     * 要测「只列已装」的过滤效果就传 `toolProbes`：只有列出来的那几项算装了，
     * 其余一律回 `path: ''`（= 本机没找到，下拉里不出现）。
     */
    probe_tools: (args): ToolProbeResult[] => {
      const asked = (args?.['items'] as ToolProbeRequest[] | undefined) ?? [];
      const installed = options.toolProbes;
      return asked.map((item) => {
        if (installed === undefined) {
          return { kind: item.kind, key: item.key, path: item.candidates[0] ?? '' };
        }
        const hit = installed.find((one) => one.kind === item.kind && one.key === item.key);
        return { kind: item.kind, key: item.key, path: hit?.path ?? '' };
      });
    },
  };

  invokeMock.mockImplementation(async (cmd: string, args) => {
    const record = toRecord(args);
    calls.push({ cmd, args: record });
    const failure = failures.get(cmd);
    if (failure !== undefined) {
      failure.remaining -= 1;
      if (failure.remaining <= 0) {
        failures.delete(cmd);
      }
      throw {
        code: failure.code,
        message: failure.message ?? '模拟失败',
        detail: failure.detail ?? 'fatal: simulated stderr',
        ...(failure.tagConflict === undefined ? {} : { tagConflict: failure.tagConflict }),
      };
    }
    const handler = handlers[cmd];
    if (handler === undefined) {
      throw { code: 'GIT_FAILED', message: `未 mock 的命令：${cmd}`, detail: null };
    }
    const result = handler(record);
    /*
     * 钩子挂在 handler **之后**、`invoke` 返回**之前**：此刻这次 IPC 对调用方来说还没
     * resolve（`await` 尚未恢复），所以钩子看到的是「这条命令挂在半路」那一瞬的 store ——
     * 这正是「降级期间是否仍占着 busy」唯一测得准的窗口。
     * 放在 handler 之后是因为有的 handler 自己会改状态（如 `update_all_branches` 的
     * `fetched` 标记），钩子应该看到变更之后的现场。
     */
    options.hooks?.[cmd]?.(record);
    return result;
  });

  return {
    calls,
    count: (cmd) => calls.filter((call) => call.cmd === cmd).length,
    lastArgs: (cmd) => [...calls].reverse().find((call) => call.cmd === cmd)?.args,
    failOnce: (cmd, code, detail) => {
      failures.set(cmd, { code, detail, remaining: 1 });
    },
    failOnceError: (cmd, error) => {
      failures.set(cmd, { ...error, remaining: 1 });
    },
    failTimes: (cmd, times, code, detail) => {
      failures.set(cmd, { code, detail, remaining: Math.max(1, times) });
    },
    files: () => files.map((file) => ({ ...file })),
    tabsSession: () => tabsSession,
    setStatusBranch: (branch) => {
      statusBranch = branch;
    },
  };
}
