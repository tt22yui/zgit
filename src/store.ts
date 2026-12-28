/**
 * ZGit · 单 store（zustand）
 *
 * v0.3 的两项结构性变化：
 * 1. **多仓库会话**（架构文档 D1 / §5.4）：6 个扁平数据片（`repo/branches/log/status/stashList`
 *    + 现场）**永远是当前激活标签的切片**，组件取值方式不变；另外用 `openTabs` / `activeTab` /
 *    `perRepo` / `tabMeta` 记住其它标签的现场。切标签是**同步换值**，刷新在后台收敛。
 * 2. **偏好层收口**（D2）：`prefs: UiPrefs` 来自 `localStorage['zgit.prefs.v1']`（`lib/prefs.ts`），
 *    不再读写 Rust `Prefs.theme`。
 *
 * 三条不变量（§5.6）：
 * 1. **任何异步回写前校验 `activeTab`**（否则 A 仓库的响应会落到 B 的切片）；
 * 2. **写操作期间禁止切标签**（`busy !== null` 时 `switchTab` 直接 return + toast）；
 * 3. 偏好只走 `lib/prefs.ts`，组件不得直接写 `localStorage`。
 */
import { create } from 'zustand';

import { AppError, errorDetail, errorText } from './lib/err';
import { CHG_ROOT_PATH } from './lib/chgTree';
import { logger } from './lib/logger';
import { opVerb } from './lib/opKind';
import { baseName, dirName, sameRepo } from './lib/paths';
import * as ipc from './lib/ipc';

import { clampToViewport } from './lib/menu';
import { nextOverall } from './lib/progressScale';
import {
  applyPrefsToDom,
  cloneDefaults,
  COL_DEFAULT,
  DEFAULT_PREFS,
  loadUiPrefs,
  resolveTheme,
  saveUiPrefs,
  systemPrefersDark,
  type ColWidths,
  type ResolvedTheme,
  type UiPrefs,
} from './lib/prefs';
import type { RefFilter } from './lib/refs';
// 贮藏文案的默认值与上限：store 与「新建贮藏」弹窗共用一份（否则两边格式必然漂移）
import { clampStashMessage, defaultStashMessage } from './lib/stashMessage';
import {
  buildSession,
  loadSession,
  saveSession,
  MAX_SESSION_TABS,
  type TabsSession,
} from './lib/session';
import {
  busyVerb,
  closableOthers,
  closableToRight,
  defaultUi,
  mergeCounts,
  patchRepoFromStatus,
  PROBE_DEBOUNCE_MS,
  REFRESH_TTL_MS,
  REMOTE_TAGS_TTL_MS,
  EMPTY_BRANCHES,
  limitChars,
  MAX_GROUP_CHARS,
  MAX_GROUPS,
  neighborAfterClose,
  normalizeAlias,
  normalizeTabGroup,
  pendingTabMeta,
  restorePatch,
  sameGroupName,
  sameZone,
  snapshotUi,
  trimLabel,
  visualOrder,
  zoneOf,
  type TabMeta,
  type TabSnapshot,
  type UiSnapshot,
} from './lib/tabs';
// 程序名要按**当前平台**取：mac 上还印着「Windows 资源管理器」会让人以为按钮坏了
import { isCustomKey, toolName } from './lib/tools';
import type {
  Branch,
  BranchDeletePreview,
  BranchSet,
  Commit,
  DataDirInfo,
  RemoteTags,
  CommitDetail,
  CommitResult,
  DiffPayload,
  DiffSource,
  FileChange,
  FileStatus,
  GitProbe,
  MergePreview,
  MergeResult,
  OpState,
  PullBlockedInfo,
  PushContext,
  RecentRepo,
  RepoSnapshot,
  ResetMode,
  ShellKind,
  Stash,
  StashDetail,
  StatusSnapshot,
  Theme,
  UpdateInfo,
  UpdateAllReport,
  UpdateProgress,
} from './lib/types';

/**
 * 历史分页大小（v1.2.6：2000 → 500）。
 *
 * 首屏一次拉 2000 条，在历史多的仓库上光 IPC 传输（约 300KB JSON）+ 图计算 +
 * 首帧渲染就要多花几百毫秒，而用户第一眼只看得到一屏（约 30 行）。500 条仍是
 * 一屏的十几倍，滚动到底继续增量加载（`loadMore`），感知更快、内存更小。
 *
 * 不更小（200）的原因：滚动加载的触发点会变得太频繁，滚动条总长度也会一直跳。
 */
export const LOG_PAGE_SIZE = 500;

/**
 * R-10：超过该行数启用虚拟滚动（架构 §A7；v1.2.6：500 → 200）。
 *
 * 必须**小于** `LOG_PAGE_SIZE`：一页 500 条时首屏就得走虚拟渲染，否则
 * 「首屏 500 行全量渲染一帧」会把分页改小省下的时间又还回去。
 */
export const VIRTUAL_THRESHOLD = 200;

export type View = 'history' | 'changes' | 'conflict';

/** 侧栏分区（折叠状态按「仓库 + 分区」记）。 */
export type Section = 'local' | 'remote' | 'tags' | 'stash';

/** 浮层菜单（与弹窗 `overlay` 分开，Esc 顺序靠它：先收菜单、再收弹窗）。 */
export interface MenuState {
  kind:
    | 'branchSwitch'
    | 'branchFilter'
    | 'changeCtx'
    | 'refCtx'
    | 'commitCtx'
    /** v0.3.17：E 区详情面板「文件清单」行的右键菜单（打开目录 / 打开文件） */
    | 'detailFileCtx';
  /** 右键菜单的鼠标位置（`kind === 'changeCtx'` / `'refCtx'` / `'commitCtx'` / `'detailFileCtx'`） */
  x?: number;
  y?: number;
  /** 锚点矩形（`branchSwitch` / `branchFilter` 用） */
  rect?: { left: number; top: number; width: number; height: number };
  /**
   * 右键命中的那一行（`kind === 'changeCtx'` / `'detailFileCtx'`）。
   *
   * v0.3.17：`detailFileCtx` 里它是**相对仓库根的文件路径**（菜单两项都作用于**这一行**，
   * 与 `sel` 无关 —— 详情面板的文件行不参与多选）。
   */
  path?: string;
  /**
   * 右键命中的是**目录行**（`kind === 'changeCtx'`，v0.3.0）。
   *
   * 目录行的菜单作用域是「该目录下所有变更文件」（含子目录），
   * 与文件行「就是这一条」不同，所以菜单需要知道命中的是哪一种。
   */
  isDir?: boolean;
  /**
   * 右键发生在**哪个框**（`kind === 'changeCtx'`，v0.3.1）。
   *
   * `status.changes` 是未暂存 / 已暂存两个框共用的全量，`staged` 决定它属于哪个框。
   * 菜单必须只处理本框里的文件 —— 否则「已暂存 2」的标题下会弹出「5 个文件」。
   */
  pane?: ChangePaneKey;
  /** 右键命中「哪个 ref」（`kind === 'refCtx'`）：本地分支 / 远程分支 / 标签 */
  ref?: { kind: 'local' | 'remote' | 'tag'; name: string };
  /** 右键命中的提交（`kind === 'commitCtx'`）：完整 hash（菜单动作要回传给 git） */
  hash?: string;
  /**
   * 多选提交（`kind === 'commitCtx'`）：当前选中的提交列表（**列表行序：新 → 旧**）。
   *
   * 只有多选（>1 条）时才带这个字段；单条沿用 `hash`，既有菜单与测试形状不变。
   */
  hashes?: string[];
}

/**
 * 克隆的「回程票」（v0.3.4，v1.2.x 改用途）。
 *
 * 只在「克隆因认证失败 → 弹窗里登录」这一条路上用：`overlay` 是单槽，那份填了一半的
 * 克隆框已经被错误弹窗替换掉了，靠这几个值把现场留住 —— 凭据存好后**直接用它开始克隆**，
 * 不再回到克隆框让用户重点一次。
 */
export interface ClonePrefill {
  /** 仓库地址 */
  url: string;
  /** 克隆到的父目录 */
  dir: string;
  /** 分组（`undefined` = 当时没选分组） */
  group?: string;
}

/**
 * 设置弹窗的分组（v0.3.9）。
 *
 * 与侧栏的 [`Section`]（local / remote / tags / stash）**不是一回事** —— 两者同名但
 * 语义完全不同，`Overlay.section` 要的是这一套。放在 store 里是因为
 * `Overlay` 定义在这里，反向从组件 import 会绕出一圈。
 *
 * 原来的 `'account'` 已移出：账号设置从设置弹窗里剥离成了独立弹窗
 * （`Overlay` 的 `{ kind: 'account' }`，外壳见 `components/AccountModal.tsx`），
 * 内容仍是同一个 `AccountSettings`。这里少一组，左侧导航就少一行。
 */
export type SettingsSection =
  | 'appearance'
  | 'list'
  | 'commit'
  | 'tools'
  | 'git'
  | 'keys'
  | 'about';

/** 弹窗（同一时刻只允许一个）。 */
export type Overlay =
  | null
  | 'repoMenu'
  | 'newBranch'
  /**
   * 设置弹窗（v0.3.9：由字面量 `'settings'` 扩成对象）。
   *
   * `section` 让入口能**直接落到某个分组** —— 典型是「未找到 Git」页的
   * 「设置 Git 路径…」：用户点进去就该看到 Git 分组，而不是先看到外观再自己找。
   * 省略时仍是 `appearance`（标题栏齿轮、首启页底部链接都走这条）。
   */
  | { kind: 'settings'; section?: SettingsSection }
  /**
   * 账号弹窗（账号设置从设置弹窗的某个分组升成独立入口）。
   *
   * 它与 `{ kind: 'settings' }` **共用同一个单槽**：两者互斥替换 —— 打开一个就把
   * 另一个关掉。这也正是「再点一次同一颗标题栏键 = 关闭」的实现方式：`Titlebar`
   * 按当前 `kind` 取反，不给弹窗另留一份开关状态（多一份状态就多一种关闭语义）。
   *
   * 没有参数：内容是一个固定的 `<AccountSettings />`，不存在「落到某个分组」的需求。
   */
  | { kind: 'account' }
  /**
   * **主动登录**（v1.3：账号弹窗里的「添加凭据 / 重新登录」）。
   *
   * 它与 `{ kind: 'error' }` 里的 `AUTH_REQUIRED` **共用同一张登录卡**
   * （`components/modals/errorModal.tsx` 的 `loginOpen` 分支，`data-region="auth-login"`）——
   * 那张卡已经有账号密码、凭据助手探测、GitHub 网页授权与保存，再造一套只会让
   * 「怎么登录」这件事在代码里有两份实现，迟早对不上。
   *
   * 两处差别，都在 `errorModal.tsx` 的 `standalone` 里：
   * 1. **主机名的来源** —— `error` 那条路是「推送 / 拉取 / 克隆被站点拒绝」，主机名
   *    从远端地址推导；这条路是用户在账号页主动录入，没有「刚才那个远端」可言，所以
   *    `host` 为空 / 省略 = 让用户在卡上**填站点**（登录卡会多一栏「站点」），
   *    `host` 有值 = 带上预填（「重新登录」用这一支，站点 / 用户名都来自那一行凭据）；
   * 2. **收尾** —— 保存成功或取消都回到账号弹窗（`{ kind: 'account' }`），
   *    且不重试任何「刚才失败的操作」：这里根本没有失败的操作。
   */
  | { kind: 'login'; host?: string; username?: string }
  | { kind: 'diff'; path: string; context: string }
  /** R-4：游离 HEAD 上提交前的确认弹窗 */
  | { kind: 'detachedCommit' }
  /** R-7 / R-11 等：按错误码渲染的通用弹窗（文案来自 `lib/err.ts` 的 ERROR_INFO） */
  | {
      kind: 'error';
      error: AppError;
      /**
       * 这次失败发生在哪个目录（v0.3.4）。
       *
       * 「打开终端」「保存凭据」都要一个 cwd，而 clone 失败时 store 里可能**没有**
       * 当前仓库（或挂着的是另一个仓库）—— 那时用克隆的父目录才对得上用户眼前的事。
       * 省略 = 用 `repo.path`。
       */
      path?: string;
      /**
       * 这次失败涉及的远端地址（v0.3.4）。
       *
       * 登录表单要把令牌存到「远端所在主机」名下，clone 失败时只能从待克隆的地址取。
       * 省略 = 用 `repo.remoteUrls[第一个 remote]`。
       */
      remoteUrl?: string;
      /**
       * clone 场景的「回程票」（v0.3.4）。
       *
       * overlay 是单槽：认证失败会**替换**掉克隆框，`CloneModal` 随之卸载，用户填过的
       * 地址与父目录就没了。带上它，凭据存好后就能把这两项原样送回克隆框，
       * 用户只需再点一次「开始克隆」。
       */
      prefill?: ClonePrefill;
    }
  /**
   * 克隆仓库弹窗（M-02）。
   *
   * v1.2.x：不再带 `prefill` —— 认证失败后不再是「回克隆框让用户再点一次」，
   * 而是凭据存好直接开始克隆（`errorModal.tsx` 的 `submitLogin`）。
   */
  | { kind: 'clone' }
  /** v0.3：危险操作确认（放弃更改，D-09 ①） */
  | { kind: 'confirmDiscard'; files: string[] }
  /**
   * v0.4：自动更新的确认弹窗。
   *
   * 更新会**重启程序**（未提交的编辑、未保存的输入都会丢），所以必须有一步确认，
   * 不能点了就下载。`info` 来自「设置 → 关于」里的 `check_update`。
   */
  | { kind: 'confirmUpdate'; info: UpdateInfo }
  /**
   * v0.6：标签 / 分支的删除确认。
   *
   * 三件事共用一张确认弹窗（文案按 `action` 变），`force` 为 true 表示
   * 用户已经在第二轮确认里同意「丢弃未合并的提交」。
   *
   * v0.3.17（计划第 22 条）：标签那两条入口（删本地 / 删远端）合并成一条，
   * 上面那个 `action` 判别随之退役 —— 现在只有一种确认框，删哪几处由框里那个
   * **默认勾上**的「同时删除远端标签」决定。见下面的 `deleteTag`。
   */
  | { kind: 'deleteTag'; name: string }
  /** v0.6：重命名分支（带输入框的弹窗） */
  | { kind: 'renameBranch'; name: string }
  /** v0.6：删除分支（带「强制删除」勾选，未合并的分支要二次确认） */
  | { kind: 'deleteBranch'; name: string }
  /**
   * 删除**远端**分支（右键远端分支 →「删除 origin/xxx…」）。
   *
   * 不复用 `deleteBranch`：那张框判的是「本地 tip 是不是 HEAD 的祖先」，对远端引用
   * 没有意义；这里只有一件事要确认 —— 云端那份会消失，且 git 没有 undo。
   * `remote` / `branch` 是拆好的两段，命令由它们直接拼（不再从 `ref` 二次拆）。
   */
  | { kind: 'deleteRemoteBranch'; ref: string; remote: string; branch: string }
  /**
   * v0.7：以某个提交为基点建分支（`NewBranchModal` 的 `base` 版）。
   *
   * 不能复用 `'newBranch'`：那个固定基于当前 HEAD，而这里是「右键哪个提交就从哪儿拉」。
   */
  | { kind: 'newBranchAt'; base: string }
  /**
   * v0.3.2：以**某个本地分支**为基点建分支（侧栏右键分支 → 「创建分支…」）。
   *
   * 也不能复用 `'newBranch'`：那个默认选当前分支，而这里基点就是被右键的那个分支。
   * 用错会让弹窗写着「基于 main 创建」、用户点的却是 `dev` 上的「创建分支…」——
   * 界面把一个错误的来源说得言之凿凿，比不说更糟。
   */
  | { kind: 'newBranchFrom'; from: string }
  /** v0.7：在某个提交上打标签（`rev` 是完整 hash；给了说明就是附注标签） */
  | {
      kind: 'newTag';
      rev: string;
      shortHash: string;
      /**
       * 这个提交「挂在哪个分支上」（只有侧栏入口传）。
       *
       * 历史右键打标签时基点是一个提交，与分支无关，所以那一路不传；侧栏的 `+`
       * 打的是「当前分支的头上」，弹窗里把分支名与短 hash 一起写出来，用户才敢确认
       * 自己打在了哪儿 —— 只给 7 位 hash 认不出是哪条线。
       */
      branch?: string;
    }
  /** v0.7：改最新提交的提交信息（预填当前信息） */
  | { kind: 'amendMessage'; hash: string; message: string }
  /**
   * v0.7：历史列表里的危险动作确认（回滚 / 重置 / 检出 / 拣选 / 合并 / 变基）。
   *
   * 用专用弹窗而不是 `ConfirmModal`：这些动作可能**冲突**，冲突后要留在弹窗里说明，
   * 而 `ConfirmModal` 的 `finally` 一定会 `setOverlay(null)`，二次提示会被当场抹掉。
   */
  | { kind: 'confirmHistory'; action: HistoryAction; hash: string; hashes?: string[] }
  /**
   * 多选「压缩提交」：把选中的连续未推送提交合并成一条新提交。
   *
   * `hashes` 是列表行序（新 → 旧）；`message` 是弹窗里编辑的新提交信息。
   * 落地方式是后端 `reset --soft <oldest>^` 再 `commit -m`，所以只允许
   * 「最新一条是当前 HEAD、连续线性、未推送、且不含根提交」的选中段。
   */
  | { kind: 'squashCommits'; hashes: string[]; message: string }
  /**
   * v0.1.9：贮藏的删除 / 清空 / 重命名（侧栏右键菜单）。
   *
   * 之前这三处是 `window.confirm` / `window.prompt` —— WebView 原生对话框不跟主题走，
   * 而且 `confirm` 会**阻塞渲染线程**，弹窗期间所有 CSS 动画与进度条全停。改走应用内弹窗。
   */
  | { kind: 'confirmStash'; action: 'drop' | 'clear'; index?: number }
  | { kind: 'renameStash'; index: number; message: string }
  /**
   * v0.3.2：新建贮藏的确认弹窗。
   *
   * 侧栏的 `+` 原来点了就直接 `stashCreate()`：工作区**当场**被清空，改过的文件从
   * 「变更」里消失，用户连「刚改的那两个文件去哪了」都没机会看一眼。贮藏本身可恢复，
   * 所以不是危险动作，但代价来得太突然 —— 需要一步「会清空工作区」的确认。
   *
   * `message` 是预填的 WIP 文案（用户可以改），由侧栏按当前分支 / HEAD 用
   * `lib/stashMessage.ts` 生成后带进来，避免弹窗与 `stashCreate()` 各拼一遍。
   */
  | { kind: 'newStash'; message: string }
  /**
   * v0.9：标签右键的两个输入弹窗（ALS-01 设置别名 / GRP-01 新建分组）。
   *
   * `path` 用标签在 `openTabs` 里的**原样拼写**：弹窗保存时直接把它交给
   * `setAlias` / `createGroupAndMove`，不再做一次路径归一化（那两个动作内部会按
   * `sameRepo` 找键），省掉一处「拼写不同」的坑。
   */
  | { kind: 'tabAlias'; path: string }
  | { kind: 'tabGroup'; path: string }
  /**
   * 重命名分组（2026-11-30，标签右键菜单组头）。
   *
   * 只带**组名**、不带路径：改名作用于整组，与「是哪张标签触发的」无关。
   * 组名用 `groups` 里的原样拼写（`renameGroup` 内部按忽略大小写匹配）。
   * `draft` 只在「撞名 → 合并确认 → 取消」回来时带值，用来把用户刚打的字填回去。
   */
  | { kind: 'tabGroupRename'; name: string; draft?: string }
  /**
   * 重命名撞名时的合并确认（2026-11-30）：`from` 并入 `to`，源分组消失。
   *
   * `draft` 是用户刚才输入的新名字：取消合并时带着它回到改名弹窗，
   * 不然「取消后换一个名字」这句提示等于让人从头再来一遍。
   */
  | { kind: 'confirmMergeGroup'; from: string; to: string; draft: string }
  /** 删除分组（2026-11-30）：解散确认，组内标签不会被关闭 */
  | { kind: 'confirmDeleteGroup'; name: string }
  /**
   * v0.3.1：重置当前分支到某条提交（`ResetCommitModal`）。
   *
   * `msg` 是那条提交的首行信息：弹窗要把「移动到哪儿」写清楚，
   * 只给 7 位 hash 用户认不出来自己在往哪退。
   */
  | { kind: 'resetCommit'; hash: string; msg: string }
  /** v0.3.1：强制更新（`ForceUpdateModal`，打开时先 `prepare_force_update` 算计划） */
  | { kind: 'forceUpdate' }
  /**
   * v0.3.18：强制推送（`ForcePushModal`，打开时先 `prepare_force_push` 算计划）。
   *
   * 与 `forceUpdate` 是镜像方向：那个是「远端覆盖本地」，这个是「本地覆盖远端」。
   * 不带参数 —— 计划里的数字必须**打开时现算**（fetch 之后才准），
   * 从菜单里带一份旧数字进来等于让人对着过期的「会丢 3 个提交」点确认。
   */
  | { kind: 'forcePush' }
  /**
   * v0.3.18：状态栏「强推过」点开的那张小说明（`ForcePushNoteModal`）。
   *
   * 三个值来自 `push_ctx.rewrite`：远端那对「被覆盖前 → 现在」的 hash，
   * 以及 ref 名。`from` 为空串时状态栏那条根本不渲染（reflog 取不到旧值就没什么可说）。
   */
  | { kind: 'forcePushNote'; ref: string; targetBranch: string; from: string; to: string }
  /** v0.3.1：撤销最近一次提交（`UndoCommitModal`） */
  | { kind: 'undoCommit' }
  /**
   * v0.1.0：合并**分支**（侧栏右键「合并 <name> 到 <当前分支>…」）。
   *
   * 为什么不复用 `confirmHistory`：那里弹窗只拿到一个 `hash`，标题靠 `hash.slice(0,7)`
   * 拼 —— `feat/user-profile` 会被截成 `feat/us`，界面把一个错误的来源说得言之凿凿。
   * 分支级合并要显示的是**分支名**，还要拉一次 `merge_preview` 告诉用户会并入几条。
   *
   * `remote` 让弹窗补一句「合的是上次 fetch 到的 `origin/x`」——远端分支名在侧栏里
   * 就是 `origin/feat`，而后端合的是本地已有的引用，不是远端此刻的状态。
   */
  | { kind: 'mergeBranch'; name: string; remote: boolean }
  /**
   * v0.1.0：放弃进行中的合并 / 变基前先确认。
   *
   * 冲突视图里的「放弃合并…」原来点了就执行：已解决的那几个文件当场作废，且无法撤销
   * （`--abort` 把工作区退回操作前）。确认弹窗的正文要说清「解决过的内容一起丢」。
   *
   * **动词必须随 overlay 一起带进来**（`verb`），不能在弹窗渲染时去读活的 `opState`：
   * `abortOp()` 成功后先把它写成 `idle`，而弹窗是**异步关闭**的（还要跑 200ms 退场动画）——
   * 那 200ms 里标题会从「放弃这次合并？」闪成「放弃这次操作？」、按钮从「放弃合并」变成
   * 「放弃操作」。用户在点完的那一瞬间看到的最后一眼，恰恰是最不可信的一眼。
   */
  | { kind: 'confirmAbortOp'; verb: string }
  /**
   * v0.3.3：拉取受阻的决策框（`PullBlockedModal`）。
   *
   * 触发条件**必须同时满足两条**：`git pull --ff-only` 判定失败、且存在两条以上
   * 不同出路。拉取是高频动作，绝大多数时候就是一次安静的快进 —— 每次都弹等于把
   * 最常用的路径变成打断。所以这个框**不是确认框**，是「卡住时的那一次引导」，
   * 它替掉的是原来那个只说「去终端」的错误弹窗。
   *
   * 事实快照随 overlay 一起带进来（`info`）：弹窗渲染时不再去 store 里重算一遍，
   * 否则「为什么失败」会有两份判据。
   */
  | { kind: 'pullBlocked'; info: PullBlockedInfo };

/**
 * 历史列表右键里「会改工作区」的动作（确认弹窗按它渲染文案与后果）。
 *
 * v0.3.1 去掉了 `reset`：重置现在有自己的三行字段弹窗（`ResetCommitModal`，
 * 要选 Mixed / Hard），塞不进这张「两句话讲完」的表。
 *
 * 与菜单项一一对应：`revert` 回滚 / `checkout` 检出提交 /
 * `cherryPick` 拣选 / `merge` 合并 / `rebase` 变基。
 */
export type HistoryAction = 'revert' | 'checkout' | 'cherryPick' | 'merge' | 'rebase';

/**
 * 历史写操作的结果。
 *
 * 为什么要区分三态而不是布尔：冲突和脏工作区**不是失败**，是「需要用户决策」——
 * 弹窗要据此留在原地显示处理办法，而不是关掉弹窗只留一条 toast。
 */
export type HistoryOutcome = 'ok' | 'conflict' | 'dirty' | 'failed';

/**
 * 一次 `syncPush` 的结局。
 *
 * - `'ok'`：服务端接受了这次推送（成功 toast 已弹）；
 * - `'fail'`：被拒 / 网络 / 认证失败（错误弹窗或 toast 已弹）；
 * - `'skip'`：压根没发（忙、无 remote、ahead=0）。
 *
 * 单独开一个类型而不是布尔：`'skip'` 与 `'fail'` 在动效那边是两件事 ——
 * 前者根本不该启动，后者要把已经飞出去的卡片收回来。
 */
export type PushOutcome = 'ok' | 'fail' | 'skip';

/**
 * 一次拉取的结局（v0.3.17 · 计划第 27 条）。
 *
 * 与 `PushOutcome` 同一套写法：动效要靠它决定「散不散卡片」——
 * - `skip`：压根没发生（忙 / 无 remote / 用户已切走 / 后台互斥）；
 * - `fail`：拉取失败（错误已按既有路径弹窗 / 提示），动效**一条卡片都不发**，只让按钮泛红抖一下；
 * - `ok`：拉取完成（日志 / 标签可能变多，动效据此拿差集去演）。
 */
export type PullOutcome = 'ok' | 'fail' | 'skip';

/**
 * 一次提交的结局（v0.3.17 · 计划第 26 条）。
 *
 * 动效要靠它决定「收尾」还是「退回」，所以 `commitChanges` 不再是 `void`：
 * - `skip`：压根没发生（忙碌 / 暂存空 / 信息空 / 身份未配 / 游离 HEAD 待确认）；
 * - `fail`：`git commit` 失败（错误已按既有路径弹窗 + toast），动效要把卡片散回各行；
 * - `ok`：`hash` 是新提交（动效据此定位历史首行），`files` 是文件数（toast / 捆上的数字），
 *   `pushed` 只在「提交后立即推送」真的走了推送时才有值 —— B 支据此决定是
 *   「把按钮收回常态」还是「数字回原值 + 泛红」。
 */
export type CommitOutcome =
  | { result: 'skip' }
  | { result: 'fail'; error: AppError }
  | { result: 'ok'; hash: string; files: number; pushed?: PushOutcome };

export type BusyKind =
  | 'fetch'
  | 'pull'
  | 'push'
  | 'updateAll'
  | 'commit'
  | 'stash'
  | 'checkout'
  | 'restore'
  | 'ignore'
  | 'clone'
  | 'stashPaths'
  /** v0.6：标签 / 分支的本地增删改（不进历史，只动 refs） */
  | 'refEdit'
  /** v0.7：历史列表右键的提交级写操作（回滚 / 重置 / 检出 / 拣选 / 合并 / 变基…） */
  | 'historyOp';

export interface BusyState {
  kind: BusyKind;
  /**
   * 按钮上的进行中文案：`推送中`。
   *
   * v0.3.1：去掉句尾省略号（`推送中…` → `推送中`，同批还有 `拉取中` / `更新中`）——
   * 它会被原样贴到工具栏按钮上，而这条「拉取 / 推送」线的按钮文案统一不带省略号。
   * 读它的地方有两类：`Toolbar` 的拉取主按钮（`busy.label ?? '拉取中'`）与
   * `lib/tabs.ts::busyVerb`（剥掉「中」拿去拼句子，对新旧两种写法都成立）。
   */
  label: string;
  /**
   * 这个写操作属于**哪个仓库**（必填）。
   *
   * 带上 path 是为了「写操作期间仍然允许切标签」：`busy` 是全局单例，
   * 但界面上的忙碌指示只应在 `busy.path === activeTab` 时出现 —— 否则用户在 B 仓库
   * 会看到工具栏上挂着 A 仓库的「推送中」，既误导又禁用了不该禁的按钮。
   */
  path: string;
}

/**
 * 新增项目（打开 / 克隆 / 初始化）的等待层数据；`null` = 没有这类操作在跑。
 *
 * 它**只服务界面**：不落盘、不进标签会话。三个入口的信号来源本来是三种东西
 * （`repoLoading` / 弹窗的 `submitting` / 什么都没有），归到一个字段上是为了让
 * `App` 只有一条渲染分支。
 */
export interface OnboardTask {
  kind: 'open' | 'clone' | 'init';
  /** 等待层里显示的名字：仓库名 / 文件夹名 / 克隆地址 */
  label: string;
  /**
   * 开始这次操作时 `repo` 还是 null —— 等待由**冷启动那层**（`booting`）负责，
   * `App` 不再另开一层。
   *
   * 为什么要这个标记：从欢迎页打开时，`open_repo` 一回来 `addTab` 就把 `repo` 写成非 null，
   * 而 `onboard` 要等 `addTab` 里的 `refreshTab('full')` 跑完才清。中间那一段若按
   * 「`repo` 已非 null → 该自己开一层」来判，就会在 boot 那层**正在 160ms 淡出**的同一帧
   * 再挂一层新的、字形从第一帧重播 —— 视觉上是「淡出→同一层又淡入」，比没有等待层更糟。
   * 所以判据不能只看当下的 `repo`，要看「这次操作是从哪个入口发起的」。
   */
  viaBoot?: true;
}

/**
 * 后端 `git:progress` 事件的载荷：**只描述「哪个仓库的哪件事走到哪」**。
 *
 * `percent` 是**阶段内**百分比 —— git 的 `Receiving objects` 到 100% 之后，
 * `Resolving deltas` 会从 0% 重新开始（分母换了）。所以千万不要跨阶段累加，
 * 那正是「进度倒退」的来源。
 */
export interface GitProgress {
  /** 归属仓库（绝对路径），决定画在哪个按钮上 */
  path: string;
  /** `pull` / `push` */
  kind: string;
  /** 阶段中文名，如「接收对象」 */
  phase: string;
  /** 当前阶段内 0~100 */
  percent: number;
  /** `450/1000` 这类计数，可能为空串 */
  detail: string;
  /**
   * 映射到「整件事」的百分比（0~100），**进度条的宽度用它**。
   *
   * `percent` 是阶段内的，跨阶段会归零；这个不会。由 `setProgress` 算好，
   * 消费端直接用，别自己再算一遍（算法见 `lib/progressScale.ts`）。
   */
  overall: number;
}

/**
 * 忙碌指示是否应当作用于某个仓库（`activeTab`）。
 *
 * 克隆没有归属仓库（`path === ''`），永远不匹配 → 由克隆弹窗自己的 `submitting` 表达。
 */
export function isBusyFor(busy: BusyState | null, path: string | null): boolean {
  if (busy === null || path === null || busy.path === '') {
    return false;
  }
  return sameRepo(busy.path, path);
}

/**
 * 该提交是不是 HEAD（v0.7 历史右键「修改提交信息」的唯一可用条件）。
 *
 * 为什么不能直接 `hash === repo.headHash`：两者形状不一样 ——
 * - `repo.headHash` 来自 `git rev-parse --short HEAD`，是**短 hash**（`repo.rs::head_group`）；
 * - `log[].hash` / 菜单里传的 hash 来自 `git log --format=%H`，是**完整 40 位**。
 * 直接全等永远为假，真机上「修改提交信息」会永久灰着（QA 回归用例钉住了这一点）。
 *
 * 所以优先用当前分支的**完整** hash（`for-each-ref %(objectname)`，见 `refs_fmt.rs`）做全等；
 * 游离 HEAD 没有当前分支可比，退回到「完整 hash 以 git 给的短 hash 开头」——
 * 短 hash 由 git 自己保证在当前仓库内唯一，这个前缀判定是精确的，不是「截前 7 位瞎比」。
 */
export function isHeadCommit(repo: RepoSnapshot | null, branches: BranchSet, hash: string): boolean {
  if (repo === null || repo.headHash === '') {
    return false;
  }
  const current = branches.local.find((branch) => branch.isCurrent);
  if (current !== undefined && current.commitHash !== '') {
    return hash === current.commitHash;
  }
  return hash.startsWith(repo.headHash);
}

export type ToastKind = 'ok' | 'info' | 'warn' | 'error';

/** 变更区的两个框（树 / 平铺、折叠状态都按它分开记）。 */
export type ChangePaneKey = 'unstaged' | 'staged';

/**
 * 详情面板正在预览哪个文件（v0.3.1）。
 *
 * 为什么不复用 `sel`：`sel` 是**多选**语义（`Shift` 连选、批量放弃 / 贮藏都读它），
 * 而预览只关心「最后一个被单击的文件 + 它当时在哪个框」。混进 `sel` 会让
 * 「点一下文件看内容」变成一次多选操作（详情面板切到「已选中 N 个」）。
 */
export interface PreviewTarget {
  path: string;
  /** `true` = 读 index 里的那份；`false` = 读工作区的 */
  staged: boolean;
}

/**
 * 「后台更新其他分支」（v0.3.1）。
 *
 * **不参与任何 `busy !== null` 判定**：它是 `pull` 成功后的收尾工作，主干已经更新完了，
 * 界面必须立刻可用；只用一个独立的软互斥（同一仓库的写操作先等它几秒）兜住。
 */
export interface BgSyncState {
  kind: 'updateAll';
  /** 目标仓库路径 */
  path: string;
  /** 开始时刻（ms，仅供调试 / 未来做超时兜底） */
  startedAt: number;
}

export interface ToastItem {
  id: number;
  kind: ToastKind;
  title: string;
  /** 次要说明（错误码 / 细节提示） */
  sub?: string;
}

/** R-1 探测状态。 */
export type EnvState = 'probing' | 'ready' | 'gitMissing';

export interface AppStore {
  /* ------------------------------ 环境 ------------------------------ */
  env: EnvState;
  git: GitProbe | null;
  prefs: UiPrefs;
  /** 系统是否深色（`useSystemTheme` 订阅写入，`theme: 'auto'` 时据此解析） */
  systemDark: boolean;
  /** 解析后的主题（`data-theme` 跟它） */
  resolvedTheme: ResolvedTheme;
  recentRepos: RecentRepo[];
  /**
   * 本次启动是否已经「恢复完标签会话」。
   *
   * 会话落盘必须等它变 true：`attachSessionPersistence` 在 React 挂载时就订阅了，
   * 而 `bootstrap` 读会话要等好几个 await（探测 git / 数据目录 / 最近仓库）。
   * 中间任何一次状态变化（比如 `env: probing → ready`）都会先触发一次防抖写盘，
   * 把上一次的标签组用空 openTabs 覆盖掉 —— 表现就是「重启后只剩一个标签」。
   */
  sessionRestored: boolean;
  /** 便携模式：程序数据实际落在哪（`get_data_dir`，设置 → 关于显示） */
  dataDir: DataDirInfo | null;
  /**
   * 更新下载进度。只在 `install_update` 执行期间非 null（`update:progress` 事件写入），
   * 由 `useUpdateProgress` 订阅、确认弹窗读它画进度条。
   */
  updateProgress: UpdateProgress | null;
  /**
   * 手动检查出来的「有新版本」结论，`null` = 还没发现新版本。
   *
   * v1.1.5 起唯一的消费者是「设置 → 关于」：状态栏版本号改成纯展示、标题栏红点移除、
   * 启动时也不再自动探测。所以这里只会被设置页的「检查更新」写入（返回 `null`
   * 时必须清空，否则旧结论会一直留着）。
   */
  updateInfo: UpdateInfo | null;
  /**
   * 「正在把某个仓库打开」——`repo === null` 期间用它区分两件事：
   * 真的没有仓库（该显示「没有仓库」页），还是正在加载（该显示加载动画）。
   *
   * 为什么需要：`open_repo` / 恢复标签都是异步的，而界面判断只看 `repo === null`，
   * 于是启动和切标签的那几百毫秒里会先闪一下「还没有打开仓库」的起始页 ——
   * 那是最容易被误认为「卡了 / 出错了」的一帧。
   */
  repoLoading: boolean;
  /**
   * 「正在打开 / 克隆 / 初始化一个仓库」的等待层数据（B 方案全屏仪式的唯一数据源）。
   *
   * **只用于等待层**：不落盘、不进会话快照、不参与 `busy` 的写锁判定 ——
   * 克隆时它与 `busy` 同时存在（`busy` 管互斥，它管画什么）。
   * 生命周期一律「进入操作前 set、`finally` 里清」，任何分支都不许漏。
   */
  onboard: OnboardTask | null;

  /* ---------------------------- 多仓库会话 ---------------------------- */
  /** 标签顺序（仓库绝对路径），**不落盘**（Q-6） */
  openTabs: string[];
  /** 当前激活标签 = `repo?.path` */
  activeTab: string | null;
  /**
   * 切换代数（v0.9 L6）：`activate` 每次自增。
   *
   * 所有异步回写都要校验「epoch 没变 **且** activeTab 仍是目标仓库」：
   * A→B→A 快速回来时，第一次 A 的响应 epoch 已过期 → 丢弃，
   * 否则它会把「回来后 A 的切片」覆盖成旧数据（PERF-04 的串数据）。
   */
  activeEpoch: number;
  /** 非激活标签的现场 + 数据片 */
  perRepo: Record<string, TabSnapshot>;
  /** 非激活标签的轻量元信息（脏点 / 角标 / v0.9 的别名·分组·固定） */
  tabMeta: Record<string, TabMeta>;
  /**
   * 分组名列表，**数组顺序 = 创建顺序**（PRD 4.3：分组按创建先后排，不按名称）。
   *
   * 为什么单独存而不是从 `tabMeta` 推：空分组要保留（GRP-02②），而空分组按定义
   * 没有任何标签能承载它。它跟着会话一起落 `prefs.json`（`TabsSession.groups`）。
   */
  groups: string[];

  /* ------------------------------ 数据片 ------------------------------ */
  repo: RepoSnapshot | null;
  branches: BranchSet;
  log: Commit[];
  status: StatusSnapshot | null;
  stashList: Stash[];
  /**
   * 上一次 **full** 刷新完成的时刻（ms，当前激活标签的镜像）。
   *
   * 与 `TabData.lastRefreshAt` 是同一份数据的两处视图：`activate` 时整体展开 / 存回。
   * `0` = 从未 full → 下次一定走 full。
   */
  lastRefreshAt: number;
  /** 远端 tag 集合的取得时刻（ms）；前端 5 分钟 TTL 用 */
  remoteTagsAt: number;
  /**
   * 远端 tag 集合（侧栏「本地」徽标的数据源）。
   *
   * `null` = 还没查 / 正在查；`ok=false` = 查不到（无 remote / 离线 / 超时）→ 不显示徽标。
   * 随标签快照保存（`perRepo`），切回来不必重新查。
   */
  remoteTags: RemoteTags | null;
  /**
   * 当前分支 HEAD 可达的提交总数（v1.2.12 状态栏「共 M 个提交」）。
   *
   * `null` = 还没取到（首次打开 / 刚切到未缓存 HEAD 的仓库）→ 状态栏显示 `—`；
   * `0` = 空仓库（HEAD 尚未出生，没有提交）。与历史列表分页无关（`log.length` 只是
   * 已加载条数），由 [`AppStore.refreshCommitTotal`] 按「仓库 + HEAD」缓存后回填。
   */
  commitTotal: number | null;
  /** 是否还有下一页（`LogPage.hasMore`） */
  hasMore: boolean;
  /** 详情：选中提交的文件清单 */
  commitDetail: CommitDetail | null;
  stashDetail: StashDetail | null;

  /* --------------------------- UI 状态机 --------------------------- */
  view: View;
  /** 「跳转到该标签」的一次性信号：HistoryList 收到后滚到这一行，然后清掉 */
  revealHash: string | null;
  /**
   * `revealHash` 的对齐方式（v0.3.17）。
   *
   * - `center`：滚到正中 —— 标签跳转（用户点的是「去那儿」）；
   * - `auto`：**只在目标行不在视口里时**才滚 —— 重置 / 检出（刚做完操作，居中会把
   *   用户正在读的上下文弹走）。
   *
   * 与 `revealHash` 分两个字段而不是塞进一个对象：`revealHash` 是既有的一次性信号，
   * 全仓只有两处写、一处读，保持形状不动最省事。
   */
  revealAlign: 'center' | 'auto';
  /** 仓库中间态 + 冲突清单（`kind === 'idle'` 表示没有进行中的操作） */
  opState: OpState | null;
  commit: string | null;
  /**
   * 历史列表选中的提交（多选）。
   *
   * `commit` 仍是「当前活动提交」（右侧详情面板看的那条）；`commitSel` 是行高亮集合。
   * 单选时二者都是同一条，`commitSel = [commit]`。单选右沿用 `commit` 的既有读取方。
   */
  commitSel: string[];
  /** Shift 连选的锚点（上一次点击的提交 hash）；没有多选时为 null */
  commitAnchor: string | null;
  stash: number | null;
  filter: RefFilter | null;
  q: string;
  /**
   * 单文件历史的范围（v0.3.17，计划第 5 条）：`null` = 整条历史。
   *
   * 与 `filter`（按 ref 收窄）正交：两者可以同时生效（「main 上这个文件的历史」）。
   * 按标签存（进 `UiSnapshot.fileScope`），切回来还原 —— 它和「我在看哪个文件」
   * 是同一类现场信息，不属于偏好。
   */
  fileScope: string | null;
  msg: string;
  pushAfter: boolean;
  /** 兼容字段：恒等于 `resolvedTheme`（少改既有组件） */
  theme: Theme;
  overlay: Overlay;
  /**
   * 「登录成功后要重跑哪件事」（v0.3.4）。
   *
   * 首次推送遇到 `AUTH_REQUIRED` / `SSH_AUTH_REQUIRED` 时记下是哪个仓库推失败了，
   * 用户在错误弹窗里填完令牌（`ErrorModal` → `retryAfterAuth()`）就据此重推。
   *
   * **只记 push**：认证失败在这一条链路上才会把用户堵死（拉取失败还有 `PullBlockedModal`
   * 的几条出路，克隆失败用户会再点一次）。扩展它之前先想清楚「重试要不要带参数」。
   */
  authRetry: { action: 'push'; repo: string } | null;
  menu: MenuState | null;
  busy: BusyState | null;
  /**
   * 正在进行的写操作的**实时进度**（来自后端 `git:progress` 事件）。
   *
   * 与 `busy` 的关系是「描述 vs 归属」：`busy` 说「谁在忙」，这里说「忙到哪了」。
   * **不做显式清理** —— 消费端一律判 `busy` 还在不在（见 `Toolbar`），
   * 这样任何一条 `set({ busy: null })` 都能立刻收掉进度，不会漏掉某条分支。
   */
  progress: GitProgress | null;
  /**
   * 后台更新其他分支的进行中标记（v0.3.1）。
   *
   * 与 `busy` **完全隔离**：见 [`BgSyncState`] 的说明。状态栏据此显示
   * 「后台更新其他分支…」，`bgBlocked()` 据此对同一仓库的写操作做软互斥。
   */
  bgSync: BgSyncState | null;
  /**
   * v0.3.3：「远端历史被改写」的常驻标记（状态栏）。
   *
   * 只在**拉取的那一瞬间**能判断出来（`git pull` 内部的 fetch 会把旧值覆盖掉），
   * 所以它是「上次拉取时发现的事实」，不是可以随时重算的状态。
   *
   * 存 `path` 而不是只存 ref 名：切到别的仓库时状态栏不该挂着别人的告警 ——
   * 用 `sameRepo` 一比就自动隐藏，切回来还看得见，不需要在切标签时专门清理。
   */
  remoteRewrite: { path: string; refs: string[] } | null;
  /**
   * v0.3.18：推送上下文（`push_context` 的返回）。
   *
   * 为什么单独存一份而不是从 `branches` 现算：分支列表只区分「有没有 upstream」，
   * 分不清「从没推过」和「远端被删了」，而这两种局面的下一步动作相反。
   * 它**不进 `applyRepo` / `runRefresh`** —— 后端这条是只读的，由
   * `loadPushCtx()` 在明确的几个时机单独拉（见该 action 的注释），
   * 免得每次刷新都多一次 IPC。
   */
  pushCtx: PushContext | null;
  /**
   * `pushCtx` 是**哪个仓库**的。
   *
   * 与 `remoteRewrite.path` 同一个理由：切标签时不能把 A 仓库的状态挂到 B 上。
   * 空串 = 还没有任何上下文（首帧 / 首次打开仓库前）。
   */
  pushCtxPath: string;

  /* ------------------------- 分支切换动画的信号 ------------------------- */
  /**
   * `checkout` / `checkoutRemote` 正在跑（数据还没换过来）。
   *
   * 只给渲染层的「旧内容压暗」用，**不要**拿 `busy.kind === 'checkout'` 代替：
   * 那个字段 checkoutTag / checkoutCommit 也会写，而游离 HEAD 不算换分支。
   */
  switching: boolean;
  /**
   * 正在切往哪个分支（`switching` 为 false 时是 null）。
   *
   * 慢切换时进度条要写出目标名 —— 「正在切换到 feature/x…」比一句「切换中」有用得多：
   * 用户能确认自己点对了，也能看出它到底停在哪一步。
   */
  switchTarget: string | null;
  /**
   * 分支**切换成功**的计数，每成功一次 +1，渲染层拿它当入场动画的触发器。
   *
   * 为什么不用「log 变了就 animate」这种推断：窗口重新聚焦刷新、搜索词、筛选器、
   * `loadMore` 都会让 log 变，靠推断会把动画变成噪音。这里只由两条 checkout 路径递增。
   */
  switchEpoch: number;
  /**
   * 入场动画已经播到哪个 epoch（收尾标记）。
   *
   * 必须放 store、不能放组件的 useState：用户停在「变更」视图切分支时 `HistoryList`
   * 是**卸载**状态，本地 state 跟着没了，重新挂载时又会用新 epoch 初始化 →
   * `switchEpoch > 本地值` 恒为 false，动画被整个吞掉。放这里才能跨挂载存活。
   */
  switchSeen: number;

  /* ---------------------------- 侧栏 / 多选 ---------------------------- */
  sideQ: string;
  fold: Record<string, Partial<Record<Section, boolean>>>;
  /** 变更列表多选（切标签清空，按 `ui.file` 恢复为单元素） */
  sel: string[];
  /** `Shift` 连选锚点 */
  anchor: string | null;
  /**
   * 详情面板的预览目标（v0.3.1）。`null` = 没在预览（回到概览 / 多选分支）。
   *
   * `previewTarget.staged` 决定读 index 还是读工作区 —— 一个路径在
   * `status.changes` 里只出现一次，所以「同一个文件的两份内容」靠这个布尔区分。
   */
  previewTarget: PreviewTarget | null;
  /**
   * 预览的「重取」计数器（v0.3.1）：任何会改变文件内容的操作成功后 +1。
   *
   * 为什么要一个计数器而不是让 `FilePreview` 自己定时刷新：暂存 / 取消暂存 /
   * 放弃更改 / 提交 / 切换分支之后，磁盘上或 index 里的内容变了，但路径没变 ——
   * 只有这个信号能让预览组件重新请求（`key` 里带上它，顺带把滚动位置也重置掉）。
   */
  previewRev: number;
  /**
   * 两个框各自折叠了哪些目录（v0.3.1，**只存内存**，不落盘）。
   *
   * 不落盘的理由：目录列表随仓库变化，把上一个仓库的路径记下来换回来只会
   * 折叠一堆不存在的目录；而「这次会话里收起了哪个目录」本来就是一次性的意图。
   */
  chgCollapsed: Record<ChangePaneKey, string[]>;

  /* ------------------------------ 列宽 ------------------------------ */
  /** = `prefs.cols` 的内存镜像（拖动时高频 set 不写盘） */
  cols: ColWidths;

  /* ------------------------------ 写操作态 ------------------------------ */
  /** 正在暂存 / 取消暂存的文件路径；`*` 表示批量操作（用于行 / 组头禁用） */
  pendingStage: string | null;
  /** 提交按钮的进行中标记（`busy.kind === 'commit'` 之外的兜底，防重复点击） */
  committing: boolean;

  /* ------------------------------ 加载态 ------------------------------ */
  logLoading: boolean;
  moreLoading: boolean;
  statusLoading: boolean;
  detailLoading: boolean;
  /** R-2 / 打开失败时的错误（渲染守卫页） */
  repoError: AppError | null;
  /** R-2：上一次「打开文件夹」失败且原因是 `NOT_A_REPO` 时记下的路径 */
  lastPickPath: string | null;
  /** 详情里被点开的文件（仅高亮用） */
  activeFile: string | null;
  /** 应用内 diff 浮层（P0-6 降级路径） */
  diffFloat: DiffPayload | null;

  toasts: ToastItem[];

  /* ------------------------------ 动作 ------------------------------ */
  bootstrap: () => Promise<void>;
  /**
   * 只重跑「探测 git」这一步（v0.3.9 修复，QA 缺陷 2）。
   *
   * 为什么不能复用 `bootstrap()`：整条 bootstrap 会重读数据目录、重读最近仓库，
   * 并在末尾兜底「自动打开最近那个仓库」。用户在设置里只是改了个 git 路径，
   * 不该因此被打开一个仓库 —— 首启 + 未找到 Git 的场景下尤其明显
   * （设置弹窗背后突然多出一个仓库标签）。
   *
   * 只做一件事：`probe_git` → 按结果更新 `env` 与 `git`。
   * 后端 `set_git_path` 已经负责校验 / 落盘 / 清探测缓存，所以这里再问一次就能拿到新状态。
   */
  refreshGitProbe: () => Promise<void>;
  /**
   * 标签容量前置守卫（T-04 / F-6）：满员时 toast 并返回 `true`，调用方应立即停手。
   *
   * 判据放在**动作入口**（`openRepo` / `initRepo` / 选择目录之前），而不是等 `addTab`
   * 才发现 —— 用户不该先选目录、甚至克隆完才被告知开不了。
   *
   * @param path 目标仓库路径；同一个仓库已在标签里（不算新增）时不拦，
   *             由调用方走「切过去」的分支。
   */
  blockIfTabsFull: (path?: string | null) => boolean;
  /** 打开或激活一个仓库（Q-10：先 `open_repo` 成功，再建标签） */
  openRepo: (path: string) => Promise<AppError | null>;
  /** R-2：把一个文件夹变成 Git 仓库（`git init`） */
  initRepo: (path: string) => Promise<AppError | null>;
  /** 切换标签（`busy !== null` 时拒绝） */
  switchTab: (path: string) => void;
  /**
   * 关闭标签（邻居激活规则按**视觉顺序**；关掉最后一张 → 空态）。
   *
   * 该仓库正在写操作时禁用（CLS-05），返回 `false` 并 toast 原因。
   */
  closeTab: (path: string) => boolean;
  /**
   * 关闭其他标签页（CLS-02）：保留 `path` 与**所有固定标签**。
   *
   * @returns 真的关掉了标签时为 true（UI 据此决定要不要播动画 / 弹 toast 由本动作自己弹）
   */
  closeOthers: (path: string) => boolean;
  /** 关闭右侧标签页（CLS-03）：视觉顺序里 `path` 之后、且非固定的标签 */
  closeToRight: (path: string) => boolean;
  /**
   * 移除标签（RMV-01）：**关闭标签 + 从最近仓库列表移除**（`forget_recent_repo`）。
   *
   * 顺序硬要求：先 `await forget_recent_repo` 成功，再改 store + 落盘（§1.8）——
   * 反过来会出现「标签没了但最近列表还在」或两路写互相覆盖。
   */
  removeTab: (path: string) => Promise<boolean>;
  /** 设置 / 清空别名（`raw === null` 或纯空白 = 清空，回落目录名；ALS-03） */
  setAlias: (path: string, raw: string | null) => void;
  /** 新建分组并把标签移进去（空名 toast；同名复用已有分组，GRP-01②） */
  createGroupAndMove: (path: string, rawName: string) => void;
  /**
   * 重命名分组（2026-11-30）：组名连同组内**所有标签**的归属一起改。
   *
   * 空名 toast 且不改；与另一个已有分组同名时**合并**（标签并入对方、源分组消失），
   * 不新建第二个 —— 与 `createGroupAndMove` 的「同名复用」同一口径。
   * 归一化规则同分组登记：trim → 截 16 字符 → 忽略大小写比对。
   */
  renameGroup: (oldName: string, rawName: string) => void;
  /** 删除分组（2026-11-30）：解散，组内标签回到未分组（**不关闭标签**），分组本身消失 */
  deleteGroup: (name: string) => void;
  /** 把标签移入已有分组（分组不存在时按「新建并移入」处理） */
  moveToGroup: (path: string, name: string) => void;
  /** 把标签移出分组（回到未分组区末尾；空分组保留，GRP-02②） */
  removeFromGroup: (path: string) => void;
  /** 固定 / 取消固定（PIN-01）。固定时取 `max(pin) + 1`；**不重排 `openTabs`** */
  togglePin: (path: string) => void;
  /**
   * 同区内的顺序调整（拖动排序 / 右键「向左·向右移动」共用）。
   *
   * 只改 `openTabs` 的**相对位置**，不动 `pin` / `group` —— 视觉顺序本来就是
   * `[固定(pin)] [未分组(openTabs)] [各分组(openTabs)]` 的派生量（`visualOrder`），
   * 组内顺序取的就是这些标签在 `openTabs` 里的先后。
   *
   * **跨区一律拒绝**：固定区走 `pin`，另一条数据；未分组 / 分组之间跨过去等于改归属，
   * 而归属是用户在右键菜单里明确选的，不该被一次手滑覆盖。
   *
   * @param path 被移动的标签（`openTabs` 里的原样拼写或任意等价路径）
   * @param anchor 落点参照标签
   * @param where 插到 `anchor` 之前还是之后
   * @returns 真的动了才 true（同区、且位置确实变了）
   */
  moveTab: (path: string, anchor: string, where: 'before' | 'after') => boolean;
  /**
   * 关掉最后一张标签后的空态迁移（§2.3）：清标签 + 数据片 + 现场，会话落空。
   *
   * `busy` / `sessionRestored` **不动**：写操作可能还在跑，门禁也不能被自己关上。
   */
  enterEmptyState: () => void;
  /** 把某个标签标记成「数据可能过期」（写操作在别的仓库里完成时调用） */
  markStale: (path: string) => void;
  /**
   * 懒加载一个「只有元信息」的标签（跨重启恢复出来的那些）。
   *
   * 只跑一次 `ipc.open_repo`，成功后 `addTab` 并激活；失败则移除该标签 + toast。
   * 与 `openRepo` 的区别：`openRepo` 见到同名标签会直接 `switchTab`（对未加载标签无效）。
   */
  openLazyTab: (path: string) => Promise<AppError | null>;
  /**
   * 刷新一个标签（v0.9 §3.3 的**唯一入口**）。
   *
   * - `probe`（默认）= 1 个进程的 fast status：拿到改动 + 分支头，按需升级 full；
   * - `full` = 元数据 + 完整 status + refs + log + stash 并发。
   */
  refreshTab: (path: string, level?: 'probe' | 'full') => Promise<void>;
  /** 远端 tag 集合按 5 分钟 TTL 补查（只在当前标签、且有 remote 时才发请求） */
  refreshTagsIfStale: () => Promise<void>;
  /** 丢掉某仓库的详情缓存（`markStale` / 写操作成功后调用） */
  invalidateDetails: (path: string) => void;
  /** 只刷当前激活标签（→ `refreshTab(activeTab, 'full')`） */
  refreshActiveTab: () => Promise<void>;
  /** 兼容别名：等价于 `refreshActiveTab`（F5 / 焦点刷新 / 仓库菜单共用） */
  refreshAll: () => Promise<void>;
  /** 按现场补拉详情（切标签后调用，不阻塞渲染） */
  hydrateDetail: () => Promise<void>;

  reloadLog: (options?: { rev?: string | null; q?: string | null }) => Promise<void>;
  /**
   * 只看某个文件的历史（v0.3.17，计划第 5 条）。
   *
   * 入口是详情面板文件行的右键菜单。做两件事：切到历史视图 + 记下范围，然后重拉一次
   * 列表（`get_log` 带 `filePath`，后端用 `git log --follow -- <path>`）。
   * 已经在看同一个文件时**不重复拉**：连点两次同一个入口不该白发一次请求。
   */
  viewFileHistory: (path: string) => Promise<void>;
  /** 清掉文件范围，回到整条历史（范围条上的「清除」）。 */
  clearFileScope: () => Promise<void>;
  loadMore: () => Promise<void>;
  reloadRefs: () => Promise<void>;
  refreshStatus: (forceFull?: boolean) => Promise<void>;
  reloadStash: () => Promise<void>;
  /**
   * 后台刷新远端 tag 集合（**不 await、不阻塞界面、失败静默**）。
   *
   * 只有「打开仓库 / 刷新 / fetch / pull / push」之后才调用 —— 这是唯一会打网络的路径，
   * 绝不跟着 `get_refs` 一起跑（否则每点一次暂存都会发一次网络请求）。
   */
  refreshRemoteTags: () => Promise<void>;
  /**
   * 取当前分支总提交数（v1.2.12 状态栏「共 M 个提交」）。
   *
   * - 缓存键 = 「仓库路径 + 当前 HEAD」：同一个 HEAD 只查一次 IPC
   *   （`git rev-list --count HEAD` 是 O(全量提交)，大仓库上不能每次刷新都跑）；
   *   HEAD 变了（提交 / 重置 / 切分支 / amend / revert…）才重查；
   * - `path` 省略 = 当前激活仓库；只回写**当前激活仓库**的显示值（期间切走就丢弃）；
   * - HEAD 为空（空仓库）直接给 0，不发 IPC；失败静默（展示用计数，保留旧值 / `—`）。
   */
  refreshCommitTotal: (path?: string) => Promise<void>;

  applyRepo: (snapshot: RepoSnapshot) => void;
  applyRefs: (branches: BranchSet) => void;
  applyLog: (page: { commits: Commit[]; totalLoaded: number; hasMore: boolean }, append: boolean) => void;
  applyStatus: (snapshot: StatusSnapshot) => void;

  applyStashList: (list: Stash[]) => void;

  selectCommit: (hash: string | null, mode?: 'single' | 'toggle' | 'range') => Promise<void>;
  selectStash: (index: number | null) => Promise<void>;
  setView: (view: View) => void;
  /**
   * 拉一次仓库中间态；处于合并/变基/拣选/反转时自动进入冲突视图。
   *
   * 只在「打开仓库 / 切换仓库 / 冲突操作之后」调用 —— 冲突态是阻塞态，
   * 进去就出不来，不需要轮询。
   */
  refreshOpState: () => Promise<void>;
  /** 退出冲突视图（不放弃操作，进度都在磁盘上） */
  exitConflict: () => void;
  /**
   * 冲突收尾（完成合并 / 放弃）之后把「读数」补齐。
   *
   * `refreshOpState` 只拉中间态：合并提交确实进了历史，但 `log` / refs / 状态栏
   * 还停在冲突前那一刻 —— 用户看到「已完成」，历史列表里却找不到那条合并提交，
   * 只能自己去点刷新。这里按 `runHistoryOp` 成功路径的同一顺序补齐：
   * 先概览（headHash / ahead），再 refs / log / status。
   */
  refreshAfterConflict: () => Promise<void>;
  setFilter: (filter: RefFilter | null) => void;
  /**
   * 侧栏标签右键「跳转到该标签」。
   *
   * 与「查看历史」的区别只在**要不要动筛选器**：提交已经在当前这段历史里时，只选中
   * 并滚过去（不动筛选器，用户的空间感不被打断）；不在（更老的标签，只加载了一页）
   * 才以它为起点重拉一段，并把选择器切成「标签 · x」。
   */
  revealCommit: (hash: string, tagName: string) => Promise<void>;
  setQuery: (q: string) => void;
  setSideQuery: (q: string) => void;
  /**
   * 记下某个分区「用户是否把它收起来了」。
   *
   * 存三态而不是布尔：`undefined` = 用户没表态（由 Sidebar 按条数决定默认），
   * `true` / `false` = 用户明确收过 / 展开过。
   * v0.2.0 起 `toggleFold` 改成 `setFold(path, section, folded)` —— 因为默认值不再
   * 恒为「展开」，`!current[section]` 在「默认折叠」时会把展开点成收起。
   */
  setFold: (path: string, section: Section, folded: boolean) => void;
  setOverlay: (overlay: Overlay) => void;
  setMenu: (menu: MenuState | null) => void;
  /**
   * 收 `git:progress` 事件（没有 `set` 到 busy 里，两者各管一件事）。
   *
   * 入参**不含 `overall`** —— 那是这里算出来的，事件里没有。
   */
  setProgress: (progress: Omit<GitProgress, 'overall'> | null) => void;
  /**
   * 记下「入场动画已经播到哪个 epoch」。
   *
   * 只允许前进：`animationend` 迟到、重复派发、或者两个动画（列表 / 侧栏 ✓）先后收尾时，
   * 谁都不能把这个标记往回拨，否则已经播过的 epoch 会被当成「没播」再闪一遍。
   */
  markSwitchSeen: (epoch: number) => void;
  setMsg: (msg: string) => void;
  setActiveFile: (path: string | null) => void;
  /** v0.3：改一项偏好（立即生效 + 立即写盘） */
  /** 写入 / 清空更新进度（事件订阅方与安装流程共用） */
  setUpdateProgress: (progress: UpdateProgress | null) => void;
  /** 写入 / 清空「有新版本」结论（只有设置 → 关于的「检查更新」会写） */
  setUpdateInfo: (info: UpdateInfo | null) => void;

  setPref: <K extends keyof UiPrefs>(key: K, value: UiPrefs[K]) => void;
  /** v0.3：全部回默认 + toast */
  resetPrefs: () => void;
  /** v0.3：主题切换（走 `prefs.theme`，`auto` 先落具体色） */
  toggleTheme: () => void;
  /** 在文件管理器里打开数据目录（设置 → 关于的「打开目录」） */
  openDataDir: () => Promise<void>;
  /** 打开日志目录（`<数据目录>/logs`）—— 用户报问题时让他把里面的文件发过来 */
  openLogDir: () => Promise<void>;
  setCols: (cols: ColWidths) => void;
  persistCols: () => void;
  resetCol: (key: keyof ColWidths) => void;
  resetCols: () => void;

  /* ---------------------- S-29 暂存区（P0-7 / AC-2 / AC-8） ---------------------- */
  stageFile: (change: FileChange) => Promise<void>;
  unstageFile: (change: FileChange) => Promise<void>;
  stageAllFiles: () => Promise<void>;
  unstageAllFiles: () => Promise<void>;
  /**
   * v0.3：变更列表多选（三手势统一入口，D-08）。
   *
   * `order`（v1.2.12）：可选，`mode === 'range'` 时用来切片子的「渲染顺序」。
   * `ChangeList` 会传入它**当前实际渲染出来的可见文件行顺序**（树视图 = 展开后按目录
   * 分组、考虑折叠的顺序；平铺 = 两框从上到下）；省略时退回平铺口径 `visibleOrder`
   * （供直接调 store 的调用方 / 单测使用）。
   */
  selectChange: (path: string, mode: 'single' | 'toggle' | 'range', order?: readonly string[]) => void;
  /**
   * 全选变更列表里的全部文件（v1.2.12）：`Ctrl+A` / `⌘A` 的落点。
   *
   * 与 `selectChange` 分开而不是给它加一个 `mode: 'all'`：那边三个手势都是
   * 「针对某个路径」的操作（要 path 参数、要算锚点下标），全选没有路径入参。
   */
  selectAllChanges: () => void;
  clearSelection: () => void;
  /**
   * 切换某个框的「树 / 平铺」（v0.3.1）。两个框各自独立，写 `prefs` 并立即落盘。
   */
  /**
   * 切树 / 平铺（v0.3.1）。切回树时会清掉该框的「根行折叠」哨兵
   * （`CHG_ROOT_PATH`），否则整棵树看起来像坏的 —— 见实现处注释。
   */
  toggleChgView: (pane: ChangePaneKey) => void;
  /** 折叠 / 展开树视图里的一个目录（v0.3.1，只存内存） */
  toggleChgDir: (pane: ChangePaneKey, dirPath: string) => void;
  /**
   * 一次性把某个框的折叠集合换成给定值（v0.4.11）。
   *
   * 只给「文件过多 → 全部收起」用：那条路径要一次性折叠上百个目录，
   * 逐个 `toggleChgDir` 会 set 上百次、每次都触发整棵树重算。
   * 用户手动点目录仍走 `toggleChgDir`（单条语义不变）。
   */
  setChgCollapsed: (pane: ChangePaneKey, paths: string[]) => void;
  /**
   * 添加 / 取消暂存。
   *
   * 不传 `paths` 时处理当前 `sel`；传了只处理这一批 —— **目录右键**用得上：
   * 目录行不在 `sel` 里（它不可选中），菜单要的是「这个目录下所有变更文件」。
   */
  stageSelected: (paths?: string[]) => Promise<void>;
  unstageSelected: () => Promise<void>;
  /** v0.3：放弃选中文件的更改（`restore_files`） */
  discardFiles: (files: string[]) => Promise<void>;
  /** v0.3：按路径贮藏（`stash_push_paths`）；`paths` 语义同 `stageSelected` */
  stashSelected: (paths?: string[]) => Promise<void>;
  /** v0.3：忽略单个文件 / 某后缀并停止跟踪（`ignore_paths`） */
  ignoreFile: (path: string) => Promise<void>;
  ignoreExts: (exts: string[]) => Promise<void>;
  /**
   * 忽略**整个目录**并停止跟踪（v0.3.17，计划第 17 条）。
   *
   * 走的是同一个 IPC（`ignore_paths{files:[dir]}`），单独一条动作只为把文案说准：
   * 后端按磁盘 / 索引判定它确实是目录，落盘写 `<dir>/`（尾斜杠只匹配目录，
   * 不会把日后新建的同名普通文件一起吃掉，见 `ignore.rs` 的 `dir_pattern`）。
   */
  ignoreDir: (path: string) => Promise<void>;

  /* ---------------------- S-30 提交（P0-8 / AC-12 / R-4 / R-6） ---------------------- */
  /**
   * 提交已暂存的文件。
   *
   * v0.3.17（计划第 26 条）：返回**结构化结果**而不是 `void` —— 「提交入袋」动效要
   * 根据结局决定收尾（弹提示 + 历史行展开）还是退回（卡片散回各行 + 按钮泛红）。
   * 行为本身一个字没变：成功照旧刷新概览 / 日志 / 状态、`pushAfter` 照旧自动推送。
   *
   * v0.4.4：提交**不再改视图**（也不再自动选中新提交），所以原先「提交并推送那支
   * 传 `keepView: true` 让视图原地不动」的参数一并删掉 —— 现在两支都不切视图。
   */
  commitChanges: (options?: {
    /** 游离 HEAD 的二次确认已给过（`DetachedCommitModal` 回调里传 true） */
    confirmedDetached?: boolean;
    /**
     * 不弹「已提交 N 个文件」那条 toast（v0.3.17）。
     *
     * 「入袋」动效在 A 支要用一句更有信息量的播报代替它
     * （`N 个文件已提交到历史 · 可在「历史」里查看`）；两条同时弹就是重复。
     * 其它路径（没有动效：降级 / 拿不到几何）不要传，保持原来的提示。
     */
    quiet?: boolean;
  }) => Promise<CommitOutcome>;
  setPushAfter: (value: boolean) => void;

  /* ---------------------- S-31 同步（P0-9 / R-5 / R-7 / R-11） ---------------------- */
  /**
   * 拉取：`git pull --ff-only` 更新当前分支。
   *
   * v0.2.5：主按钮从「更新全部」改回**只拉当前分支**（文案「拉取」）；
   * 「顺带更新其他分支」挪到 caret 菜单的「更新全部」里（v0.4.5 起菜单项叫
   * 「获取更新」），用
   * `syncPull({ allBranches: true })` 触发。
   *
   * 为什么拆开：日常动作是「把我这条分支拉到最新」，用户不该为了一次普通拉取
   * 顺带改动其他本地分支的 ref；那件事是偶发的整理动作，放在菜单里更合适。
   */
  /**
   * v0.3.17（计划第 27 条）：返回结局而不是 `void` —— 「拉取散落」动效要在**失败时
   * 一条卡片都不发**、成功时按「拉取前后」的差集决定散几条。行为本身一个字没变。
   */
  syncPull: (options?: { allBranches?: boolean }) => Promise<PullOutcome>;
  /**
   * 变基更新：`git pull --rebase`（拉取按钮 caret 菜单里的那一项）。
   *
   * 与 `syncPull` 同一颗按钮、同一套进度，区别是**结局形态**：快进只能前进 ref，
   * 本地有提交时做不到；变基把本地提交重放到远端最新之上，历史保持线性（hash 会变）。
   * 因为会改写 hash，它不进主按钮的高频点击，必须由用户从菜单里明确选择。
   *
   * 返回 `PullOutcome`（v0.4.7）：菜单里这一项现在也走拉取那套三段式动效，
   * 动效要据此决定「飞不飞 / 是不是失败」。`'skip'` 覆盖三种「什么都没发生」：
   * 忙碌 / 无 remote / 工作区脏被拦 / 用户中途切走 / **冲突停在半路**（那是冲突视图的活）。
   */
  syncPullRebase: () => Promise<PullOutcome>;
  /**
   * 合并更新：`git pull --no-rebase`（拉取按钮 caret 菜单里的那一项）。
   *
   * 与 `syncPullRebase` 是同一个局面的另一种解法：真合并，本地提交的 hash 一个都不变，
   * 代价是多一条合并提交、历史变成分叉再汇合。因为它同样改写当前分支的历史形状，
   * 也不进主按钮的高频点击里。返回口径与 `syncPullRebase` 一致（v0.4.7）。
   */
  syncPullMerge: () => Promise<PullOutcome>;
  /**
   * 推送当前分支到上游。
   *
   * 返回 `'ok' | 'fail' | 'skip'` 而不是 `void`：推送按钮上那套「把提交塞进按钮」
   * 的动效要在**失败时把东西退回去**，而 `syncPush` 自己把错误吞进 toast / 弹窗，
   * 调用方从返回值以外拿不到「成没成」。`'skip'` = 压根没发（忙碌 / 无 remote /
   * ahead=0），动效据此完全不启动。
   */
  syncPush: () => Promise<PushOutcome>;
  /**
   * 登录成功后重跑刚才因认证失败而中断的那次推送（v0.3.4，R-11 闭环）。
   *
   * 读 [`authRetry`] → 立刻清空 → 再调一次 `syncPush()`。没有待重试的操作时是空操作
   * （例如用户关掉了错误弹窗、或者根本没人调过它）。
   */
  retryAfterAuth: () => Promise<void>;
  /**
   * 推送**当前分支的提交 + 全部本地标签**（`git push <refspec> --tags`，不碰其他分支）。
   *
   * 入口是推送按钮 caret 菜单的「推送所有」。
   */
  /**
   * v0.3.17（计划第 28 条）：返回结局而不是 `void` —— 「推送所有」动效要靠它决定
   * 捆是「压进去」还是「飞到一半折回」。行为本身一个字没变。
   */
  pushAll: () => Promise<PushOutcome>;
  /**
   * 强制更新（v0.3.1）：`git reset --hard @{u}`。
   *
   * 危险的第二步 —— 必须由 `ForceUpdateModal` 在 `prepare_force_update` 之后调用。
   */
  forceUpdate: () => Promise<HistoryOutcome>;

  /* ---------------------- v0.3.18 推送上下文 / 强推 ---------------------- */
  /**
   * 刷新推送上下文（`push_context`，后端只读、不打网络）。
   *
   * **模块级单飞**：同一时刻只允许一条在飞，且在飞期间再次调用直接复用同一个 Promise。
   * 它会挂在一串动作之后（推送 / 拉取 / 获取 / 关联 / 强推），连点两下按钮就会连着
   * 触发两次；没有单飞时后到的那份可能比先到的旧（响应顺序不保证），
   * 按钮于是从「领先 2」跳回「领先 3」。
   *
   * 失败**不 toast**：它是按钮文案的数据源，拿不到就保持上一份（首帧则保持 null，
   * 走 `derivePushUi` 的旧逻辑）。为一句「按钮不知道怎么写了」弹一个错误框，
   * 比状态旧一点糟糕得多。
   */
  loadPushCtx: () => Promise<void>;
  /**
   * 建立本地分支与远端分支的关联（工具栏「关联远端」/ `needsLink` 态的主按钮 /
   * `PullBlockedModal` 的「上游已失效」两条出路）。
   *
   * 命令行是 `git branch --set-upstream-to=origin/main main`；远端还没有这条分支时
   * 后端会自动改成 `push -u`（那是「发布」而不是「关联」，文案由后端回）。
   *
   * @param branch 本地分支名；省略 = 当前分支（工具栏那条入口就一直省略）。
   * @param upstream 目标上游全名（`origin/main`）；省略 = 由后端按 `<remote>/<branch>` 补全。
   *
   * 两个参数都是可选的，且**必须一路透传到 IPC**：上游失效的现场里，用户要关联的
   * 往往不是 `<remote>/<branch>`，而是远端的**另一条**分支（本地 `master` 关联
   * `origin/main`）。不给参数就退回「补一条同名分支」，那是另一件事。
   */
  setUpstream: (branch?: string, upstream?: string) => Promise<PushOutcome>;
  /**
   * 强制推送（`--force-with-lease`）：用本地覆盖远端。
   *
   * @param expectRemoteHead 用户**在弹窗里看到的那个远端 hash**。后端拿它当 lease 值，
   *   远端在这之后被改过就拒绝（`LEASE_OUTDATED`）—— 所以绝不能改成「当前」远端值。
   * @param pushSha 非空表示「把远端恢复到这个旧提交」（状态栏「恢复到 <sha>」复用这条）。
   */
  forcePush: (
    expectRemoteHead: string,
    targetBranch: string,
    pushSha?: string,
  ) => Promise<PushOutcome>;

  /* ---------------------- S-32 分支（P0-10 / AC-4 / AC-9） ---------------------- */
  checkout: (name: string) => Promise<void>;
  updateBranch: (name: string) => Promise<void>;

  /* ------------------ v0.6 侧栏右键：标签 / 分支（RefContextMenu） ------------------ */
  /** 检出标签（游离 HEAD） */
  checkoutTag: (tag: string) => Promise<void>;
  /** 检出远程分支（本地没有就建跟踪分支） */
  checkoutRemote: (remoteRef: string) => Promise<void>;
  /** 把标签推到远端 */
  pushTag: (tag: string) => Promise<void>;
  /**
   * 覆盖远端同名标签（仅 `TAG_EXISTS_SAME_COMMIT` 的场景：两边指向同一提交、
   * 只是标签对象不同）。后端会再次核对远端提交，不一致就拒绝。
   */
  overrideRemoteTag: (tag: string, remote: string) => Promise<void>;
  /**
   * 删除标签。
   *
   * v0.3.17（计划第 22 条）：多了 `alsoRemote` —— 侧栏那两条入口（删本地 / 删远端）
   * 合并成一条，勾选框的结果从参数进来。顺序是**先本地、后远端**：
   * 反过来的话远端删成了、本地还在，用户会看到一条「远端明明没有、本地却还在」的幽灵标签。
   */
  deleteTag: (tag: string, alsoRemote?: boolean) => Promise<void>;
  /** 删除远端标签（本地那份保留） */
  deleteRemoteTag: (tag: string) => Promise<void>;
  /** 重命名本地分支（成功返回 true） */
  renameBranch: (from: string, to: string) => Promise<boolean>;
  /**
   * 删除本地分支。
   *
   * 返回 `'unmerged'` 表示「这个分支还有没合并的提交」——不是失败，
   * 弹窗据此提示用户勾「强制删除」再试一次。
   */
  deleteBranch: (name: string, force?: boolean) => Promise<'ok' | 'unmerged' | 'failed'>;
  /**
   * v1.0 删除弹窗的判据：这条分支有几个提交还没进当前 HEAD（`git branch -d` 会不会放行）。
   *
   * 失败返回 `null`（弹窗按「不知道」处理，仍然给两档、不打「推荐」）——
   * 只为一次提示去弹 toast 会把「删不掉」和「查不到」混成一件事。
   */
  branchDeletePreview: (name: string) => Promise<BranchDeletePreview | null>;
  /**
   * v1.0 只删远端分支（`git push <remote> :refs/heads/<branch>`）。
   *
   * **只在本地删成功之后调**：反过来的顺序会留下「远端没了、本地还在」的中间态。
   * 成功返回 true；失败已经 toast 过，弹窗只负责把「本地已删」这条事实说清。
   */
  deleteRemoteBranch: (name: string, remote: string) => Promise<boolean>;

  /* ------------------ v0.7 历史列表右键：提交级动作（CommitContextMenu） ------------------ */
  /**
   * 在指定提交上打标签（成功返回 true）。
   *
   * `message` 可选：省略或全是空白 → 轻量标签（只指向提交）；有内容 → 附注标签，
   * 说明会记进仓库（需要本地配置 user.name / user.email）。
   *
   * v0.3.17（计划第 22 条）：`push` 为真时创建成功后接着 `git push refs/tags/<tag>`。
   * 推送失败**不回滚**本地标签（本地已经建成了，回滚等于替用户丢掉一次成功），
   * 只把「本地已创建、远端没推上去」如实 toast 出去。
   */
  createTagAt: (tag: string, rev: string, push?: boolean, message?: string) => Promise<boolean>;
  /** 把指定提交导出成补丁到 `dir`（单条或按要求顺序传多条；成功返回 true） */
  createPatchAt: (hash: string | string[], dir: string) => Promise<boolean>;
  /** 回滚提交（`git revert --no-edit`，可多条；顺序即 git 收到的顺序） */
  revertCommit: (hash: string | string[]) => Promise<HistoryOutcome>;
  /** 把当前分支重置到这个提交（v0.3.1：模式由弹窗里选，front-end 统一放行脏工作区） */
  resetTo: (hash: string, mode: ResetMode) => Promise<HistoryOutcome>;
  /** 撤销最近一次提交（`git reset --soft HEAD^`） */
  undoLastCommit: () => Promise<HistoryOutcome>;
  /** 检出提交（游离 HEAD） */
  checkoutCommit: (hash: string) => Promise<HistoryOutcome>;
  /** 改最新提交的提交信息（只有 `hash === HEAD` 时可用） */
  amendMessage: (hash: string, message: string) => Promise<HistoryOutcome>;
  /** 把提交拣选到当前分支（可多条；顺序即 git 收到的顺序，调用方按旧→新传） */
  cherryPick: (hash: string | string[]) => Promise<HistoryOutcome>;
  /** 把选中的连续提交压缩成一条新提交（会改写当前分支历史） */
  squashCommits: (hashes: string[], message: string) => Promise<HistoryOutcome>;
  /** 把提交合并进当前分支 */
  mergeCommit: (hash: string) => Promise<HistoryOutcome>;
  /** 以该提交为基点变基当前分支 */
  rebaseOnto: (hash: string) => Promise<HistoryOutcome>;
  /**
   * v0.1.0：算出「合并这个分支会并入几条」（只读）。
   *
   * 失败一律返回 `null`（不是抛错）：弹窗据此**隐藏预览行**，合并本身照样能点 ——
   * 预览是锦上添花，不该让一次读超时把「合并」按钮变成不可用。
   * 不占 `busy`、不看工作区脏净（它一个文件都不动）。
   */
  previewMerge: (name: string) => Promise<MergePreview | null>;
  /**
   * v0.1.0：把某个**分支**合并进当前分支（`git merge --no-edit <branch>`）。
   *
   * 与 `mergeCommit` 的区别：按分支名合，提交标题留 `Merge branch 'feat'`；
   * 成功 toast 按三种结局分开写（快进几条 / 生成了合并提交 / 本来就没有新内容）。
   */
  mergeBranch: (name: string, remote: boolean) => Promise<HistoryOutcome>;
  /**
   * v0.1.0：放弃进行中的合并 / 变基 / 拣选 / 反转（`git <verb> --abort`）。
   *
   * 抽成 store 动作而不是留在 `ConflictView` 里：确认弹窗（`confirmAbortOp`）与冲突视图
   * 现在分属两个组件，收尾逻辑（写 `opState` → 回到变更视图 → 重探中间态）必须只写一遍。
   */
  abortOp: () => Promise<HistoryOutcome>;

  /* ---------------------- S-33 贮藏（P0-11 / AC-5 / R-8） ---------------------- */
  /**
   * 把当前改动收进贮藏。
   *
   * `message` 可选（v0.3.2）：不传时按当前分支 / HEAD 生成 git 原生的
   * `WIP on <branch>: <base> <subject>`；传了就（裁到 72 字符后）用它 ——
   * 「新建贮藏」弹窗让用户改过名字后走这条路。传空串等于没传。
   */
  stashCreate: (message?: string) => Promise<void>;
  /**
   * v0.3.3：拉取受阻框里的「贮藏并更新」—— 贮藏 → 拉取 → 恢复，三步串成一个动作。
   *
   * 为什么要串起来：用户点的是「我要更新」这一个意图，中间让他自己去点三次，
   * 第二步失败时那些改动还被藏在贮藏里，很容易就「以为文件丢了」。
   */
  pullStashAndGo: () => Promise<void>;
  stashPop: (index: number) => Promise<void>;
  /** 恢复贮藏但保留它（`stash apply`） */
  stashApply: (index: number) => Promise<void>;
  /** 删除单条贮藏 */
  stashDrop: (index: number) => Promise<void>;
  /** 清空所有贮藏（调用方负责二次确认） */
  stashClear: () => Promise<void>;
  /** 重命名贮藏（后端重建 commit；改名后会移到 `stash@{0}`） */
  stashRename: (index: number, message: string) => Promise<void>;

  /* ---------------------- v0.3：克隆 / 本机打开 ---------------------- */
  /**
   * `mergeNonEmpty = true` 时允许克隆进非空目录（合并式，同名保留本地）。
   * 默认 `false`：目标非空会返回 `TARGET_NOT_EMPTY`，由调用方决定要不要问用户。
   *
   * `group`（v0.3.20）：克隆成功后把新仓库直接放进这个分组（`null` / 省略 = 不分组）。
   * 组名没登记过就在这里登记（`normalizeTabGroup` 的规则），**失败不留空分组** ——
   * 登记发生在克隆成功之后的 `addTab` 里，不是提交前。
   */
  cloneRepo: (
    url: string,
    parentDir: string,
    options?: { mergeNonEmpty?: boolean; group?: string | null },
  ) => Promise<AppError | null>;
  /**
   * 用外部程序打开。
   *
   * `target` 是**相对仓库根**的路径（目录右键的「打开目录」用），
   * 省略时就是仓库根目录本身。
   *
   * v0.3.17：`kind` 为 `reveal` / `openFile`（详情面板文件清单右键）时，
   * `target` 指的是**文件**而不是目录；这两种 kind 忽略设置里配置的程序。
   *
   * `reveal` 额外带一层兜底：文件不在工作区（后端回 `PATH_MISSING`，历史提交里的文件
   * 几乎都是这种）时自动用 `dirName` + `dir` 重试一次「只打开目录」。
   */
  openInShell: (kind: ShellKind, target?: string) => Promise<void>;

  pushToast: (kind: ToastKind, title: string, sub?: string) => void;
  dismissToast: (id: number) => void;

  /* ---------------------- P0-6 diff 窗口 / 浮层 ---------------------- */
  openFileDiff: (input: DiffOpenInput) => Promise<void>;
  closeDiffFloat: () => void;
}

/** `openFileDiff` 的入参（`repoPath` 由 store 从 `repo.path` 补齐）。 */
export interface DiffOpenInput {
  /** 相对仓库根的路径 */
  path: string;
  status: FileStatus;
  source: DiffSource;
  /** commit hash 或 `stash@3`；工作区为 null */
  object: string | null;
  /** 标题栏右侧上下文：「<hash> · <msg>」/「stash@{n} · <msg>」/「工作区 · 已暂存」 */
  contextLabel: string;
}

let toastSeq = 0;
/** 搜索防抖定时器（模块级，避免多次键入堆叠请求）。 */
let searchTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * `reloadLog` 的单飞标记（key = repo + rev + q）。
 *
 * 典型场景：提交后 `setView('history')` 与调用方自己的 `reloadLog()` 会在同一轮
 * 事件里先后触发，切页签兜底刷新也会再补一次 —— 没有这层，同一个 `get_log`
 * 会被打两遍（大仓库上就是白等一次 `git log`）。
 * 不同筛选条件（不同 key）互不阻塞：用户点 tag 时不能被上一次「当前分支」卡住。
 */
let logInFlight: { key: string; promise: Promise<void> } | null = null;

/**
 * log 查询的**发起序号**（单调递增）：**后发起的查询赢**，不是「后返回的赢」。
 *
 * 为什么需要：`runRefresh` 的 full 路径与 `reloadLog` 是两条独立的链，各自都会
 * `applyLog`。没有序号时，一条「早发起、晚返回」的全量查询会把用户后来改的搜索词
 * 结果盖掉 —— 搜索框里写着 `fix`，列表却是全部提交。
 *
 * 用法：发请求前 `++logSeq` 拿到自己那号，落地前比一次 `mine === logSeq`；
 * 被判超的那次结果直接丢弃（不报错、不动 loading —— loading 归最后一次自己收）。
 */
let logSeq = 0;

/* ---------------------- v0.9 切换性能：去重与合并（§3.6） ---------------------- */

/**
 * 同仓库刷新去重（L6②）：`path → 正在跑的 Promise + 它的等级`。
 *
 * A 刷新中再次 `activate(A)`（例如连点两次同一张标签）不该起第二次请求 ——
 * 直接复用同一个 Promise，两个等待方拿到同一份结果。
 *
 * **等级必须一起记**：`refreshTab` 原来只按 path 去重，F5 / 焦点触发的 full
 * 撞上正在跑的 probe 时会被直接复用 —— probe 若判定「不用 full」，这次强制刷新
 * 就静默消失了，要等 15s TTL 或下一次 full。记下 level 才能在
 * 「要 full、正在跑的是 probe」时等它结束后补跑一次。
 */
const inflightRefresh = new Map<string, { promise: Promise<void>; level: 'probe' | 'full' }>();

/**
 * 总提交数缓存（v1.2.12）：`仓库路径 → { head, total }`。
 *
 * 为什么按 HEAD 缓存：`git rev-list --count HEAD` 是 O(全量提交)，而同一个 commit
 * hash 的可达提交数是**固定答案**（除非浅克隆被 `--unshallow`，那种情况下一轮刷新
 * 的 HEAD 不变但仓库确实变深了 —— 属极少数，重开仓库即可，不值得为此每次都跑一次全量计数）。
 * HEAD 不变 = 答案不变，重复刷新 / 切回标签都直接命中。
 */
const commitTotalCache = new Map<string, { head: string; total: number }>();

/** 同一仓库同一 HEAD 的查询去重（避免 applyRepo + applyRefs 连续触发两次 IPC）。 */
const commitTotalPending = new Map<string, string>();

/**
 * 总提交数的缓存键：当前分支 HEAD（优先用分支列表里的完整 hash，脱离时退回 repo 的短 hash）。
 *
 * 为什么优先 `branches.local[isCurrent].commitHash`：`runHistoryOp` 的 revert / cherry-pick
 * 走 `reloadRepo: false`（不重拉概览、`repo.headHash` 仍是旧值），但 `reloadRefs` 会拿到
 * 新 HEAD 的分支提交号；用分支的完整 hash 才能在这类「只刷 refs」的写操作后认出 HEAD 变了。
 */
function commitTotalHead(state: { repo: RepoSnapshot | null; branches: BranchSet }): string {
  const repo = state.repo;
  if (repo === null) {
    return '';
  }
  if (repo.detached) {
    return repo.headHash;
  }
  const current = state.branches.local.find((branch) => branch.isCurrent);
  return current?.commitHash || repo.headHash;
}

/**
 * 两个 HEAD 标识是否指向同一个提交（v1.2.12）。
 *
 * 为什么不能直接 `===`：`repo.headHash` 是 `rev-parse --short HEAD` 的 7 位短 hash，
 * 而分支列表里的 `commitHash` 是完整 40 位 —— 同一提交在「refs 还没落地」与
 * 「refs 已落地」两个时刻拼出两个不同字符串。直接比会让打开仓库连发两次
 * `rev-list --count`（短 → 全），也让缓存命中率白白掉一半。
 * 短 hash 必然是完整 hash 的前缀，按前缀兼容即可；两个完整 hash 仍按全等判。
 */
function sameHead(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  if (a.length < 7 || b.length < 7) {
    return false;
  }
  return a.startsWith(b) || b.startsWith(a);
}

/** probe 的合并窗口（L6③）：200ms 内连点 5 张标签，实际只跑最后一次的 probe。 */
let probeTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 刷新失败的 toast 限流（同一仓库 5s 内最多一条）。
 *
 * 切标签是高频动作，仓库被删 / 权限没了时每次切都弹一条会刷屏 ——
 * 一条足够让用户知道「这个标签刷不动了」，剩下的靠标签上的状态自己说话。
 */
const lastRefreshErrorAt = new Map<string, number>();

/**
 * 一次「切标签」的起点（`performance.now()`），只服务于两条 debug 打点。
 *
 * 为什么用模块级而不是 store 字段：它纯诊断用，进 store 会让每次切换多一次 state
 * 写入并惊动订阅者 —— 一个只有日志读的数字不值这个价。
 * 起点由 `switchTab` 打（点击那一刻），`activate` 兜底（打开仓库等没有点击的场景）。
 */
let switchStartedAt = 0;
/** 单调时钟（`performance` 缺失时退回 `Date.now`，仅为不抛）。 */
const nowMs = (): number =>
  typeof performance === 'undefined' ? Date.now() : performance.now();

/** 距「这次切换的起点」过了多久（ms，整数）。 */
function elapsedSinceSwitch(): number {
  if (switchStartedAt === 0) {
    return 0;
  }
  return Math.round(nowMs() - switchStartedAt);
}

/** 统一把 unknown 转成 `AppError`（IPC 层已归一化，这里兜底）。 */
function asAppError(e: unknown): AppError {
  return e instanceof AppError ? e : new AppError('GIT_FAILED', '操作失败', String(e));
}

/** `pendingStage` 的批量操作标记（与真实文件路径区分）。 */
const BULK_MARK = '*';

/**
 * 是否是主窗口（`?win=diff` 是对比子窗口，不参与标签会话）。
 *
 * 实际上 diff 窗口渲染的是 `<DiffWindow/>`、根本不会执行 `bootstrap()`；
 * 这里再判一次是为了「永不读也不写」这条约束不依赖调用方的自觉。
 */
function isMainWindow(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('win') !== 'diff';
  } catch {
    return true;
  }
}

/**
 * 路径比较用的归一化（Windows 大小写不敏感、分隔符统一正斜杠、去尾斜杠）。
 *
 * 导出给 UI 层用（`TabContextMenu` 要拿 `busy.path`（后端拼写）与标签 key（`openTabs`
 * 拼写）作比较）：这种比较**只能有一份实现**，各写一份迟早一边忘了 `toLowerCase`，
 * 表现就是「某个仓库的菜单项灰着、但另一个拼写相同的能点」。
 *
 * v0.3.17：实现搬到 `lib/paths.ts::sameRepo`（那里还统一了「去尾斜杠」与
 * 「POSIX 路径区分大小写」两条规则），这里只保留 re-export —— 组件里的
 * `import { sameRepo } from '../store'` 不用改，而实现仍然只有一份。
 */
export { sameRepo };

/**
 * 从 `origin/main` / `upstream` 这类名字里取远端名。
 *
 * 侧栏的远程分支带完整前缀（`origin/feature/x`），远端名本身不会含 `/`，
 * 所以取第一段即可；一个远程都没有时按 git 的默认习惯用 `origin`。
 */
export function remoteNameOf(remoteBranches: readonly string[]): string {
  const first = remoteBranches[0];
  if (first === undefined) {
    return 'origin';
  }
  const head = first.split('/')[0] ?? '';
  return head === '' ? 'origin' : head;
}

/**
 * 推送上下文的**模块级单飞**（v0.3.18）。
 *
 * 放在模块级而不是 store 字段里：它是一次请求的生命周期，不是要渲染的状态，
 * 进 store 会让每次 set 都触发订阅者重算，还会被 devtools 记成业务状态。
 *
 * 为什么要单飞：`loadPushCtx()` 挂在一串动作之后（推送 / 拉取 / 获取 / 关联 / 强推），
 * 连点两下就会连着触发；没有单飞时两次响应谁先到不确定，按钮上的 ↑N 会跳回去。
 *
 * v0.3.18（QA 复审 A）：单飞必须**按仓库**判。只按「有没有在飞」判的话，切标签那一下
 * 撞上旧仓库还在飞的请求，新仓库这次刷新会被直接丢掉（旧请求的回写又被 `sameRepo`
 * 挡掉）—— 于是 `pushCtxPath` 永远停在旧仓库，按钮退回旧文案，一整个会话都不再更新。
 */
let pushCtxInFlight: { path: string; promise: Promise<void> } | null = null;

/**
 * 写操作失败的统一出口（R-4/R-7/R-8/R-11）。
 *
 * 只按**错误码**分流（绝不匹配 stderr 文本）：
 * - `NON_FAST_FORWARD` / `DIVERGED` / `AUTH_REQUIRED` / `SSH_AUTH_REQUIRED` → 弹窗，
 *   动作来自 `lib/err.ts` 的 ERROR_INFO；
 * - 其余 → toast（标题用调用方上下文，副文案带后端 message + stderr 摘要）。
 *
 * v0.3.18 新增 `LEASE_OUTDATED` 一支：它**故意不进弹窗**。强推被 lease 拦下的
 * 下一步不是「重试」，而是「重新看一眼远端新版本再决定」—— 那需要用户主动打开
 * 强制推送弹窗，而弹窗里的计划和这次的 hash 都已经过期了。一句 toast 说清
 * 「远端在你确认之后又被改过」，比一个只能点「重试」的框有用。
 */
function failWith(err: AppError, context: string): void {
  const state = useAppStore.getState();
  switch (err.code) {
    case 'NON_FAST_FORWARD':
    case 'TAG_EXISTS_SAME_COMMIT':
    case 'TAG_EXISTS_OTHER_COMMIT':
    case 'DIVERGED':
    case 'AUTH_REQUIRED':
    case 'SSH_AUTH_REQUIRED':
      state.setOverlay({ kind: 'error', error: err });
      return;
    case 'LEASE_OUTDATED':
      state.pushToast(
        'error',
        context,
        '远端在你确认之后又被改过，已拒绝。重新打开「强制推送」看新的远端版本',
      );
      return;
    default: {
      const sub = [errorText(err), errorDetail(err)].filter((text) => text !== '').join(' · ');
      state.pushToast('error', context, sub === '' ? undefined : sub);
    }
  }
}

/**
 * 「拉取走不通、且有几条路可选」的判定。返回 null = 没有可选的路，交回 `failWith`。
 *
 * 只认错误码（§B4 的约定），不碰 stderr 文本。四种 reason 各对应一个错误码，
 * 唯一的额外查询是 midOp —— 仓库是不是真的停在中间态只有后端知道（`get_op_state`）。
 * 这里**不调 `refreshOpState`**：那个会把视图切到冲突视图，等于替用户先选了「继续」，
 * 而弹窗的存在意义恰恰是让他自己选。
 */
async function pullBlockedOf(err: AppError): Promise<PullBlockedInfo | null> {
  const state = useAppStore.getState();
  const current = state.branches.local.find((branch) => branch.isCurrent) ?? null;
  switch (err.code) {
    case 'DIVERGED':
      return {
        reason: 'diverged',
        ahead: current?.ahead ?? 0,
        behind: current?.behind ?? null,
      };
    case 'WORKTREE_DIRTY': {
      // 后端把挡路的文件逐行放在 detail 里（见 `sync.rs::pull_failure`）。
      const fromDetail = (err.detail ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
      if (fromDetail.length > 0) {
        return { reason: 'dirty', files: fromDetail };
      }
      /*
       * 有些拦截只给一句话、不带文件名（例如 `cannot pull with rebase: You have
       * unstaged changes`）。这时从工作区状态里补 —— 弹窗要回答的正是「哪些文件的
       * 改动挡住了」，空着等于没回答。只取**已跟踪的未暂存项**：未跟踪文件不挡快进。
       */
      const files = (state.status?.changes ?? [])
        .filter((change) => !change.staged && change.status !== 'A')
        .map((change) => change.path);
      return { reason: 'dirty', files };
    }
    case 'OPERATION_CONFLICT': {
      const path = state.repo?.path;
      if (path === undefined) {
        return null;
      }
      try {
        const op = await ipc.getOpState(path);
        if (op.kind === 'idle') {
          return null;
        }
        /*
         * `abortable` 单独带出去：`unmerged`（索引里有未合并项，典型是贮藏恢复撞车）
         * 这一态**没有** `--abort` 可跑（`git stash pop` 不是一次可放弃的操作），
         * 弹窗里必须把「放弃这次…」那颗按钮藏掉 —— 给了就是必然失败的选项。
         */
        return {
          reason: 'midOp',
          verb: opVerb(op.kind),
          step: op.step,
          unresolved: op.unresolved,
          abortable: op.supports.abortOp,
        };
      } catch {
        return null;
      }
    }
    case 'NO_UPSTREAM':
      /*
       * `upstream` 为空是「从来没建立过」—— 那是首次使用，不是坏了，不该弹框吓人；
       * 配置还在、远端却没了，才是这里要处理的局面（下一步是重建或换分支）。
       *
       * **不带 `ahead`**：上游 `gone` 时 `%(upstream:track)` 一律是 `(0, 0)`，
       * 那个 0 是「查不到」不是「没有未推送的提交」。弹窗那一侧据此不报数字。
       * 只带名字：`upstream`（没了的那个）+ `branch`（要改关联的本地分支）。
       */
      return current?.upstream
        ? { reason: 'upstreamGone', upstream: current.upstream, branch: current.name }
        : null;
    default:
      return null;
  }
}

/**
 * `origin/master` → `origin`。
 *
 * remote 名自己可能带斜杠（`my/mirror`），所以按**已知 remote 列表**比最长前缀，
 * 拿不到列表时才退回按第一个斜杠切。与 `PullBlockedModal` 里那份同口径 ——
 * 两边判的是同一件事（「这条上游属于哪个 remote」），改一处要想着另一处。
 */
function remotePrefixOf(remotes: readonly string[], upstream: string): string {
  let best = '';
  for (const remote of remotes) {
    if (remote !== '' && upstream.startsWith(`${remote}/`) && remote.length > best.length) {
      best = remote;
    }
  }
  if (best !== '') {
    return best;
  }
  const slash = upstream.indexOf('/');
  return slash <= 0 ? '' : upstream.slice(0, slash);
}

/**
 * 上游失效之后**还能把本地分支挂过去的**远端分支（toast 副文案里那句「远端现有 origin/main」）。
 *
 * 三条过滤与决策框的候选完全一致，理由也一样：
 * 1. 只留**同一个 remote** 下的 —— 跨 remote 改关联基本不是用户想要的；
 * 2. 剔掉 `origin/HEAD` 这类符号引用；
 * 3. 剔掉那个**已经失效**的名字 —— 把它设回去必然失败。
 *
 * 这里只排序取前两条写进 toast，不承担「让用户选」的职责（那是决策框的事）。
 */
function upstreamCandidatesOf(
  remotes: readonly string[],
  remoteBranches: readonly Branch[],
  gone: string,
): string[] {
  const remote = remotePrefixOf(remotes, gone);
  return remoteBranches
    .map((branch) => branch.name)
    .filter(
      (name) =>
        name.includes('/') &&
        !name.endsWith('/HEAD') &&
        name !== gone &&
        (remote === '' || name.startsWith(`${remote}/`)),
    )
    .sort((left, right) => left.localeCompare(right));
}

/**
 * 「已顺带更新 N 个其他分支」那条 toast 的文案（主干更新之后顺带快进旁支用）。
 *
 * 抽成一处是因为现在有**两条路径**都要说同一件事：「获取更新」正常拉完当前分支之后
 * （`runBackgroundUpdateAll`），以及当前分支没有有效上游、只剩 fetch 可做时
 * （`runFetchOnlyUpdate`）。两处各写一遍，早晚会出现「已顺带更新」/「其他分支也更新了」
 * 这种同一个动作两种说法。副文案只列前两个分支名，多出来的折成「等」。
 */
function updatedOthersToast(report: UpdateAllReport): { title: string; sub: string } {
  const names = report.branches
    .filter((branch) => branch.kind === 'updated')
    .map((branch) => branch.name);
  return {
    title: `已顺带更新 ${report.updatedCount} 个其他分支`,
    sub: names.length > 2 ? `${names.slice(0, 2).join('、')} 等` : names.join('、'),
  };
}

/**
 * 「获取更新」只获取、没拉当前分支时那句 toast（级别 + title + sub）。
 *
 * 三件事必须同时说到，缺一条就是骗人：
 * 1. **这次做成了什么**（已获取远端最新）—— 用户点的是「获取更新」，不能让人读成整件事失败；
 * 2. **这次没做成什么**（没有拉取当前分支、本地提交没动）—— 尤其不能读成「分支更新好了」；
 * 3. **下一步在哪**（推送按钮）—— 上游失效 / 从没建立都得由用户自己决定怎么处理。
 *
 * 两档按 `gone` 区分，语气也不同：
 * - 上游**已失效**（配置还在、远端那条没了）→ `warn`：这是坏消息，要让人看见；
 * - **从来没建立**上游 → `info`：首次使用，不是坏了（与 `updateBranch` 那句
 *   「这个分支没有远程跟踪」同一档）。
 */
function fetchOnlyToast(
  gone: string | null,
  branchName: string,
  candidates: readonly string[],
): { kind: ToastKind; title: string; sub: string } {
  const notPulled = branchName === '' ? '没有拉取当前分支' : `没有拉取 ${branchName}`;
  if (gone !== null) {
    const owner = branchName === '' ? '当前分支' : `当前分支 ${branchName}`;
    const names = candidates.slice(0, 2).join('、');
    const hint = names === '' ? '' : `远端现有 ${names}，`;
    return {
      kind: 'warn',
      title: `${owner} 的上游 ${gone} 已失效，这次已获取远端最新`,
      sub: `${notPulled}、本地提交没动；${hint}恢复跟踪可点推送按钮`,
    };
  }
  const owner = branchName === '' ? '当前分支' : `当前分支 ${branchName}`;
  return {
    kind: 'info',
    title: `${owner} 还没有上游分支，这次已获取远端最新`,
    sub: `${notPulled}、本地提交没动；建立跟踪可点推送按钮`,
  };
}

/**
 * 两个 oid 是不是同一条提交。
 *
 * 形状不一样：`repo.headHash` 来自 `git rev-parse --short HEAD`，是 **7 位短 hash**；
 * `log[].hash` 来自 `git log --format=%H`，是**完整 40 位**（假后端同形：9 位 vs 7 位）。
 * 直接全等永远为假，所以按「短的当前缀」比 —— 短 hash 由 git 保证在当前仓库内唯一，
 * 这个前缀判定是精确的，不是「截前 7 位瞎比」（与 `isHeadCommit` 同一套理由）。
 */
function sameOid(a: string, b: string): boolean {
  if (a === '' || b === '') {
    return false;
  }
  const len = Math.min(a.length, b.length);
  return a.slice(0, len) === b.slice(0, len);
}

/**
 * HEAD 是不是**已经出现在当前历史列表里**。
 *
 * 这是「查询锚点要不要跟着 HEAD 挪」的唯一判据 —— `currentRev` / `applyRepo` /
 * `reloadLog` 的自愈 / `setView('history')` 的兜底 / full 刷新的补查，四处共用它。
 * 必须同一口径：任何一处漏判，列表都会在那条路径上悄悄缩回新 HEAD 的祖先链
 * （重置完切个页签、点一下刷新，条数又变短 —— 正是这次要修的症状）。
 *
 * **已知边界**：搜索态（`q` 非空）下 `log` 是**过滤后**的结果，新 HEAD 那条提交
 * 可能不含搜索词 → 这里判成「不在列表里」→ 锚点照旧对齐、列表缩回。
 * 这是有意的取舍：搜索时用户看的就是「命中的那几条」，不为此再引一套状态机。
 */
function headInLog(state: Pick<AppStore, 'repo' | 'log'>): boolean {
  const head = state.repo?.headHash ?? '';
  if (head === '' || state.log.length === 0) {
    return false;
  }
  return state.log.some((commit) => sameOid(commit.hash, head));
}

/**
 * 筛选器那个 ref **此刻**指向哪条提交（refs 里的活哈希），找不到返回 null。
 *
 * 为什么不能直接用 `filter.hash`：那是「用户点这一行的那一刻」的快照。分支是会
 * 移动的 —— 外部 `commit --amend` / rebase / `reset` / `fetch` 之后，旧哈希可能
 * 连对象都被 prune 掉了。拿它去 `git log` 会 128（bad object），而且这个锚点没有
 * 任何自愈路径：每一轮刷新都用同一个死哈希，每次失败都不更新 `log`，`headInLog`
 * 的判据也就永远停在同一侧 —— 用户看到的是「每刷一次就弹一次『部分数据刷新失败』」，
 * 关掉下次还来（真机抓到的现场：main 被改写过，锚点还指着 d2ee47d）。
 *
 * refs 里找不到同名 ref（分支被删 / 改名 / 标签被强推掉）同样返回 null，由调用方
 * 退回 HEAD —— 拿已消失的哈希硬查只会把那一次失败无限重复。
 */
function liveRefHash(
  state: Pick<AppStore, 'filter' | 'branches'>,
): string | null {
  const filter = state.filter;
  if (filter === null) {
    return null;
  }
  const list =
    filter.kind === 'tag'
      ? state.branches.tags
      : filter.kind === 'local'
        ? state.branches.local
        : state.branches.remote;
  const hit = list.find((ref) => ref.name === filter.name);
  return hit === undefined || hit.commitHash === '' ? null : hit.commitHash;
}

/**
 * 这一次 `get_log` 用哪个 rev —— 历史列表的**查询锚点**。
 *
 * 这把「列表从哪条提交往下查」（锚点）与「HEAD 在哪」（`repo.headHash`）拆开了，
 * 才有「重置回列表里的老提交 → 列表一条不少、只有『当前』标记往下挪」这个效果。
 * 原来的口径是 `short === 'current'` 时**实时取 `repo.headHash`**，`git log <新 HEAD>`
 * 只走祖先链，15 条会当场缩成 4 条，被丢弃的提交连看都看不到，用户失去空间感。
 *
 * 三条分支：
 * 1. HEAD **不在**当前列表里（提交 / amend / revert / 快进拉取 / 切分支 / 重置到列表外 /
 *    外部改动）→ 用实时 HEAD。新提交必须查得到，这是 v0.3.9 的回归红线；
 * 2. HEAD **已经**在列表里（重置 / 切回列表里的老提交）→ 用锚点 `filter.hash`，
 *    列表保持原样；锚点本身由 `applyRepo` / `reloadLog` 在「HEAD 跑出列表」时对齐；
 * 3. 按分支 / tag 筛：以 **refs 里的活哈希**为准（见 `liveRefHash`），不钉死旧快照。
 *    ref 已经不在 refs 里 → 退回 HEAD，绝不再拿一个可能已被 prune 的哈希去查。
 */
function currentRev(
  state: Pick<AppStore, 'filter' | 'repo' | 'log' | 'branches'>,
): string | null {
  const { filter } = state;
  if (filter === null) {
    return null;
  }
  if (filter.short !== 'current') {
    const live = liveRefHash(state);
    if (live !== null) {
      return live;
    }
    /*
     * refs 里已经没有这个 ref：
     * - tag 被强推掉 / 删掉：`filter.hash` 指的是**那个提交**，提交本身通常还在，
     *   保留它能继续看当时那段历史，语义也不突变；
     * - 分支被删 / 改名：旧 tip 很可能已被 prune（改写的分支就是这种情况），
     *   再用它查只会每次都 128 → 退回 HEAD，至少让列表能用。
     */
    if (filter.kind === 'tag' && filter.hash !== '') {
      return filter.hash;
    }
    const head = state.repo?.headHash ?? '';
    return head === '' ? null : head;
  }
  const head = state.repo?.headHash ?? '';
  // 空仓库 / HEAD 暂时读不到：锚点有就先用锚点，否则退回「所有分支」，别拿空串去查
  if (head === '') {
    return filter.hash === '' ? null : filter.hash;
  }
  // HEAD 已经退回列表里 → 钉住锚点（老数据没有锚点时才不得不退回 HEAD）
  if (headInLog(state)) {
    return filter.hash === '' ? head : filter.hash;
  }
  return head;
}

/**
 * 传给 `get_log` 的**分支名提示**（v0.9 T05a，架构 09 §3.2 L7④）。
 *
 * `rev` 传的是 commit hash，后端为了算「未推送」还得反查它属于哪个分支
 * （`rev-parse --verify` → `for-each-ref --points-at` → `symbolic-ref`，2~3 个进程）。
 * 而前端本来就知道：筛选器是本地分支时，名字就在手上。
 * 其余情况（全部分支 / 按 tag / 按 hash 筛）传 null，让后端自己查 —— 行为与以前一致。
 */
function currentBranchHint(state: Pick<AppStore, 'filter'>): string | null {
  return state.filter !== null && state.filter.kind === 'local' ? state.filter.name : null;
}

/**
 * 新标签 / 切换分支后的默认筛选：**当前分支**。
 *
 * - 空仓库（`headHash === ''`）、游离 HEAD、分支名为空 → `null`（退回「所有分支」）；
 * - `short: 'current'` 是展示语义：D 区选择器显示「当前分支」而不是分支名，
 *   同时侧栏不会给该行打 `is-filtered` 高亮（见 Sidebar 的 `isFiltered` 判断）。
 */
export function defaultFilterOf(
  snapshot: Pick<RepoSnapshot, 'currentBranch' | 'headHash' | 'detached'>,
): RefFilter | null {
  if (snapshot.detached || snapshot.headHash === '' || snapshot.currentBranch.trim() === '') {
    return null;
  }
  return { kind: 'local', name: snapshot.currentBranch, hash: snapshot.headHash, short: 'current' };
}

/** 把毫秒写成 `2.4s`（toast 里用，只保留一位小数）。 */
function fmtSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * 慢切换时给 toast 副标题补上耗时拆分，快的时候原样返回。
 *
 * 阈值 1.5s：正常本地切换 100~300ms，这点时间写进 toast 只是噪音。
 * 拆成「git switch / 读取」两段，是为了回答用户真正会问的那句「到底卡在哪」——
 * 大仓库上通常是 git switch 改写工作区占大头，而这段除了等没有别的办法；
 * 如果反过来是「读取」占大头，才说明前端还有优化空间。
 */
function slowSwitchSub(base: string, startedAt: number, switchedAt: number, renderedAt: number): string {
  const total = renderedAt - startedAt;
  if (total < 1500) {
    return base;
  }
  const switchMs = switchedAt - startedAt;
  const readMs = renderedAt - switchedAt;
  return `${base} · 用时 ${fmtSeconds(total)}（git switch ${fmtSeconds(switchMs)} / 读取 ${fmtSeconds(readMs)}）`;
}

/** 变更列表的**渲染顺序**（`Shift` 连选用；未暂存在前且冲突文件置顶）。 */
function visibleOrder(status: StatusSnapshot | null): string[] {
  const changes = status?.changes ?? [];
  const unstaged = changes
    .filter((change) => !change.staged)
    .sort((left, right) => (left.status === 'U' ? 0 : 1) - (right.status === 'U' ? 0 : 1));
  const staged = changes.filter((change) => change.staged);
  return [...unstaged, ...staged].map((change) => change.path);
}

/** 取文件扩展名（含前导 `.`；没有扩展名返回空串，与原型 `extOf` 一致）。 */
export function extOf(path: string): string {
  const index = path.lastIndexOf('.');
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index > slash ? path.slice(index).toLowerCase() : '';
}

/** 右键菜单里可选的扩展名（去重、最多 3 个、空扩展名不要）。 */
export function menuExts(files: readonly FileChange[]): string[] {
  const seen: string[] = [];
  for (const file of files) {
    const ext = extOf(file.path);
    if (ext !== '' && !seen.includes(ext)) {
      seen.push(ext);
    }
    if (seen.length >= 3) {
      break;
    }
  }
  return seen;
}

function initialPrefs(): UiPrefs {
  return typeof localStorage === 'undefined' ? cloneDefaults() : loadUiPrefs();
}

/**
 * 冷启动去重（v0.3.10）：**并发**的 `bootstrap` 只跑一次。
 *
 * 为什么必须有：React 在开发模式（StrictMode）下把 `useEffect` 跑两遍，两次
 * `bootstrap()` 是**并发**的 —— 都还没走到 `restoreSession` 的
 * `openTabs.length > 0` 判据，于是一次冷启动变成两次 `open_repo` + 两次 `addTab`。
 * 第二次 `addTab` 把第一次刚建好的数据片重置成空，`activate` 又让 `activeEpoch`
 * +1，第一次那批 `refreshTab('full')` 的结果被 `alive()` 全部丢弃（连 `finally`
 * 里的清 loading 也一起跳过）—— 真机表现就是「壳子出来了，历史 / 变更一直转圈，
 * 点一下刷新立刻就好」。生产包没有 StrictMode，所以只有 `tauri dev` 能复现。
 *
 * 存在的只是「在飞的那一次」：settle 之后清空，重新 bootstrap（重新挂载）照常可跑。
 */
let bootstrapInFlight: Promise<void> | null = null;

export const useAppStore = create<AppStore>()((set, get) => {
  /** 把当前激活标签的现场与数据片存进 `perRepo`（同步）。 */
  const saveCurrent = (): void => {
    const state = get();
    const current = state.activeTab;
    if (current === null) {
      return;
    }
    const meta: TabMeta = {
      name: state.repo?.name ?? current,
      dirty: (state.status?.changes.length ?? 0) > 0,
      changeCount: state.status?.changes.length ?? 0,
      loaded: true,
      loading: false,
      /*
       * `stale` **沿用现值**，不写死 false（v0.9 收尾修复）。
       *
       * 写死 false 会让 `markStale(当前标签)` 的信号当场丢失：用户刚在别处写完、
       * 这里切走存快照，本该「切回来时补一次 full」的标记就被这次保存抹掉了。
       * 「清 stale」全站只剩 `finishRefresh('full')` 一处（真正重读过元数据才清）。
       */
      stale: state.tabMeta[current]?.stale ?? false,
      // 别名 / 分组 / 固定只由用户主动操作改（T03 的动作函数），现场快照必须
      // **沿用已有值**：这里是从 `repo` 重建 meta，新字段若一律写 null，
      // 每次切标签就会把用户设的别名和固定标记擦掉。
      alias: state.tabMeta[current]?.alias ?? null,
      group: state.tabMeta[current]?.group ?? null,
      pin: state.tabMeta[current]?.pin ?? null,
    };
    const snapshot: TabSnapshot = {
      // 冲突视图是「仓库状态推出来的」，不是用户选的视图：快照里按「变更」存，
      // 切回来由 `refreshOpState` 重新判定。否则持久化里会留下一个关不掉的 view。
      ui: snapshotUi({ ...state, view: state.view === 'conflict' ? 'changes' : state.view }),
      meta,
      data: {
        repo: state.repo,
        branches: state.branches,
        log: state.log,
        hasMore: state.hasMore,
        status: state.status,
        stashList: state.stashList,
        remoteTags: state.remoteTags,
        // v0.9 L5：详情缓存跟着标签走（切回来直接用，不再「清空 → 重拉」）
        commitDetail: state.commitDetail,
        stashDetail: state.stashDetail,
        lastRefreshAt: state.lastRefreshAt,
        remoteTagsAt: state.remoteTagsAt,
      },
    };
    set({
      perRepo: { ...state.perRepo, [current]: snapshot },
      tabMeta: { ...state.tabMeta, [current]: meta },
    });
  };

  /**
   * 统一「写操作进行中就别开新动作」的守卫（P2）。
   *
   * 之前只有写操作自己查 `busy`，四个「非写操作」入口可以穿透：
   * `openRepo` / `initRepo` / `closeTab` / `discardFiles`。穿透的后果不是报错，
   * 而是**更糟的静默破坏**：`discardFiles` 会先把 `busy` 覆盖成 `restore`、
   * 结束时再清成 `null`，把正在跑的「拉取中」掐灭；而后端 `try_begin_write`
   * 又会返回 `BUSY`，用户看到一条莫名的失败。
   *
   * @returns true = 空闲可继续；false = 已 toast 并应立刻 return
   */
  const ensureIdle = (): boolean => {
    const state = get();
    if (state.busy === null && state.pendingStage === null) {
      return true;
    }
    // `discardFiles` 的语义是「再试」而不是「切换」，主文案统一用「再试」
    state.pushToast('warn', '正在执行写操作，等它结束再试', '完成后再试');
    return false;
  };

  /* -------------------- v0.9 刷新（probe / full，§3.3 唯一入口） -------------------- */

  /**
   * 刷新失败的统一出口（同一仓库 5s 内最多一条 toast）。
   *
   * 为什么限流：切标签是高频动作，仓库被删 / 权限没了时每次切都弹一条会刷屏。
   *
   * 副标题带上 git 的**第一行 stderr**：`GIT_FAILED` 的 message 恒为「git 命令执行失败」，
   * 光凭这一句既分不清是哪条命令、也看不出是不是「bad object」这种锚点问题
   * （真机排障时就是靠日志里的 `git log <幽灵哈希>` 才定位到）。`detail` 仍是多行原文，
   * toast 只有一行，所以只取首个非空行并截断。
   */
  const noteRefreshError = (key: string, title: string, error: unknown): void => {
    const now = Date.now();
    if (now - (lastRefreshErrorAt.get(key) ?? 0) < 5000) {
      return;
    }
    lastRefreshErrorAt.set(key, now);
    const appError = asAppError(error);
    const firstLine =
      errorDetail(appError)
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line !== '') ?? '';
    get().pushToast(
      'error',
      title,
      firstLine === ''
        ? errorText(appError)
        : `${errorText(appError)} · ${firstLine.slice(0, 120)}`,
    );
  };

  /**
   * 收敛收尾：**只有 full 才记「刚 full 过」**，清 `stale`、收掉加载态。
   *
   * ⚠️ `lastRefreshAt` 的语义是「上次 **full** 刷新完成」，**probe 绝不续期**。
   * 这一条踩过坑：probe 也写 `lastRefreshAt` 时，用户来回切标签的间隔只要 < 15s，
   * 15s TTL 就永远不到期 → `get_refs` / `get_log` / `get_stash_list` 从此不再刷新，
   * 远端 tag 的 5 分钟检查也失去触发点（"明明切了十次，分支列表还是刚启动时的样子"）。
   * probe 自己不需要时间戳：它每次切都会重新跑，没有「过期」的概念。
   */
  const finishRefresh = (key: string, level: 'probe' | 'full'): void => {
    const state = get();
    if (level === 'full') {
      const meta = state.tabMeta[key];
      // `stale` 是「在别的仓库里写过，元数据可能过期」—— 只有 full 真正重读过元数据
      // 才能清（probe 只覆盖 status 相关字段）。
      if (meta !== undefined && meta.stale === true) {
        set({ tabMeta: { ...state.tabMeta, [key]: { ...meta, stale: false } } });
      }
      set({ lastRefreshAt: Date.now() });
    }
    set({ statusLoading: false });
    /*
     * 打点：收敛完成（probe 的结论也已落到界面上）。
     * `probe=1` = 只跑了 1 个进程就收敛（常态），`probe=0` = 升级成了 full。
     * 起点用完清零，下一次切换重新打 —— 否则会后一次切换把上一次的时间算进去。
     */
    logger.debug(
      `switch:converged tab=${baseName(key)} probe=${level === 'probe' ? 1 : 0} ms=${elapsedSinceSwitch()}`,
    );
    switchStartedAt = 0;
  };

  /**
   * fast status 之后的后台「补行数」（L3）。
   *
   * 只在 `countsPending` 时跑，**只跑一次**，不 `await`、不影响收敛时间 ——
   * 行数是展示细节，补上了算赚到，补不上（切走了 / 失败）就维持 `+?`。
   */
  const topUpCounts = async (key: string, epoch: number): Promise<void> => {
    try {
      const full = await ipc.getStatus(key, null, false);
      // 已经切走：不写扁平切片（切回来会重新 probe）。宁可不写，也不要把 A 的数写到 B 上。
      if (get().activeEpoch !== epoch || !sameRepo(get().activeTab, key)) {
        return;
      }
      get().applyStatus(full);
    } catch {
      /* 行数补不上不影响任何判断：`+?` 是诚实显示 */
    }
  };

  /**
   * 把「当前分支」筛选器的锚点对齐到**刚落地那一页的 rev**。
   *
   * ## 为什么锚点必须等于「这一页的 rev」
   *
   * `filter.hash` 在同 `short === 'current'` 时的语义不是「用户点了哪一行」，而是
   * **「这张列表是按哪个 rev 查出来的」** —— `currentRev` 的三条分支全围绕这一点。
   * 两者一旦分叉，下一次 `reloadLog` 就会拿一个更旧的 rev 去查，列表当场缩回那条
   * 提交的祖先链：新提交（含「未推送」的那些）先出现、随即消失，再点刷新又回来。
   *
   * ## 「点刷新又回来」是谁的功劳（**不是** `applyRepo`）
   *
   * 缩回之后 HEAD 确实已经不在列表里，于是下一次刷新走 `currentRev` 的
   * 「HEAD 不在列表里 → 取 HEAD」那条分支，拿回来的这一页从 HEAD 起算，新提交
   * 自然回到列表顶部。
   *
   * 但 `applyRepo` **没有**参与这次恢复：它那条「HEAD 不在列表里才对齐锚点」的条件，
   * 在 `runRefresh` 里判的时候 `applyLog` 早已把 HEAD 起算的那一页落上屏了 ——
   * `headInLog` 为真，对齐那一刻恒不触发。修复前锚点只能靠 `reloadLog` 尾部那条
   * 同样判 `!headInLog` 的自愈收拾，而「full 路径先落地一页 HEAD 起算的结果、
   * 锚点留在旧提交」这个形态根本没有自愈入口 —— 这正是本函数存在的理由。
   *
   * ## 为什么不能只判 `!headInLog`
   *
   * `applyRepo` 与 `reloadLog` 原来的自愈条件都是「**HEAD 不在列表里**才对齐锚点」，
   * 那是为了保住「重置 / 切回列表里的老提交」那个特性（锚点故意落后于 HEAD）。
   * 但它把另一种情况一并挡掉了：HEAD 是往**前**走的，而列表已经先被 `rev = HEAD`
   * 那一页换掉了 —— 此刻 `headInLog` 同样为真，光看它分不开「故意落后」与
   * 「锚点没跟上」。
   *
   * 分开它们的判据正是**这一页用的 rev**：
   * - rev = 锚点（重置 / 切回老提交）→ 列表本就该以锚点为界，写入后等于没动；
   * - rev = HEAD（提交 / 外部提交 / 快进 / probe 探到 HEAD 前移）→ 列表是 HEAD 起算的，
   *   锚点必须跟上，否则下一次查询就倒退。
   *
   * 所以这里不做任何比较，直接写成「这次真正用的 rev」—— 两种情况各自自然收敛，
   * 重置特性一个字都没改（那条路径 rev 本来就等于锚点）。
   *
   * @param rev 本次 `get_log` 实际使用的 rev（`null` = 所有分支视图，不参与对齐）
   */
  const alignAnchorToRev = (rev: string | null): void => {
    if (rev === null || rev === '') {
      return;
    }
    const { filter } = get();
    if (filter === null || filter.short !== 'current' || filter.hash === rev) {
      return;
    }
    set({ filter: { ...filter, hash: rev } });
  };

  /**
   * `refreshTab` 的主体（去重逻辑在外面，这里只跑一次完整流程）。
   *
   * 两条路径的成本差一个数量级：`git status -uall` 实测是本机 `git log -n 2000` 的
   * 8~9 倍（760ms vs 84ms）。所以切标签只 probe（1 个进程），首次打开 / 手动刷新才 full。
   */
  const runRefresh = async (key: string, level: 'probe' | 'full'): Promise<void> => {
    const epoch = get().activeEpoch;
    const alive = (): boolean => get().activeEpoch === epoch && sameRepo(get().activeTab, key);

    /*
     * —— L1/L3：probe 只有 1 个进程（fast status 不跑 numstat / 未跟踪逐个 diff）。
     *
     * ⚠️ `level === 'full'` **不再先探一次**：full 分支自己就要跑 `get_status(false)`，
     * 先 probe 只是把最贵的命令白跑两遍（首次打开慢的根因之一）。
     * probe 分支的语义与改动前逐字一致 —— 只是把它整段收进 `level === 'probe'` 里。
     */
    if (level === 'probe') {
      /**
       * `undefined` 只会在**测试 / teardown 场景**出现（见下面那段判空）：
       * `ipc.getStatus` 的类型是 `Promise<StatusSnapshot>`，生产里失败是 **throw**
       * （由下面的 catch 接住并落两个 loading）。
       */
      let probe: StatusSnapshot | undefined;
      try {
        probe = await ipc.getStatus(key, null, true);
      } catch (e) {
        if (alive()) {
          noteRefreshError(key, '刷新工作区状态失败', e);
          // 两个 loading 都必须落下来：只清 `statusLoading` 会让历史列表的 spinner
          // 永久转圈（`HistoryList` 读的是 `logLoading`）。
          // `logLoading` 与 full 的 finally 同一口径：有更新的 log 查询在飞就交给它收尾，
          // 别把别人的转圈提前掐掉。
          set({
            statusLoading: false,
            ...(logInFlight === null ? { logLoading: false } : {}),
          });
        }
        return; // 保留缓存：不清屏、不清数据（PERF-03「不闪白」）
      }
      if (!alive()) {
        return;
      }

      /*
       * `probe` 判空 —— **测试 / teardown 场景的守卫**，不是掩盖真错误。
       *
       * 真因：`scheduleProbe` 的 150ms 定时器会活过用例本身。用例结束时
       * `restoreMocks` 已经把 `invoke` 还原成没有实现的 `vi.fn()`，那条还在飞的
       * `get_status` 于是兑现成 `undefined`；生产里 IPC 失败是 **throw**（走上面的
       * catch），所以真机永远走不到这里。
       *
       * 不判的后果不是「数据不对」，而是 `probe.branch` 在 promise 链里抛 TypeError ——
       * 那时用例早已结束，Vitest 只能报「Unhandled Rejection（caught after test
       * environment was torn down）」，整轮 CI 变成 exit code 1
       * （`Toolbar.pushContext*` 那几个文件偶发就是这个）。
       *
       * 收尾口径与上面 catch 里逐字一致：两个 loading 都要落下来，`logLoading` 若还有
       * 更新的 log 查询在飞就交给它。**必须早退** —— 再往下走会先算 `oid`/`needFull`
       * （读不到 HEAD 就当没动，然后可能因 TTL 白升一次 full），最后 `applyStatus`/
       * `patchRepoFromStatus` 还会拿到 `undefined`。
       */
      if (probe === undefined) {
        if (alive()) {
          set({
            statusLoading: false,
            ...(logInFlight === null ? { logLoading: false } : {}),
          });
        }
        return;
      }

      const state = get();
      const busyNow = state.busy !== null;
      const cachedHead = state.repo?.headHash ?? '';
      const oid = probe.branch?.oid ?? null;
      // HEAD 变了 → 历史 / 分支都过期了，必须 full。比较用短 hash 前缀（`repo.headHash` 是 7 位）
      const headMoved = cachedHead !== '' && oid !== null && !oid.startsWith(cachedHead);
      const needFull =
        !busyNow &&
        (headMoved ||
          state.tabMeta[key]?.stale === true ||
          state.repo === null ||
          Date.now() - state.lastRefreshAt > REFRESH_TTL_MS);

      // 行数沿用旧值（同路径 + 同状态字母）：否则文件行数会从「+3 −1」闪成「+?」（PERF-02）
      const merged = mergeCounts(state.status, probe);
      get().applyStatus(merged);
      // `repo` 快照的分支 / ahead / changeCount 由 status 回填（切标签路径不再跑完整 status）
      if (!busyNow && state.repo !== null) {
        set({ repo: patchRepoFromStatus(state.repo, probe.branch, merged.changes.length) });
      }

      if (!needFull) {
        if (probe.countsPending === true && !busyNow) {
          void topUpCounts(key, epoch);
        }
        finishRefresh(key, 'probe');
        return;
      }
    }

    /*
     * —— L2/L7：full 路径（首次打开 / 手动刷新 / probe 升级）。
     *
     * 与「一个 `Promise.all` 包五条请求」的三处不同：
     * 1. **历史先发、先落地**：`get_log` resolve 的那一刻就 `applyLog`，不等 status。
     *    串在一起时用户盯转圈的时间由最慢的那条决定（大仓库上 `git status` 是秒级）；
     * 2. 其余四条走 `Promise.allSettled`：**一失败不再全作废**，成功的照常落地
     *    （原来 status 超时会把已经拿到的 log 一起丢掉，历史就永远空着）；
     * 3. loading 在 `finally` 里兜底清掉：无论哪条失败、甚至中途抛错，都不留转圈。
     *
     * 代价（有意接受）：`level === 'full'` 不再被 `busy` 压成 probe —— 写操作进行中
     * 打开新仓库 / 手动刷新也会真跑全量，push 期间多一次重 status（只读）。
     * 换来的是「写操作中打开新仓库 → 历史永远空着」这个老问题被修掉。
     */
    const current = get();
    const rev = currentRev(current);
    const q = current.q.trim() === '' ? null : current.q.trim();
    const branchHint = currentBranchHint(current);
    /**
     * 这次 full 的 `rev` 是**刷新前**的快照。外部（终端 / 另一个窗口）刚提交时，
     * 它还是旧 HEAD —— `git log <旧 HEAD>` 只走祖先，新提交天然查不到。
     * 下面在 `applyRepo` 之后比对一次，真的前进了就补查一页（见那里的注释）。
     *
     * ⚠️ 已知边界：`level === 'probe'` 且探到 HEAD 前移时，上一段已经用
     * `patchRepoFromStatus` 把 `repo.headHash` 改成新值了，这里读到的就是**新**值 ——
     * 「动过没有」的比对因此恒为假、补查被跳过。这条路径下 `rev` 也是新 HEAD
     * （`currentRev` 见 HEAD 不在列表里就取 HEAD），拿回来的这一页本来就是 HEAD 起算的，
     * 不需要补查；锚点由 `alignAnchorToRev` 跟着这一页对齐。
     */
    const headBefore = current.repo?.headHash ?? '';
    const followsHead = current.filter?.short === 'current';

    // 只发一次 `get_log`：`.then` 让它独立于其余四条落地（不阻塞、也不被它们连坐）。
    // 落地条件里的 `logSeqMine === logSeq` = 「没有更晚发起的 log 查询超越我」——
    // 否则一条早发起、晚返回的全量结果会把用户刚改的搜索词结果盖掉（见 `logSeq`）。
    const logSeqMine = ++logSeq;
    const logTask = ipc.getLog(key, 0, LOG_PAGE_SIZE, rev, q, branchHint, current.fileScope).then((page) => {
      if (alive() && logSeqMine === logSeq) {
        get().applyLog(page, false);
        /*
         * 落地就把锚点对齐到这一页的 rev —— **顺序要紧**：必须在这里（`applyLog` 之后、
         * `applyRepo` 之前）做，因为 `applyRepo` 的对齐条件是「HEAD 不在列表里」，
         * 而此刻列表已经换成这一页了、HEAD 大概率在里面，它那条判定会静默放行。
         *
         * 漏了这一句就会留下「列表是 HEAD 起算的、锚点还停在旧提交」这个中间态：
         * 之后任何一次按锚点发起的 `get_log` 都会把新提交（含「未推送」那几条）
         * 从列表里抹掉，用户看到的就是「先出现、又消失、点刷新再回来」。
         * 详见 `alignAnchorToRev`。
         */
        alignAnchorToRev(rev);
      }
    });

    try {
      const [logR, repoR, statusR, refsR, stashR] = await Promise.allSettled([
        logTask,
        ipc.refreshRepo(key, false),
        ipc.getStatus(key, null, true),
        ipc.getRefs(key),
        ipc.getStashList(key),
      ] as const);
      if (!alive()) {
        return; // 切走了：结果丢弃（不写扁平切片；`markStale` 会在切走时兜住）
      }

      /** 已拿到的部分照常落地；失败的攒起来，最后报一次。 */
      const failures: unknown[] = [];
      if (repoR.status === 'fulfilled') {
        get().applyRepo(repoR.value);
        /*
         * 外部改 HEAD（终端 `git commit` / `git checkout` / 另一个窗口写完）时，
         * 上面的 `get_log(rev)` 用的是**刷新前**的 HEAD，这一页必然看不到新提交；
         * 而 `applyRepo` 刚把锚点对齐到新 HEAD，「切回历史」的兜底条件
         * 也就不再成立 —— 不补这一次，界面会一直停在旧列表，直到用户再切一次窗口。
         *
         * 只在「当前分支」筛选、HEAD 真的变了、且**新 HEAD 不在刚拿到的这份列表里**时补
         * （`!headInLog` 与 `currentRev` 同一口径）：HEAD 后退到列表内的提交时列表本来就对，
         * 锚点也没动，补这一次只会白发一个 `git log`。代价是 100ms，换来「第一次 focus / F5
         * 就能看到新提交」。
         */
        const headAfter = get().repo?.headHash ?? '';
        if (
          followsHead &&
          headBefore !== '' &&
          headAfter !== '' &&
          headAfter !== headBefore &&
          !headInLog(get())
        ) {
          void get().reloadLog();
        }
      } else {
        failures.push(repoR.reason);
      }
      if (statusR.status === 'fulfilled') {
        get().applyStatus(statusR.value);
        /*
         * full 路径也只用 **fast 快照**（1 个进程）上屏：完整 status 要额外跑两次
         * `git diff --numstat`，大仓库上它能到秒级，而换来的只是几行 `+N`。
         * `countsPending` 为真就后台补一次（`topUpCounts` 只跑一次、不 await、
         * 切走即放弃）；补不上就维持 `+?` —— 诚实显示优于让首屏等它。
         *
         * 例外是「点此显示」（`refreshStatus(true)` → `force_full`），那条必须完整。
         */
        if (statusR.value.countsPending === true) {
          void topUpCounts(key, epoch);
        }
      } else {
        failures.push(statusR.reason);
      }
      if (refsR.status === 'fulfilled') {
        get().applyRefs(refsR.value);
      } else {
        failures.push(refsR.reason);
      }
      if (stashR.status === 'fulfilled') {
        get().applyStashList(stashR.value);
      } else {
        failures.push(stashR.reason);
      }
      if (logR.status === 'rejected') {
        failures.push(logR.reason);
      }

      /*
       * 只有「四条元数据全部 fulfilled」才算这一轮 full 真的完成了：
       * `finishRefresh` 会续 `lastRefreshAt` 并清 `stale`，半成功时两件事都不能做
       * （否则 TTL 被重置成 now，「15s 后再试」变成「再等 15s」；清掉 stale 又会让
       * 「元数据可能过期」这条信息凭空消失，下次切回来只 probe）。
       *
       * ⚠️ **历史不在 `metadataOk` 里，是设计取舍而不是漏判**：`get_log` 失败只影响历史，
       * 元数据（repo / status / refs / stash）确实都刷成功了，所以这一轮仍然**续 TTL、
       * 清 stale**，只额外弹一次「部分数据刷新失败」。反过来把 log 算进 `metadataOk`
       * 会让「git log 偶发失败」把整个标签钉死在 stale 上、每次切回来都重跑一次重 status。
       * 历史的补刷入口是 `reloadLog`（切页签 / 换筛选器都会走），不需要靠 stale 兜。
       */
      const metadataOk =
        repoR.status === 'fulfilled' &&
        statusR.status === 'fulfilled' &&
        refsR.status === 'fulfilled' &&
        stashR.status === 'fulfilled';
      if (metadataOk) {
        finishRefresh(key, 'full');
        // 远端 tag：full 之后顺手按 TTL 补一次（不 await，只影响侧栏「本地」徽标）
        void get().refreshTagsIfStale();
      }
      if (failures.length > 0) {
        noteRefreshError(key, '部分数据刷新失败', failures[0]);
      }
    } catch (e) {
      // 兜底：单条请求的失败已由 `allSettled` 吸收，这里只接住 apply* 抛出的意外
      if (alive()) {
        noteRefreshError(key, '刷新仓库失败', e);
      }
    } finally {
      if (alive()) {
        /*
         * 无论成功失败，两个 loading 都必须落下来 —— 否则历史列表永远转圈。
         *
         * 但 `logLoading` 不能无条件清：full 还在飞的时候用户可能改了搜索词触发
         * `reloadLog`（它自己 `set({ logLoading: true })` 并发起一次新的 `get_log`），
         * 这里一清就把**新查询**的转圈提前掐掉 —— 列表先停在旧结果上、没有任何加载提示，
         * 等新结果回来再跳变。`logInFlight !== null` = 有更新的 log 查询在飞，
         * 由它自己的 finally 收尾。
         */
        set({
          statusLoading: false,
          ...(logInFlight === null ? { logLoading: false } : {}),
        });
      }
    }
  };

  /**
   * probe 的合并窗口：快速连点时只保留最后一次（L6③）。
   *
   * 200ms 内连点 5 张标签，5 个定时器互相 `clearTimeout`，实际最多 2 次 probe。
   */
  const scheduleProbe = (): void => {
    if (probeTimer !== null) {
      clearTimeout(probeTimer);
    }
    probeTimer = setTimeout(() => {
      probeTimer = null;
      const state = get();
      if (state.activeTab === null) {
        return;
      }
      void get().refreshTab(state.activeTab, 'probe');
    }, PROBE_DEBOUNCE_MS);
  };

  /**
   * 换现场（同步换值 → 后台刷新）。调用方负责先 `saveCurrent`。
   *
   * 返回的 Promise 在**首次刷新完成**后 resolve：`openRepo` / `cloneRepo` 会 await 它，
   * 这样「打开仓库」返回时数据片已经填好（调用方与测试都不必猜时序）。
   */
  const activate = async (next: string): Promise<void> => {
    const state = get();
    const snapshot = state.perRepo[next];
    if (snapshot === undefined) {
      return;
    }
    const file = snapshot.ui.file;
    set({
      ...snapshot.data,
      ...restorePatch(snapshot.ui, state.prefs.pushAfter),
      activeTab: next,
      sel: file === null ? [] : [file],
      anchor: null,
      // v0.9 L5：**不清空** commitDetail / stashDetail —— 它们随 `snapshot.data` 一起展开，
      // 缓存有就直接用（原来无条件置 null 会让详情面板闪白一帧，PERF-03）。
      // v0.9 L6：代数自增，让旧请求的回写能被 `alive()` 拦掉
      activeEpoch: state.activeEpoch + 1,
      // 加载态跟着「有没有缓存数据」走，不要一律置 false：
      // 新标签的切片是空的（`addTab` 里 `log: []`），一律置 false 会让列表先闪一下
      // 「这个仓库还没有提交」的空态，等下 `refreshActiveTab` 回来才变成真数据。
      logLoading: snapshot.data.log.length === 0,
      moreLoading: false,
      statusLoading: snapshot.data.status === null,
      detailLoading: false,
      repoError: null,
      lastPickPath: null,
      // v1.2.12：总提交数不随标签数据片走，先清空再让 `refreshCommitTotal` 按缓存 / IPC 回填
      // （不清会把上一个仓库的数字挂在新仓库上；
      // `refreshCommitTotal` 的缓存命中分支在第一个 await 之前就同步 set，不会闪 `—`）
      commitTotal: null,
      pendingStage: null,
      committing: false,
      // v0.3.1：换仓库 → 预览目标与目录折叠都不是这个仓库的了
      previewTarget: null,
      chgCollapsed: { unstaged: [], staged: [] },
    });
    /*
     * 打点：现场已经同步换完（首帧数据就位），此刻到点击之间就是 PERF-01 说的「首帧」。
     * 只写目录名（`logger` 的脱敏约定：不写绝对路径）。
     * 没有点击起点的场景（打开仓库 / 关标签落到邻居）由 `activate` 自己兜底打点。
     */
    if (switchStartedAt === 0) {
      switchStartedAt = nowMs();
    }
    logger.debug(
      `switch:first-frame tab=${baseName(next)} epoch=${get().activeEpoch} ms=${elapsedSinceSwitch()}`,
    );
    // 不再调 `applyPrefsToDom`：主题是**全局**的，切标签重放一次纯属白算，
    // 而它每次都要写一轮 DOM 属性（标签满 20 张时来回切是可感知的成本）。
    // 详情：缓存里有就直接用，只有 null 才去拉（`hydrateDetail` 里判）
    void get().hydrateDetail();
    /*
     * v0.3.18（QA 复审 A2）：**推送上下文在这里刷，不在各个入口各刷一遍。**
     *
     * 放在 `activate` 的理由是入口有五个：`switchTab`、`activateKey`（关标签 / 关其他 /
     * 关右侧 / 批量关之后的邻居）、`addTab`（打开仓库 / 懒加载 / 克隆）。逐个加必然漏 ——
     * 第一版就漏了 `activateKey`：关掉 B 落到 A 之后 `pushCtxPath` 还停在 B，
     * 一个 `needsLink` 的仓库又被写成「发布分支」（切标签那个 bug 的第二个入口）。
     *
     * `activeTab` 在上面那句 `set(...)` 里**同步**换掉了，所以这里读到的已经是新仓库；
     * `loadPushCtx` 内部是现取 `get().activeTab`，不受调用时机影响。
     */
    void get().loadPushCtx();
    /*
     * v1.2.12：总提交数（状态栏「共 M 个提交」）。放在这里与 `loadPushCtx` /
     * `refreshOpState` 同一理由 —— 「打开 / 切换仓库」的五个入口全部收敛到 `activate`。
     * 缓存命中时同步回填（切回来立即有值）；未命中才发 IPC，不阻塞首帧。
     * `activeTab` 与 `repo` 在上面那句 `set(...)` 里已同步换成新仓库，读到的就是新值。
     */
    void get().refreshCommitTotal(next);
    /*
     * 探一次中间态（**从 `applyRepo` 末尾挪过来的**）。
     *
     * 为什么必须在这一层：`activate` 用 `...snapshot.data` **同步**换掉了 `repo`，
     * 等 `refreshActiveTab` 走到 `applyRepo` 时 `prev.repo.path === snapshot.path` 早已成立
     * —— 「path 变了没有」这个判据在 `applyRepo` 里永远认不出「切了仓库」。
     * 而「打开 / 切换仓库」的入口有五个（`switchTab`、`activateKey` 关标签落到邻居、
     * `addTab`、克隆、会话恢复），全都收敛到这里 —— 与上面 `loadPushCtx` 同一条理由。
     *
     * 为什么不能继续让 `applyRepo` 无条件探：`get_op_state` 现在多跑一条只读的
     * `git ls-files -u`（`unmerged` 那一态的判据，实测空闲仓库 ~75ms/次），而
     * `applyRepo` 是全仓二十多处窄更新的落点（每次 refresh / 提交 / 暂存 / 贮藏）。
     * 那边现在只留「工作区不干净 / 已知停在中间态」才探（见 `applyRepo` 末尾），
     * 「换了仓库」这一类由这里负责。
     */
    void get().refreshOpState();
    // 这里**不发请求**：刷新由调用方按场景决定（`switchTab` → scheduleProbe，
    // `addTab` → full）。放在 activate 里会让「切标签」与「首次打开」共用一个
    // 无论哪种都偏重的刷新，正是 L0/L1 要拆开的东西。
  };

  /**
   * 清空「当前标签的数据片 + 界面现场」的补丁（`clearActiveSlice` 与 `enterEmptyState` 同源）。
   *
   * 抽出来是因为 §2.3 的空态迁移必须与「切到没数据的标签」**逐字段一致**：
   * 两处各写一份，迟早一边多清一个 `logLoading`、另一边少清一个 `commitDetail`，
   * 表现就是「空态页上还挂着上一个仓库的选中提交」。
   *
   * 刻意**不含** `repoLoading`：谁来清它是两种场景各自的事（切标签=立加载态，空态=必须 false）。
   */
  const clearSlicePatch = (): Pick<
    AppStore,
    | 'repo'
    | 'branches'
    | 'log'
    | 'status'
    | 'stashList'
    | 'hasMore'
    | 'commitDetail'
    | 'stashDetail'
    | 'commit'
    | 'commitSel'
    | 'commitAnchor'
    | 'stash'
    | 'filter'
    | 'q'
    | 'fileScope'
    | 'logLoading'
    | 'statusLoading'
    | 'detailLoading'
    | 'previewTarget'
    | 'commitTotal'
  > => ({
    repo: null,
    branches: EMPTY_BRANCHES,
    log: [],
    status: null,
    stashList: [],
    hasMore: false,
    commitTotal: null,
    commitDetail: null,
    stashDetail: null,
    commit: null,
    commitSel: [],
    commitAnchor: null,
    stash: null,
    filter: null,
    q: '',
    fileScope: null,
    logLoading: false,
    statusLoading: false,
    detailLoading: false,
    // 空态里没有任何文件可预览（预览目标属于「某个仓库的某个文件」）
    previewTarget: null,
  });

  /**
   * 把界面切到「还没有数据的标签」：清空当前数据片 + 立起 `repoLoading`。
   *
   * 用在两处：切到跨重启恢复的未加载标签、关掉当前标签后邻居也没加载。
   * 不这么做的话，`repo === null` 会被界面理解成「没有仓库」→ 闪一下起始页。
   */
  const clearActiveSlice = (nextActive: string): void => {
    set({ activeTab: nextActive, repoLoading: true, ...clearSlicePatch() });
  };

  /**
   * 把一个新快照变成标签并激活（`openRepo` / `cloneRepo` / 懒加载共用）。
   *
   * 后端 `open_repo` 返回的 `path` 是归一化后的（正斜杠 / 真实大小写），可能和
   * 已有标签的拼写不同。此时**必须沿用已存在标签的原样拼写**当键，否则
   * `openTabs` 里是旧拼写、`perRepo` / `activeTab` 是新拼写 →
   * `activeTab` 不在 `openTabs` 里，标签条会「没有一张是激活的」。
   *
   * 已有 20 张时**拒绝新建**（T-04 / F-6）：只 toast，不建标签、不改激活标签。
   * 不留半成品是这里的重点 —— 建了标签却没数据片，重启就会变成一张打不开的占位。
   *
   * `groupName`（v0.3.20）：新标签**这一次**落进哪个分组。克隆框选好分组后一路传到这里。
   * 不传 / 传 `null` = 不指定，沿用 `prev?.group`（懒加载、重开已有关闭过的仓库都是这条路）。
   * 分组名在这一刻才**登记**（`normalizeTabGroup` 会就地 push），所以克隆失败时
   * `groups` 一个空组都不会多 —— 用户不会在标签条上看到自己从没建成的东西。
   */
  const addTab = async (
    snapshot: RepoSnapshot,
    groupName?: string | null,
  ): Promise<void> => {
    const state = get();
    const prefs = state.prefs;
    const existing = state.openTabs.find((tab) => sameRepo(tab, snapshot.path));
    const key = existing ?? snapshot.path;
    /*
     * T-04 / F-6：座位判据统一在 `blockIfTabsFull` 里（入口先拦，这里是最后一道兜底）。
     * 只有「真的要新建一张」才会被判满；其余调用来自懒加载（标签已在 `openTabs` 里），
     * 满员时也必须放行，否则恢复会话后一张标签都打不开。
     */
    if (get().blockIfTabsFull(snapshot.path)) {
      return;
    }
    /*
     * 分组归属（v0.3.20）。
     *
     * 先在**副本**上算，`normalizeTabGroup` 命中已有分组时返回登记的拼写（忽略大小写），
     * 未登记且未满 24 时会把名字 push 进副本并返回它。`null` = 上限了 / 名字是空的。
     */
    const nextGroups = state.groups.slice();
    const wanted =
      groupName == null || groupName.trim() === ''
        ? null
        : normalizeTabGroup(groupName, nextGroups);
    // 跨重启恢复出来的标签：`tabMeta[key]` 是 `pendingTabMeta` 造的占位，
    // 里面已经带着会话里的别名 / 分组 / 固定。新 meta 必须继承它们，
    // 否则懒加载完成的那一刻就把用户的元数据擦掉了（D-3 / PIN-01）。
    const prev = state.tabMeta[key];
    const meta: TabMeta = {
      name: snapshot.name,
      dirty: snapshot.changeCount > 0,
      changeCount: snapshot.changeCount,
      loaded: true,
      loading: false,
      stale: false,
      alias: prev?.alias ?? null,
      // 这次点名了分组就用它；没点名（懒加载 / 重开）才沿用原归属
      group: wanted ?? prev?.group ?? null,
      pin: prev?.pin ?? null,
    };
    const tab: TabSnapshot = {
      ui: { ...defaultUi(prefs), filter: defaultFilterOf(snapshot) },
      meta,
      data: {
        repo: snapshot,
        branches: EMPTY_BRANCHES,
        log: [],
        hasMore: false,
        status: null,
        stashList: [],
        remoteTags: null,
        commitDetail: null,
        stashDetail: null,
        // 新标签没有缓存过 → 0 表示「下次一定 full」
        lastRefreshAt: 0,
        remoteTagsAt: 0,
      },
    };
    // 先把「上一个标签」的现场存起来 —— 必须在写 `perRepo[key]` **之前**：
    // 懒加载/重载时 `activeTab` 可能已经等于 `key`，此时 `saveCurrent()` 会把刚建好的
    // 空数据片覆盖成旧现场（会把新标签弄成 repo=null）。
    if (!sameRepo(state.activeTab, key)) {
      saveCurrent();
    }
    // 注意：`saveCurrent()` 刚写过 `perRepo`，这里必须用 `prev` 而不是函数开头抓的 `state`，
    // 否则会把上一步存好的「上一个标签」现场覆盖掉（表现为切回去时草稿/日志全空）。
    set((prev) => ({
      perRepo: { ...prev.perRepo, [key]: tab },
      tabMeta: { ...prev.tabMeta, [key]: meta },
      openTabs: existing === undefined ? [...prev.openTabs, key] : prev.openTabs,
      /*
       * 只在**登记了新分组**时换 `groups` 的数组身份：没登记就别动引用，
       * 否则每一次开标签都会让所有订阅 `groups` 的组件重渲染一遍（标签条 / 克隆框下拉）。
       * 数量变没变是这里唯一可靠的判据 —— 同名的组在 `normalizeTabGroup` 里已被复用。
       */
      groups: nextGroups.length === state.groups.length ? prev.groups : nextGroups,
    }));
    await activate(key);
    // 新标签没有缓存 → 直接 full（这是「首次打开」的代价，不在切标签的口径里）
    await get().refreshTab(key, 'full');
  };

  /**
   * 写操作完成时，用户可能已经切到别的仓库了：**结果不能丢**。
   *
   * - 给目标仓库打 `stale`（切回去时自动刷新）；
   * - 照常弹完成 toast，但标题后面缀上仓库名（「已推送 2 个提交 · 某工时平台项目」），
   *   否则用户不知道是哪个仓库完成了。
   */
  const finishAwayFrom = (target: string, kind: ToastKind, title: string, sub?: string): void => {
    const state = get();
    state.markStale(target);
    const name = state.tabMeta[target]?.name ?? '';
    state.pushToast(kind, name === '' ? title : `${title} · ${name}`, sub);
  };

  /** 历史右键 toast / 文案里的短 hash（7 位，与列表里显示的一致）。 */
  const shortHash = (hash: string): string => hash.slice(0, 7);

  /**
   * 「后台更新其他分支」的软互斥（v0.3.1）。
   *
   * `bgSync` 不进 `busy`（主干已经更新完，界面必须可用），但它确实在后台跑
   * `git fetch` + 逐分支快进 —— 同一仓库这时再来一个写操作，两边会抢 index/refs。
   * 所以对**同一仓库**的写操作先挡一下（几秒的事），并且只 toast 不弹窗。
   *
   * 覆盖面（v0.3.1 定稿）：**所有会动仓库的写操作**都接这道闸 —— 提交 / 暂存 /
   * 取消暂存 / 批量 / 放弃 / 忽略 / 推送 / 获取更新 / 检出（分支·标签·远程分支·提交）/
   * 历史动作（含重置、强制更新、撤销提交）/ 贮藏全系（新建·按路径·弹出·恢复·删除·
   * 清空·改名）/ 改提交信息 / 侧栏 ref 编辑（推送标签·删本地标签·删远端标签·
   * 重命名分支·删除分支·在提交上打标签）。
   *
   * **唯一不接的写操作是 `createPatchAt`**：`git format-patch` 只往磁盘写补丁文件，
   * 既不碰 index 也不碰 refs，与后台那个 `fetch`+快进不会互撞。
   * 规则统一成一句话才解释得清；否则用户会在某些按钮上看到「等它几秒」、在另一些上
   * 看到后端原样的 `BUSY` 英文，同一个状态两种说法。
   *
   * @returns true = 已 toast，调用方应立刻 return
   */
  const bgBlocked = (): boolean => {
    const { bgSync, activeTab, pushToast } = get();
    if (bgSync === null || activeTab === null || !sameRepo(bgSync.path, activeTab)) {
      return false;
    }
    pushToast('warn', '其他分支正在后台更新', '等它完成再试（通常几秒）');
    return true;
  };

  /**
   * 预览重取信号（v0.3.1）：文件内容 / 索引可能变了 → `previewRev + 1`。
   *
   * 调用点 = 「会改文件内容」的每一个动作（暂存 / 取消暂存 / 批量 / 放弃 / 忽略 /
   * 提交 / 切换分支 / 重置 / 强制更新 / 撤销提交）。这些路径都会连带刷新 status，
   * 但**不能**把 bump 塞进 `applyStatus`：probe 也走那条路，而 probe 时内容没变。
   */
  const bumpPreview = (): void => {
    set((prev) => ({ previewRev: prev.previewRev + 1 }));
  };

  /**
   * 「获取更新」的收尾：在**后台**顺带更新其他分支（v0.3.1）。
   *
   * 为什么放后台而不是 `syncPull` 里 `await`：主干的更新已经完成并 toast 过了，
   * 用户下一步就是点文件 / 做提交；再让界面转着圈等「旁支快进」是没道理的。
   * 这里**不写 `busy`**，只写 `bgSync`（状态栏小转圈 + 对同仓库写操作软互斥）。
   *
   * 三条出口：
   * - `updatedCount > 0` → toast「已顺带更新 N 个其他分支」（副文案列前两个分支名）；
   * - `updatedCount === 0` → **静默**（旁支本来就都是最新的，没什么可说）；
   * - 失败 → 一句 warn（主干已经好了，这里失败不该盖住那条成功消息）。
   *
   * 非当前仓库（用户已经切走了）：只 toast，**不写数据片**，并把这个仓库标 stale。
   */
  const runBackgroundUpdateAll = async (target: string): Promise<void> => {
    set({ bgSync: { kind: 'updateAll', path: target, startedAt: Date.now() } });
    try {
      const report = await ipc.updateAllBranches(target);
      if (report.updatedCount > 0) {
        const { title, sub } = updatedOthersToast(report);
        get().pushToast('ok', title, sub);
        if (sameRepo(get().activeTab, target)) {
          // 数据片只在「还是当前仓库」时才动；refs 变了 → log 的 unpushed 标记也要重算
          await Promise.all([get().reloadRefs(), get().reloadLog()]);
          void get().refreshRemoteTags();
        } else {
          get().markStale(target);
        }
      }
    } catch {
      get().pushToast('warn', '其他分支没能全部更新', '主干已经更新完成，旁支下次再试');
    } finally {
      // 只清自己那次（期间可能又开了另一次后台更新）
      if (sameRepo(get().bgSync?.path ?? null, target)) {
        set({ bgSync: null });
      }
    }
  };

  /**
   * 「获取更新」遇到 `NO_UPSTREAM` 时的**安全降级**：只获取，不拉当前分支（v1.2.11）。
   *
   * 用户点的是「获取更新」—— 在语义里那是**取回远端最新**，只读、不丢提交、不改写历史、
   * 不推远端。它不该被「当前分支没有有效上游」挡死：那个前提只属于**拉当前分支**这件事。
   * 原先把 `NO_UPSTREAM` 一律交给 `pullBlockedOf`，于是在这一步弹出一个要求用户做
   * 写操作决策的框，连 `fetch --all --prune` 和旁支快进都没跑 —— 用户原话是
   * 「理论上获取更新是安全的啊」。
   *
   * 所以这条路只做三件安全的事：`git fetch --all --prune`（= `update_all_branches` 的
   * 第一步）+ 快进落后于各自上游的其他分支 + 把刷新口径落全；**不碰当前分支、不建/改
   * 跟踪关系、不推送**，一个决策框都不弹。那三条出路（关联 / 重建 / 换分支）留给主按钮
   * 「拉取 / 合并更新 / 变基更新」——它们是**写**语义，该由用户自己选。
   *
   * 与 `runBackgroundUpdateAll` 有意不同的两处，都由「主干这次没跑成」决定：
   * 1. 这里 `await` 且**仍然占着 `busy`**。那条是主干成功之后的收尾（fire-and-forget、
   *    只写 `bgSync`）；这条的 `busy` 从头到尾没清过 —— 清早了按钮会在这几百毫秒里变回
   *    可点，连点两次就是两条并发 fetch；
   * 2. 刷新口径回到**全量**（`updatedCount === 0` 时也必须落 refs）。`runBackgroundUpdateAll`
   *    在不更新旁支时是静默的，但这里远端那条新分支（`origin/main`）正是靠这次 fetch
   *    才出现在界面上的 —— 不落就是「fetch 了但界面看不见」。
   *
   * 返回 `'skip'`：当前分支**没有**被拉取。`useAllStuff` 那套「一枚胶囊 = 一支被更新的
   * 分支」的动效若照常播，就是在谎报一次没发生的快进（收尾那句「已获取 N 个分支的更新」
   * 还会跟这里的 toast 打架）；`'fail'` 又会让按钮泛红，把一次成功的 fetch 说成失败。
   */
  const runFetchOnlyUpdate = async (target: string): Promise<PullOutcome> => {
    const current = get().branches.local.find((branch) => branch.isCurrent) ?? null;
    const gone = current?.upstream ?? null;
    const branchName = current?.name ?? '';
    // 上一轮的后端进度（可能已经 tick 到一半）先清掉，别留在降级路径的整段里
    get().setProgress(null);
    try {
      /*
       * `update_all_branches` 里的两步就是这里要的全部安全动作：`git fetch --all --prune`
       * + 把落后于各自上游的其他分支快进。它自己会跳过当前分支与没有上游的分支，
       * 所以「当前分支没有有效上游」这一态**不会**让它失败。
       */
      const report = await ipc.updateAllBranches(target);
      const snapshot = await ipc.refreshRepo(target);
      const here = sameRepo(get().activeTab, target);
      if (here) {
        get().applyRepo(snapshot);
        // 与「拉取成功」同一套刷新口径：refs（那条新出现的远端分支）→ log → status
        await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus()]);
      } else {
        get().markStale(target);
      }
      set({ busy: null });
      get().setProgress(null);
      /*
       * 候选远端分支只在「还是当前仓库」时取：用户已经切走的话 `branches` 是**别的**仓库的
       * 数据片，拿它写「远端现有 …」就是一句假话。
       */
      const candidates =
        here && gone !== null
          ? upstreamCandidatesOf(get().repo?.remotes ?? [], get().branches.remote, gone)
          : [];
      const message = fetchOnlyToast(gone, branchName, candidates);
      if (here) {
        get().pushToast(message.kind, message.title, message.sub);
      } else {
        finishAwayFrom(target, message.kind, message.title, message.sub);
      }
      // fetch 带回新 tag / 落后数变了 → 这两片照旧要重算（与成功路径同一口径）
      void get().refreshRemoteTags();
      void get().loadPushCtx();
      // 旁支真的被快进了才补第二条：一次动作两条消息里，第二条必须是「多做的事」
      if (report.updatedCount > 0) {
        const others = updatedOthersToast(report);
        get().pushToast('ok', others.title, others.sub);
      }
      return 'skip' as const;
    } catch (e) {
      set({ busy: null });
      get().setProgress(null);
      // fetch 自己失败（网络 / 认证 / 权限）是真失败：照既有错误路径说清楚，别吞掉
      failWith(asAppError(e), '更新失败');
      await get().refreshStatus();
      return 'fail' as const;
    }
  };

  /**
   * 历史列表右键里「会改工作区」的动作的统一流程。
   *
   * 为什么集中：这些动作只有「调哪条 IPC / 成功文案 / 要不要重拉概览」三处不同，
   * 而**脏工作区前置检查、写锁、冲突后把界面刷成真实状态**必须一字不差 —— 抄六遍迟早漏一处。
   *
   * 三条返回态（见 `HistoryOutcome`）：
   * - `dirty`：工作区有改动，直接拒绝，连请求都不发（后端还有 `git status` 一道）；
   * - `conflict`：后端不 abort，这里只刷新 refs / status / log，让界面如实反映半完成状态；
   * - `failed`：其它失败，原因已经由 `failWith` 说明。
   *
   * `allowDirty`（v0.3.1）：重置（`reset --mixed/--hard`）**不再**受工作区脏净限制，
   * 由弹窗里那句红字负责讲清后果 —— 但前端这道预检默认还在（别的动作依然需要它），
   * 所以用显式开关放行，而不是删掉预检。
   *
   * v0.1.0：`call` 泛化成 `Promise<T>`，并加了可选的 `success` —— 因为「合并分支」的
   * 三种成功结局（快进几条 / 生成了合并提交 / 本来就没有）必须给三句不同的话，
   * 而 `title` / `sub` 是**发起前**就定好的常量。不传 `success` 时行为与旧版完全一致
   * （6 个既有调用点的 `T` 自然是 `void`）。
   */
  const runHistoryOp = async <T>(options: {
    call: (target: string) => Promise<T>;
    busyLabel: string;
    /** 成功 toast 标题（用完整 hash 拼的文案由调用方给） */
    title: string;
    sub?: string;
    /**
     * 按**返回值**定制成功 toast（可选）。
     *
     * `tone` 只有 `ok` / `info` 两种：`warn` / `error` 留给失败路径，
     * 别用它给「什么都没发生」（如 `upToDate`）套一层警告色。
     */
    success?: (value: T) => { tone: 'ok' | 'info'; title: string; sub?: string };
    /** 失败时的上下文（`回滚 abc1234 失败`） */
    failContext: string;
    /** 会移动 HEAD 的动作（reset / checkout）成功后要重拉概览 */
    reloadRepo: boolean;
    /**
     * 成功之后要「落点」到的提交 hash（v0.3.17，计划第 20 条）。
     *
     * 只有**HEAD 会落到这个 hash 上**的动作才传（reset / checkout）——回滚 / 拣选
     * 生成的是新提交，传原始 hash 会把列表滚到一条不相干的旧行上。
     * 传了就会发一次性信号 `revealHash` + `revealAlign: 'auto'`：列表只在目标行
     * 不在视口时滚，并播一次落点动画。
     */
    reveal?: string;
    /** v0.3.1：允许在脏工作区上执行（只有 reset 用） */
    allowDirty?: boolean;
  }): Promise<HistoryOutcome> => {
    const { repo, busy } = get();
    if (repo === null || busy !== null) {
      return 'failed';
    }
    if (bgBlocked()) {
      return 'failed';
    }
    const target = repo.path;
    // 双保险的第一道：后端还会跑一次 `git status --porcelain`
    if (options.allowDirty !== true && (get().status?.changes.length ?? 0) > 0) {
      get().pushToast('warn', '先提交或贮藏这些改动再操作', '工作区有未提交的改动，这个动作会覆盖它们');
      return 'dirty';
    }

    set({ busy: { kind: 'historyOp', label: options.busyLabel, path: target } });
    try {
      const value = await options.call(target);
      // 成功文案只算一次：下面「离开当前标签」与「就在当前标签」两条路径都要用
      const toast = options.success?.(value) ?? { tone: 'ok' as const, title: options.title, sub: options.sub };
      const snapshot = options.reloadRepo ? await ipc.refreshRepo(target) : null;
      if (!sameRepo(get().activeTab, target)) {
        set({ busy: null });
        // 历史动作成功 → 目标仓库的详情缓存必然过期（`finishAwayFrom` 已经打 stale 了）
        get().invalidateDetails(target);
        finishAwayFrom(target, toast.tone, toast.title, toast.sub);
        return 'ok';
      }
      if (snapshot !== null) {
        get().applyRepo(snapshot);
      }
      await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus()]);
      /*
       * 落点信号（v0.3.17）：`reloadLog` 之后才发，列表此时已经有目标行；
       * `HistoryList` 收到后按 `revealAlign: 'auto'` 决定「已经在视口里就不动」。
       * 放在 `set({ busy: null })` 之前：一次 set 少一帧闪烁。
       */
      set({
        busy: null,
        ...(options.reveal === undefined
          ? {}
          : { revealHash: options.reveal, revealAlign: 'auto' as const }),
      });
      // 详情缓存里可能是「改写前」的提交（amend / rebase / reset 都会换 hash）
      get().invalidateDetails(target);
      get().pushToast(toast.tone, toast.title, toast.sub);
      return 'ok';
    } catch (e) {
      const err = asAppError(e);
      // 这两类要么根本不该发请求（脏工作区），要么已经把仓库留在半完成状态（冲突）：
      // 都要先把界面刷成真实的样子，再让调用方（弹窗）决定怎么讲给用户听
      if (err.code === 'WORKTREE_DIRTY' || err.code === 'OPERATION_CONFLICT') {
        if (sameRepo(get().activeTab, target)) {
          if (options.reloadRepo) {
            try {
              get().applyRepo(await ipc.refreshRepo(target));
            } catch {
              /* 概览刷新失败不该盖住「有冲突」这条更要紧的信息 */
            }
          }
          await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus()]);
        }
        set({ busy: null });
        if (err.code === 'WORKTREE_DIRTY') {
          get().pushToast('warn', '先提交或贮藏这些改动再操作', '工作区有未提交的改动');
          return 'dirty';
        }
        // 冲突：不自动 abort（现场是用户的）。探一次中间态 —— 命中就直接切进
        // 冲突视图，用户不用自己去「变更」里找那几个 U 文件。
        void get().refreshOpState();
        return 'conflict';
      }
      set({ busy: null });
      failWith(err, options.failContext);
      return 'failed';
    }
  };

  /**
   * 移除一个标签（不触发任何 IPC / 不切邻居）。
   *
   * 用在「懒加载失败」与「会话恢复失败」两条路径上：标签本来就没数据，
   * 删干净 `openTabs` / `tabMeta` / `perRepo` 即可。
   */
  const dropTab = (path: string): void => {
    const state = get();
    const openTabs = state.openTabs.filter((tab) => !sameRepo(tab, path));
    const perRepo = { ...state.perRepo };
    Object.keys(perRepo)
      .filter((key) => sameRepo(key, path))
      .forEach((key) => delete perRepo[key]);
    const tabMeta = { ...state.tabMeta };
    Object.keys(tabMeta)
      .filter((key) => sameRepo(key, path))
      .forEach((key) => delete tabMeta[key]);
    set({ openTabs, perRepo, tabMeta });
  };

  /** 把「用户传入的路径」解析成 `openTabs` 里的**原样拼写**（找不到返回 null）。 */
  const tabKeyOf = (path: string): string | null =>
    get().openTabs.find((tab) => sameRepo(tab, path)) ?? null;

  /**
   * CLS-05：该仓库正在写操作时，关闭类动作（关闭 / 关闭其他 / 关闭右侧 / 移除）禁用。
   *
   * 为什么关掉它不算「无害」：写操作完成时的回写与 toast 都按 `busy.path` 找标签，
   * 标签被关掉后那次操作的结果会落到一个不存在的目标上（`markStale` 空转、toast 没有仓库名）。
   * **切标签仍然允许**（既有不变量不变）；其它仓库完全不受影响。
   *
   * @returns true = 已 toast 并应立刻 return false
   */
  const closeBlockedByBusy = (key: string): boolean => {
    const { busy, tabMeta, pushToast } = get();
    if (busy === null || !sameRepo(busy.path, key)) {
      return false;
    }
    // 「拉取中」→「拉取」。**与右键菜单共用同一个纯函数**（`lib/tabs.ts::busyVerb`）：
    // 两处各拼一遍字符串，改文案时必然漏一边，用户就会看到「菜单说拉取、toast 说获取」。
    const doing = busyVerb(busy.label);
    const name = tabMeta[key]?.name ?? '';
    pushToast(
      'warn',
      `这个仓库正在${doing}，完成后再关闭`,
      name === '' ? undefined : `${name} · 写操作结束后这四项会自动恢复`,
    );
    return true;
  };

  /** 激活某个标签：已加载直接切，未加载先切空壳再懒加载（跨重启恢复的标签走这条）。 */
  const activateKey = (key: string): void => {
    if (get().perRepo[key] !== undefined) {
      void activate(key);
      // 关标签后落到邻居上也相当于「切了一次标签」→ 同样走 probe 收敛
      // （`activate` 本身不发请求，不在这里补的话邻居的数据会一直停在旧值）
      scheduleProbe();
      return;
    }
    // 未加载：立刻切空壳再懒加载，避免继续展示上一个仓库的数据
    clearActiveSlice(key);
    void loadLazyTab(key);
  };

  /**
   * 批量关闭之后的激活收敛（CLS-04）：当前标签还在就不动；被关掉了就按**视觉顺序**
   * 取右邻居，没有右邻居取左邻居；一个都不剩 → 空态。
   *
   * @param visual 关闭**之前**算好的视觉顺序（关完再算就找不到「原来右边是谁」）
   */
  const settleActive = (visual: readonly string[]): void => {
    const state = get();
    if (state.openTabs.length === 0) {
      state.enterEmptyState();
      return;
    }
    const active = state.activeTab;
    if (active !== null && state.openTabs.some((tab) => sameRepo(tab, active))) {
      return;
    }
    const index = active === null ? -1 : visual.findIndex((tab) => sameRepo(tab, active));
    const after = index < 0 ? visual : visual.slice(index + 1);
    const before = index < 0 ? [] : visual.slice(0, index).reverse();
    const next = [...after, ...before].find((tab) => state.openTabs.some((item) => sameRepo(item, tab)));
    if (next !== undefined) {
      const nextKey = state.openTabs.find((tab) => sameRepo(tab, next));
      if (nextKey !== undefined) {
        activateKey(nextKey);
      }
    }
  };

  /**
   * 懒加载：`openTabs` 里已有元信息、但 `perRepo` 里没有数据片的标签。
   *
   * 失败处理（架构决策：会话里的仓库可能已被删除 / 移动）：
   * 1. 移除该标签（不留一个永远打不开的占位）；
   * 2. toast `打不开 <name>：<原因>`；
   * 3. 返回错误交给调用方决定「要不要试下一个」。
   */
  const loadLazyTab = async (path: string): Promise<AppError | null> => {
    // 打开仓库不是写操作（后端 `open_repo` 不拿写锁）→ 不拦
    const state = get();
    const key = state.openTabs.find((tab) => sameRepo(tab, path));
    if (key === undefined) {
      return null;
    }
    // 已经加载过 → 直接切（幂等）
    if (state.perRepo[key] !== undefined) {
      get().switchTab(key);
      return null;
    }

    const name = state.tabMeta[key]?.name ?? key;
    // 只把这个标签标成 loading，不要整屏 loading（其它标签仍可操作）
    set({
      // `repoLoading` 与标签上的小转圈是两件事：前者决定**整页**显示加载动画
      // （用于 activeTab 还没数据的场景），后者只影响标签条那一个小点。
      repoLoading: true,
      tabMeta: {
        ...state.tabMeta,
        [key]: { ...(state.tabMeta[key] ?? pendingTabMeta(name)), loading: true },
      },
    });
    try {
      const snapshot = await ipc.openRepo(key);
      set({ repoError: null, lastPickPath: null });
      await addTab(snapshot);
      set({ repoLoading: false });
      try {
        const recent = await ipc.listRecentRepos();
        set({ recentRepos: recent });
      } catch {
        /* 最近列表失败不影响主流程 */
      }
      return null;
    } catch (e) {
      const error = asAppError(e);
      // 失败：清 loading 标记后移除标签（`dropTab` 会连 meta 一起删）
      set({
        tabMeta: {
          ...get().tabMeta,
          [key]: { ...(get().tabMeta[key] ?? pendingTabMeta(name)), loading: false },
        },
      });
      dropTab(key);
      // 全部标签都失败时，守卫页要能说明原因（只在 `repo === null` 时渲染）
      set({ repoError: error, repoLoading: false });
      get().pushToast('error', `打不开 ${name}`, [errorText(error), errorDetail(error)].filter(Boolean).join(' · '));
      return error;
    }
  };

  /**
   * 恢复上次的标签组（v0.5）：**先把标签条画出来，只加载一个**。
   *
   * - 全部标签先以「未加载」占位（`tabMeta.loaded = false`），标签条立刻可见；
   * - 只对「激活标签」跑一次 `ipc.open_repo` —— 启动开销与标签数量无关，这是
   *   「标签多也不卡死」的核心；
   * - `active` 打不开 → 按 `tabs` 顺序逐个试，第一个成功的就是激活标签；
   * - **全部打不开** → 停在「没有仓库」页，但**保留**其余未加载标签（用户可以点开重试）；
   *   理由：这些路径可能只是暂时不可用（U 盘没插、网络盘断线），清空等于替用户删数据。
   */
  const restoreSession = async (session: TabsSession): Promise<void> => {
    // StrictMode 下 `bootstrap` 会跑两遍：已经恢复过就不再重放（否则会清掉已加载的现场）
    if (get().openTabs.length > 0) {
      return;
    }
    const tabMeta: Record<string, TabMeta> = {};
    for (const tab of session.tabs) {
      // 占位 meta 必须带上会话里的别名 / 分组 / 固定：`pendingTabMeta` 只收 name，
      // 不传元数据就等于「重启后别名、分组、固定全部消失」（D-3 / PIN-01 的验收点）。
      tabMeta[tab.path] = pendingTabMeta(tab.name, tab);
    }
    set({
      openTabs: session.tabs.map((tab) => tab.path),
      tabMeta,
      activeTab: null,
      perRepo: {},
      // 分组顺序 = 创建顺序，必须原样恢复（PRD 4.3：分组之间按创建先后排）
      groups: session.groups ?? [],
    });

    const order =
      session.active === null
        ? session.tabs.map((tab) => tab.path)
        : [
            session.active,
            ...session.tabs.map((tab) => tab.path).filter((path) => !sameRepo(path, session.active)),
          ];

    for (const path of order) {
      const error = await loadLazyTab(path);
      if (error === null) {
        return;
      }
      // 失败：`openLazyTab` 已经移除该标签并 toast，这里继续试下一个
    }
  };

  /**
   * `bootstrap` 的本体（去重在对外那个成员里，见 `bootstrapInFlight`）。
   *
   * 拆成独立函数只是为了让「并发的第二次不重复跑」这件事有地方可写：
   * 启动步骤本身仍然是一条直线，不做任何原子性假设。
   */
  const runBootstrap = async (): Promise<void> => {
    // 1) 偏好来自 localStorage（唯一权威），并在首帧后校正一次 DOM
    const current = get().prefs;
    set({
      prefs: current,
      // 冷启动 / 重新 bootstrap 时，开关镜像必须跟着偏好走（偏好唯一真相）
      pushAfter: current.pushAfter,
      resolvedTheme: resolveTheme(current.theme, get().systemDark),
      theme: resolveTheme(current.theme, get().systemDark),
    });
    applyPrefsToDom(current, get().resolvedTheme);

    // 1.5) SSH 私钥：界面权威是 localStorage，但 Rust 的 prefs.json 才是「生效值」。
    // 两边不一致时以「有值的一方」为准：
    // - localStorage 有值 → 推给后端（用户刚在设置里选过）；
    // - 只有 prefs.json 有值 → 采用它（手工改过 / 换了浏览器 profile / 新机器拷来的数据目录）。
    // 失败不拦启动：私钥坏了只该让推送失败，不该让整个应用起不来。
    if (isMainWindow()) {
      try {
        const backend = await ipc.getPrefs();
        const backendKey = backend.sshKey ?? '';
        if (current.sshKey !== backendKey) {
          if (current.sshKey !== '') {
            await ipc.setSshKey(current.sshKey);
          } else {
            get().setPref('sshKey', backendKey);
          }
        }
      } catch {
        /* 老后端没有 sshKey / 私钥路径失效：等推送时再由后端给出具体错误 */
      }

      // 1.6) Git 可执行文件路径（v0.3.9）：同款「以有值的一方为准」。
      // 必须排在下面的 `probe_git` **之前** —— 探测用的是进程里的全局路径，
      // 顺序反了的话，第一次启动仍会按 PATH 探测出「未找到 Git」。
      try {
        const backend = await ipc.getPrefs();
        const backendPath = backend.gitPath ?? '';
        if (current.gitPath !== backendPath) {
          if (current.gitPath !== '') {
            await ipc.setGitPath(current.gitPath);
          } else {
            get().setPref('gitPath', backendPath);
          }
        }
      } catch {
        /* 老后端没有 gitPath / 路径已失效：探测会退回 PATH，用户仍可在设置里重指 */
      }
    }

    set({ env: 'probing' });

    // 2) R-1 探测 git
    let probe: GitProbe | null = null;
    try {
      probe = await ipc.probeGit();
    } catch {
      probe = null;
    }
    if (probe === null || !probe.found) {
      set({ env: 'gitMissing', git: probe, sessionRestored: true, repoLoading: false });
      return;
    }
    // 从这一帧起界面已经有「外壳」，但仓库还没读出来 —— 先立起加载态，
    // 否则会闪一下「还没有打开仓库」的起始页（见 `repoLoading` 的注释）
    set({ env: 'ready', git: probe, repoLoading: true });

    // 3) 数据目录（便携模式自检；失败不影响启动，设置里显示「读取中」）
    try {
      const info = await ipc.getDataDir();
      set({ dataDir: info });
    } catch {
      /* 老后端没有这条命令时静默跳过 */
    }

    // 4) 最近仓库（Rust `Prefs` 只取这一个字段）
    let recent: RecentRepo[] = [];
    try {
      recent = await ipc.listRecentRepos();
      set({ recentRepos: recent });
    } catch {
      recent = [];
    }

    // 5) 恢复上次的标签组（v0.7）：**先把标签条画出来，只加载激活的那个**
    //    会话存在 `prefs.json` 里（异步 IPC）；旧版本留在 localStorage 的会在
    //    `loadSession` 内部完成一次性迁移，这里不用分支处理。
    const session = isMainWindow() ? await loadSession() : null;
    if (session !== null && session.tabs.length > 0) {
      await restoreSession(session);
      set({ sessionRestored: true, repoLoading: false });
      return;
    }

    // 6) 没有会话 → 保持旧行为：打开最近一个仍存在的仓库（没有则停在「没有仓库」页）
    //
    // 守卫：**已经有标签时绝不再走兜底**。`bootstrap` 不是原子的（每一步都在 await IPC），
    // StrictMode / 二次调用可能让某一次走到这里；此时若照旧 `openRepo(recentRepos[0])`，
    // 它只会走成 `switchTab`，把用户当前标签**悄悄切走**，并把这个错误的 active 写回
    // `prefs.json`（真机抽查时抓到过：重启后 active 从 demo-alpha 漂到 demo-beta / zgit）。
    //
    // v0.3.10：并发的那两次已经在 `bootstrap` 入口合并，这条守卫只防「重新 bootstrap」。
    const first = get().openTabs.length === 0 ? recent.find((item) => item.exists) : undefined;
    if (first !== undefined) {
      await get().openRepo(first.path);
    }
    // 该恢复的恢复完、该兜底的兜底完，之后的变化才允许写盘
    set({ sessionRestored: true, repoLoading: false });
  };

  const prefs = initialPrefs();
  const resolved = resolveTheme(prefs.theme, 
    typeof window === 'undefined' ? true : systemPrefersDark());

  return {
    /* ------------------------------ 初始值 ------------------------------ */
    env: 'probing',
    git: null,
    prefs,
    systemDark: typeof window === 'undefined' ? true : systemPrefersDark(),
    resolvedTheme: resolved,
    recentRepos: [],
    sessionRestored: false,
    dataDir: null,
    updateProgress: null,
    updateInfo: null,
    repoLoading: false,
    onboard: null,

    openTabs: [],
    activeTab: null,
    activeEpoch: 0,
    perRepo: {},
    tabMeta: {},
    groups: [],

    repo: null,
    branches: EMPTY_BRANCHES,
    log: [],
    status: null,
    stashList: [],
    remoteTags: null,
    remoteTagsAt: 0,
    hasMore: false,
    commitTotal: null,
    commitDetail: null,
    stashDetail: null,
    lastRefreshAt: 0,

    view: 'history',
    revealHash: null,
    revealAlign: 'center',
    fileScope: null,
    opState: null,
    commit: null,
    commitSel: [],
    commitAnchor: null,
    stash: null,
    filter: null,
    q: '',
    msg: '',
    pushAfter: prefs.pushAfter,
    theme: resolved,
    overlay: null,
    authRetry: null,
    menu: null,
    busy: null,
    progress: null,
    bgSync: null,
    remoteRewrite: null,
    // v0.3.18：推送上下文（打开仓库后由 `loadPushCtx()` 拉，首帧是 null → 走旧文案）
    pushCtx: null,
    pushCtxPath: '',
    switching: false,
    switchTarget: null,
    switchEpoch: 0,
    switchSeen: 0,

    sideQ: '',
    fold: {},
    sel: [],
    anchor: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    cols: { ...prefs.cols },

    logLoading: false,
    moreLoading: false,
    statusLoading: false,
    detailLoading: false,
    repoError: null,
    lastPickPath: null,
    activeFile: null,
    diffFloat: null,

    pendingStage: null,
    committing: false,

    toasts: [],

    /* ============================== 启动 ============================== */

    bootstrap: () => {
      /*
       * 并发调用只跑一次（v0.3.10）：React 开发模式会把 effect 跑两遍，
       * 两次 `bootstrap()` 是同时发出的。第二次不重跑，直接等第一次 ——
       * 否则一次冷启动会做两遍 `open_repo` + 两遍 `addTab`，第二遍把第一遍的
       * 数据片重置成空并让 `activeEpoch` +1，第一遍的刷新结果被 `alive()` 丢掉，
       * 界面就停在「一直转圈，点刷新才好」。
       */
      if (bootstrapInFlight !== null) {
        return bootstrapInFlight;
      }
      bootstrapInFlight = runBootstrap().finally(() => {
        bootstrapInFlight = null;
      });
      return bootstrapInFlight;
    },

    refreshGitProbe: async () => {
      set({ env: 'probing' });
      let probe: GitProbe | null = null;
      try {
        probe = await ipc.probeGit();
      } catch {
        probe = null;
      }
      /*
       * 两档落点与 bootstrap 第 2 步完全一致：
       * - 探不到 → `gitMissing`（界面切到「未找到 Git」页，用户可以再指一次路径）；
       * - 探到 → `ready`。
       *
       * `sessionRestored` 一并置真：它表示「启动流程已经走到可交互状态」，
       * 从 R-1 页恢复过来时如果不置，启动层会一直盖着不淡出。
       * 这里**不动** `repoLoading` / 标签 / 最近仓库 —— 没有仓库加载发生。
       */
      if (probe === null || !probe.found) {
        set({ env: 'gitMissing', git: probe, sessionRestored: true });
        return;
      }
      set({ env: 'ready', git: probe, sessionRestored: true });
    },

    /* ============================== 打开仓库 ============================== */

    /**
     * 标签容量前置守卫（T-04 / F-6）。返回 `true` = 已满且已 toast，调用方立刻停手。
     *
     * 判据只有两条，但必须一起看：
     * - **满了吗**：`openTabs.length >= MAX_SESSION_TABS`；
     * - **这次算新增吗**：`path` 已在标签里就不算（`openRepo` 会切过去；懒加载也必须放行）。
     *
     * 为什么放在动作入口而不是 `addTab`：`addTab` 是链路末端，等它拦的时候目录已经选完、
     * 克隆已经跑完 —— 用户白操作一场。所以 `openRepo` / `initRepo` / `cloneRepo`
     * 以及「弹选择器 / 克隆框之前」都先问这里一次，`addTab` 只留作竞态的兜底。
     */
    blockIfTabsFull: (path) => {
      const state = get();
      if (state.openTabs.length < MAX_SESSION_TABS) {
        return false;
      }
      if (path != null && state.openTabs.some((tab) => sameRepo(tab, path))) {
        return false;
      }
      state.pushToast(
        'warn',
        `最多同时打开 ${MAX_SESSION_TABS} 个仓库`,
        '先关掉一个标签再打开新的；要切到已经打开的仓库，直接点标签条',
      );
      return true;
    },

    openRepo: async (path: string) => {
      /*
       * 前置守卫：满员时**在 `ipc.openRepo` 之前**就拒绝。
       * 放在最前面而不是 `addTab` 里：`open_repo` 要读 refs / log / status 全量，
       * 跑完再被丢掉等于白等一遍；用户也少选一次目录（`pickAndOpenRepo` 另有弹框前的同一条守卫）。
       */
      if (get().blockIfTabsFull(path)) {
        return null;
      }
      // 允许在写操作进行中打开/切换仓库：后端 `open_repo` 不拿写锁，跨仓库串味由每个
      // await 之后的 `sameRepo(activeTab, target)` 守卫兜住；忙碌指示按 `busy.path` 隔离。
      const state = get();
      // 已经开着 → 直接切过去（不重复 open_repo）
      const existing = state.openTabs.find((tab) => sameRepo(tab, path));
      if (existing !== undefined) {
        get().switchTab(existing);
        return null;
      }

      // 起始页里点「打开」时 `repo` 还是 null：先立加载态，别让起始页在那儿杵着
      /*
       * `onboard` 是等待层（B 方案全屏仪式）的数据。两个入口的负责人不同：
       * - **欢迎页**（此刻 `repo === null`）：`booting` 那层已经盖着了，整段等待都交给它 ——
       *   打上 `viaBoot` 让 `App` 别再开一层（否则 `addTab` 一写 `repo` 就会在 boot 淡出的
       *   同一帧重播一遍字形）。
       * - **已有仓库时从 `+` 菜单再开一个**：`booting` 永远是 false，只走 `.onboard-layer`。
       *   这条路径此前没有任何等待反馈，正是本次要补的场景。
       */
      const viaBoot = get().repo === null;
      set({
        logLoading: true,
        statusLoading: true,
        repoLoading: true,
        onboard: { kind: 'open', label: baseName(path), ...(viaBoot ? { viaBoot: true as const } : {}) },
      });
      try {
        let snapshot: RepoSnapshot;
        try {
          snapshot = await ipc.openRepo(path);
        } catch (e) {
          const error = asAppError(e);
          set({
            logLoading: false,
            statusLoading: false,
            repoLoading: false,
            // Q-10：失败**不清空当前界面**、不建标签；守卫页只在 `repo === null` 时读这两个字段
            repoError: error,
            lastPickPath: error.code === 'NOT_A_REPO' ? path : null,
          });
          return error;
        }

        set({ repoError: null, lastPickPath: null, logLoading: false, statusLoading: false, repoLoading: false });
        await addTab(snapshot);

        // 最近仓库由后端 `remember()` 写过，这里刷新一下内存列表
        try {
          const recent = await ipc.listRecentRepos();
          set({ recentRepos: recent });
        } catch {
          /* 最近列表失败不影响主流程 */
        }
        // 推送上下文由 `addTab → activate` 统一刷新，这里不用再补一次
        return null;
      } finally {
        // 成功 / 失败 / 抛错都要收掉等待层：漏一条就是一层永远盖住界面的遮罩
        set({ onboard: null });
      }
    },

    /* ======================= R-2：在此处初始化仓库 ======================= */

    initRepo: async (path: string) => {
      // P2：同上，`git init` 是写操作，忙时必须挡住
      if (!ensureIdle()) {
        return new AppError('BUSY', '另一个操作正在进行中，请等它完成后再试');
      }
      /*
       * 前置守卫：满员就不 `git init`。
       *
       * `git init` 是**落盘写操作**：先跑完再被 `addTab` 拦，目录已经变成 Git 仓库，
       * 却没有标签装它 —— 用户得到的是「操作做了一半」而不是「开不了新标签」。
       */
      if (get().blockIfTabsFull(path)) {
        return null;
      }
      /*
       * 等待层：`git init` 通常几百毫秒，但这一下此前**完全没有反馈** ——
       * 从欢迎页点「新建仓库」后，界面停在原地等 `addTab` 才会变，看着像没点中。
       * 卡片路径的 label 用文件夹名（`baseName`），比整条绝对路径好读。
       */
      set({ onboard: { kind: 'init', label: baseName(path) } });
      try {
        let snapshot: RepoSnapshot;
        try {
          snapshot = await ipc.initRepo(path);
        } catch (e) {
          const error = asAppError(e);
          /*
           * `ALREADY_REPO` 交给调用方提示：它需要的是一句「去用『打开仓库文件夹』」，
           * 而 `failWith` 会统一说成「初始化 Git 仓库失败」—— 那是在描述一个
           * 其实没失败（git init 在已有仓库上是幂等的）的操作。
           */
          if (error.code === 'ALREADY_REPO') {
            return error;
          }
          failWith(error, '初始化 Git 仓库失败');
          return error;
        }

        await addTab(snapshot);
        get().pushToast(
          'ok',
          `已在此处创建 Git 仓库：${snapshot.name}`,
          `分支 ${snapshot.currentBranch} · 还没有任何提交，暂存文件后就可以做第一次提交`,
        );
        return null;
      } finally {
        // 与 `openRepo` 同一条规矩：任何出口都要把等待层收掉
        set({ onboard: null });
      }
    },

    /* ============================ 标签切换 ============================ */

    openLazyTab: async (path) => loadLazyTab(path),

    switchTab: (path) => {
      // 写操作期间也允许切标签（见 `BusyState.path` 的注释）：切到别的仓库后
      // 忙碌指示自动隐藏，切回来时若标了 `stale` 会立刻收敛一次。
      const state = get();
      const key = state.openTabs.find((tab) => sameRepo(tab, path));
      if (key === undefined || sameRepo(key, state.activeTab)) {
        return;
      }
      // 跨重启恢复出来的标签还没有数据片 → **立刻**切过去并显示加载动画，再拉数据。
      // （原来只是 `loadLazyTab(key)` 而不改 activeTab：标签不高亮、界面还停在旧仓库，
      //   用户会以为点击没生效；改成先切空壳后，反馈与「正在加载」是同一件事。）
      if (state.perRepo[key] === undefined) {
        clearActiveSlice(key);
        // 推送上下文不用在这里补：`loadLazyTab → addTab → activate` 最后会走到
        void loadLazyTab(key);
        return;
      }
      /*
       * `stale` **不在这里清**：它是「在别的仓库里写过，元数据可能过期」，
       * 而这条信息的唯一消费者就是 `refreshTab` 的 `needFull` 判据 —— 提前清掉
       * 等于把判据废掉（切回来照样只 probe，分支 / 历史停留在旧值）。
       * 收尾统一放在 `finishRefresh('full')` 里：真正重读过元数据才清标记。
       */
      saveCurrent();
      // 打点起点：从这里到 `converged` 就是用户感知的那一段（T06 手测的数据来源）
      switchStartedAt = nowMs();
      void activate(key);
      // 推送上下文由 `activate` 统一刷新（A2 收口后只有那一个点，见那里的注释）
      // 切标签走 probe（1 个进程 + 150ms 合并窗口）；需要 full 时 `refreshTab` 自己升级
      scheduleProbe();
    },

    closeTab: (path) => {
      // 关标签不拦写操作（CLS-05 只拦「这个仓库自己正在写」的情况，见 closeBlockedByBusy）
      const state = get();
      const key = tabKeyOf(path);
      if (key === null) {
        return false;
      }
      if (closeBlockedByBusy(key)) {
        return false;
      }
      const visual = visualOrder(state.openTabs, state.tabMeta, state.groups);
      // 只剩这一张 → 关掉就进空态（CLS-01③ / CLS-04④）。以前这里直接 return，
      // 于是「只剩 1 张」时的右键「关闭」是个死按钮 —— PRD 明确要求它可用。
      if (visual.length <= 1) {
        get().enterEmptyState();
        return true;
      }
      // **参数是视觉顺序**：固定区/分组区落地后 `openTabs` 顺序不等于用户看到的顺序，
      // 按 `openTabs` 算邻居会出现「关了中间那张，跳到别处去了」（PRD C-3）。
      const next = neighborAfterClose(visual, key, state.activeTab);
      // 关闭当前标签 → 不 saveCurrent（否则刚删掉的现场又被写回去）
      dropTab(key);
      if (!sameRepo(key, state.activeTab) || next === null) {
        flushSession();
        return true;
      }
      const nextKey = get().openTabs.find((tab) => sameRepo(tab, next));
      if (nextKey !== undefined) {
        activateKey(nextKey);
      }
      // 落盘**放在激活之后**：`activateKey` 是同步换 `activeTab` 的，
      // 这样这一份会话里的 `active` 就是关完之后真正激活的那张，不会留下
      // 「active 指向已关闭标签」的中间态（万一此刻断电，重启也不会挑错仓库）。
      flushSession();
      return true;
    },

    closeOthers: (path) => {
      const state = get();
      const key = tabKeyOf(path);
      if (key === null || closeBlockedByBusy(key)) {
        return false;
      }
      // CLS-02：保留被右键的那张 + **所有固定标签**
      const targets = closableOthers(state.openTabs, key, state.tabMeta);
      if (targets.length === 0) {
        return false;
      }
      const activeClosed =
        state.activeTab !== null && targets.some((tab) => sameRepo(tab, state.activeTab));
      for (const target of targets) {
        dropTab(target);
      }
      get().pushToast('ok', `已关闭 ${targets.length} 个标签`, '固定标签和这个标签都保留着');
      // CLS-04③：当前标签被关掉时，激活的是**被右键的那张**
      if (activeClosed) {
        activateKey(key);
      }
      flushSession();
      return true;
    },

    closeToRight: (path) => {
      const state = get();
      const key = tabKeyOf(path);
      if (key === null || closeBlockedByBusy(key)) {
        return false;
      }
      // 视觉顺序里 key 之后、且非固定的标签（CLS-03）。固定标签永不被关。
      const visual = visualOrder(state.openTabs, state.tabMeta, state.groups);
      const targets = closableToRight(visual, key, state.tabMeta);
      if (targets.length === 0) {
        return false;
      }
      for (const target of targets) {
        dropTab(target);
      }
      get().pushToast('ok', `已关闭 ${targets.length} 个标签`, '固定标签不会被关闭');
      // 被右键的那张通常就是当前标签，此时右侧不含当前标签 → 激活不变；
      // 但用户也可能在别的标签上右键，右侧正好包含当前标签，所以要收敛一次。
      settleActive(visual);
      // 空态那条路已经由 `enterEmptyState()` 落过盘，别写第二遍
      if (get().openTabs.length > 0) {
        flushSession();
      }
      return true;
    },

    removeTab: async (path) => {
      const key = tabKeyOf(path);
      if (key === null || closeBlockedByBusy(key)) {
        return false;
      }
      const state = get();
      const name = state.tabMeta[key]?.name ?? key;
      const visual = visualOrder(state.openTabs, state.tabMeta, state.groups);
      // §1.8 的硬要求：**先 forget 成功，再改 store + 落盘**。
      // 反过来会出现「标签没了但最近列表里还在」或两路写互相覆盖（§1.6 的锁只治本，
      // 前端这里的顺序才是第一道）。失败时界面一个像素都不动。
      try {
        await ipc.forgetRecentRepo(key);
      } catch (e) {
        failWith(asAppError(e), `移除「${name}」失败`);
        return false;
      }
      dropTab(key);
      get().pushToast('ok', `已移除「${name}」`, '已从最近仓库移除 · 磁盘文件未改动');
      // 激活收敛放在写盘之前：会话里的 `active` 必须是移除之后真正激活的那张
      settleActive(visual);
      if (get().openTabs.length > 0) {
        flushSession();
      }
      try {
        set({ recentRepos: await ipc.listRecentRepos() });
      } catch {
        /* 最近列表刷新失败不影响移除结果 */
      }
      return true;
    },

    /* ------------------- v0.9 标签元数据（别名 / 分组 / 固定） ------------------- */

    setAlias: (path, raw) => {
      const state = get();
      const key = tabKeyOf(path);
      if (key === null) {
        return;
      }
      const meta = state.tabMeta[key];
      if (meta === undefined) {
        return;
      }
      // `null` / 纯空白 → null（清空别名，回落目录名；ALS-03）
      const alias = normalizeAlias(raw);
      if (meta.alias === alias) {
        // 幂等：值没变就别写盘（`set_tabs_session` 后端还有一次去重，但没必要打这一枪）
        return;
      }
      set({ tabMeta: { ...state.tabMeta, [key]: { ...meta, alias } } });
      flushSession();
    },

    createGroupAndMove: (path, rawName) => {
      const state = get();
      const key = tabKeyOf(path);
      if (key === null) {
        return;
      }
      const meta = state.tabMeta[key];
      if (meta === undefined) {
        return;
      }
      if (rawName.trim() === '') {
        state.pushToast('warn', '请填写分组名');
        return;
      }
      const groups = [...state.groups];
      const before = groups.length;
      // 与 Rust/TS 归一化同一套规则：trim → 截 16 字符 → 忽略大小写匹配已有分组
      // （命中就用**登记的拼写**，否则色条按 `indexOf` 取不到色）
      const name = normalizeTabGroup(rawName, groups);
      if (name === null) {
        // 只有一种情况会返回 null：分组已达上限（`groups` 已满）。
        state.pushToast('warn', '分组太多了', `最多 ${MAX_GROUPS} 个分组，先去掉一些再用`);
        return;
      }
      set({ groups, tabMeta: { ...state.tabMeta, [key]: { ...meta, group: name } } });
      if (groups.length === before) {
        // GRP-01②：同名分组不新建第二个，直接移入并说明去了哪儿
        state.pushToast('ok', `已移动到「${name}」`, '这个分组已经存在，直接用它');
      }
      flushSession();
    },

    moveToGroup: (path, name) => {
      const state = get();
      const key = tabKeyOf(path);
      if (key === null) {
        return;
      }
      const meta = state.tabMeta[key];
      if (meta === undefined) {
        return;
      }
      const existing = state.groups.find((item) => sameGroupName(item, name));
      if (existing === undefined) {
        // 分组不存在 → 按「新建分组并移入」处理（子菜单里点到的分组被删掉 / 手改会话都能自愈）
        get().createGroupAndMove(key, name);
        return;
      }
      if (meta.group === existing) {
        return;
      }
      set({ tabMeta: { ...state.tabMeta, [key]: { ...meta, group: existing } } });
      flushSession();
    },

    /*
     * 分组的两个「管理」动作（2026-11-30，标签右键菜单的组头）。
     *
     * 共同点：**只改 `groups` 与 `tabMeta[].group`**，不碰 `openTabs` / `pin`。
     * 视觉顺序是派生量（`visualOrder`）—— 改归属就够了，重排反而会打乱组内次序。
     * 落盘走 `flushSession`：分组名与归属都在会话里（D-3「重启保留」）。
     */
    renameGroup: (oldName, rawName) => {
      const state = get();
      const source = state.groups.find((item) => sameGroupName(item, oldName));
      if (source === undefined) {
        return;
      }
      const next = limitChars(trimLabel(rawName), MAX_GROUP_CHARS);
      if (next === '') {
        state.pushToast('warn', '请填写分组名');
        return;
      }
      // 大小写不同不算「没改」：用户就是想把 api 改成 API，不能按幂等吞掉
      if (next === source) {
        return;
      }
      /*
       * 撞名 = 合并，而不是拦下来让用户改名。
       *
       * 这和「新建分组撞名直接复用」是同一套口径：分组只是标签的归类，两个同名组并存
       * 没有意义（`visualOrder` 也会把同名的两桶拼在一起，视觉上本来就分不开）。
       * 合并后源分组从 `groups` 里消失，后面的组色号会各前移一位 —— 既有规则，不额外处理。
       */
      const target = state.groups.find(
        (item) => !sameGroupName(item, source) && sameGroupName(item, next),
      );
      const tabMeta: typeof state.tabMeta = { ...state.tabMeta };
      let count = 0;
      for (const [key, meta] of Object.entries(tabMeta)) {
        if (meta.group !== null && sameGroupName(meta.group, source)) {
          // 目标存在时用**它登记的拼写**：色号靠 `indexOf` 取，拼写不一致就取不到色
          tabMeta[key] = { ...meta, group: target ?? next };
          count += 1;
        }
      }
      if (target === undefined) {
        set({ groups: state.groups.map((item) => (item === source ? next : item)), tabMeta });
        state.pushToast('ok', `已重命名为「${next}」`, `${count} 个标签跟着改了组名`);
      } else {
        set({
          groups: state.groups.filter((item) => !sameGroupName(item, source)),
          tabMeta,
        });
        state.pushToast('ok', `已并入「${target}」`, `「${source}」的 ${count} 个标签都移过去了`);
      }
      flushSession();
    },

    deleteGroup: (name) => {
      const state = get();
      const group = state.groups.find((item) => sameGroupName(item, name));
      if (group === undefined) {
        return;
      }
      /*
       * 解散而不是「连标签一起关掉」：分组是归类，删掉归类不该收走用户的仓库。
       * 标签回到未分组区末尾（`visualOrder` 里未分组排在分组前面，位置由 `openTabs` 决定）。
       */
      const tabMeta: typeof state.tabMeta = { ...state.tabMeta };
      let count = 0;
      for (const [key, meta] of Object.entries(tabMeta)) {
        if (meta.group !== null && sameGroupName(meta.group, group)) {
          tabMeta[key] = { ...meta, group: null };
          count += 1;
        }
      }
      set({ groups: state.groups.filter((item) => item !== group), tabMeta });
      state.pushToast(
        'ok',
        `已删除分组「${group}」`,
        count === 0 ? '这个分组本来是空的' : `${count} 个标签回到未分组`,
      );
      flushSession();
    },

    removeFromGroup: (path) => {
      const state = get();
      const key = tabKeyOf(path);
      if (key === null) {
        return;
      }
      const meta = state.tabMeta[key];
      if (meta === undefined || meta.group === null) {
        return;
      }
      // 只清归属，**不删空分组**：同名分组留在子菜单里可再次使用（GRP-02② / GRP-04）
      set({ tabMeta: { ...state.tabMeta, [key]: { ...meta, group: null } } });
      flushSession();
    },

    togglePin: (path) => {
      const state = get();
      const key = tabKeyOf(path);
      if (key === null) {
        return;
      }
      const meta = state.tabMeta[key];
      if (meta === undefined) {
        return;
      }
      // 固定取 `max(pin) + 1`：视觉顺序按 pin 升序，所以新固定的那张落在**固定区末尾**
      // （PIN-01①）。取消固定写 null，它就回到原分区末尾（PRD 4.3 用例 5）。
      // **绝不重排 `openTabs`**：视觉顺序是 `visualOrder()` 的派生量（§2.1）。
      const pin =
        meta.pin === null
          ? Object.values(state.tabMeta).reduce((max, item) => Math.max(max, item.pin ?? 0), 0) + 1
          : null;
      set({ tabMeta: { ...state.tabMeta, [key]: { ...meta, pin } } });
      flushSession();
    },

    moveTab: (path, anchor, where) => {
      const state = get();
      const from = tabKeyOf(path);
      const to = tabKeyOf(anchor);
      if (from === null || to === null || sameRepo(from, to)) {
        return false;
      }
      /*
       * 同区才允许。固定区单独拒绝：它的顺序由 `pin` 决定，改 `openTabs` 对固定区完全无效
       * （`visualOrder` 会按 pin 重排回去），静默失败比报错更糟 —— 直接返回 false。
       */
      const zoneFrom = zoneOf(from, state.tabMeta, state.groups);
      if (zoneFrom.kind === 'fixed' || !sameZone(zoneFrom, zoneOf(to, state.tabMeta, state.groups))) {
        return false;
      }
      const rest = state.openTabs.filter((tab) => !sameRepo(tab, from));
      const at = rest.findIndex((tab) => sameRepo(tab, to));
      if (at < 0) {
        return false;
      }
      const insertAt = where === 'after' ? at + 1 : at;
      const next = [...rest.slice(0, insertAt), from, ...rest.slice(insertAt)];
      // 位置没变就别写：`flushSession` 会落盘，无意义的写入等于白抖一次
      if (next.every((tab, index) => tab === state.openTabs[index])) {
        return false;
      }
      set({ openTabs: next });
      flushSession();
      return true;
    },

    enterEmptyState: () => {
      // §2.3 的字段表：标签、数据片、界面现场一起清；`busy` / `sessionRestored` **不动**
      // （写操作可能还在跑；门禁被自己关上会让后续写盘失效）
      set({
        openTabs: [],
        perRepo: {},
        tabMeta: {},
        groups: [],
        activeTab: null,
        // Guard 按 `repo === null && !repoLoading` 渲染起始页，这里必须是 false
        repoLoading: false,
        ...clearSlicePatch(),
        // 起始页不该带着上一个仓库的界面现场
        sideQ: '',
        msg: '',
        activeFile: null,
        sel: [],
        anchor: null,
        remoteTags: null,
        moreLoading: false,
        repoError: null,
        lastPickPath: null,
      });
      // 会话落空：`buildSession` 给出 `{v:1,tabs:[],active:null,groups:[]}`，
      // 后端 `normalize_session` 把空 tabs 视为 `None` → 磁盘上 `tabsSession: null`
      flushSession();
    },

    /**
     * 手动 / F5 / 焦点刷新的入口：**强制 full**（用户要的是「现在就是最新的」）。
     *
     * 切标签不再走这里（那是 `refreshTab(probe)`）—— 这条路径要跑 6+N 个进程，
     * 放在切换上就是 PRD 里那 1.4~2.5s 的卡顿。
     */
    refreshTab: async (path, level = 'probe') => {
      const key = tabKeyOf(path);
      if (key === null) {
        return;
      }
      // 去重：同一仓库已有刷新在跑就复用它（A 刷新中再次 activate(A) 不起第二次）
      const running = inflightRefresh.get(key);
      if (running !== undefined) {
        /*
         * 只有「要 probe」或「在跑的本来就是 full」才能直接复用。
         *
         * 「要 full、在跑的是 probe」不能复用：probe 只覆盖 status 相关字段，
         * 它若判定 HEAD 没变 / 15s TTL 未到，就不会升级 full —— 用户按下的
         * F5 / 切回窗口那次强制刷新等于没发生。等 probe 收尾后补跑一次 full。
         *
         * 不在 probe 内部直接「升级成 full」：它已经发出去的请求收不回来，
         * 中途改语义只会让一次刷新干两件事，时序更难解释。
         */
        await running.promise;
        if (level === 'probe' || running.level === 'full') {
          return;
        }
        // probe 的 `finally` 已把自己从表里删掉；这里的递归会新起一次 full。
        // 若这期间又有人起了 full，递归里的去重会复用它，不会重复请求。
        await get().refreshTab(path, 'full');
        return;
      }
      const tracked = runRefresh(key, level).finally(() => {
        inflightRefresh.delete(key);
      });
      inflightRefresh.set(key, { promise: tracked, level });
      await tracked;
    },

    refreshTagsIfStale: async () => {
      const state = get();
      // 只有当前标签、只有配了 remote 才查（没 remote 的仓库查了必然是 `ok:false`）
      if (state.repo === null || !state.repo.hasRemote) {
        return;
      }
      if (state.remoteTags !== null && Date.now() - state.remoteTagsAt < REMOTE_TAGS_TTL_MS) {
        return;
      }
      const target = state.repo.path;
      try {
        const remoteTags = await ipc.getRemoteTags(target);
        if (!sameRepo(get().activeTab, target)) {
          return; // 期间切走了：别把 A 的答案写到 B 上
        }
        set({ remoteTags, remoteTagsAt: Date.now() });
      } catch {
        // 常态失败（离线 / 超时）：静默。后端有 30s 负缓存，不会每次切都重试
      }
    },

    invalidateDetails: (path) => {
      const key = tabKeyOf(path);
      if (key === null) {
        return;
      }
      const state = get();
      const snapshot = state.perRepo[key];
      const clearActive = sameRepo(key, state.activeTab);
      const perRepo =
        snapshot === undefined
          ? state.perRepo
          : {
              ...state.perRepo,
              [key]: {
                ...snapshot,
                data: {
                  ...snapshot.data,
                  commitDetail: null,
                  stashDetail: null,
                  // 归零 = 「下次一定 full」：写操作之后元数据与历史都可能变了
                  lastRefreshAt: 0,
                },
              },
            };
      set({
        perRepo,
        ...(clearActive ? { commitDetail: null, stashDetail: null, lastRefreshAt: 0 } : {}),
      });
    },

    refreshActiveTab: async () => {
      const state = get();
      if (state.repo === null) {
        return;
      }
      // `busy !== null` 不拦：full 只读，写操作的界面刷新一直允许（既有行为）
      await get().refreshTab(state.repo.path, 'full');
    },

    refreshAll: async () => {
      await get().refreshActiveTab();
    },

    hydrateDetail: async () => {
      const state = get();
      if (state.repo === null) {
        return;
      }
      // v0.9 L5：**缓存有就直接用**。原来每次切回标签都「先清空再重拉」，
      // 详情面板会闪白一帧（PERF-03）；现在只有 null 才发请求。
      if (state.stash !== null) {
        if (state.stashDetail !== null && state.stashDetail.stash.index === state.stash) {
          return;
        }
        await get().selectStash(state.stash);
        return;
      }
      if (state.commit !== null) {
        if (state.commitDetail !== null && state.commitDetail.commit.hash === state.commit) {
          return;
        }
        await get().selectCommit(state.commit);
      }
    },

    /* ============================== 读数据片 ============================== */

    reloadLog: async (options) => {
      const state = get();
      if (state.repo === null) {
        return;
      }
      const target = state.repo.path;
      const rev = options?.rev !== undefined ? options.rev : currentRev(state);
      const q = options?.q !== undefined ? options.q : state.q.trim() === '' ? null : state.q.trim();
      const fileScope = state.fileScope;
      // 单飞键要带上文件范围：同一个 rev/q、不同文件是**两份**查询
      const key = `${target}\u0000${rev ?? ''}\u0000${q ?? ''}\u0000${fileScope ?? ''}`;

      // 单飞：同一份查询已在飞 → 复用它的 Promise，不再打第二次 `get_log`
      if (logInFlight !== null && logInFlight.key === key) {
        return logInFlight.promise;
      }

      // 序号只在**真的要发新请求**时自增（单飞命中那条不算：它复用的还是同一次查询）。
      // 落地条件 = 「我没被更晚发起的查询超越」，与 `runRefresh` 的 full 路径同一口径。
      const logSeqMine = ++logSeq;
      const task = (async (): Promise<void> => {
        set({ logLoading: true });
        try {
          const page = await ipc.getLog(target, 0, LOG_PAGE_SIZE, rev, q, currentBranchHint(state), fileScope);
          if (!sameRepo(get().activeTab, target) || logSeqMine !== logSeq) {
            return; // 切走了 / 被更新的一次查询超越：结果丢弃，不写扁平切片
          }
          get().applyLog(page, false);
          /*
           * 自愈：把「当前分支」的锚点对齐到**这次真正用的 rev**。
           *
           * 这条链自己就是可能会移动锚点的那条（`reloadLog` 在 `rev = HEAD` 时把列表
           * 换成 HEAD 起算的一页），所以必须在这里对齐，否则会留下「列表已经追上 HEAD、
           * 锚点还停在旧提交」的中间态：下一次按锚点查就把刚出现的新提交抹掉
           * （详见 `alignAnchorToRev`）。
           *
           * 旧实现的条件是「`filter.hash !== headNow` 且 `!headInLog`」，靠 `!headInLog`
           * 分开「重置回列表内（锚点故意落后）」与「锚点没跟上」；但本函数刚
           * `applyLog` 完，HEAD 大概率就在列表里，`headInLog` 恒真 → 该对齐时也对齐不了。
           * 换成「直接写成本次的 rev」后两种情形各自收敛：重置那条路径 rev 本来就
           * 等于锚点，写入等于没动，特性不变。
           */
          const filterNow = get().filter;
          if (filterNow !== null && filterNow.short === 'current') {
            alignAnchorToRev(rev);
          } else if (filterNow !== null) {
            /*
             * 显式按分支 / tag 筛：锚点跟着 refs 里的活哈希走。
             *
             * `currentRev` 已经优先用活哈希（查询本身不会再用死锚点），这里同步
             * `filter.hash` 是为了另外两个消费者：历史列表的「可达集合」高亮与
             * 选择框上的展示。不对齐的话，分支被改写后可达集合会按一个旧提交算，
             * 列表里本应高亮的行会「少一截」。
             */
            const liveNow = liveRefHash(get());
            if (liveNow !== null && filterNow.hash !== liveNow) {
              set({ filter: { ...filterNow, hash: liveNow } });
            }
          }
        } catch (e) {
          // 切走了 / 这次已被更新的一次查询超越：扔掉的查询不该弹错误 toast
          if (!sameRepo(get().activeTab, target) || logSeqMine !== logSeq) {
            return;
          }
          const error = asAppError(e);
          get().pushToast(
            'error',
            '读取提交历史失败',
            [errorText(error), errorDetail(error)].filter(Boolean).join(' · '),
          );
        } finally {
          /*
           * `applyLog` 正常路径会清；这里只兜「提前 return / 异常 / 被超越」三种。
           *
           * ⚠️ 这里**故意不判** `logSeqMine === logSeq`：被判超的查询仍然是「当前
           * 持有 loading 的那一个」（`logInFlight` 指向它），它必须自己把 loading 收掉，
           * 否则「A 在飞 → full 发起新 log 且失败 → A 的结果被超越而跳过」就没人清
           * `logLoading` 了（列表永久转圈）。能不能清只看「我还是不是登记在飞的那次」。
           */
          if (logInFlight?.key === key && sameRepo(get().activeTab, target)) {
            set({ logLoading: false });
          }
        }
      })();

      logInFlight = { key, promise: task };
      try {
        await task;
      } finally {
        if (logInFlight !== null && logInFlight.key === key) {
          logInFlight = null;
        }
      }
    },

    loadMore: async () => {
      const state = get();
      if (state.repo === null || state.moreLoading || !state.hasMore) {
        return;
      }
      const target = state.repo.path;
      const rev = currentRev(state);
      const q = state.q.trim() === '' ? null : state.q.trim();
      /*
       * 记下「这一页接在哪份列表后面」：`get_log` 在飞的时候列表可能已经被换掉
       * （改筛选 / 搜索 / 手动刷新 / 切回来一次 full）。
       *
       * `applyLog(page, true)` 是**无条件 append**，那时会把旧链的提交接到新列表尾巴上：
       * 行数变多、「已丢弃」标记错位、翻页 skip 也对不上。判据用**数组引用**——
       * `applyLog` 内容相同会保留旧引用，换了引用就说明这份列表已经不是当初那份。
       */
      const baseLog = state.log;
      const baseKey = `${rev ?? ''}\u0000${q ?? ''}\u0000${state.fileScope ?? ''}`;
      set({ moreLoading: true });
      try {
        const page = await ipc.getLog(
          target,
          state.log.length,
          LOG_PAGE_SIZE,
          rev,
          q,
          currentBranchHint(state),
          state.fileScope,
        );
        const now = get();
        if (!sameRepo(now.activeTab, target)) {
          return;
        }
        const nowKey = `${currentRev(now) ?? ''}\u0000${now.q.trim() === '' ? '' : now.q.trim()}\u0000${now.fileScope ?? ''}`;
        if (now.log !== baseLog || nowKey !== baseKey) {
          // 列表已换：这一页属于旧链，丢掉（不清 loading 会永远翻不动下一页）
          set({ moreLoading: false });
          return;
        }
        get().applyLog(page, true);
      } catch (e) {
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().pushToast('error', '加载更多提交失败', errorText(asAppError(e)));
        set({ moreLoading: false });
      }
    },

    reloadRefs: async () => {
      const { repo } = get();
      if (repo === null) {
        return;
      }
      const target = repo.path;
      try {
        const branches = await ipc.getRefs(target);
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().applyRefs(branches);
      } catch (e) {
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().pushToast('error', '读取分支 / 标签失败', errorText(asAppError(e)));
      }
    },

    viewFileHistory: async (path) => {
      const state = get();
      if (state.repo === null) {
        return;
      }
      const normalized = path.replace(/^[\\/]+/, '');
      if (normalized === '') {
        return;
      }
      if (state.fileScope === normalized && state.view === 'history') {
        return; // 已经在看这个文件：不重复拉
      }
      /*
       * 切视图与记范围放在**同一次 set** 里：分两次的话，第一次渲染会出现
       * 「历史视图还没带范围」的一帧，列表会先铺满整条历史再收窄。
       */
      set({ view: 'history', fileScope: normalized });
      await get().reloadLog();
    },

    clearFileScope: async () => {
      if (get().fileScope === null) {
        return;
      }
      set({ fileScope: null });
      await get().reloadLog();
    },

    refreshStatus: async (forceFull = false) => {
      const { repo } = get();
      if (repo === null) {
        return;
      }
      const target = repo.path;
      set({ statusLoading: true });
      try {
        const snapshot = await ipc.getStatus(target, forceFull ? true : null);
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().applyStatus(snapshot);
        // `refreshStatus` 是「内容可能变了」的统一刷新入口（写操作成功后、历史动作、
        // 强制更新、撤销提交都调它）→ 这里发重取信号
        bumpPreview();
      } catch (e) {
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        set({ statusLoading: false });
        get().pushToast('error', '读取工作区状态失败', errorText(asAppError(e)));
      }
    },

    reloadStash: async () => {
      const { repo } = get();
      if (repo === null) {
        return;
      }
      const target = repo.path;
      try {
        const list = await ipc.getStashList(target);
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().applyStashList(list);
      } catch (e) {
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().pushToast('error', '读取贮藏列表失败', errorText(asAppError(e)));
      }
    },

    refreshRemoteTags: async () => {
      const { repo, activeTab } = get();
      if (repo === null) {
        return;
      }
      const target = repo.path;
      try {
        const remoteTags = await ipc.getRemoteTags(target);
        // 期间用户可能已经切到别的仓库：别把 A 的答案写到 B 上
        if (!sameRepo(get().activeTab, target) || !sameRepo(activeTab, target)) {
          return;
        }
        set({ remoteTags });
      } catch {
        // 常态失败（无 remote / 离线 / 超时）：静默，不 toast、不改数据
      }
    },

    /**
     * 总提交数（v1.2.12 状态栏「共 M 个提交」）：按「仓库 + HEAD」缓存。
     *
     * 回写只认**当前激活仓库**；缓存命中分支在第一个 `await` 之前同步 `set`，
     * 所以切标签回来时不会闪一下 `—`。
     */
    refreshCommitTotal: async (path) => {
      const state = get();
      const target = path ?? state.repo?.path ?? state.activeTab;
      if (target === null) {
        return;
      }
      if (!sameRepo(state.activeTab, target)) {
        return; // 不是当前激活仓库：显示值不该被它改（切过去时 `activate` 会再触发）
      }
      if (state.repo === null) {
        // 概览还没拿到（新开的标签首帧）：不知道 HEAD 也就无从判断是否空仓库。
        // 保持 `null`（显示 `—`），等 `applyRepo` 落地后那一次会接手查询。
        return;
      }
      const repoPath = state.repo.path;
      const head = commitTotalHead(state);
      if (head === '') {
        // 空仓库（HEAD 还没出生）：没有提交就是 0，不必发 IPC
        if (state.commitTotal !== 0) {
          set({ commitTotal: 0 });
        }
        return;
      }
      const cached = commitTotalCache.get(repoPath);
      if (cached !== undefined && sameHead(cached.head, head)) {
        if (state.commitTotal !== cached.total) {
          set({ commitTotal: cached.total });
        }
        return;
      }
      const pending = commitTotalPending.get(repoPath);
      if (pending !== undefined && sameHead(pending, head)) {
        return; // 同一 HEAD 已有查询在飞：等它落地即可
      }
      commitTotalPending.set(repoPath, head);
      try {
        const total = await ipc.getCommitTotal(repoPath);
        if (typeof total !== 'number' || !Number.isFinite(total)) {
          return;
        }
        commitTotalCache.set(repoPath, { head, total });
        const now = get();
        if (!sameRepo(now.activeTab, target)) {
          return; // 期间切走了：不把 A 的数字写到 B 上
        }
        if (!sameHead(commitTotalHead(now), head)) {
          return; // 期间 HEAD 又变了：这次结果作废，留给新 HEAD 那一轮
        }
        set({ commitTotal: total });
      } catch {
        // 展示用计数：失败静默（保留旧值或 `—`），不打扰用户
      } finally {
        // 期间若已被另一次查询顶替（HEAD 变了），不要清掉对方的那条
        if (commitTotalPending.get(repoPath) === head) {
          commitTotalPending.delete(repoPath);
        }
      }
    },

    /* ============================== 窄更新 ============================== */

    applyRepo: (snapshot) => {
      const switchedRepo = get().repo !== null && !sameRepo(get().repo?.path ?? null, snapshot.path);
      set((prev) => {
        const samePath = prev.repo === null || prev.repo.path === snapshot.path;
        let filter = prev.filter;
        if (!samePath) {
          // 仓库切换 → 与旧仓库绑定的筛选器作废
          filter = null;
        } else if (
          filter !== null &&
          filter.short === 'current' &&
          snapshot.headHash !== '' &&
          filter.hash !== snapshot.headHash &&
          /*
           * 只有「新 HEAD 还没出现在当前列表里」才对齐锚点。
           *
           * 判据的分界就是用户能感知的两类动作：
           * - HEAD **跑出**了列表（提交 / amend / revert / 快进拉取 / 切分支 /
           *   重置到列表外）→ 新提交必须能被查到，锚点跟着走（旧行为）；
           * - HEAD **退回**了列表里（reset 回列表内的某条 / 切回老提交）→ 锚点不动，
           *   列表保持原样，只有「当前」竖条和徽标换行 —— 这正是这次要的效果。
           *
           * 用 `prev.log`（屏幕上那份）而不是新快照判：判断依据必须是用户此刻看到的列表。
           * 空仓库（headHash === ''）也不改：没有可指向的提交。
           */
          !headInLog({ repo: snapshot, log: prev.log })
        ) {
          filter = { ...filter, hash: snapshot.headHash };
        }
        return {
          repo: snapshot,
          // 仓库切换时清掉与旧仓库绑定的选中态
          commit: samePath ? prev.commit : null,
          commitSel: samePath ? prev.commitSel : [],
          commitAnchor: samePath ? prev.commitAnchor : null,
          stash: samePath ? prev.stash : null,
          filter,
          // v1.2.12：换了仓库就撤掉上一个仓库的总提交数，等下面重查
          ...(switchedRepo ? { commitTotal: null } : {}),
        };
      });
      // v1.2.12：HEAD 可能变了（提交 / 重置 / 切分支 / amend / 合并…）→ 让总提交数跟上。
      // 按 HEAD 缓存，HEAD 没变时这里只是一次 Map 命中，不发 IPC。
      void get().refreshCommitTotal(snapshot.path);
      // diff 独立窗口与主窗口不同源（同一个 webview 但不同窗口、无共享 store），
      // 借 localStorage 把仓库根传过去，供「在所在目录打开」使用。
      try {
        localStorage.setItem('zgit.repoPath', snapshot.path);
      } catch {
        /* 隐私模式下不可写，diff 窗口就不提供该按钮 */
      }
      /*
       * 探一次中间态 —— 但**只在可能真的变了的时候**（别退回「每次都探」）。
       *
       * 「换了仓库」不在这里判：`activate` 同步换完 `repo` 之后 `prev.repo.path` 早就等于
       * `snapshot.path`，这一层认不出来；那一条已挪到 `activate` 里（与 `loadPushCtx` 同源）。
       *
       * 为什么必须收窄：`get_op_state` 多跑了一条只读的 `git ls-files -u`（`unmerged`
       * 那一态的判据，实测空闲仓库 ~75ms/次），而 `applyRepo` 是全仓二十多处窄更新的落点
       * （每次 refresh / 提交 / 暂存 / 贮藏都会走）。无条件探 = 每次刷新白搭一次 IPC +
       * 一个 git 子进程。
       *
       * 两个条件各挡一类：
       * - `!snapshot.worktreeClean`：工作区有改动 —— 任何中间态的冲突都会让 status 非空，
       *   所以「在终端里刚撞出的冲突」切回窗口能被这里发现；
       * - 已经知道自己停在中间态（`opState.kind !== 'idle'`）就别停：否则「操作已经在
       *   别处结束」永远发现不了。
       *
       * 覆盖面为什么够：其余会「停在半路」的写操作各自都有显式探测 —— `runHistoryOp`
       * 收尾、`stashPop` / `stashApply` 冲突分支、`syncPullRebase` / `syncPullMerge`
       * 冲突分支、`refreshAfterConflict`，加上状态栏那颗「回到冲突视图」与
       * 拉取受阻弹窗的「打开冲突视图」。
       *
       * 剩下「**工作区干净但仍在中间态**」的现场，靠 `useFocusRefresh` 兜住（窗口重新
       * 获得焦点、300ms 防抖后真的刷了一次 → 顺带 `refreshOpState()`）。这类现场不是理论
       * 假设，实测可达：
       * - 合并冲突后在终端 `git checkout --ours -- a.txt && git add a.txt` ——
       *   `git status --porcelain` 为空，而 `.git/MERGE_HEAD` 还在；这次合并若不是在应用里
       *   发起的（`opState` 仍是 idle），上面两个条件一个都不成立，只靠这里永远发现不了；
       * - `rebase -i` 停在 edit / 空拣选。
       * 所以那条焦点兜底是必需品，不是补充。
       */
      const op = get().opState;
      if (!snapshot.worktreeClean || (op !== null && op.kind !== 'idle')) {
        void get().refreshOpState();
      }
    },

    applyRefs: (branches) => {
      set({ branches });
      // v1.2.12：`reloadRefs` 跑在 revert / cherry-pick（`reloadRepo: false`）之后时只有这里
      // 能看出 HEAD 变了 —— 用分支列表里的新 commitHash 重新校验总提交数缓存。
      const active = get().activeTab;
      if (active !== null) {
        void get().refreshCommitTotal(active);
      }
    },

    applyLog: (page, append) => {
      const prev = get();
      if (append) {
        set({
          log: [...prev.log, ...page.commits],
          logLoading: false,
          moreLoading: false,
          hasMore: page.hasMore,
        });
      } else {
        /*
         * v0.9 L8①：**内容相同就不换引用**。
         *
         * `computeGraph(log)` 是 `useMemo([log])`，一旦换了数组引用，整张图要重算、
         * 所有行重渲 —— 后台刷新回来时用户看到的就是「列表跳一下」。
         *
         * 判据不是「hash 序列相同」这么粗：`unpushed` / `orphaned` 都是后端每次算的
         * （push 之后同一批 hash 的标记会全部翻成 false；reset 之后被摘下来那截会翻成
         * `orphaned = true`），只比 hash 会把新结果丢掉 —— 未推送底色一直挂着、
         * 或「已丢弃」那一档永远不出现。这里逐字段比**会影响渲染的那些**
         * （hash / msg / author / ts / parents 形状 / unpushed / orphaned），全一样才保持旧数组。
         */
        const sameContent =
          prev.log.length === page.commits.length &&
          prev.log.every((commit, index) => {
            const next = page.commits[index];
            if (next === undefined) {
              return false;
            }
            return (
              commit.hash === next.hash &&
              commit.msg === next.msg &&
              commit.author === next.author &&
              commit.ts === next.ts &&
              commit.unpushed === next.unpushed &&
              // 可选字段：`undefined` 与 `false` 等价（后端老版本不发这个字段），
              // 所以归一成布尔再比，避免「undefined !== false」白白换掉数组引用
              (commit.orphaned === true) === (next.orphaned === true) &&
              commit.isMerge === next.isMerge &&
              commit.parents.length === next.parents.length &&
              commit.parents.every((parent, i) => parent === next.parents[i])
            );
          });
        if (sameContent) {
          set({ logLoading: false, moreLoading: false, hasMore: page.hasMore });
        } else {
          set({
            log: page.commits,
            logLoading: false,
            moreLoading: false,
            hasMore: page.hasMore,
          });
        }
      }

      // AC-1：首屏 / 切筛选后默认选中最新一条（选中项已不在新列表里时重新选）
      if (!append) {
        const state = get();
        const first = page.commits[0];
        if (first === undefined) {
          if (state.commit !== null || state.commitSel.length > 0) {
            void get().selectCommit(null);
          }
          return;
        }
        /*
         * 多选集合跟着刷新收窄：已不存在的 hash（变基 / 重置后被摘掉、或者切换了筛选）
         * 必须从高亮集合里剔除，否则菜单会带着看不见的提交去发请求。
         */
        const present = new Set(page.commits.map((commit) => commit.hash));
        const prunedSel = state.commitSel.filter((hash) => present.has(hash));
        const prunedAnchor =
          state.commitAnchor !== null && present.has(state.commitAnchor) ? state.commitAnchor : null;
        if (prunedSel.length !== state.commitSel.length || prunedAnchor !== state.commitAnchor) {
          set({ commitSel: prunedSel, commitAnchor: prunedAnchor });
        }
        const stillThere = state.commit !== null && present.has(state.commit);
        if (!stillThere) {
          void get().selectCommit(first.hash);
        }
      }
    },

    applyStatus: (snapshot) => {
      const state = get();
      const active = state.activeTab;
      const meta: TabMeta | null =
        active === null
          ? null
          : {
              name: state.repo?.name ?? active,
              dirty: snapshot.changes.length > 0,
              changeCount: snapshot.changes.length,
              loaded: true,
              loading: false,
              // `stale` 沿用现值：probe 分支算完 `needFull` 后**必定**调本函数，
              // 写死 false 就等于「probe 也会清 stale」—— full 失败时这个信号还会
              // 被白白抹掉（`catch` 里不会补回来）。清 stale 只留给 full 成功那一刻。
              stale: state.tabMeta[active]?.stale ?? false,
              // 同 `saveCurrent`：状态刷新不能顺手擦掉别名 / 分组 / 固定
              alias: state.tabMeta[active]?.alias ?? null,
              group: state.tabMeta[active]?.group ?? null,
              pin: state.tabMeta[active]?.pin ?? null,
            };
      set({
        status: snapshot,
        statusLoading: false,
        tabMeta: meta === null ? state.tabMeta : { ...state.tabMeta, [active as string]: meta },
      });
      // v0.3.1：这里**不**统一 bump `previewRev` —— `applyStatus` 也会被「probe」
      // （窗口聚焦 / 切标签的轻量刷新）调用，那里内容其实没变；每次刷新都 bump 会让
      // 正在看的预览闪一下「正在读取预览…」。改由真正改内容的动作各自 bump
      // （见 `bumpPreview` 的调用点）。
    },

    applyStashList: (list) => {
      set((prev) => ({
        stashList: list,
        // 贮藏被弹出后索引会失效，越界时清空选中
        stash: prev.stash !== null && prev.stash >= list.length ? null : prev.stash,
        stashDetail: prev.stash !== null && prev.stash >= list.length ? null : prev.stashDetail,
      }));
    },

    /* ============================== 选中 / 视图 ============================== */

    selectCommit: async (hash, mode = 'single') => {
      const { repo, log, commitSel, commitAnchor } = get();
      if (repo === null) {
        return;
      }
      const target = repo.path;
      if (hash === null) {
        set({ commit: null, commitSel: [], commitAnchor: null, stash: null, activeFile: null, commitDetail: null });
        return;
      }
      /*
       * 三手势（与变更列表 `selectChange` 同一套语义）：
       * - single：普通点击 / 键盘激活，只选这一条；
       * - toggle：Ctrl / Cmd 切换（至少保留一条，与变更列表一致）；
       * - range：Shift 连选，锚点所在行到当前行（闭区间，按当前列表行序）。
       *
       * 活动提交 `commit` 决定详情面板看哪条：单选 / 连选是本次点击的行；切换掉活动行时
       * 退到最后一条仍在选中集合里的提交。
       */
      let nextSel: string[];
      let nextAnchor: string | null;
      let nextCommit: string | null = hash;
      if (mode === 'toggle') {
        if (commitSel.includes(hash)) {
          if (commitSel.length > 1) {
            nextSel = commitSel.filter((item) => item !== hash);
            nextCommit = get().commit === hash ? (nextSel[nextSel.length - 1] ?? null) : get().commit;
          } else {
            nextSel = commitSel.length > 0 ? commitSel : [hash];
          }
        } else {
          nextSel = [...commitSel, hash];
        }
        nextAnchor = hash;
      } else if (mode === 'range') {
        const order = log.map((item) => item.hash);
        const anchor = commitAnchor ?? hash;
        const from = order.indexOf(anchor);
        const to = order.indexOf(hash);
        if (from < 0 || to < 0) {
          nextSel = [hash];
          nextAnchor = hash;
        } else {
          const [start, end] = from <= to ? [from, to] : [to, from];
          nextSel = order.slice(start, end + 1);
          nextAnchor = anchor;
        }
      } else {
        nextSel = [hash];
        nextAnchor = hash;
      }
      // 活动提交不在选中集合里（理论上不会发生）时兜回本次点击的行
      if (nextCommit === null || !nextSel.includes(nextCommit)) {
        nextCommit = nextSel.includes(hash) ? hash : (nextSel[0] ?? hash);
      }
      const active = nextCommit;
      const changed = get().commit !== active;
      set({
        commit: active,
        commitSel: nextSel,
        commitAnchor: nextAnchor,
        stash: null,
        activeFile: null,
        ...(changed ? { commitDetail: null } : {}),
      });
      if (active === null) {
        return;
      }
      set({ detailLoading: true });
      try {
        const detail = await ipc.getCommitDetail(target, active);
        // 用户可能已经切到别的提交 / 别的仓库，丢弃过期响应
        if (get().commit === active && sameRepo(get().activeTab, target)) {
          set({ commitDetail: detail, detailLoading: false });
        }
      } catch (e) {
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        set({ detailLoading: false });
        get().pushToast('error', '读取提交详情失败', errorText(asAppError(e)));
      }
    },

    selectStash: async (index) => {
      const { repo } = get();
      if (repo === null) {
        return;
      }
      const target = repo.path;
      // pickStash 不清 commit，但 E 区优先显示贮藏（stash 优先）
      set({ stash: index, activeFile: null, stashDetail: null });
      if (index === null) {
        return;
      }
      set({ detailLoading: true });
      try {
        const detail = await ipc.getStashDetail(target, index);
        if (get().stash === index && sameRepo(get().activeTab, target)) {
          set({ stashDetail: detail, detailLoading: false });
        }
      } catch (e) {
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        set({ detailLoading: false });
        get().pushToast('error', '读取贮藏详情失败', errorText(asAppError(e)));
      }
    },

    refreshOpState: async () => {
      const { repo } = get();
      if (repo === null) {
        set({ opState: null });
        return;
      }
      const target = repo.path;
      try {
        const state = await ipc.getOpState(target);
        /*
         * 回写前校验 activeTab（§5.6 不变量 1）：`get_op_state` 是一次 IPC，期间用户
         * 完全可能切到别的仓库。不校验的话 A 仓库的「停在合并中间」会落到 B 的切片上，
         * 还会把 B 强行切进冲突视图 —— 而 B 一个冲突文件都没有，用户无从下手。
         */
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        const view = get().view;
        set({
          opState: state,
          view: state.kind === 'idle' ? (view === 'conflict' ? 'changes' : view) : 'conflict',
        });
      } catch {
        // 读不到中间态不该让整个界面挂掉：保持普通变更视图（同样只在仍是当前仓库时才写）
        if (sameRepo(get().activeTab, target)) {
          set({ opState: null });
        }
      }
    },

  exitConflict: () => {
    set({ view: 'changes' });
  },

  refreshAfterConflict: async () => {
    const { repo } = get();
    if (repo === null) {
      return;
    }
    try {
      get().applyRepo(await ipc.refreshRepo(repo.path));
    } catch {
      // 概览刷新失败不该盖住「操作已完成」这条更要紧的信息
    }
    await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus()]);
  },

  setView: (view) => {
      set((prev) => ({
        view,
        // 切页签清 stash（PRD §6.3 迁移规则）
        stash: view === 'changes' ? null : prev.stash,
        // 变更视图不显示分支选择框 → 顺手把菜单收掉
        menu: view === 'changes' && prev.menu?.kind === 'branchFilter' ? null : prev.menu,
        // v0.3.1：离开「变更」视图 → 预览目标失效（历史视图的详情面板不该还挂着文件预览）
        previewTarget: view === 'changes' ? prev.previewTarget : null,
      }));

      /*
       * 兜底：切回历史时，「当前分支」筛选器的锚点可能已经跟不上 HEAD
       * （提交 / 撤销 / revert / 快进之后 HEAD 已前移，而锚点还停在旧提交）。
       * 这里补一次刷新，把新提交查回来。
       *
       * `!headInLog` 这一条与 `currentRev` 同一口径：锚点**故意**落后于 HEAD 的场景
       * （重置回列表里的老提交）不该触发补刷 —— 列表本来就是对的，
       * 补刷一次只会白发一条 `get_log`（而且新口径下 rev 还是同一个锚点，结果完全一样）。
       *
       * - 不 await：切页签必须立刻完成，刷新在后台跑；
       * - 不清 `log`：加载期间保留旧行，回来再整体替换，避免闪白；
       * - `reloadLog` 自带单飞，和调用方刚发起的那次查询不会重复请求。
       */
      if (view === 'history') {
        const { filter, repo } = get();
        if (
          filter !== null &&
          filter.short === 'current' &&
          repo !== null &&
          filter.hash !== repo.headHash &&
          !headInLog(get())
        ) {
          void get().reloadLog();
        }
      }
    },

    setFilter: (filter) => {
      set({ filter, menu: null });
      void get().reloadLog({ rev: filter === null ? null : filter.hash, q: get().q.trim() === '' ? null : get().q.trim() });
    },

    revealCommit: async (hash, tagName) => {
      if (hash === '' || get().repo === null) {
        return;
      }
      set({ view: 'history' });
      if (!get().log.some((commit) => commit.hash === hash)) {
        // 更老的标签不在当前列表里：以它为起点重拉，列表第一行就是它
        set({ filter: { kind: 'tag', name: tagName, hash }, menu: null });
        await get().reloadLog({ rev: hash, q: null });
      }
      await get().selectCommit(hash);
      // 标签跳转是「去读那一段」，不是「当前位置变了」→ 居中 + 不播落点动画
      set({ revealHash: hash, revealAlign: 'center' });
    },

    setQuery: (q) => {
      set({ q });
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
      }
      // 300ms 防抖：连续键入只发一次 get_log
      searchTimer = setTimeout(() => {
        searchTimer = null;
        void get().reloadLog({ q: q.trim() === '' ? null : q.trim() });
      }, 300);
    },

    setSideQuery: (q) => {
      set({ sideQ: q });
    },

    setFold: (path, section, folded) => {
      const state = get();
      const current = state.fold[path] ?? {};
      if (current[section] === folded) {
        return;
      }
      set({
        fold: { ...state.fold, [path]: { ...current, [section]: folded } },
      });
    },

    markStale: (path) => {
      const state = get();
      const key = state.openTabs.find((tab) => sameRepo(tab, path)) ?? path;
      const meta = state.tabMeta[key];
      if (meta === undefined) {
        return;
      }
      // v0.9：详情缓存与「上次 full 时刻」一并失效 —— 在别的仓库里写完之后，
      // 这个仓库的提交详情 / 贮藏详情都可能已经不对了，切回来必须重拉。
      get().invalidateDetails(key);
      if (meta.stale === true) {
        return;
      }
      set({ tabMeta: { ...get().tabMeta, [key]: { ...meta, stale: true } } });
    },

    setOverlay: (overlay) => {
      set({ overlay });
    },

    setMenu: (menu) => {
      set({ menu });
    },

    setProgress: (progress) => {
      if (progress === null) {
        set({ progress: null });
        return;
      }
      /*
       * 在这里统一算 `overall`，而不是让每个消费端自己算：
       * ① 它需要「上一次的值」才能单调化，只有 store 拿得到；
       * ② 算错了就是进度条倒退，那是最容易被用户当成 bug 的现象。
       */
      const prev = get().progress;
      set({ progress: { ...progress, overall: nextOverall(progress, prev) } });
    },

    markSwitchSeen: (epoch) => {
      // 只前进不后退：见接口上的说明
      if (epoch > get().switchSeen) {
        set({ switchSeen: epoch });
      }
    },

    setMsg: (msg) => {
      set({ msg });
    },

    setActiveFile: (path) => {
      set({ activeFile: path });
    },

    /* ============================== 偏好 ============================== */

    setUpdateProgress: (progress) => {
      set({ updateProgress: progress });
    },

    setUpdateInfo: (info) => {
      set({ updateInfo: info });
    },

    setPref: (key, value) => {
      const state = get();
      const next: UiPrefs = { ...state.prefs, [key]: value };
      if (key === 'cols') {
        next.cols = value as ColWidths;
      }
      const resolvedNext = resolveTheme(next.theme, state.systemDark);
      saveUiPrefs(next);
      set({
        prefs: next,
        resolvedTheme: resolvedNext,
        theme: resolvedNext,
        cols: key === 'cols' ? (value as ColWidths) : state.cols,
        // `pushAfter` 在 store 里只是偏好的镜像：设置页与变更区共用同一份真相
        pushAfter: key === 'pushAfter' ? (value as boolean) : state.pushAfter,
      });
      applyPrefsToDom(next, resolvedNext);
    },

    resetPrefs: () => {
      const defaults = cloneDefaults();
      const resolvedNext = resolveTheme(defaults.theme, get().systemDark);
      saveUiPrefs(defaults);
      set({
        prefs: defaults,
        resolvedTheme: resolvedNext,
        theme: resolvedNext,
        cols: { ...defaults.cols },
        pushAfter: defaults.pushAfter,
      });
      applyPrefsToDom(defaults, resolvedNext);
      // 私钥也是「偏好」的一部分：回默认 = 取消注入，回到系统的 ~/.ssh 查找
      void ipc.setSshKey('').catch(() => undefined);
      // Git 路径同理：回默认 = 走 PATH
      void ipc.setGitPath('').catch(() => undefined);
      get().pushToast('ok', '已恢复默认设置');
    },

    toggleTheme: () => {
      const state = get();
      /*
       * 三套主题轮流走：深色 → 浅色（石墨）→ 暖沙 → 深色。
       *
       * 原来是 dark/light 二元翻转；加了第三套之后如果还只翻两档，暖沙就永远
       * 按不出来（快捷键是唯一不进设置的入口）。`indexOf` 返回 -1 时取 0，
       * 落回深色，不会因为将来再多一档就越界。
       */
      const order: ResolvedTheme[] = ['dark', 'light', 'warm'];
      const next: Theme = order[(order.indexOf(state.resolvedTheme) + 1) % order.length] ?? 'dark';
      const label = next === 'dark' ? '已切到深色' : next === 'warm' ? '已切到暖沙' : '已切到浅色';
      get().setPref('theme', next);
      get().pushToast('info', label, '需要跟随系统就去 设置 → 外观 选「自动」');
    },

    setCols: (cols) => {
      set({ cols: { ...cols } });
    },

    persistCols: () => {
      const state = get();
      const next: UiPrefs = { ...state.prefs, cols: { ...state.cols } };
      saveUiPrefs(next);
      set({ prefs: next });
    },

    resetCol: (key) => {
      const state = get();
      const next: ColWidths = { ...state.cols };
      if (key === 'desc' || key === 'graph') {
        // 这两列没有"默认值"，删掉即回到 CSS 兜底
        delete next[key];
      } else if (key === 'hash') {
        next.hash = COL_DEFAULT.hash;
      } else if (key === 'time') {
        next.time = COL_DEFAULT.time;
      } else {
        next.author = COL_DEFAULT.author;
      }
      set({ cols: next });
      const prefsNext: UiPrefs = { ...state.prefs, cols: { ...next } };
      saveUiPrefs(prefsNext);
      set({ prefs: prefsNext });
    },

    resetCols: () => {
      const state = get();
      const next: ColWidths = {
        hash: COL_DEFAULT.hash,
        author: COL_DEFAULT.author,
        time: COL_DEFAULT.time,
      };
      set({ cols: next });
      const prefsNext: UiPrefs = { ...state.prefs, cols: { ...next } };
      saveUiPrefs(prefsNext);
      set({ prefs: prefsNext });
    },

    /* ============================== S-29 暂存区 ============================== */
    /*
     * 契约：`stage_file / unstage_file / stage_all / unstage_all` 都**直接返回最新 StatusSnapshot**，
     * 所以这里只 `applyStatus`，绝不再刷 refs / log（§A6-2 最小重拉：暂存不改提交历史）。
     */

    stageFile: async (change) => {
      const { repo, pendingStage } = get();
      if (repo === null || pendingStage !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ pendingStage: change.path });
      try {
        const snapshot = await ipc.stageFile(target, change.path);
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().applyStatus(snapshot);
        bumpPreview();
      } catch (e) {
        failWith(asAppError(e), `暂存 ${change.path} 失败`);
      } finally {
        set({ pendingStage: null });
      }
    },

    unstageFile: async (change) => {
      const { repo, pendingStage } = get();
      if (repo === null || pendingStage !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ pendingStage: change.path });
      try {
        const snapshot = await ipc.unstageFile(target, change.path);
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().applyStatus(snapshot);
        bumpPreview();
      } catch (e) {
        failWith(asAppError(e), `取消暂存 ${change.path} 失败`);
      } finally {
        set({ pendingStage: null });
      }
    },

    stageAllFiles: async () => {
      const { repo, pendingStage } = get();
      if (repo === null || pendingStage !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ pendingStage: BULK_MARK });
      try {
        const before = get().status?.unstagedCount ?? 0;
        const snapshot = await ipc.stageAll(target);
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().applyStatus(snapshot);
        bumpPreview();
        get().pushToast('ok', `已暂存 ${before} 个文件`, '现在可以提交了');
      } catch (e) {
        failWith(asAppError(e), '全部暂存失败');
      } finally {
        set({ pendingStage: null });
      }
    },

    unstageAllFiles: async () => {
      const { repo, pendingStage } = get();
      if (repo === null || pendingStage !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ pendingStage: BULK_MARK });
      try {
        const before = get().status?.stagedCount ?? 0;
        const snapshot = await ipc.unstageAll(target);
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().applyStatus(snapshot);
        bumpPreview();
        get().pushToast('info', '已全部取消暂存', `${before} 个改动仍保留在工作区`);
      } catch (e) {
        failWith(asAppError(e), '全部取消暂存失败');
      } finally {
        set({ pendingStage: null });
      }
    },

    /* ------------------- v0.3：多选 / 批量 / 放弃 / 贮藏 / 忽略 ------------------- */

    selectChange: (path, mode, orderOverride) => {
      const state = get();
      /*
       * v1.2.12：`range` 的切片顺序必须是**屏幕上实际的渲染顺序**。
       * 树视图里目录在前、目录内按名字排、折叠目录的子行不渲染 —— 这些都和平铺口径
       * `visibleOrder` 不同；沿用 `visibleOrder` 会让 Shift 连选选中视觉上不连续的一段。
       * `ChangeList` 把当前可见文件行顺序传进来，这里优先用它；没传（直接调 store）仍走
       * `visibleOrder`。
       */
      const order = mode === 'range' && orderOverride !== undefined ? [...orderOverride] : visibleOrder(state.status);
      /**
       * 预览目标只在**单选**时跟随（v0.3.1）。
       *
       * 多选（toggle / range）时置 null：那是「批量操作」意图，详情面板要回到
       * 「已选中 N 个文件」概览；硬留一个预览目标会让右栏内容与被选中的一批对不上。
       */
      const targetOf = (): PreviewTarget | null => {
        const change = state.status?.changes.find((item) => item.path === path);
        return change === undefined ? null : { path: change.path, staged: change.staged };
      };
      if (mode === 'single') {
        set({ sel: [path], anchor: path, stash: null, activeFile: path, previewTarget: targetOf() });
        return;
      }
      if (mode === 'toggle') {
        const selected = state.sel.includes(path)
          ? state.sel.length > 1
            ? state.sel.filter((item) => item !== path)
            : state.sel
          : [...state.sel, path];
        set({ sel: selected, anchor: path, stash: null, activeFile: path, previewTarget: null });
        return;
      }
      // range：锚点所在下标 … 当前下标（闭区间，按渲染顺序）
      const anchor = state.anchor ?? path;
      const from = order.indexOf(anchor);
      const to = order.indexOf(path);
      if (from < 0 || to < 0) {
        set({ sel: [path], anchor: path, stash: null, activeFile: path, previewTarget: targetOf() });
        return;
      }
      const [start, end] = from <= to ? [from, to] : [to, from];
      set({
        sel: order.slice(start, end + 1),
        stash: null,
        activeFile: path,
        previewTarget: null,
      });
    },

    /**
     * 全选变更列表里的全部文件（v1.2.12）：`Ctrl+A` / `⌘A` 的落点。
     *
     * 顺序走 `visibleOrder`：`sel` 被当成「一批路径」，但它是**平铺渲染顺序**的子序列。
     * `Shift` 连选（`range`）在 `ChangeList` 里会显式传入实际渲染顺序（树视图展开 / 折叠
     * 后的可见行序，v1.2.12），全选本身仍按平铺口径给出全集 —— 两者选中的**集合**相同，
     * 只是阵列顺序不同；后续 Shift 连选以 `anchor`（首行）与实际渲染顺序重新切片。
     *
     * `previewTarget` 置 null：全选是**批量意图**（与 `toggle` / `range` 同一档），
     * 详情面板要回到「已选中 N 个文件」概览，不该停在某个文件的 diff 上。
     *
     * 一个变更文件都没有时**什么都不做**（连 `set` 都不发）：此时按 Ctrl+A 说明用户
     * 想全选别的（空列表没有别的），静默返回即可 —— 不改 `sel` 也就不会把别处
     * 残留的选中清掉。
     */
    selectAllChanges: () => {
      const order = visibleOrder(get().status);
      const first = order[0];
      if (first === undefined) {
        return;
      }
      set({
        sel: order,
        anchor: first,
        stash: null,
        activeFile: first,
        previewTarget: null,
      });
    },

    clearSelection: () => {
      set({ sel: [], anchor: null, previewTarget: null });
    },

    toggleChgView: (pane) => {
      const key = pane === 'unstaged' ? 'changeTreeUnstaged' : 'changeTreeStaged';
      const nextTree = !get().prefs[key];
      /*
       * 从平铺切回树时顺手清掉「根行折叠」标记（v0.9 P2-5）。
       *
       * `CHG_ROOT_PATH` 是树视图专属的哨兵：平铺模式下它既不显示也没法点开，
       * 但会一直躺在 `chgCollapsed` 里 —— 用户切一次平铺再切回来会发现整棵树
       * 还是收起的（只有一行根节点），第一反应是「树坏了」。
       *
       * 只清这一个哨兵：其它目录的折叠记忆是用户真实点出来的，必须保留。
       */
      if (nextTree) {
        const current = get().chgCollapsed[pane];
        if (current.includes(CHG_ROOT_PATH)) {
          set({
            chgCollapsed: {
              ...get().chgCollapsed,
              [pane]: current.filter((item) => item !== CHG_ROOT_PATH),
            },
          });
        }
      }
      // 走 `setPref`：它内部会 `saveUiPrefs`，两个框的开关因此各自记住
      get().setPref(key, nextTree);
    },

    toggleChgDir: (pane, dirPath) => {
      const state = get();
      const current = state.chgCollapsed[pane];
      const next = current.includes(dirPath)
        ? current.filter((item) => item !== dirPath)
        : [...current, dirPath];
      set({ chgCollapsed: { ...state.chgCollapsed, [pane]: next } });
    },

    setChgCollapsed: (pane, paths) => {
      // 去重 + 保持稳定顺序，避免同一批目录以不同顺序反复 set 触发无意义的重渲染
      const next = [...new Set(paths)];
      set({ chgCollapsed: { ...get().chgCollapsed, [pane]: next } });
    },

    stageSelected: async (paths) => {
      const state = get();
      // 目录右键传进来的那批文件；不传就用当前选中
      const list = paths ?? state.sel;
      const repo = state.repo;
      if (repo === null || state.pendingStage !== null || list.length === 0) {
        return;
      }
      const target = repo.path;
      const changes = (state.status?.changes ?? []).filter((change) => list.includes(change.path));
      if (changes.length === 0) {
        return;
      }
      const allStaged = changes.every((change) => change.staged);
      set({ pendingStage: BULK_MARK });
      try {
        /*
         * **一次 IPC 批量**（v0.3.16）：原来是串行逐个调 `stageFile`，每个文件背后
         * 都藏着一次 `git add` + 一次 `git status -uall`。195 个改动的大仓库上
         * 132 个文件 = 260 多个进程，点了就是半分钟没反应。
         *
         * 串行还带来一个隐性代价：每一步都 `applyStatus`，列表被整体重算 132 次
         * （大列表上每帧都是几毫秒到几十毫秒）。批量后只回写一次。
         */
        const paths = changes.map((change) => change.path);
        const snapshot = allStaged
          ? await ipc.unstageFiles(target, paths)
          : await ipc.stageFiles(target, paths);
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().applyStatus(snapshot);
        bumpPreview();
        get().pushToast(
          'ok',
          allStaged ? `已取消暂存 ${changes.length} 个文件` : `已暂存 ${changes.length} 个文件`,
          allStaged ? '它们回到「未暂存」' : '提交时会带上它们',
        );
      } catch (e) {
        failWith(asAppError(e), allStaged ? '取消暂存选中文件失败' : '暂存选中文件失败');
      } finally {
        set({ pendingStage: null });
      }
    },

    unstageSelected: async () => {
      const state = get();
      const repo = state.repo;
      if (repo === null || state.pendingStage !== null || state.sel.length === 0) {
        return;
      }
      const target = repo.path;
      const changes = (state.status?.changes ?? []).filter(
        (change) => change.staged && state.sel.includes(change.path),
      );
      if (changes.length === 0) {
        return;
      }
      set({ pendingStage: BULK_MARK });
      try {
        // 同上：批量取消暂存也走一次 IPC（`git restore --staged -- <paths…>`）
        const snapshot = await ipc.unstageFiles(
          target,
          changes.map((change) => change.path),
        );
        if (!sameRepo(get().activeTab, target)) {
          return;
        }
        get().applyStatus(snapshot);
        bumpPreview();
        get().pushToast('ok', `已取消暂存 ${changes.length} 个文件`, '它们回到「未暂存」');
      } catch (e) {
        failWith(asAppError(e), '取消暂存选中文件失败');
      } finally {
        set({ pendingStage: null });
      }
    },

    discardFiles: async (files) => {
      // P2：这里原先只查 `pendingStage`，会在忙时把 `busy` 覆盖成 restore 再清成 null，
      // 把正在跑的「拉取中」掐灭；后端还会回 BUSY。统一走 `ensureIdle`。
      if (!ensureIdle()) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const state = get();
      const repo = state.repo;
      if (repo === null || files.length === 0) {
        return;
      }
      const target = repo.path;
      // 风险 3：`R`（重命名）状态要把 `origPath` 与 `path` **一起**传给后端
      const expanded: string[] = [];
      for (const path of files) {
        const change = (state.status?.changes ?? []).find((item) => item.path === path);
        if (change?.origPath !== null && change?.origPath !== undefined && change.origPath !== '') {
          if (!expanded.includes(change.origPath)) {
            expanded.push(change.origPath);
          }
        }
        if (!expanded.includes(path)) {
          expanded.push(path);
        }
      }
      set({ busy: { kind: 'restore', label: '放弃更改中…', path: target }, pendingStage: BULK_MARK });
      try {
        const snapshot = await ipc.restoreFiles(target, expanded);
        const discardTitle = `已放弃 ${files.length} 个文件的更改`;
        const discardSub = '文件回到上一次提交时的样子，未跟踪的文件已从磁盘删除';
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null, pendingStage: null });
          finishAwayFrom(target, 'ok', discardTitle, discardSub);
          return;
        }
        get().applyStatus(snapshot);
        // 文件内容被还原 / 未跟踪文件被删除 → 预览必须重取
        bumpPreview();
        set({ sel: [], anchor: null, activeFile: null });
        get().pushToast('ok', discardTitle, discardSub);
      } catch (e) {
        // 风险 3：部分成功时状态可能已变，强制刷一次并提示用户确认
        await get().refreshStatus();
        failWith(asAppError(e), `放弃 ${files.length} 个文件的更改失败`);
      } finally {
        set({ busy: null, pendingStage: null });
      }
    },

    stashSelected: async (paths) => {
      const state = get();
      // 目录右键传进来的那批文件；不传就用当前选中
      const list = paths ?? state.sel;
      const repo = state.repo;
      if (repo === null || state.busy !== null || list.length === 0) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      const current = state.branches.local.find((branch) => branch.isCurrent) ?? null;
      const count = list.length;
      const message = `WIP on ${current?.name ?? 'HEAD'}: ${count} 个文件`;
      set({ busy: { kind: 'stashPaths', label: '贮藏中…', path: target } });
      try {
        await ipc.stashPushPaths(target, [...list], message);
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', `已贮藏 ${count} 个文件`, '在侧栏「贮藏」里可以再弹出');
          return;
        }
        await Promise.all([get().reloadStash(), get().refreshStatus()]);
        // 只有「来自选中」的那次才清空选择；目录右键不该顺手把用户的选择抹掉
        if (paths === undefined) {
          set({ sel: [], anchor: null });
        }
        get().pushToast('ok', `已贮藏 ${count} 个文件`, '在侧栏「贮藏」里可以再弹出');
      } catch (e) {
        failWith(asAppError(e), '贮藏选中文件失败');
      } finally {
        set({ busy: null });
      }
    },

    ignoreFile: async (path) => {
      const state = get();
      const repo = state.repo;
      if (repo === null || state.busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ busy: { kind: 'ignore', label: '忽略中…', path: target } });
      try {
        const snapshot = await ipc.ignorePaths(target, [path], []);
        const ignoreSub = '磁盘文件仍在 · 变更列表里会多出一条待提交的删除，提交后才彻底生效';
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', '已忽略 1 个文件并停止跟踪', ignoreSub);
          return;
        }
        get().applyStatus(snapshot);
        bumpPreview();
        set({ sel: [], anchor: null });
        // P1：真实 git 语义是「索引里删掉 → 变更列表多出一条待提交的删除」，如实说明
        get().pushToast('ok', '已忽略 1 个文件并停止跟踪', ignoreSub);
      } catch (e) {
        failWith(asAppError(e), '忽略文件失败');
      } finally {
        set({ busy: null });
      }
    },

    ignoreExts: async (exts) => {
      const state = get();
      const repo = state.repo;
      if (repo === null || state.busy !== null || exts.length === 0) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      const before = state.status?.changes.length ?? 0;
      set({ busy: { kind: 'ignore', label: '忽略中…', path: target } });
      try {
        const snapshot = await ipc.ignorePaths(target, [], exts);
        const ignoredCount = Math.max(0, before - snapshot.changes.length);
        const extTitle = `已忽略 ${ignoredCount} 个文件并停止跟踪`;
        const extSub = `后缀为 ${exts.join(' / ')} 的文件 · 磁盘文件仍在 · 变更列表里会多出一条待提交的删除，提交后才彻底生效`;
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', extTitle, extSub);
          return;
        }
        get().applyStatus(snapshot);
        bumpPreview();
        set({ sel: [], anchor: null });
        get().pushToast('ok', extTitle, extSub);
      } catch (e) {
        failWith(asAppError(e), '忽略后缀失败');
      } finally {
        set({ busy: null });
      }
    },

    ignoreDir: async (path) => {
      const state = get();
      const repo = state.repo;
      // 空串 = 根行哨兵（忽略仓库根没有意义，菜单已经禁用了，这里再兜一次底）
      if (repo === null || state.busy !== null || path === '') {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      /** `dir` 下（含子目录、含它自己）的变更条数 —— 只用来算 toast 里的数字。 */
      const under = (list: readonly FileChange[], dir: string): number =>
        list.filter((change) => change.path === dir || change.path.startsWith(`${dir}/`)).length;
      const before = under(state.status?.changes ?? [], path);
      set({ busy: { kind: 'ignore', label: '忽略中…', path: target } });
      try {
        const snapshot = await ipc.ignorePaths(target, [path], []);
        const ignored = Math.max(0, before - under(snapshot.changes, path));
        const title = `已忽略目录 ${path}/ 并停止跟踪`;
        const sub = `${ignored > 0 ? `${ignored} 个文件退出索引 · ` : ''}磁盘文件仍在 · 变更列表里会多出一条待提交的删除，提交后才彻底生效`;
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', title, sub);
          return;
        }
        get().applyStatus(snapshot);
        bumpPreview();
        set({ sel: [], anchor: null });
        get().pushToast('ok', title, sub);
      } catch (e) {
        failWith(asAppError(e), '忽略目录失败');
      } finally {
        set({ busy: null });
      }
    },

    /* ============================== S-30 提交 ============================== */

    commitChanges: async (options) => {
      const state = get();
      const repo = state.repo;
      if (repo === null || state.committing || state.busy !== null) {
        return { result: 'skip' } as const;
      }
      if (bgBlocked()) {
        return { result: 'skip' } as const;
      }
      const target = repo.path;
      const staged = (state.status?.changes ?? []).filter((change) => change.staged);
      const message = state.msg.trim();

      // 禁用规则与 R-6 双重校验（按钮 disabled 只是 UI 兜底）
      if (staged.length === 0) {
        state.pushToast('warn', '暂存区为空，先暂存文件才能提交', '在「未暂存」框里点行右侧的「暂存」');
        return { result: 'skip' } as const;
      }
      if (message === '') {
        state.pushToast('warn', '提交信息不能为空', '写一句这次改了什么，例如 feat: 增加分支筛选');
        return { result: 'skip' } as const;
      }
      if (!repo.userConfigured) {
        state.pushToast('warn', '请先配置 Git 用户名与邮箱', '在终端执行 git config --global user.name / user.email');
        return { result: 'skip' } as const;
      }
      // R-4：游离 HEAD 上提交前先确认（提交会丢失分支归属）
      if (repo.detached && options?.confirmedDetached !== true) {
        state.setOverlay({ kind: 'detachedCommit' });
        // 用户在弹窗里确认后会再调一次（`confirmedDetached: true`），这一轮不算提交
        return { result: 'skip' } as const;
      }

      set({ busy: { kind: 'commit', label: '提交中…', path: target }, committing: true });
      let result: CommitResult | null = null;
      try {
        result = await ipc.commit(target, message);
      } catch (e) {
        const error = asAppError(e);
        set({ busy: null, committing: false });
        failWith(error, '提交失败');
        return { result: 'fail', error } as const;
      }
      if (result === null) {
        set({ busy: null, committing: false });
        return { result: 'skip' } as const;
      }

      // 提交成功：立刻清空输入框，避免二次提交同一段信息
      set({ msg: '', committing: false });
      if (!sameRepo(get().activeTab, target)) {
        // 结果不丢：标 stale + 带仓库名的 toast（此时拿不到目标仓库最新的 ahead，
        // 所以副文案用中性说明，切回去会立刻刷新出准确数字）
        set({ busy: null });
        finishAwayFrom(
          target,
          'ok',
          `已提交 ${result.filesCommitted} 个文件`,
          '已切到别的仓库 · 切回该标签会自动刷新',
        );
        return { result: 'ok', hash: result.hash, files: result.filesCommitted } as const;
      }
      // §A6-3：commit → refresh_repo + log + status + refs
      try {
        const snapshot = await ipc.refreshRepo(target);
        if (sameRepo(get().activeTab, target)) {
          get().applyRepo(snapshot);
        }
      } catch {
        /* 概览刷新失败不影响提交结果，下方各片仍会重拉 */
      }
      await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus(), get().reloadStash()]);
      set({ busy: null });
      // 提交成功 → 详情缓存（可能正显示旧 HEAD 的详情）失效
      get().invalidateDetails(target);

      const current = get().branches.local.find((branch) => branch.isCurrent) ?? null;
      const ahead = current?.ahead ?? 0;
      if (options?.quiet !== true) {
        get().pushToast(
          'ok',
          `已提交 ${result.filesCommitted} 个文件`,
          ahead > 0 ? `提交 ≠ 已上传 · 还有 ${ahead} 个提交未推送` : '提交 ≠ 已上传',
        );
      }

      /*
       * 「提交后立即推送」：提交成功后自动推一次（失败会自己蹦弹窗，不影响已完成的提交）。
       * v0.3.17：把结局一并回传 —— B 支动效据此决定是「把按钮收回常态」还是
       * 「数字回原值 + 泛红」，不必自己去猜一轮。
       */
      let pushed: PushOutcome | undefined;
      if (get().pushAfter && repo.hasRemote) {
        pushed = await get().syncPush();
      }

      /*
       * v0.4.4：提交成功后**视图一律原地不动**（用户报的 bug：提交完被自动甩到历史）。
       *
       * 原先的口径是「还有未暂存就留在变更页，工作区全干净才 `setView('history')` 并
       * `selectCommit(hash)`」（当时的「决策④」）。理由是「提交完让你在历史里看到新提交」，
       * 实际体验反过来：用户正看着剩下的暂存 / 未暂存，视图被拽走还得自己点回来。
       * 所以整个分支删掉 —— 不论是否还有未暂存、不论 `pushAfter` 是否跟着推送、
       * 不论动效走了哪一支，都不再切视图。
       *
       * `selectCommit` 也一起去掉：在变更视图里选中一条历史提交，只会让右侧详情面板
       * 指向用户此刻不该看的东西（他要看的是剩下的改动）。
       */
      return { result: 'ok', hash: result.hash, files: result.filesCommitted, pushed } as const;
    },

    setPushAfter: (value) => {
      // 偏好是唯一真相：走 setPref（当场写 localStorage + 同步镜像），
      // 不再只改内存里的 `pushAfter` —— 否则重启后开关会跳回设置页里的旧值。
      get().setPref('pushAfter', value);
    },

    /* ============================== S-31 同步 ============================== */

    /**
     * 拉取（v0.2.5：主按钮「拉取」= 只拉当前分支；`allBranches` = 菜单里的「获取更新」）。
     *
     * 两条路径共用同一段主干：
     * - `pull --ff-only` 当前分支 → 刷新数据 → toast；
     * - 只有 `allBranches` 才在**后台**顺带更新其他分支（v0.3.1 的「获取更新」语义）。
     *
     * pull 失败时**不进入后台**：主干都没更新成功，再去动旁支只会让失败信息更难解释。
     * 唯一例外是 v1.2.11 的 `NO_UPSTREAM` + `allBranches`：那时「获取更新」里真正安全的
     * 那一半（fetch + 快进旁支）跟当前分支的上游毫无关系，所以改走 `runFetchOnlyUpdate`
     * 把它做完 —— 既不加后台那一层，也不弹决策框。
     */
    syncPull: async (options) => {
      const allBranches = options?.allBranches === true;
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return 'skip' as const;
      }
      if (bgBlocked()) {
        return 'skip' as const;
      }
      const target = repo.path;
      if (!repo.hasRemote) {
        get().pushToast('warn', '这个仓库没有配置远程地址', '拉取、推送都需要先添加 remote');
        return 'skip' as const;
      }
      // 开工先清掉上一轮的残值：`progress` 是全局单例，不清的话第二次拉取会先闪
      // 一下上一轮的「解析增量 100%」（旧 tick 还挂在 store 里，宽度瞬间是满的）。
      // 清在 `set({ busy })` **之前**：反过来的话会有一帧「busy 是本轮、进度是上轮」。
      get().setProgress(null);
      set({ busy: { kind: 'pull', label: allBranches ? '更新中' : '拉取中', path: target } });
      try {
        const outcome = await ipc.pull(target);
        /*
         * v0.3.3：远端被 force push 改写时，本地表现为「领先远端」、pull 返回
         * 「已经是最新的」—— 一切看起来都正常，但别人被抹掉的提交本地永远拿不到了。
         *
         * 这条事实**只有拉取这一瞬间抓得到**（`git pull` 内部的 fetch 会覆盖旧值），
         * 所以它不该塞进一次性的 toast，而是落到状态栏常驻，直到下次拉取确认正常。
         */
        const rewritten = outcome.rewrittenRefs ?? [];
        set((prev) => {
          if (rewritten.length > 0) {
            return { remoteRewrite: { path: target, refs: rewritten } };
          }
          // 只清自己这个仓库的旧标记：别的仓库的告警不归这次拉取管
          return prev.remoteRewrite !== null && sameRepo(prev.remoteRewrite.path, target)
            ? { remoteRewrite: null }
            : {};
        });
        // §A6-3：pull → refresh_repo + refs + log + status
        const snapshot = await ipc.refreshRepo(target);
        const pulled = outcome.commitCount > 0;
        /*
         * v0.3.3：`commitCount === 0` 有两种含义，后端那句「已经是最新的」只覆盖了其中一种。
         *
         * 本地领先时远端确实没有新提交，但「已经是最新的」会让用户以为同步完了 ——
         * 实际还有 N 个提交在本地没推上去。拉取不推送，这件事必须在结果里说出来，
         * 否则用户会以为「我拉过了，别人就能看到」。
         */
        const aheadNow = get().branches.local.find((branch) => branch.isCurrent)?.ahead ?? 0;
        const title = pulled
          ? outcome.message !== ''
            ? outcome.message
            : `已更新 ${outcome.commitCount} 个提交`
          : aheadNow > 0
            ? '远端没有新提交，本地还有没推的'
            : outcome.message !== ''
              ? outcome.message
              : '已经是最新的';
        const sub = pulled
          ? '快进合并，没有冲突'
          : aheadNow > 0
            ? `本地 ${aheadNow} 个提交还没推送`
            : '远端没有新提交';
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          get().setProgress(null);
          finishAwayFrom(target, pulled ? 'ok' : 'info', title, sub);
          // 用户已经切走：后台更新照跑（它自己会按 activeTab 决定要不要写数据片）
          if (allBranches) {
            void runBackgroundUpdateAll(target);
          }
          // 用户已经切走：动效没法在别人的仓库上演，按「没发生」处理
          return 'skip' as const;
        }
        get().applyRepo(snapshot);
        await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus()]);
        set({ busy: null });
        get().setProgress(null);
        get().pushToast(pulled ? 'ok' : 'info', title, sub);
        // fetch 会带回新 tag → 远端集合可能变了
        void get().refreshRemoteTags();
        // v0.3.18：落后数 / 能不能快进都变了 → 推送按钮那行字要跟着换
        void get().loadPushCtx();
        // 顺序要求：先落数据、先放手 busy、先给主干的结果，再进后台
        if (allBranches) {
          void runBackgroundUpdateAll(target);
        }
        return pulled ? ('ok' as const) : ('skip' as const);
      } catch (e) {
        const err = asAppError(e);
        /*
         * v1.2.11：「获取更新」（`allBranches`）遇 `NO_UPSTREAM` → **不弹决策框**，降级成
         * 「只获取」。当前分支没有有效上游时，`git pull --ff-only` 必然拒绝，但那条
         * 「获取更新」里**真正安全**的部分（`fetch --all --prune` + 快进旁支）一点都不受影响 ——
         * 拿它去拦用户、还要求他当场做写操作决策，是这一轮要修的 bug。
         * 详见 `runFetchOnlyUpdate`。
         *
         * 注意这里**故意不清 `busy`**：降级路径还要再发一次 IPC，清早了按钮就变回可点、
         * 连点两次会并发两条 fetch。`busy` 由降级路径自己收尾。
         *
         * 主按钮「拉取」/ 合并更新 / 变基更新**不走这条**：它们是写语义（会改当前分支），
         * 遇 `NO_UPSTREAM` 仍由决策框把「关联 / 重建」摆给用户选。
         */
        if (allBranches && err.code === 'NO_UPSTREAM') {
          return runFetchOnlyUpdate(target);
        }
        set({ busy: null });
        get().setProgress(null);
        /*
         * 先问一句「有没有路可选」：
         * - 有（分叉 / 工作区挡住 / 停在中间态 / 上游失效）→ 打开决策框，把路摆在用户面前；
         * - 没有（认证失败、超时、git 报错）→ 仍走 `failWith` 的普通提示。
         *
         * 顺序不能反：`failWith` 对 DIVERGED 会弹一个只写着「打开终端」的错误框，
         * 那个框一旦先弹出来，决策框就被压在下面了。
         */
        const blocked = await pullBlockedOf(err);
        if (blocked === null) {
          failWith(err, allBranches ? '更新失败' : '拉取失败');
        } else {
          get().setOverlay({ kind: 'pullBlocked', info: blocked });
        }
        await get().refreshStatus();
        return 'fail' as const;
      }
    },

    /**
     * 变基更新：`git pull --rebase` —— 把本地提交重放到远端最新之上，历史保持线性。
     *
     * 三处与 `syncPull` 有意不同，都是「变基」这个动作本身决定的：
     * 1. **已跟踪的改动必须先清掉**：git 在有未提交改动时直接拒绝（`cannot pull with rebase`），
     *    所以这里先拦一道、不发 IPC —— 省一次网络往返，也免得用户对着英文报错猜原因。
     *    注意这里**不把未跟踪文件算脏**（与 `runHistoryOp` 那套故意不同），理由见下方判据注释；
     * 2. **冲突不是普通失败**：`OPERATION_CONFLICT` 会把仓库留在 rebase 中间态，
     *    界面必须先刷成真实状态（冲突文件出现在「未暂存」里），再把「怎么继续 / 怎么放弃」
     *    由后端 message 原样讲给用户（那句话里带着 `git rebase --continue` / `--abort`）；
     * 3. **详情缓存必须失效**：变基改写了本地提交的 hash，缓存里的旧 hash 已经不存在。
     *
   * busy 的 kind 仍用 `'pull'`：进度事件（后端也是 `"pull"`）复用拉取按钮那套渲染，
   * 按钮上的文案由 `label` 变成「变基中」（v0.3.1：同批去掉句尾省略号 ——
   * 它就显示在那颗拉取按钮上，属于「按钮忙碌文案」这条线）。
     */
    syncPullRebase: async () => {
      const state = get();
      const repo = state.repo;
      if (repo === null || state.busy !== null) {
        return 'skip' as const;
      }
      if (bgBlocked()) {
        return 'skip' as const;
      }
      const target = repo.path;
      if (!repo.hasRemote) {
        state.pushToast('warn', '这个仓库没有配置远程地址', '变基更新需要先添加 remote');
        return 'skip' as const;
      }
      // git 只拒绝**已跟踪**改动的变基（`cannot pull with rebase`）；只有未跟踪文件时
      // 它 exit 0 照常成功（草稿文件原样留着），所以这里也只算已跟踪的改动。
      //
      // 判据与 `runHistoryOp`（回滚 / 检出 / 拣选那套）**故意不同**：那边把未跟踪文件
      // 也算「脏」，因为那些动作会覆盖/带走它们；变基不碰未跟踪文件，用同一把尺子会
      // 让「仓库里躺一个草稿」直接废掉这个功能。
      //
      // `status === 'A' && !staged` 就是「未跟踪」的标记：porcelain v2 的 `?` 记录解析时
      // 走 `FileChange::new(path, "A", false)`（见 `parse/porcelain_v2.rs`），
      // 而已 `git add` 过的新文件是 `staged = true`，两者必须分开。
      const trackedChanges = (state.status?.changes ?? []).filter(
        (change) => change.status !== 'A' || change.staged,
      );
      if (trackedChanges.length > 0) {
        state.pushToast('warn', '先提交或贮藏这些改动再变基', '工作区有未提交的改动，git 会拒绝变基');
        return 'skip' as const;
      }

      // 与 `syncPull` 同款：先清上一轮的 tick，再挂 busy（否则会闪上一轮的满格进度）
      get().setProgress(null);
      set({ busy: { kind: 'pull', label: '变基中', path: target } });
      try {
        const outcome = await ipc.pullRebase(target);
        // §A6-3：pull → refresh_repo + refs + log + status
        const snapshot = await ipc.refreshRepo(target);
        const changed = outcome.updatedCount > 0 || outcome.commitCount > 0;
        const title = outcome.message !== '' ? outcome.message : changed ? '变基完成' : '已经是最新的';
        // 副文案要跟着「这次到底发生了什么」走：纯快进时根本没有提交被重放，
        // 说「本地提交已叠到远端之上」是错话（用户本地一个提交都没有）。
        const sub = !changed
          ? '远端没有新提交，本地也没有需要重放的提交'
          : outcome.commitCount > 0
            ? '远端新提交已拉回，历史保持线性'
            : '本地提交已叠到远端最新之上，历史保持线性';
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          get().setProgress(null);
          // 变基换了 hash → 目标仓库的详情缓存必然过期
          get().invalidateDetails(target);
          finishAwayFrom(target, changed ? 'ok' : 'info', title, sub);
          // 用户已经切走：动效没法在别人的仓库上演，按「没发生」处理
          return 'skip' as const;
        }
        get().applyRepo(snapshot);
        await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus()]);
        set({ busy: null });
        get().setProgress(null);
        get().invalidateDetails(target);
        get().pushToast(changed ? 'ok' : 'info', title, sub);
        // pull 会带回新 tag → 「仅本地」的答案可能变了
        void get().refreshRemoteTags();
        return changed ? ('ok' as const) : ('skip' as const);
      } catch (e) {
        const err = asAppError(e);
        set({ busy: null });
        // 失败 / 冲突都在这一个出口收掉进度：两种情况都是「本轮结束了」
        get().setProgress(null);
        if (err.code === 'OPERATION_CONFLICT' || err.code === 'WORKTREE_DIRTY') {
          // 冲突：现场是用户的（本地提交已被摘下来重放了一半），不自动 abort，
          // 只把界面刷成真实状态 + 把下一步命令原样告诉他
          if (sameRepo(get().activeTab, target)) {
            await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus()]);
            /*
             * 冲突时**必须**再探一次中间态，否则界面停在原处：
             * `refreshStatus` 只写工作区读数，不碰 `opState` / `view`（见 `applyStatus`），
             * 于是「变基中」既没有冲突视图，也没有状态栏那颗回程按钮 —— 用户点完
             * 「变基更新」只看到一条「仓库停在半路」的 toast，还得自己找路进冲突视图。
             * 这与 `runHistoryOp` 的冲突分支同一个口径（那边写着「命中就直接切进冲突视图，
             * 用户不用自己去『变更』里找那几个 U 文件」），两处不该有两种结局。
             */
            await get().refreshOpState();
          }
          const conflict = err.code === 'OPERATION_CONFLICT';
          get().pushToast(
            'warn',
            conflict ? '变基遇到冲突，仓库停在半路' : '先提交或贮藏这些改动再变基',
            err.message,
          );
          // 停在半路**不是失败**：卡片不该飞、按钮也不该泛红，由冲突视图接管
          return 'skip' as const;
        }
        failWith(err, '变基更新失败');
        await get().refreshStatus();
        return 'fail' as const;
      }
    },

    /**
     * 合并更新：`git pull --no-rebase` —— 真合并，本地提交的 hash 一个都不变。
     *
     * 与 `syncPullRebase` 的差异只有两处，都由「合并」这个动作本身决定：
     * 1. **没有脏工作区预检**：合并允许工作区有改动，只要这些文件这次没被远端碰到
     *    （变基则是「有一点未提交改动就整体拒绝」）。多拦一道只会把能成功的操作挡掉，
     *    真正挡住时后端回 `WORKTREE_DIRTY`，界面按同一套提示处理；
     * 2. **冲突的收尾说法不同**：合并没有 `--continue`，解决完直接 `git commit`。
     *    这句话由后端 message 原样带给用户，这里只负责把界面刷成真实状态
     *    （冲突文件出现在「未暂存」里 + 状态栏认出 merging）。
     *
     * busy 的 kind 仍用 `'pull'`：进度事件（后端也是 `"pull"`）复用拉取按钮那套渲染，
     * 按钮上的文案是「合并中」。
     */
    syncPullMerge: async () => {
      const state = get();
      const repo = state.repo;
      if (repo === null || state.busy !== null) {
        return 'skip' as const;
      }
      if (bgBlocked()) {
        return 'skip' as const;
      }
      const target = repo.path;
      if (!repo.hasRemote) {
        state.pushToast('warn', '这个仓库没有配置远程地址', '合并更新需要先添加 remote');
        return 'skip' as const;
      }

      // 与 `syncPull` 同款：先清上一轮的 tick，再挂 busy（否则会闪上一轮的满格进度）
      get().setProgress(null);
      set({ busy: { kind: 'pull', label: '合并中', path: target } });
      try {
        const outcome = await ipc.pullMerge(target);
        // §A6-3：pull → refresh_repo + refs + log + status
        const snapshot = await ipc.refreshRepo(target);
        const changed = outcome.updatedCount > 0 || outcome.commitCount > 0;
        const title = outcome.message !== '' ? outcome.message : changed ? '合并完成' : '已经是最新的';
        // 副文案不重复标题里已经说过的「生成了一条合并提交」，只补一句形态说明：
        // 合并与快进在这句话上都成立 —— 快进时本地本来就没有提交可动。
        const sub = !changed
          ? '远端没有新提交，本地也没有需要合并的提交'
          : outcome.commitCount > 0
            ? '远端新提交已拉回，本地提交原样保留'
            : '本地提交已合到远端最新之上';
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          get().setProgress(null);
          finishAwayFrom(target, changed ? 'ok' : 'info', title, sub);
          // 用户已经切走：动效没法在别人的仓库上演，按「没发生」处理
          return 'skip' as const;
        }
        get().applyRepo(snapshot);
        await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus()]);
        set({ busy: null });
        get().setProgress(null);
        get().pushToast(changed ? 'ok' : 'info', title, sub);
        // pull 会带回新 tag → 「仅本地」的答案可能变了
        void get().refreshRemoteTags();
        return changed ? ('ok' as const) : ('skip' as const);
      } catch (e) {
        const err = asAppError(e);
        set({ busy: null });
        get().setProgress(null);
        if (err.code === 'OPERATION_CONFLICT' || err.code === 'WORKTREE_DIRTY') {
          // 冲突：现场是用户的（MERGE_HEAD 还挂着，等他解决完提交），不自动 abort，
          // 只把界面刷成真实状态 + 把下一步命令原样告诉他
          if (sameRepo(get().activeTab, target)) {
            await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus()]);
            // 与 `syncPullRebase` 同一条理由：只有 `refreshOpState` 会把视图切进
            // 冲突视图（`refreshStatus` 只管工作区读数），缺了它用户会被留在历史列表上
            await get().refreshOpState();
          }
          const conflict = err.code === 'OPERATION_CONFLICT';
          get().pushToast(
            'warn',
            conflict ? '合并遇到冲突，仓库停在半路' : '先提交或贮藏这些改动再合并',
            err.message,
          );
          // 停在半路**不是失败**：卡片不该飞、按钮也不该泛红，由冲突视图接管
          return 'skip' as const;
        }
        failWith(err, '合并更新失败');
        await get().refreshStatus();
        return 'fail' as const;
      }
    },

    syncPush: async () => {
      const state = get();
      const repo = state.repo;
      if (repo === null || state.busy !== null) {
        return 'skip';
      }
      if (bgBlocked()) {
        return 'skip';
      }
      const target = repo.path;
      if (!repo.hasRemote) {
        state.pushToast('warn', '这个仓库没有配置远程地址', '推送到远端需要先添加 remote');
        return 'skip';
      }
      const current = state.branches.local.find((branch) => branch.isCurrent) ?? null;
      const ahead = current?.ahead ?? 0;
      const noUpstream = current !== null && current.upstream === null;
      /*
       * 上游已失效（配置还在、远端那条分支被删 / 改名）时 `%(upstream:track)` 一律报
       * `0/0` —— 那个 0 是「查不到」，不是「没有需要推送的提交」。判据必须取后端的
       * `push_context`（它的 `upstreamDeleted` 是按「本地有没有 refs/remotes/<upstream>」
       * 定的），并且核对这份上下文确实是这个仓库的：拿 A 仓库的上下文放行 B 仓库的推送
       * 是另一场事故。
       *
       * 少了这一条，工具栏在 `upstreamDeleted` 态写着「发布分支」，点下去却只弹一句
       * 「没有需要推送的提交」—— `ahead` 恒为 0、`upstream` 又非 null，
       * 两道判据（`!noUpstream && ahead === 0`）全都落在「不用推」那一侧。
       */
      const upstreamGone =
        state.pushCtx !== null &&
        state.pushCtx.state === 'upstreamDeleted' &&
        sameRepo(state.pushCtxPath, target);
      // 首次推送（无 upstream）即使 ahead=0 也要推，以便建立跟踪关系（R-5）
      if (!noUpstream && !upstreamGone && ahead === 0) {
        state.pushToast('info', '没有需要推送的提交', '本地已和远端一致');
        return 'skip';
      }

      // 与拉取同款：开工先清上一轮的 tick，再挂 busy
      get().setProgress(null);
      set({ busy: { kind: 'push', label: '推送中', path: target } });
      try {
        const outcome = await ipc.push(target);
        // §A6-3：push → refresh_repo + refs（不改工作区状态）
        const snapshot = await ipc.refreshRepo(target);
        const pushedCount = outcome.commitCount > 0 ? outcome.commitCount : ahead;
        const pushTitle = outcome.message !== '' ? outcome.message : `已推送 ${pushedCount} 个提交`;
        const pushSub = outcome.upstreamCreated
          ? `已关联上游 ${current?.upstream ?? '（首次推送）'}`
          : '同事现在可以看到';
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          get().setProgress(null);
          finishAwayFrom(target, 'ok', pushTitle, pushSub);
          return 'ok';
        }
        get().applyRepo(snapshot);
        // push 也会改变「哪些提交已在上游」：日志里的 unpushed 标记由后端按
        // `rev-list <ref> --not <upstream>` 算出来，不重新拉一次日志就会一直挂着「未推送」底色
        await Promise.all([get().reloadRefs(), get().reloadLog()]);
        set({ busy: null });
        get().setProgress(null);
        // 推送可能把本地 tag 送上去 → 「仅本地」的答案可能变了
        void get().refreshRemoteTags();
        // v0.3.18：首推会建 upstream（`newBranch` → `synced`），按钮文案整个换一套
        void get().loadPushCtx();
        const upstream = get().branches.local.find((branch) => branch.isCurrent)?.upstream ?? null;
        get().pushToast('ok', pushTitle, outcome.upstreamCreated
          ? `已关联上游 ${upstream === null ? '（首次推送）' : upstream}`
          : pushSub);
        return 'ok';
      } catch (e) {
        const err = asAppError(e);
        set({ busy: null });
        get().setProgress(null);
        /*
         * R-11 闭环（v0.3.4）：认证失败时先记下「刚才推的是哪个仓库」，弹窗里的
         * 「登录 / 重试」才有东西可重跑。两种认证失败都记 ——
         * `AUTH_REQUIRED`（填令牌就能继续）、`SSH_AUTH_REQUIRED`（换完钥匙点「重试」）。
         */
        if (err.code === 'AUTH_REQUIRED' || err.code === 'SSH_AUTH_REQUIRED') {
          set({ authRetry: { action: 'push', repo: target } });
        }
        // R-7：NON_FAST_FORWARD 走弹窗（主按钮「先拉取（--ff-only）」），绝不 toast「已推送」
        failWith(err, '推送被拒绝');
        await get().reloadRefs();
        return 'fail';
      }
    },

    /**
     * 登录 / 换钥匙之后，重跑刚才因认证失败中断的那次推送（v0.3.4）。
     *
     * 三条判断按顺序：
     * 1. 没有待重试的记录 → 什么都不做（用户可能只是关掉了弹窗又点了「重试」）；
     * 2. **先清空再重跑**：`syncPush` 自己失败时会重新写回，不能让它读到旧记录；
     * 3. 用户已经切到别的标签 → 不重跑。`syncPush` 用的是当前打开的仓库，
     *    在这里替他推另一个仓库，等于把「登录 A 仓库」的意图执行到 B 仓库上。
     */
    retryAfterAuth: async () => {
      const retry = get().authRetry;
      set({ authRetry: null });
      if (retry === null || retry.action !== 'push') {
        return;
      }
      if (!sameRepo(get().activeTab, retry.repo)) {
        return;
      }
      await get().syncPush();
    },

    /**
     * 推送当前分支的提交 + 全部本地标签。
     *
     * 复用 `syncPush` / `pushTag` 的那套模式：`bgBlocked()` 先挡 → 无 remote 只警告
     * 不报错 → `busy`（kind 用 `push`，spinner 同款）→ 成功后重取快照、refs、**日志**
     * 与远端标签集合 → 失败统一走 `failWith`。
     *
     * 与 `syncPush` 的区别：那条只推提交，这条顺带把标签一起推上去；与 `pushTag`
     * （右键菜单，单个标签）的区别是粒度。数量文案全部用后端给的 `message`，
     * 不在前端重算 —— 提交数与标签数是后端在 push **之前/之后**分别数的。
     */
    pushAll: async () => {
      const state = get();
      const repo = state.repo;
      if (repo === null || state.busy !== null) {
        return 'skip' as const;
      }
      if (bgBlocked()) {
        return 'skip' as const;
      }
      const target = repo.path;
      if (!repo.hasRemote) {
        state.pushToast('warn', '这个仓库没有配置远程地址', '推送需要先添加 remote');
        return 'skip' as const;
      }
      // 推送所有：同款处理 —— 先清上一轮的 tick
      get().setProgress(null);
      set({ busy: { kind: 'push', label: '推送中', path: target } });
      try {
        const outcome = await ipc.pushAll(target);
        const pushed = outcome.commitCount > 0 || outcome.updatedCount > 0;
        const title = outcome.message !== '' ? outcome.message : '推送完成';
        const sub = pushed ? '提交和标签都已同步到远端' : '远端已经是最新的';
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          get().setProgress(null);
          finishAwayFrom(target, pushed ? 'ok' : 'info', title, sub);
          // 用户已经切走：动效没法在别人的仓库上演，按「没发生」处理
          return 'skip' as const;
        }
        // push 动了远端跟踪 ref（首次推送还顺带建了 upstream）→ 快照与 refs 一起重取
        get().applyRepo(await ipc.refreshRepo(target));
        /*
         * 与 `syncPush` 同款：历史行的「未推送」是后端按 `rev-list <ref> --not <upstream>`
         * 算出来的，不重拉一次日志，推完那层底色会一直挂到下次手动刷新；
         * 顺带影响工具栏 —— 「撤销提交」的可禁用状态也读 HEAD 的 `unpushed`。
         * `refreshRemoteTags` 让「仅本地」徽标立刻消失（后端缓存已失效，与 pushTag 同款）。
         */
        await Promise.all([
          get().reloadRefs(),
          get().reloadLog(),
          get().refreshRemoteTags(),
        ]);
        set({ busy: null });
        get().setProgress(null);
        get().pushToast(pushed ? 'ok' : 'info', title, sub);
        // v0.3.18：`push_all` 也动了远端跟踪 ref → 上下文跟着换
        void get().loadPushCtx();
        // 动了远端才算 'ok'；「远端已是最新」按 skip（动效不演，免得谎报一次推送）
        return pushed ? ('ok' as const) : ('skip' as const);
      } catch (e) {
        set({ busy: null });
        get().setProgress(null);
        failWith(asAppError(e), '推送失败');
        return 'fail' as const;
      }
    },

    /**
     * 强制更新（v0.3.1）：`git reset --hard @{u}`。
     *
     * **只允许从 `ForceUpdateModal` 调**（它已经 `prepare_force_update` 过、并把要丢
     * 什么写在了屏幕上）。这里再挡一次 `bgSync` / `busy`，避免和后台更新撞车。
     */
    forceUpdate: async () => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return 'failed';
      }
      if (bgBlocked()) {
        return 'failed';
      }
      const target = repo.path;
      set({ busy: { kind: 'historyOp', label: '处理中…', path: target } });
      try {
        const outcome = await ipc.forceUpdate(target);
        const snapshot = await ipc.refreshRepo(target);
        const title = outcome.message !== '' ? outcome.message : '已对齐到远端';
        const sub = '本地未推送的提交与改动已丢弃（未跟踪文件保留）';
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          get().invalidateDetails(target);
          finishAwayFrom(target, 'ok', title, sub);
          return 'ok';
        }
        get().applyRepo(snapshot);
        await Promise.all([
          get().reloadRefs(),
          get().reloadLog(),
          get().refreshStatus(),
          get().reloadStash(),
        ]);
        set({ busy: null });
        // 历史被换掉了：详情缓存（可能正显示某条已被丢弃的提交）必须失效
        get().invalidateDetails(target);
        get().pushToast('ok', title, sub);
        void get().refreshRemoteTags();
        // v0.3.18：对齐到远端之后领先数归零 → 按钮该写「没有需要推送的提交」
        void get().loadPushCtx();
        return 'ok';
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), '强制更新失败');
        await get().refreshStatus();
        return 'failed';
      }
    },

    /* ------------------ v0.3.18：推送上下文 / 关联远端 / 强推 ------------------ */

    /**
     * 刷新推送上下文（`push_context`）。
     *
     * 只读、不打网络，所以可以放心挂在每个「同步状态可能变了」的动作之后。
     * 三个约定：
     * 1. **单飞**：在飞期间再调一次直接复用同一个 Promise（原因见模块级变量注释）；
     * 2. **不 toast**：拿不到就保持上一份 —— 它是按钮文案的数据源，不是结果；
     * 3. **回写前校验 activeTab**：与全 store 的第一条不变量一致，
     *    A 仓库迟到的响应不能落到 B 的按钮上。
     */
    loadPushCtx: async () => {
      // path 每调一次现取：切标签之后调用方不必传参，读到的就是新仓库
      const target = get().activeTab;
      if (target === null) {
        return;
      }
      // 同一个仓库已经在飞 → 复用；**别的**仓库在飞 → 另起一条（它的回写会被 sameRepo 挡掉）
      if (pushCtxInFlight !== null && sameRepo(pushCtxInFlight.path, target)) {
        return pushCtxInFlight.promise;
      }
      const promise = (async () => {
        try {
          const ctx = await ipc.pushContext(target);
          if (!sameRepo(get().activeTab, target)) {
            return;
          }
          set({ pushCtx: ctx, pushCtxPath: target });
        } catch (e) {
          // 只记日志：按钮会继续用上一份上下文（首帧则走 `derivePushUi` 的旧逻辑）
          logger.warn(`push_context 读取失败：${asAppError(e).message}`);
        } finally {
          if (pushCtxInFlight !== null && sameRepo(pushCtxInFlight.path, target)) {
            pushCtxInFlight = null;
          }
        }
      })();
      pushCtxInFlight = { path: target, promise };
      return promise;
    },

    /**
     * 建立上游关联（工具栏「关联远端」）。
     *
     * 与 `syncPush` 同一副骨架：`bgBlocked` 软互斥 → 无 remote 只警告 → 挂 busy →
     * 成功后 `refreshRepo` + refs/log + `loadPushCtx` → 失败 `failWith`。
     *
     * 状态上仍是 `push`：远端还没有这条分支时后端真的会 `push -u`，
     * 界面上「发布中」也对得上。
     */
    setUpstream: async (branch?: string, upstream?: string) => {
      const state = get();
      const repo = state.repo;
      if (repo === null || state.busy !== null) {
        return 'skip' as const;
      }
      if (bgBlocked()) {
        return 'skip' as const;
      }
      const target = repo.path;
      if (!repo.hasRemote) {
        state.pushToast('warn', '这个仓库没有配置远程地址', '关联远端需要先添加 remote');
        return 'skip' as const;
      }

      get().setProgress(null);
      set({ busy: { kind: 'push', label: '推送中', path: target } });
      try {
        const outcome = await ipc.setUpstream(target, branch, upstream);
        const snapshot = await ipc.refreshRepo(target);
        const title = outcome.message !== '' ? outcome.message : '已建立上游关联';
        /*
         * 两条路的后话不一样，`sub` 必须跟着分：
         * - 远端**已有**目标分支 → 后端只跑了 `branch --set-upstream-to`，一个提交都没动，
         *   这时该说的是「接下来去点获取更新」（本地多半还落后），而不是「推送」；
         * - 远端没有 → 后端跑的是 `push -u`，分支已经在远端建好了。
         *
         * 判据用后端回的数量（`updatedCount` / `commitCount`），不在前端按参数猜：
         * 猜「传了 upstream 就是纯改配置」在远端没有那条分支时正好猜反。
         */
        const pushed = outcome.commitCount > 0 || outcome.updatedCount > 0;
        const sub = pushed
          ? '分支已在远端建立并关联，以后点「推送」就直接推到它'
          : '只改了跟踪关系，提交一个都没动；要同步远端新提交点「获取更新」';
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          get().setProgress(null);
          finishAwayFrom(target, 'ok', title, sub);
          void get().loadPushCtx();
          return 'ok' as const;
        }
        get().applyRepo(snapshot);
        // 关联只改 config，但「发布并关联」那条路径真的推了东西 → refs / log 都可能变
        await Promise.all([get().reloadRefs(), get().reloadLog()]);
        set({ busy: null });
        get().setProgress(null);
        void get().refreshRemoteTags();
        get().pushToast('ok', title, sub);
        await get().loadPushCtx();
        return 'ok' as const;
      } catch (e) {
        const err = asAppError(e);
        set({ busy: null });
        get().setProgress(null);
        failWith(err, '关联远端失败');
        await get().reloadRefs();
        // 失败了也要刷一次：上下文里可能已经有新的远端快照（比如 fetch 成功、关联失败）
        await get().loadPushCtx();
        return 'fail' as const;
      }
    },

    /**
     * 强制推送（`--force-with-lease`）。
     *
     * `expectRemoteHead` 必须是**弹窗里给用户看过的那个远端 hash**：它是 lease 的值，
     * 换成「当前远端」就等于假装刚才那次确认没有发生过。
     *
     * 失败时的特别约定（规格要求）：`LEASE_OUTDATED` **不清 `pushCtx`** ——
     * 用户要看的正是「远端现在长什么样」，清掉等于把唯一线索也擦了。
     */
    forcePush: async (expectRemoteHead, targetBranch, pushSha) => {
      const state = get();
      const repo = state.repo;
      if (repo === null || state.busy !== null) {
        return 'skip' as const;
      }
      if (bgBlocked()) {
        return 'skip' as const;
      }
      const target = repo.path;
      if (!repo.hasRemote) {
        state.pushToast('warn', '这个仓库没有配置远程地址', '强制推送需要先添加 remote');
        return 'skip' as const;
      }

      get().setProgress(null);
      set({ busy: { kind: 'push', label: '推送中', path: target } });
      try {
        const outcome = await ipc.forcePush(target, expectRemoteHead, targetBranch, pushSha);
        const snapshot = await ipc.refreshRepo(target);
        const title = outcome.message !== '' ? outcome.message : '已用本地覆盖远端';
        const sub =
          pushSha === undefined
            ? '远端那段历史已被替换，同事需要重新拉取'
            : `远端已恢复到 ${pushSha.slice(0, 7)}`;
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          get().setProgress(null);
          finishAwayFrom(target, 'ok', title, sub);
          void get().loadPushCtx();
          return 'ok' as const;
        }
        get().applyRepo(snapshot);
        await Promise.all([get().reloadRefs(), get().reloadLog()]);
        set({ busy: null });
        get().setProgress(null);
        void get().refreshRemoteTags();
        get().pushToast('ok', title, sub);
        // 强推之后 `rewrite.source` 会变成 `push` —— 状态栏那条「强推过」就靠这次刷新
        await get().loadPushCtx();
        return 'ok' as const;
      } catch (e) {
        const err = asAppError(e);
        set({ busy: null });
        get().setProgress(null);
        failWith(err, '强制推送失败');
        await get().reloadRefs();
        /*
         * 任何失败都**只刷新、不清空** `pushCtx`。`LEASE_OUTDATED` 尤其如此：
         * 它意味着远端在确认之后变了，用户下一步要做的事正是「看一眼新的远端版本」——
         * 把上下文清成 null 等于把唯一的线索擦掉。
         */
        await get().loadPushCtx();
        return 'fail' as const;
      }
    },

    /**
     * 撤销最近一次提交（v0.3.1）：`git reset --soft HEAD^`。
     *
     * 改动退回**暂存区**、工作区文件不动 —— 所以成功后不需要 `reloadStash`，
     * 但要重拉 log（少了一条）与 status（暂存区变了）。
     */
    undoLastCommit: async () => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return 'failed';
      }
      if (bgBlocked()) {
        return 'failed';
      }
      const target = repo.path;
      set({ busy: { kind: 'historyOp', label: '处理中…', path: target } });
      try {
        const result = await ipc.undoLastCommit(target);
        const snapshot = await ipc.refreshRepo(target);
        const title = `已撤销提交 ${result.shortHash}`;
        const sub = `${result.restoredFiles} 个文件的改动回到「已暂存」`;
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          get().invalidateDetails(target);
          finishAwayFrom(target, 'ok', title, sub);
          return 'ok';
        }
        get().applyRepo(snapshot);
        await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus()]);
        set({ busy: null });
        get().invalidateDetails(target);
        get().pushToast('ok', title, sub);
        return 'ok';
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), '撤销提交失败');
        await get().refreshStatus();
        return 'failed';
      }
    },

    /* ============================== S-32 分支 ============================== */

    checkout: async (name) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      // `switching` 只为了「旧内容先压暗 / 慢切换时上进度条」这两帧：真正的时序由 CSS 动画
      // 和组件的计时器自己走，这里绝不等动画（sleep/setTimeout 都会把数据渲染推到动画后面）。
      const startedAt = performance.now();
      set({
        busy: { kind: 'checkout', label: '切换中…', path: target },
        switching: true,
        switchTarget: name,
      });
      try {
        await ipc.checkoutBranch(target, name);
        const switchedAt = performance.now();
        const snapshot = await ipc.refreshRepo(target);
        const checkoutTitle = `已切换到 ${name}`;
        const checkoutSub = snapshot.detached ? 'HEAD 现在处于游离状态' : `HEAD 现在是 ${snapshot.headHash}`;
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null, switching: false, switchTarget: null });
          finishAwayFrom(target, 'ok', checkoutTitle, checkoutSub);
          return;
        }
        get().applyRepo(snapshot);
        // 默认筛选跟着新分支走：必须在 `reloadLog` **之前**设好，
        // 否则这一趟拉的还是旧分支的历史（切完分支列表看起来没动）。
        set({ filter: defaultFilterOf(snapshot) });
        // 只等「列表真正要用」的两件事（分支集合 + 历史）。
        //
        // `git status` 和贮藏列表挪到收尾之后后台补：大仓库上一次 status 本身就是秒级，
        // 让它挡在 `switching` 后面，等于把「切换完成」和入场动画一起推后；
        // 而这段空窗不会露馅 —— 概览快照里已经带了 `worktreeClean` / `changeCount`，
        // 变更角标不会空，等到后台那次回来再按逐文件列表收敛。
        await Promise.all([get().reloadRefs(), get().reloadLog()]);
        const renderedAt = performance.now();
        // 清标记 + bump epoch 必须跟数据落地同一次 set：晚一帧会出现「新内容先裸奔再播动画」
        set({
          busy: null,
          view: 'history',
          switching: false,
          switchTarget: null,
          switchEpoch: get().switchEpoch + 1,
        });
        get().pushToast('ok', checkoutTitle, slowSwitchSub(checkoutSub, startedAt, switchedAt, renderedAt));
        // 换分支 = 工作区文件整批换掉 → 预览必须重取（文件可能已经不在这个分支上）
        bumpPreview();
        void Promise.all([get().refreshStatus(), get().reloadStash()]);
        // 切分支后默认选中新 HEAD（AC-1）
        if (snapshot.headHash !== '') {
          await get().selectCommit(snapshot.headHash);
        }
      } catch (e) {
        set({ busy: null, switching: false, switchTarget: null });
        const err = asAppError(e);
        const dirty = (get().status?.changes.length ?? 0) > 0;
        // 后端把「改动会被覆盖」归到 GIT_FAILED，这里结合工作区状态给出可执行提示
        if (err.code === 'GIT_FAILED' && dirty) {
          get().pushToast('error', `切换到 ${name} 失败：工作区有未提交的改动`, '先提交这些改动，或点贮藏区的 + 贮藏起来再切换');
        } else {
          failWith(err, `切换到 ${name} 失败`);
        }
      }
    },

    updateBranch: async (name) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ busy: { kind: 'updateAll', label: '更新中', path: target } });
      try {
        const outcome = await ipc.updateBranch(target, name);
        // §A6-3：update_branch → refs + log(0) + refresh_repo（不拉 status）
        const snapshot = await ipc.refreshRepo(target);
        const branchUpdated = outcome.commitCount > 0;
        const branchTitle = branchUpdated
          ? `${name} 已更新 · 快进 ${outcome.commitCount} 个提交`
          : outcome.message !== '' ? outcome.message : `${name} 已是最新`;
        const branchSub = branchUpdated ? outcome.message : '上游没有新提交';
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, branchUpdated ? 'ok' : 'info', branchTitle, branchSub);
          return;
        }
        get().applyRepo(snapshot);
        await Promise.all([get().reloadRefs(), get().reloadLog()]);
        set({ busy: null });
        get().pushToast(branchUpdated ? 'ok' : 'info', branchTitle, branchSub);
      } catch (e) {
        set({ busy: null });
        const err = asAppError(e);
        if (err.code === 'NO_UPSTREAM') {
          get().pushToast('info', '这个分支没有远程跟踪', '先推送一次，首次推送会自动关联上游');
          return;
        }
        failWith(err, `更新 ${name} 失败`);
      }
    },

    /* ====================== v0.6 侧栏右键：标签 / 分支 ====================== */

    checkoutTag: async (tag) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ busy: { kind: 'checkout', label: '检出标签中…', path: target } });
      try {
        await ipc.checkoutTag(target, tag);
        const snapshot = await ipc.refreshRepo(target);
        const title = `已检出标签 ${tag}`;
        const sub = 'HEAD 现在处于游离状态：在这上面提交不会属于任何分支';
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'info', title, sub);
          return;
        }
        get().applyRepo(snapshot);
        await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus(), get().reloadStash()]);
        set({ busy: null, filter: null, view: 'history' });
        get().pushToast('info', title, sub);
        if (snapshot.headHash !== '') {
          await get().selectCommit(snapshot.headHash);
        }
      } catch (e) {
        set({ busy: null });
        const err = asAppError(e);
        const dirty = (get().status?.changes.length ?? 0) > 0;
        if (err.code === 'GIT_FAILED' && dirty) {
          get().pushToast('error', `检出标签 ${tag} 失败：工作区有未提交的改动`, '先提交这些改动，或点贮藏区的 + 贮藏起来');
        } else {
          failWith(err, `检出标签 ${tag} 失败`);
        }
      }
    },

    checkoutRemote: async (remoteRef) => {
      const { repo, busy, branches } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      // `origin/feature/x` → `feature/x`：本地已有同名分支时后端会直接切过去
      const short = remoteRef.includes('/') ? remoteRef.slice(remoteRef.indexOf('/') + 1) : remoteRef;
      const alreadyLocal = branches.local.some((branch) => branch.name === short);
      set({
        busy: { kind: 'checkout', label: '切换中…', path: target },
        switching: true,
        switchTarget: short,
      });
      try {
        const startedAt = performance.now();
        await ipc.checkoutRemoteBranch(target, remoteRef);
        const switchedAt = performance.now();
        const snapshot = await ipc.refreshRepo(target);
        const title = alreadyLocal ? `已切换到 ${short}` : `已从 ${remoteRef} 建出 ${short}`;
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null, switching: false, switchTarget: null });
          finishAwayFrom(target, 'ok', title, '本地分支已跟踪远端');
          return;
        }
        get().applyRepo(snapshot);
        // 和 `checkout` 一样：status / 贮藏不挡收尾，见那边的注释
        await Promise.all([get().reloadRefs(), get().reloadLog()]);
        const renderedAt = performance.now();
        // 和 `checkout` 同一套信号：检出远程分支同样是「换分支」，入场动画要播
        set({
          busy: null,
          filter: null,
          view: 'history',
          switching: false,
          switchTarget: null,
          switchEpoch: get().switchEpoch + 1,
        });
        const sub = alreadyLocal ? '本地已有同名分支' : '已设置为跟踪这个远程分支';
        get().pushToast('ok', title, slowSwitchSub(sub, startedAt, switchedAt, renderedAt));
        void Promise.all([get().refreshStatus(), get().reloadStash()]);
        if (snapshot.headHash !== '') {
          await get().selectCommit(snapshot.headHash);
        }
      } catch (e) {
        set({ busy: null, switching: false, switchTarget: null });
        failWith(asAppError(e), `检出 ${remoteRef} 失败`);
      }
    },

    pushTag: async (tag) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ busy: { kind: 'push', label: '推送标签中…', path: target } });
      try {
        await ipc.pushTag(target, tag, remoteNameOf(get().branches.remote.map((item) => item.name)));
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', `已推送标签 ${tag}`, '远端现在有这个标签了');
          return;
        }
        // 推完徽标要立刻消失：失效缓存 + 重拉远端 tag 集合
        await Promise.all([get().reloadRefs(), get().refreshRemoteTags()]);
        set({ busy: null });
        get().pushToast('ok', `已推送标签 ${tag}`, '远端现在有这个标签了');
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), `推送标签 ${tag} 失败`);
      }
    },

    /**
     * 覆盖远端同名标签（`TAG_EXISTS_SAME_COMMIT` 弹窗的「覆盖远端标签」动作）。
     *
     * 只做「把本地标签强制推到远端」这一件事：后端 `override_tag` 会先重新核对
     * 两边是否仍指向同一提交，万一远端已变回别的提交，会拒绝并回
     * `TAG_EXISTS_OTHER_COMMIT` —— 这里走 `failWith` 再弹一次「异提交」的提示。
     * 成功后只刷新远端标签集合，不自动重推原操作：用户关掉弹窗后再点一次推送即可。
     */
    overrideRemoteTag: async (tag, remote) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      const remoteName =
        remote.trim() !== '' ? remote : remoteNameOf(get().branches.remote.map((item) => item.name));
      set({ busy: { kind: 'push', label: '覆盖远端标签中…', path: target } });
      try {
        await ipc.overrideTag(target, tag, remoteName);
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', `已覆盖远端标签 ${tag}`, '再点一次推送即可继续');
          return;
        }
        await get().refreshRemoteTags();
        set({ busy: null });
        get().pushToast('ok', `已覆盖远端标签 ${tag}`, '远端标签已与本地一致；再点一次推送即可继续');
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), `覆盖远端标签 ${tag} 失败`);
      }
    },

    deleteTag: async (tag, alsoRemote = false) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      /*
       * v0.3.17（计划第 22 条）：两个动作按「先本地、后远端」顺次执行。
       *
       * 远端名在**动手之前**取：本地删成功后 `reloadRefs()` 会把侧栏的标签列表清一遍，
       * 等到那一步再问「远端叫什么」只会多一次可能拿到空串的读。
       */
      const remoteName = remoteNameOf(get().branches.remote.map((item) => item.name));
      // 带网络那一步走 `push`（与「删远端标签」单动作同款），只删本地仍是 `refEdit`
      set({ busy: { kind: alsoRemote ? 'push' : 'refEdit', label: '删除标签中…', path: target } });
      try {
        await ipc.deleteTag(target, tag);
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), `删除标签 ${tag} 失败`);
        return;
      }

      /*
       * 本地这一步已经成了 —— 从这里往后**任何失败都不能回滚它**，也不能把消息写成
       * 「删除失败」：用户会以为标签还在，实际本地那份已经没了。
       */
      const away = !sameRepo(get().activeTab, target);
      if (!away) {
        await get().reloadRefs();
        set({
          filter: get().filter?.kind === 'tag' && get().filter?.name === tag ? null : get().filter,
        });
      }

      if (!alsoRemote) {
        set({ busy: null });
        if (away) {
          finishAwayFrom(target, 'ok', `已删除本地标签 ${tag}`, `远端（${remoteName}）那份还在`);
          return;
        }
        get().pushToast('ok', `已删除本地标签 ${tag}`, `远端（${remoteName}）那份还在，需要的话再删一次`);
        return;
      }

      try {
        await ipc.deleteRemoteTag(target, tag, remoteName);
        if (!away) {
          // 删完远端要重拉那份集合，否则侧栏的「本地」徽标会认为远端还有这个标签
          await get().refreshRemoteTags();
        }
        set({ busy: null });
        if (away) {
          finishAwayFrom(target, 'ok', `已删除标签 ${tag}`, '本地和远端都删掉了');
          return;
        }
        get().pushToast('ok', `已删除标签 ${tag}`, `本地和远端（${remoteName}）都删掉了`);
      } catch (e) {
        /*
         * 部分成功：本地删掉了、远端没删成。文案必须点名**哪一步**失败
         * （多半是标签保护 / 没有删除权限 / 离线），而不是笼统一句「删除失败」。
         * 副文案沿用 `failWith` 的口径：后端 message + stderr 原文，一段都不藏。
         */
        set({ busy: null });
        const err = asAppError(e);
        const reason =
          [errorText(err), errorDetail(err)].filter((text) => text !== '').join(' · ') ||
          '远端拒绝了这次删除';
        const sub = `${reason} · 本地那份已经没了，远端（${remoteName}）的还在`;
        if (away) {
          finishAwayFrom(target, 'warn', `本地标签 ${tag} 已删除，远端没删掉`, sub);
          return;
        }
        get().pushToast('warn', `本地标签 ${tag} 已删除，远端没删掉`, sub);
      }
    },

    deleteRemoteTag: async (tag) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ busy: { kind: 'push', label: '删除远端标签中…', path: target } });
      try {
        await ipc.deleteRemoteTag(target, tag, remoteNameOf(get().branches.remote.map((item) => item.name)));
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', `已删除远端标签 ${tag}`, '本地那份还在');
          return;
        }
        await get().refreshRemoteTags();
        set({ busy: null });
        get().pushToast('ok', `已删除远端标签 ${tag}`, '本地那份还在，要删本地再点一次');
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), `删除远端标签 ${tag} 失败`);
      }
    },

    renameBranch: async (from, to) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return false;
      }
      if (bgBlocked()) {
        return false;
      }
      const target = repo.path;
      set({ busy: { kind: 'refEdit', label: '重命名中…', path: target } });
      try {
        await ipc.renameBranch(target, from, to);
        const snapshot = await ipc.refreshRepo(target);
        const title = `已把 ${from} 改名为 ${to}`;
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', title);
          return true;
        }
        get().applyRepo(snapshot);
        await Promise.all([get().reloadRefs(), get().reloadLog()]);
        // 过滤里存的是旧名，改名后过滤会空掉
        const filter = get().filter;
        set({ busy: null, filter: filter?.name === from ? null : filter });
        get().pushToast('ok', title, '上游跟踪关系会跟着一起改名');
        return true;
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), `重命名 ${from} 失败`);
        return false;
      }
    },

    deleteBranch: async (name, force = false) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return 'failed';
      }
      if (bgBlocked()) {
        return 'failed';
      }
      const target = repo.path;
      set({ busy: { kind: 'refEdit', label: '删除分支中…', path: target } });
      try {
        await ipc.deleteBranch(target, name, force);
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', `已删除分支 ${name}`);
          return 'ok';
        }
        await Promise.all([get().reloadRefs(), get().reloadLog()]);
        const filter = get().filter;
        set({
          busy: null,
          filter: filter !== null && filter.kind === 'local' && filter.name === name ? null : filter,
        });
        get().pushToast('ok', `已删除分支 ${name}`);
        return 'ok';
      } catch (e) {
        set({ busy: null });
        const err = asAppError(e);
        // 「还有没合并的提交」不是错误，是「再确认一次」的信号：弹窗据此勾出强制删除。
        // 判定只看错误码，不看文案（错误码是唯一契约）
        if (!force && err.code === 'BRANCH_NOT_MERGED') {
          return 'unmerged';
        }
        failWith(err, `删除分支 ${name} 失败`);
        return 'failed';
      }
    },

    branchDeletePreview: async (name) => {
      const { repo } = get();
      if (repo === null) {
        return null;
      }
      try {
        return await ipc.branchDeletePreview(repo.path, name);
      } catch (e) {
        /*
         * 只读探测失败（分支刚被别处删掉、仓库被移走）**不弹 toast**：
         * 弹窗会把这一行显示成「—」，两档都还在、也不打「推荐」——退化成改之前的行为，
         * 而不是在用户还没点任何东西的时候先抛一个错误。
         */
        logger.warn(`branch_delete_preview 失败：${errorText(asAppError(e))}`);
        return null;
      }
    },

    deleteRemoteBranch: async (name, remote) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return false;
      }
      if (bgBlocked()) {
        return false;
      }
      const target = repo.path;
      set({ busy: { kind: 'refEdit', label: '删除远端分支中…', path: target } });
      try {
        await ipc.deleteRemoteBranch(target, remote, name);
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', `已删除远端分支 ${remote}/${name}`);
          return true;
        }
        await get().reloadRefs();
        set({ busy: null });
        get().pushToast('ok', `已删除远端分支 ${remote}/${name}`);
        return true;
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), `删除远端分支 ${remote}/${name} 失败`);
        return false;
      }
    },

    /* ================= v0.7 历史列表右键：提交级动作 ================= */

    createTagAt: async (tag, rev, push = false, message) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return false;
      }
      if (bgBlocked()) {
        return false;
      }
      const target = repo.path;
      const name = tag.trim();
      /*
       * 说明决定标签类型：空（含只敲了空格）→ 轻量，保持老行为；
       * 有内容 → 附注。`undefined` 而不是空串往上传，`ipc.createTag` 才不会
       * 在后面塞一个 `message: ''` 让后端多一次 trim 判断。
       */
      const note = (message ?? '').trim();
      set({ busy: { kind: 'historyOp', label: '创建标签中…', path: target } });
      try {
        await ipc.createTag(target, name, rev, note === '' ? undefined : note);
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          /*
           * 期间用户切走了：本地标签已经建成，但不再往那个仓库的侧栏写任何东西。
           * v0.3.17：勾了「同时推送」也只如实说明这一步被跳过 —— 静默丢掉一次
           * 用户明确要求的推送，比不推更糟。
           */
          finishAwayFrom(
            target,
            'ok',
            `已创建标签 ${name}`,
            push ? '推送那一步已跳过（创建时切了标签页）' : `指向 ${shortHash(rev)}`,
          );
          return true;
        }
        // 标签只动 refs：刷侧栏即可，不必重拉历史
        await get().reloadRefs();
        if (!push) {
          set({ busy: null });
          get().pushToast(
            'ok',
            `已创建标签 ${name}`,
            note === ''
              ? '轻量标签：只指向这个提交，没有额外注释'
              : '附注标签：说明已记进仓库',
          );
          return true;
        }

        /*
         * v0.3.17（计划第 22 条）：勾了「同时推送到远端」。
         *
         * 创建**已经成功**，所以这里只有一条底线：推送失败不回滚本地标签，
         * 也不报「创建失败」。后端 `push_tag` 已经跑完一次成功创建，回滚反而是
         * 替用户丢掉一次结果 —— 他多半只是暂时没有推送权限或断网。
         */
        const remoteName = remoteNameOf(get().branches.remote.map((item) => item.name));
        try {
          await ipc.pushTag(target, name, remoteName);
          // 推完「本地」徽标要立刻消失：失效缓存 + 重拉远端 tag 集合（与 `pushTag` 同款）
          await get().refreshRemoteTags();
          set({ busy: null });
          get().pushToast(
            'ok',
            `已创建并推送标签 ${name}`,
            `远端 ${remoteName} 现在有这个标签了`,
          );
        } catch (e) {
          set({ busy: null });
          const err = asAppError(e);
          const reason = [errorText(err), errorDetail(err)]
            .filter((text) => text !== '')
            .join(' · ');
          get().pushToast(
            'warn',
            `标签 ${name} 已创建，但没推上去`,
            `${reason === '' ? '推送被拒绝' : reason} · 本地标签仍然存在，稍后可在侧栏右键「推送标签到远端」再试`,
          );
        }
        return true;
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), `创建标签 ${name} 失败`);
        return false;
      }
    },

    createPatchAt: async (hash, dir) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return false;
      }
      const hashes = Array.isArray(hash) ? hash : [hash];
      if (hashes.length === 0) {
        return false;
      }
      const target = repo.path;
      set({ busy: { kind: 'historyOp', label: '导出补丁中…', path: target } });
      const single = hashes.length === 1;
      try {
        const names = await ipc.createPatch(target, hashes, dir);
        const title = single ? `已导出补丁 ${names[0] ?? ''}` : `已导出 ${names.length} 个补丁`;
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', title, dir);
          return true;
        }
        set({ busy: null });
        // 补丁只是往磁盘写文件，仓库状态没变 → 不刷 refs / log
        get().pushToast('ok', title, dir);
        return true;
      } catch (e) {
        set({ busy: null });
        failWith(
          asAppError(e),
          single ? `导出 ${shortHash(hashes[0] ?? '')} 的补丁失败` : `导出 ${hashes.length} 个补丁失败`,
        );
        return false;
      }
    },

    revertCommit: (hash) => {
      const hashes = Array.isArray(hash) ? hash : [hash];
      const single = hashes.length === 1;
      return runHistoryOp({
        call: (target) => ipc.revertCommit(target, hashes),
        busyLabel: '回滚中…',
        title: single ? `已回滚提交 ${shortHash(hashes[0] ?? '')}` : `已回滚 ${hashes.length} 条提交`,
        sub: single
          ? 'git 生成了一条反向提交，历史没有被改写'
          : `git 生成了 ${hashes.length} 条反向提交，历史没有被改写`,
        failContext: single
          ? `回滚 ${shortHash(hashes[0] ?? '')} 失败`
          : `回滚 ${hashes.length} 条提交失败`,
        reloadRepo: false,
      });
    },

    resetTo: (hash, mode) =>
      runHistoryOp({
        call: (target) => ipc.resetTo(target, hash, mode),
        busyLabel: '重置中…',
        title: `已重置到 ${shortHash(hash)}`,
        sub:
          mode === 'hard'
            ? '工作区与暂存区的改动已丢弃'
            : '工作区保持原样，差异都在「未暂存」里',
        failContext: `重置到 ${shortHash(hash)} 失败`,
        reloadRepo: true,
        // v0.3.1：重置不再受「工作区脏」限制（模式由用户选、后果由弹窗讲清）
        allowDirty: true,
        // v0.3.17：HEAD 落到这条提交上 → 列表落点 + 上方各行退后（计划第 20 条）
        reveal: hash,
      }),

    checkoutCommit: (hash) =>
      runHistoryOp({
        call: (target) => ipc.checkoutCommit(target, hash),
        busyLabel: '检出中…',
        title: `已检出提交 ${shortHash(hash)}`,
        sub: 'HEAD 现在处于游离状态：在这上面提交不会属于任何分支',
        failContext: `检出 ${shortHash(hash)} 失败`,
        reloadRepo: true,
        // v0.3.17：检出的也是「当前位置变了」，同样落点（计划第 20 条）
        reveal: hash,
      }),

    amendMessage: async (hash, message) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return 'failed';
      }
      if (bgBlocked()) {
        return 'failed';
      }
      const target = repo.path;
      /*
       * 只有「HEAD」或「还没推送的提交」允许改写：
       * - HEAD 是原有能力，不管推没推都保留；
       * - 更早的提交只有未推送才放行 —— 改写会重写它之后的所有提交，
       *   已推送的话本地和远端会直接分叉，用户需要强推才能对齐。
       * 判定必须走 `isHeadCommit`：`repo.headHash` 是短 hash，和完整 hash 不能全等比较。
       */
      const head = repo.headHash !== '' && isHeadCommit(repo, get().branches, hash);
      const row = get().log.find((item) => item.hash === hash);
      if (!head && row !== undefined && !row.unpushed) {
        get().pushToast('warn', '这条提交已经推送过了', '改写已推送的提交会让本地与远端分叉，先重置或另起提交');
        return 'failed';
      }
      set({ busy: { kind: 'historyOp', label: '修改提交信息中…', path: target } });
      try {
        await ipc.amendMessage(target, hash, message);
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', '提交信息已修改');
          return 'ok';
        }
        /*
         * v0.3.9（计划第 15 条）：amend 会**重写 HEAD**，hash 变了 —— 而 `repo.headHash`
         * 还停在旧值。默认筛选是 `{ short:'current', hash: repo.headHash }`，
         * 拿旧 hash 去 log 的同时，后端 `mark_unpushed` 是按分支名算**新** hash 集合的，
         * 两边对不上 → 整页被判成「已推送」（用户看到的就是「amend 之后未推送状态不对」）。
         *
         * 所以顺序必须是：**先重拉仓库概览（刷新 headHash / ahead / behind）**，
         * 再刷 refs / log / status —— 与 `runHistoryOp` 的成功路径（`reloadRepo: true`）同一套。
         */
        const snapshot = await ipc.refreshRepo(target);
        get().applyRepo(snapshot);
        await Promise.all([get().reloadRefs(), get().reloadLog(), get().refreshStatus()]);
        // 旧 hash 的详情缓存已经没用了（改写后那条提交换了 id）
        get().invalidateDetails(target);
        set({ busy: null });
        get().pushToast('ok', '提交信息已修改', '这是改写提交：推送过的分支需要强推才能对齐远端');
        return 'ok';
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), '修改提交信息失败');
        return 'failed';
      }
    },

    cherryPick: (hash) => {
      const hashes = Array.isArray(hash) ? hash : [hash];
      const single = hashes.length === 1;
      return runHistoryOp({
        call: (target) => ipc.cherryPick(target, hashes),
        busyLabel: '拣选中…',
        title: single
          ? `已拣选 ${shortHash(hashes[0] ?? '')} 到当前分支`
          : `已拣选 ${hashes.length} 条提交到当前分支`,
        sub: single
          ? '生成了一条新提交（hash 与原提交不同）'
          : '按顺序生成了新提交（hash 与原提交不同）',
        failContext: single
          ? `拣选 ${shortHash(hashes[0] ?? '')} 失败`
          : `拣选 ${hashes.length} 条提交失败`,
        reloadRepo: false,
      });
    },

    squashCommits: (hashes, message) =>
      runHistoryOp({
        call: (target) => ipc.squashCommits(target, hashes, message),
        busyLabel: '压缩中…',
        title: `已把 ${hashes.length} 条提交压缩成一条`,
        sub: '历史被改写，新提交的 hash 与原提交不同',
        failContext: `压缩 ${hashes.length} 条提交失败`,
        reloadRepo: true,
      }),

    mergeCommit: (hash) =>
      runHistoryOp({
        call: (target) => ipc.mergeCommit(target, hash),
        busyLabel: '合并中…',
        title: `已把 ${shortHash(hash)} 合并进当前分支`,
        sub: '如果两边都有新提交，git 会生成一个合并提交',
        failContext: `合并 ${shortHash(hash)} 失败`,
        /*
         * v0.1.0：改成 true。合并（真合并 / 快进）都会把 HEAD 前移，`repo.headHash` /
         * `ahead` / `behind` 停在旧值的话，状态栏与刷新判定都会显示一个过时的 HEAD；
         * `runHistoryOp` 的冲突分支本来也会重拉概览，成功路径没理由不拉。
         */
        reloadRepo: true,
      }),

    /* ------------------ v0.1.0 分支级合并（侧栏右键「合并到当前分支」） ------------------ */

    previewMerge: async (name) => {
      const repo = get().repo;
      if (repo === null) {
        return null;
      }
      try {
        return await ipc.mergePreview(repo.path, name);
      } catch {
        // 读不到差额不是错误：弹窗据此隐藏预览行，合并本身照样能点
        return null;
      }
    },

    mergeBranch: (name, remote) => {
      /*
       * `remote` 只影响弹窗里那句提示（「合的是上次 fetch 到的」），**不影响执行**：
       * 后端合的是本地已有的引用，远端此刻有没有新提交与它无关。保留这个形参是为了让
       * 调用点（侧栏右键 / 弹窗）自解释，也避免以后有人以为「远端的要特殊处理」。
       */
      void remote;
      /*
       * 当前分支名只用于文案（`已把 feat 合并进 main`）。取不到时退回
       * `repo.currentBranch`，再不行就写「当前分支」—— 宁可句子笨一点，
       * 也不能因为一次刷新没跟上就显示 `合并进 undefined`。
       */
      const state = get();
      const current =
        state.branches.local.find((branch) => branch.isCurrent)?.name ??
        state.repo?.currentBranch ??
        '当前分支';
      return runHistoryOp<MergeResult>({
        call: (target) => ipc.mergeBranch(target, name),
        busyLabel: '合并中…',
        // 兜底文案（正常走不到：`success` 一定会给出三选一）
        title: `已把 ${name} 合并进 ${current}`,
        failContext: `合并 ${name} 失败`,
        reloadRepo: true,
        success: (result) => {
          if (result.kind === 'upToDate') {
            /*
             * `info` 而不是 `ok`：这次**什么都没做**（git 也只会说 Already up to date）。
             * 用成功色会让用户以为刚完成了一次合并，下一次再点还是一模一样的一句话。
             */
            return {
              tone: 'info',
              title: '已经是最新的',
              sub: `${name} 没有新提交可合并`,
            };
          }
          if (result.kind === 'fastForward') {
            return {
              tone: 'ok',
              title: `已把 ${name} 合并进 ${current}`,
              sub: `快进 ${result.commits} 个提交`,
            };
          }
          return {
            tone: 'ok',
            title: `已把 ${name} 合并进 ${current}`,
            sub: `生成了合并提交 ${result.head}`,
          };
        },
      });
    },

    abortOp: async () => {
      const { repo } = get();
      if (repo === null) {
        return 'failed';
      }
      try {
        const state = await ipc.abortOp(repo.path);
        set({ opState: state });
        if (state.kind === 'idle') {
          // 收尾逻辑与 `ConflictView.runOp` 逐字一致：先回变更视图，再重探中间态
          get().exitConflict();
          await get().refreshOpState();
          // `--abort` 把工作区退回操作之前，状态栏/历史/refs 全都变了
          await get().refreshAfterConflict();
        }
        return 'ok';
      } catch (e) {
        failWith(asAppError(e), '放弃这次操作失败');
        return 'failed';
      }
    },

    rebaseOnto: (hash) =>
      runHistoryOp({
        call: (target) => ipc.rebaseOnto(target, hash),
        busyLabel: '变基中…',
        title: `已把当前分支变基到 ${shortHash(hash)} 之上`,
        sub: '本地提交被重放了，hash 会变；推送过的分支需要强推',
        failContext: `变基到 ${shortHash(hash)} 失败`,
        reloadRepo: true,
      }),

    /* ============================== S-33 贮藏 ============================== */
    stashCreate: async (message) => {
      const state = get();
      const repo = state.repo;
      if (repo === null || state.busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      if ((state.status?.changes.length ?? 0) === 0) {
        state.pushToast('warn', '工作区没有改动', '没有可贮藏的内容；改点东西再来');
        return;
      }
      // v0.3.2：用户改过的名字优先；一个字都没改（或只有空格）就落回默认文案 ——
      // `git stash push -m ''` 会存出一条没名字的贮藏，列表里认不出来
      const typed = message?.trim() ?? '';
      const current = state.branches.local.find((branch) => branch.isCurrent) ?? null;
      const text =
        typed === ''
          ? defaultStashMessage({
              branch: current?.name ?? null,
              baseHash: current?.commitHash ?? repo.headHash,
              subject: state.log[0]?.msg ?? null,
            })
          : clampStashMessage(typed);

      set({ busy: { kind: 'stash', label: '贮藏中…', path: target } });
      try {
        const result = await ipc.stashPush(target, text);
        // §A6-3：stash_push → stash_list + status + refresh_repo
        const snapshot = await ipc.refreshRepo(target);
        const stashTitle = `已贮藏 ${result.files.length} 个文件`;
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', stashTitle, '工作区已清空，随时可以弹出');
          return;
        }
        get().applyRepo(snapshot);
        await Promise.all([get().reloadStash(), get().refreshStatus()]);
        set({ busy: null });
        get().pushToast('ok', stashTitle, '工作区已清空，随时可以弹出');
        await get().selectStash(0);
      } catch (e) {
        set({ busy: null });
        const err = asAppError(e);
        if (err.code === 'NOTHING_TO_STASH') {
          get().pushToast('info', '工作区没有改动', '没有可贮藏的内容；改点东西再来');
          return;
        }
        failWith(err, '贮藏失败');
      }
    },

    /**
     * v0.3.3：「贮藏并更新」。
     *
     * 三步之间有两条硬约束：
     * 1. **贮藏没成功就绝不往下走**。判据是贮藏条数有没有变多 —— `stashCreate` 自己会
     *    吞掉失败（它只 toast），所以这里必须看结果，不能看它有没有抛。
     * 2. **拉取之后无论如何都要把改动还回来**。哪怕拉取失败（比如分叉），改动也不能
     *    留在贮藏里：用户点的是「更新」，不是「把我的改动收起来」。
     */
    pullStashAndGo: async () => {
      const state = get();
      if (state.repo === null || state.busy !== null) {
        return;
      }
      if ((state.status?.changes.length ?? 0) === 0) {
        return;
      }
      const before = state.stashList.length;
      await state.stashCreate();
      if (get().stashList.length <= before) {
        return;
      }
      await get().syncPull();
      // 拉取被挡时 `setOverlay` 已经弹出决策框，这时恢复改动可能撞车 ——
      // 但「不恢复」更糟（用户会以为改动没了）。冲突会由 stashPop 自己报出来。
      await get().stashPop(0);
    },

    stashPop: async (index) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ busy: { kind: 'stash', label: '弹出中…', path: target } });
      try {
        const result = await ipc.stashPop(target, index);
        // §A6-3：stash pop → stash_list + status + refresh_repo
        const snapshot = await ipc.refreshRepo(target);
        const popTitle = `已弹出贮藏，恢复 ${result.files.length} 个文件`;
        const popSub = `剩余 ${result.remaining} 条贮藏`;
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', popTitle, popSub);
          return;
        }
        get().applyRepo(snapshot);
        await Promise.all([get().reloadStash(), get().refreshStatus()]);
        set({ busy: null, stash: null, stashDetail: null, view: 'changes' });
        get().pushToast('ok', popTitle, popSub);
      } catch (e) {
        set({ busy: null });
        const err = asAppError(e);
        if (err.code === 'STASH_CONFLICT') {
          /*
           * 贮藏弹出撞车：**进冲突视图**，别再把用户赶去终端。
           *
           * `git stash pop` 不写 `MERGE_HEAD`（它根本不是一次合并），老实现因此既没探
           * 中间态、后端 `get_op_state` 也判成 `idle` —— 界面只能停在变更页，用户
           * 拿着几个 U 文件无从下手。现在后端多了一种 `unmerged` 判据（看
           * `git ls-files -u`），`refreshOpState()` 命中它就把视图切进冲突视图。
           *
           * 顺序：先探中间态再刷读数 —— 反过来的话会先闪一下变更页（视图由
           * `refreshOpState` 决定），而贮藏列表 / 工作区读数本来也不急。
           */
          await get().refreshOpState();
          await Promise.all([get().refreshStatus(), get().reloadStash()]);
          get().pushToast(
            'warn',
            '弹出时发生冲突，贮藏未删除',
            '打开冲突视图逐块解决，解决完标记为已解决即可（不需要提交）',
          );
          return;
        }
        failWith(err, '弹出贮藏失败');
        // 失败后纠正可能过期的状态
        await get().refreshStatus();
      }
    },

    /* ------------------------- 贮藏右键菜单（v0.1.6） ------------------------- */

    stashApply: async (index) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ busy: { kind: 'stash', label: '恢复中…', path: target } });
      try {
        const result = await ipc.stashApply(target, index);
        const snapshot = await ipc.refreshRepo(target);
        const title = `已恢复贮藏，${result.files.length} 个文件`;
        const sub = `贮藏保留着，剩余 ${result.remaining} 条`;
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', title, sub);
          return;
        }
        get().applyRepo(snapshot);
        await Promise.all([get().reloadStash(), get().refreshStatus()]);
        set({ busy: null, view: 'changes' });
        get().pushToast('ok', title, sub);
      } catch (e) {
        set({ busy: null });
        const err = asAppError(e);
        if (err.code === 'STASH_CONFLICT') {
          // 与 `stashPop` 同一条路（见那里的注释）：进冲突视图逐块解决，不去终端
          await get().refreshOpState();
          await Promise.all([get().refreshStatus(), get().reloadStash()]);
          get().pushToast(
            'warn',
            '恢复时发生冲突，贮藏保留着',
            '打开冲突视图逐块解决，解决完标记为已解决即可（不需要提交）',
          );
          return;
        }
        failWith(err, '恢复贮藏失败');
        await get().refreshStatus();
      }
    },

    stashDrop: async (index) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ busy: { kind: 'stash', label: '删除中…', path: target } });
      try {
        await ipc.stashDrop(target, index);
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', '贮藏已删除');
          return;
        }
        await get().reloadStash();
        set({ busy: null, stash: null, stashDetail: null });
        get().pushToast('ok', '贮藏已删除');
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), '删除贮藏失败');
      }
    },

    stashClear: async () => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const target = repo.path;
      set({ busy: { kind: 'stash', label: '清空中…', path: target } });
      try {
        await ipc.stashClear(target);
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', '已清空所有贮藏');
          return;
        }
        await get().reloadStash();
        set({ busy: null, stash: null, stashDetail: null });
        get().pushToast('ok', '已清空所有贮藏');
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), '清空贮藏失败');
      }
    },

    stashRename: async (index, message) => {
      const { repo, busy } = get();
      if (repo === null || busy !== null) {
        return;
      }
      if (bgBlocked()) {
        return;
      }
      const name = message.trim();
      if (name === '') {
        return;
      }
      const target = repo.path;
      set({ busy: { kind: 'stash', label: '重命名中…', path: target } });
      try {
        await ipc.stashRename(target, index, name);
        if (!sameRepo(get().activeTab, target)) {
          set({ busy: null });
          finishAwayFrom(target, 'ok', '贮藏已重命名', 'git 的限制：改名后会移到最前面');
          return;
        }
        await get().reloadStash();
        set({ busy: null, stash: null, stashDetail: null });
        get().pushToast('ok', '贮藏已重命名', 'git 的限制：改名后会移到最前面');
      } catch (e) {
        set({ busy: null });
        failWith(asAppError(e), '重命名贮藏失败');
      }
    },

    /* ============================== v0.3：克隆 / 本机打开 ============================== */

    cloneRepo: async (url, parentDir, options) => {
      const state = get();
      if (state.busy !== null) {
        return new AppError('BUSY', '另一个操作正在进行中，请等它完成后再试');
      }
      // 克隆没有归属仓库：`path: ''`（`isBusyFor` 永不匹配，由克隆弹窗自己的 submitting 表达）
      /*
       * 同一次 set 里带两份数据：`busy` 管互斥（挡住其它写操作），`onboard` 管画面
       * （全屏等待层）。等待层会盖住克隆弹窗，但**弹窗保持挂载** —— 失败时那条红字
       * 与「仍然克隆」按钮还得落在原处（`TARGET_NOT_EMPTY` / 认证失败 / 其它错误）。
       */
      set({
        busy: { kind: 'clone', label: '克隆中…', path: '' },
        onboard: { kind: 'clone', label: url },
        // 清掉上一轮残留的 tick：等待层按 kind 认领，不清会把上次的百分比先画一帧
        progress: null,
      });
      try {
        const snapshot = await ipc.cloneRepo(url, parentDir, options?.mergeNonEmpty ?? false);
        // 先释放写锁：`activate` 里的 `refreshActiveTab` 在 `busy !== null` 时会直接返回，
        // 否则新标签建出来是空的（列表要等下一次手动刷新才有数据）。
        set({ busy: null });
        await addTab(snapshot, options?.group ?? null);
        try {
          const recent = await ipc.listRecentRepos();
          set({ recentRepos: recent });
        } catch {
          /* 最近列表失败不影响主流程 */
        }
        get().pushToast('ok', `已克隆 ${snapshot.name}`, snapshot.path);
        return null;
      } catch (e) {
        const error = asAppError(e);
        return error;
      } finally {
        /*
         * 一次清掉两个：`busy` 放写锁，`onboard` 收等待层（成功 / 失败都走这里）。
         *
         * `progress` **故意留到下一次克隆开始时再清**：等待层还有 160ms 淡出，
         * 这里立刻清会让那条 100% 的进度条在淡出中途变回不确定态走带 —— 一次明显的闪。
         * 残留的 tick 不会画到别处：等待层按 `stage === 'cloning'` 认领，
         * 工具栏 / 任务栏按 `kind` 过滤（克隆的 path 也不是任何标签）。
         */
        set({ busy: null, onboard: null });
      }
    },

    openInShell: async (kind, target) => {
      const state = get();
      const repo = state.repo;
      if (repo === null) {
        return;
      }
      /*
       * v0.3.0：`target` 是相对仓库根的路径（目录右键「打开目录」）。
       * 拼接时先剥掉仓库路径末尾的分隔符 —— Windows 的 `repo.path` 可能以 `\` 结尾，
       * 直接拼会出现 `D:\repo\/src`。
       */
      const fullPath =
        target === undefined
          ? repo.path
          : `${repo.path.replace(/[\\/]+$/, '')}/${target.replace(/^[\\/]+/, '')}`;
      const prefs = state.prefs;
      /*
       * v0.3.17：两个**文件类** kind 不读设置里配置的程序。
       *
       * `reveal` 的 `/select,` 只有 explorer 认，`openFile` 的语义本身就是「系统默认程序」
       * —— 把设置里配的编辑器塞进去会变成「用编辑器打开一个目录」这类荒谬命令。
       * 与后端 `shell.rs::resolute_kind` 的判据一致（那边同样忽略 program）。
       */
      const fileKind = kind === 'reveal' || kind === 'openFile';
      const program = fileKind
        ? ''
        : kind === 'dir'
          ? prefs.filesMgrPath
          : kind === 'term'
            ? prefs.shellPath
            : prefs.editorPath;
      /*
       * `noProgram`：后端收到的是 `null`，也就是「交给系统默认程序」。
       *
       * 但「没有路径」不等于「没有名字可报」：`custom` + 空路径时 `toolName` 只能兜底成
       * 「自定义程序」，写进文案就是个现实里不存在的程序名（「在 自定义程序中打开目录」）；
       * 而**预设档**即使路径为空也有真名字 —— mac 的 Finder / 终端、编辑器的
       * 「系统默认程序」默认就是空路径（见 `tools.ts` 文件头），照旧写名字，
       * 否则 mac 用户的默认文案会从「在 Finder中打开目录」退化成更含糊的说法。
       */
      const noProgram = program.trim() === '';
      const customKey =
        kind === 'dir'
          ? isCustomKey(prefs.filesMgr)
          : kind === 'term'
            ? isCustomKey(prefs.shell)
            : isCustomKey(prefs.editor);
      const unnamed = noProgram && customKey;
      const label =
        kind === 'reveal'
          ? '打开目录'
          : kind === 'openFile'
            ? '打开文件'
            : kind === 'dir'
              ? unnamed
                ? '用系统默认程序打开目录'
                : `在 ${toolName('filesMgr', prefs.filesMgr, prefs.filesMgrPath)}中打开目录`
              : kind === 'term'
                ? unnamed
                  ? '用系统默认程序打开终端'
                  : `在项目目录打开 ${toolName('shell', prefs.shell, prefs.shellPath)}`
                : noProgram
                  ? '用系统默认程序打开项目'
                  : `用 ${toolName('editor', prefs.editor, prefs.editorPath)} 打开项目`;
      try {
        await ipc.openInShell(fullPath, kind, noProgram ? null : program);
        get().pushToast('info', `${label} · ${fullPath}`);
      } catch (e) {
        const error = asAppError(e);
        /*
         * v0.3.17（三段式）：`reveal` 的兜底 —— 退回「只打开目录」。
         *
         * 为什么需要：`reveal` 要求文件**在工作区里存在**（后端 `shell::open` 对文件类
         * kind 判 `exists()`）。可详情面板列的常常是**历史提交里的**文件，它早就被删了 /
         * 改名了 —— 这时正确定位是「打不开就至少把目录打开」，而不是弹一个
         * `PATH_MISSING` 让用户自己去找。
         *
         * 只兜 `PATH_MISSING`：其它错误（找不到 explorer / 系统拒绝）与「文件不存在」
         * 是两回事，重试打开目录也解决不了，照旧如实报。
         *
         * 只重试**一次**，且第二次的失败只报第二个错误（`打开目录失败`）——
         * 把两次的失败文本拼在一起只会得到一句用户读不懂的黑话。
         */
        if (kind === 'reveal' && error.code === 'PATH_MISSING') {
          /* 前端 `dirName`（既有工具，别新写一个）：相对目录，空串 = 文件就在仓库根 */
          const relativeDir = dirName(target ?? '');
          const root = repo.path.replace(/[\\/]+$/, '');
          const dirPath = relativeDir === '' ? root : `${root}/${relativeDir}`;
          /* 这条重试走的是既有 `dir` kind：仍然尊重设置里选的文件管理器 */
          const dirProgram = prefs.filesMgrPath.trim();
          try {
            await ipc.openInShell(dirPath, 'dir', dirProgram === '' ? null : dirProgram);
            get().pushToast('info', '已打开目录', `${dirPath}（这个文件不在工作区，没能选中）`);
            return;
          } catch (again) {
            failWith(asAppError(again), '打开目录失败');
            return;
          }
        }
        failWith(error, '本机打开失败');
      }
    },

    openDataDir: async () => {
      const state = get();
      if (state.dataDir === null) {
        state.pushToast('warn', '还不知道数据目录', '稍等一拍再试，或点「刷新」');
        return;
      }
      const program = state.prefs.filesMgrPath.trim();
      try {
        await ipc.openInShell(state.dataDir.path, 'dir', program === '' ? null : program);
      } catch (e) {
        failWith(asAppError(e), '打开数据目录失败');
      }
    },

    openLogDir: async () => {
      const state = get();
      if (state.dataDir === null) {
        state.pushToast('warn', '还不知道日志目录', '稍等一拍再试，或点「刷新」');
        return;
      }
      const program = state.prefs.filesMgrPath.trim();
      try {
        await ipc.openInShell(state.dataDir.logPath, 'dir', program === '' ? null : program);
      } catch (e) {
        failWith(asAppError(e), '打开日志目录失败');
      }
    },

    /* ============================== toast ============================== */
    pushToast: (kind, title, sub) => {
      toastSeq += 1;
      const item: ToastItem = sub === undefined ? { id: toastSeq, kind, title } : { id: toastSeq, kind, title, sub };
      set((prev) => ({ toasts: [...prev.toasts, item] }));
    },

    dismissToast: (id) => {
      set((prev) => ({ toasts: prev.toasts.filter((item) => item.id !== id) }));
    },

    /* ============================== P0-6 diff 窗口 / 浮层 ============================== */

    openFileDiff: async (input) => {
      const { repo } = get();
      if (repo === null) {
        return;
      }
      try {
        const result = await ipc.openDiffWindow({
          repoPath: repo.path,
          path: input.path,
          status: input.status,
          source: input.source,
          object: input.object,
          contextLabel: input.contextLabel,
        });
        // 独立窗口没开起来（WebView2 创建失败）→ 应用内浮层降级（单条 diff，无标签页）
        if (!result.windowOpened) {
          set({ diffFloat: result.payload });
        }
      } catch (e) {
        const err = asAppError(e);
        if (err.code === 'PATH_MISSING') {
          get().pushToast('warn', '这个文件已经不存在了', '可能已被删除或重命名，刷新后再看');
          return;
        }
        failWith(err, `打开 ${input.path} 的比对失败`);
      }
    },

    closeDiffFloat: () => {
      set({ diffFloat: null });
    },
  };
});

/** 会话落盘防抖时长。 */
export const SESSION_DEBOUNCE_MS = 200;

/**
 * 挂起的 200ms 定时器与串行写盘链（**模块级单例**）。
 *
 * 放在模块级而不是 `attachSessionPersistence` 的闭包里，是因为用户主动操作要能
 * 「立即写」（§1.7 的 `flushSession()`），而那条路径不持有闭包。
 * 仍然只有**一条**队列：立即写与防抖写共用 `sessionInflight`，否则两者会互相覆盖。
 */
let sessionTimer: ReturnType<typeof setTimeout> | null = null;
let sessionInflight: Promise<void> = Promise.resolve();

/**
 * 立即把当前标签会话入队落盘（用户主动操作的通道，§1.7）。
 *
 * - 先清掉挂起的 200ms 定时器：否则同一份状态 200ms 后又被写一次（白写一次盘，
 *   而且 `set_tabs_session` 那条命令还要跑一次归一化 + 比较）；
 * - 复用同一条 promise 链（**绝不开第二条队列**）；
 * - `sessionRestored === false` 时 no-op：bootstrap 恢复完之前写盘会用空 `openTabs`
 *   冲掉上次的标签组（diff 子窗口同理，它的 `sessionRestored` 永远是 false）。
 */
export function flushSession(): void {
  if (sessionTimer !== null) {
    clearTimeout(sessionTimer);
    sessionTimer = null;
  }
  writeSessionNow();
}

/** 把「当前状态」快照成会话并入队（调用方负责门禁之外的一切）。 */
function writeSessionNow(): void {
  const state = useAppStore.getState();
  // 门禁：bootstrap 恢复完之前绝不写盘，否则会用空 openTabs 冲掉上次的标签组
  if (!state.sessionRestored) {
    return;
  }
  // 会话在这里就先快照下来（串行队列可能延后执行，不能那时候再读状态）
  const session = buildSession(state.openTabs, state.tabMeta, state.activeTab, state.groups);
  // fire-and-forget：会话写失败不该冒泡到界面，`saveSession` 内部已静默
  sessionInflight = sessionInflight.then(() => saveSession(session));
}

/**
 * 安装「标签会话」持久化（只在主窗口调一次）。
 *
 * - 监听 `openTabs` / `activeTab` / **激活标签的元数据** / `groups`（用 zustand 的
 *   `subscribe` 统一监听，而不是在每个 action 里手写）；
 * - **debounce 200ms** 落盘，避免连续开关标签时疯狂写 `prefs.json`（后端还做了一次幂等去重）；
 * - `beforeunload` / 卸载时 flush 一次兜底（关窗那一瞬间的最后一个动作不会丢）；
 * - 返回值是清理函数（React effect cleanup 用）。
 *
 * ⚠️ 取舍：`saveSession` 是异步 IPC，`beforeunload` 里发出去的 write 可能来不及返回
 * 页面就没了（WebView2 在 unload 之后不再派发 IPC 回复）。这是**可接受**的：
 * 200ms debounce 已经覆盖了绝大多数改动（用户从最后一次开关标签到真的关窗，
 * 中间几乎必然超过 200ms），flush 只是补一道「刚好卡在 200ms 内」的保险。
 * 为了这一点点概率去改成同步写（`prefs.json` 落到 WebView 之外）不值得。
 */
export function attachSessionPersistence(): () => void {
  /**
   * 订阅键：只盯**激活标签**的元数据 + 分组列表（§1.7 硬要求 1）。
   *
   * 为什么只盯激活标签：非激活标签的元数据只会随「用户主动操作」变化，而那些操作
   * 全部走 `flushSession()` 立即写；把它们也拼进 key 只会让切标签多看几次字符串。
   * 但**激活标签的别名必须进 key** —— 改别名不动 `openTabs`，不进 key 就永远不写盘。
   *
   * ⚠️ 维护约定（加新动作时最容易踩的一条）：订阅键**只覆盖激活标签**，所以
   * **任何改标签元数据的动作都必须在末尾显式调 `flushSession()`**，否则改的是
   * 非激活标签时既不动 `openTabs`、也不动这个 key，那份改动就永远不会落盘。
   * 当前遵守这条的 8 个动作：`setAlias` / `createGroupAndMove` / `moveToGroup` /
   * `removeFromGroup` / `togglePin` / `closeOthers` / `closeToRight` / `removeTab`
   * （外加 `closeTab` / `enterEmptyState` 也各自 flush）。
   */
  const keyOf = (state: {
    openTabs: string[];
    activeTab: string | null;
    tabMeta: Record<string, TabMeta>;
    groups: string[];
  }): string => {
    const active = state.activeTab === null ? undefined : state.tabMeta[state.activeTab];
    const meta = `${active?.alias ?? ''}\u0001${active?.group ?? ''}\u0001${active?.pin ?? ''}`;
    return `${state.openTabs.join('|')}#${state.activeTab ?? ''}#${meta}#${state.groups.join('\u0001')}`;
  };
  // 用「当前状态」做基线：否则挂载后第一次任意状态变化（env probing → ready）就会被当成
  // 「标签变了」，从而把上一次的会话覆盖成空
  let lastKey = keyOf(useAppStore.getState());
  /** 门禁的上一次取值。用来识别「刚恢复完」这一刻（见下面 `justRestored`）。 */
  let restored = useAppStore.getState().sessionRestored;

  const unsubscribe = useAppStore.subscribe((state) => {
    if (!state.sessionRestored) {
      restored = false;
      return;
    }
    const key = keyOf(state);
    /*
     * **门禁刚打开的这一刻必须补写一次**（v0.3.4 修）。
     *
     * 恢复标签发生在 `sessionRestored` 还是 false 的时候（`bootstrap` 先 `restoreSession()`
     * 再置 true），那次变更被上面的门禁挡掉了；而置 true 本身不改 key，于是订阅不会触发写盘。
     * 结果：冷启动恢复完，`prefs.json` 里还是上一次的会话 —— 实测抓到过
     * 「界面里明明开着仓库，盘上 `tabsSession` 却是 null」，下次启动就只能靠最近仓库兜底。
     *
     * 补写是安全的：后端 `set_tabs_session` 有「值没变就不落盘」的快路径，没变化时零成本。
     */
    const justRestored = !restored;
    if (!justRestored && key === lastKey) {
      return;
    }
    restored = true;
    lastKey = key;
    if (sessionTimer !== null) {
      clearTimeout(sessionTimer);
    }
    sessionTimer = setTimeout(() => {
      sessionTimer = null;
      writeSessionNow();
    }, SESSION_DEBOUNCE_MS);
  });

  const flush = (): void => {
    flushSession();
  };

  window.addEventListener('beforeunload', flush);
  return () => {
    flush();
    window.removeEventListener('beforeunload', flush);
    unsubscribe();
  };
}

/** 计算浮层位置（组件复用，保持 `lib/menu.ts` 是唯一实现）。 */
export function menuPosition(x: number, y: number, width: number, height: number): { left: number; top: number } {
  return clampToViewport(x, y, width, height, 8);
}

/** 供测试与组件读取的默认偏好（不含副作用）。 */
export const STORE_DEFAULT_PREFS = DEFAULT_PREFS;

export type { UiSnapshot };
