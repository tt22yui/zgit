/**
 * ZGit · 错误码 → 中文文案 + 可执行动作（R-1~R-11）
 *
 * 约定（架构文档 §B4）：**错误码是唯一契约**。
 * 组件只 `switch (err.code)`，绝不判断 stderr 文本；stderr 原文只放 `detail`，
 * 供「查看详细输出」折叠展示。
 */
import type { AppErrorDto, ErrCode, TagConflictInfo } from './types';

/** 前端统一使用的错误对象；`ipc.ts` 把所有 reject 归一化成它。 */
export class AppError extends Error {
  readonly code: ErrCode;
  readonly detail: string | null;
  /** 仅标签冲突类错误携带（`TAG_EXISTS_*`）；其余错误为 null */
  readonly tagConflict: TagConflictInfo | null;

  constructor(
    code: ErrCode,
    message: string,
    detail: string | null = null,
    tagConflict: TagConflictInfo | null = null,
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.detail = detail;
    this.tagConflict = tagConflict;
  }

  /** 转到 Rust → TS 的 DTO 形态（便于日志/上报）。 */
  toDto(): AppErrorDto {
    return {
      code: this.code,
      message: this.message,
      detail: this.detail,
      ...(this.tagConflict === null ? {} : { tagConflict: this.tagConflict }),
    };
  }
}

/** 把后端随错误带回来的 `tagConflict` 收窄成结构化载荷（形状不对就当没有）。 */
function parseTagConflict(raw: unknown): TagConflictInfo | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const tag = record['tag'];
  if (typeof tag !== 'string' || tag === '') return null;
  return {
    tag,
    remote: typeof record['remote'] === 'string' && record['remote'] !== '' ? record['remote'] : 'origin',
    sameCommit: record['sameCommit'] === true,
    localCommit: typeof record['localCommit'] === 'string' ? record['localCommit'] : '',
    remoteCommit: typeof record['remoteCommit'] === 'string' ? record['remoteCommit'] : '',
  };
}

/** 归一化：任何 `unknown` → `AppError`（未知错误 → GIT_FAILED）。 */
export function normalizeError(e: unknown): AppError {
  if (e instanceof AppError) return e;

  if (e && typeof e === 'object') {
    const raw = e as Record<string, unknown>;
    const code = raw['code'];
    const message = raw['message'];
    const detail = raw['detail'];
    if (typeof code === 'string' && typeof message === 'string') {
      const detailText =
        typeof detail === 'string' ? detail : detail === null || detail === undefined ? null : String(detail);
      return new AppError(code as ErrCode, message, detailText, parseTagConflict(raw['tagConflict']));
    }
    // Tauri 在命令未注册时抛出纯字符串
    if (typeof raw['toString'] === 'function') {
      const text = String(e);
      if (text) return new AppError('GIT_FAILED', '操作失败', text);
    }
  }

  if (typeof e === 'string' && e.length > 0) {
    return new AppError('GIT_FAILED', '操作失败', e);
  }

  return new AppError('GIT_FAILED', '操作失败', String(e));
}

/** 可执行动作的语义 key，由调用方映射到具体处理函数。 */
export type ErrorActionKind =
  | 'retry'
  | 'pull-ff-only'
  /** 标签冲突（同提交仅对象不同）：用本地标签覆盖远端同名标签，见 `store.overrideRemoteTag` */
  | 'override-remote-tag'
  | 'open-terminal'
  | 'copy-remote'
  /**
   * v0.3.4：就地展开「用户名 + 访问令牌」表单，存进系统凭据助手后重跑刚才的操作。
   *
   * 只有 `AUTH_REQUIRED` 用它：那是**唯一**一种「填一次就能在应用内自己解决」的认证失败。
   */
  | 'login-credential'
  /**
   * v1.2.x：到站点网页上授权 / 建令牌（GitHub、Gitee）。
   *
   * 只对认得的托管站点有意义：GitHub 打开带 scope 的令牌页、Gitee 打开私人令牌页。
   * 认不出的站点（自建 GitLab 等）由弹窗**退回**成「打开终端」——
   * 那条路对任何远端都成立，所以按钮不会变成死胡同。
   */
  | 'web-authorize'
  /** v0.3.4：复制打印公钥的命令（SSH 认证失败时把公钥贴到站点用） */
  | 'copy-public-key'
  | 'open-download-page'
  | 'open-editor'
  | 'recheck-git'
  | 'pick-folder'
  | 'git-init'
  | 'show-detail';

export interface ErrorAction {
  kind: ErrorActionKind;
  label: string;
  /** true = 主按钮 */
  primary?: boolean;
}

export interface ErrorInfo {
  /** 面向用户的一句话（可直接做 toast / 弹窗标题） */
  title: string;
  /** 补充说明：为什么、下一步怎么办 */
  hint?: string;
  /** 可执行动作（为空表示只提示） */
  actions: ErrorAction[];
  /** 是否提供「查看详细输出」（展开 stderr 原文） */
  showDetail: boolean;
}

/**
 * 错误码文案总表。R-1~R-11 的每条错误场景都能在这里找到对应文案。
 */
export const ERROR_INFO: Record<ErrCode, ErrorInfo> = {
  GIT_MISSING: {
    title: '未找到 Git',
    hint: '请先安装 Git for Windows，安装后回到这里点「重新检测」。',
    actions: [
      { kind: 'recheck-git', label: '重新检测', primary: true },
      { kind: 'open-download-page', label: '打开下载页' },
    ],
    showDetail: true,
  },
  NOT_A_REPO: {
    title: '这里不是 Git 仓库',
    hint: '选一个仓库根目录打开；想从零开始，用「在此处初始化仓库」（git init）。SVN 工作副本请用其他客户端。',
    actions: [
      { kind: 'pick-folder', label: '打开其他文件夹', primary: true },
      { kind: 'git-init', label: '在此处初始化仓库' },
    ],
    showDetail: true,
  },
  ALREADY_REPO: {
    title: '这个文件夹已经是 Git 仓库',
    hint: '不用再新建。「打开仓库文件夹」可以直接打开它，里面的提交和分支都还在。',
    actions: [{ kind: 'pick-folder', label: '打开仓库文件夹', primary: true }],
    showDetail: false,
  },
  TARGET_NOT_EMPTY: {
    title: '目标目录不是空的',
    hint: 'git 不允许克隆到非空目录。可以改成合并式克隆：会先把仓库拉到临时目录再并进来，同名文件保留你本地的版本（之后显示为「已修改」）。',
    actions: [{ kind: 'pick-folder', label: '换个位置', primary: true }],
    showDetail: false,
  },
  PATH_MISSING: {
    title: '路径不存在或无法读取',
    hint: '仓库可能已被移动或删除，请从最近列表中移除它，或重新打开文件夹。',
    actions: [{ kind: 'pick-folder', label: '打开其他文件夹', primary: true }],
    showDetail: false,
  },
  NO_REMOTE: {
    title: '这个仓库没有配置远程地址',
    hint: '拉取、推送、更新所有分支都需要先添加 remote。',
    actions: [{ kind: 'open-terminal', label: '打开终端' }],
    showDetail: true,
  },
  NO_UPSTREAM: {
    title: '当前分支还没有上游分支',
    hint: '首次推送会自动创建并关联上游（git push -u origin <branch>）。',
    actions: [{ kind: 'retry', label: '重试', primary: true }],
    showDetail: true,
  },
  NON_FAST_FORWARD: {
    title: '远端有你本地没有的提交，推送被拒绝',
    hint: '先拉取（--ff-only）把远端提交取回来，再推送。',
    actions: [
      { kind: 'pull-ff-only', label: '先拉取（--ff-only）', primary: true },
      { kind: 'show-detail', label: '查看详细输出' },
    ],
    showDetail: true,
  },
  TAG_EXISTS_SAME_COMMIT: {
    title: '远端已有同名标签，指向同一个提交',
    hint: '标签对象不同只是因为本地重新打过一次（提交内容没变）。覆盖远端标签即可继续推送，提交历史不会改动；覆盖后再推一次即可补齐其余分支与标签。',
    actions: [
      { kind: 'override-remote-tag', label: '覆盖远端标签', primary: true },
      { kind: 'show-detail', label: '查看详细输出' },
    ],
    showDetail: true,
  },
  TAG_EXISTS_OTHER_COMMIT: {
    title: '远端已有同名标签，指向不同的提交',
    hint: '本地和远端的同名标签不是同一个提交。先决定保留哪一个：在终端里把本地标签改名（删掉后按新名字重打），或删掉远端标签后再推；不会自动覆盖。',
    actions: [
      { kind: 'open-terminal', label: '打开终端', primary: true },
      { kind: 'show-detail', label: '查看详细输出' },
    ],
    showDetail: true,
  },
  DIVERGED: {
    title: '本地与远端已分叉，需要手动合并',
    hint: '快进拉取无法完成。请在本机终端里处理合并或变基。',
    actions: [{ kind: 'open-terminal', label: '打开终端', primary: true }],
    showDetail: true,
  },
  AUTH_REQUIRED: {
    /*
     * v1.2.x：原来的「需要凭据才能访问远端 / 推送需要这一站的凭据」是术语堆叠，
     * 而且写死「推送」—— 克隆失败时用户被告知推送需要凭据，说的不是他刚做的事。
     * 现在标题只说人话，具体动词交给弹窗按来源补（`errorModal.tsx` 的 `hintText`）。
     */
    title: '需要登录这个站点',
    hint: '这台机器上还没有这个站点的账号密码。',
    actions: [
      { kind: 'login-credential', label: '登录', primary: true },
      { kind: 'web-authorize', label: '使用网页授权' },
    ],
    showDetail: true,
  },
  /*
   * v0.3.4：SSH 的认证失败单独一条。
   *
   * 为什么不能和 `AUTH_REQUIRED` 共用一屏：那屏的主按钮是「登录（填令牌）」，
   * 而 SSH 远端根本不用 HTTP 凭据助手 —— 用户填完令牌再试一次，还是同一句
   * `Permission denied (publickey)`。这里的出路只有「换钥匙 / 把公钥加到站点」。
   */
  SSH_AUTH_REQUIRED: {
    title: 'SSH 私钥没有被接受，检查密钥或把公钥加到站点',
    hint: '复制公钥内容贴到站点的 SSH Keys 页面；或在 设置 → Git 里换一把私钥。',
    actions: [
      { kind: 'copy-public-key', label: '复制公钥', primary: true },
      { kind: 'open-terminal', label: '打开终端' },
      { kind: 'retry', label: '重试' },
    ],
    showDetail: true,
  },
  /*
   * 这条不再把用户赶去终端。
   *
   * `git stash pop` 撞车不写 `MERGE_HEAD`，老后端因此把仓库判成 `idle`，界面只能停在
   * 变更页、让人「去终端解决」。现在后端靠 `git ls-files -u` 认出这一态（`unmerged`），
   * 应用自己把冲突视图打开 —— 文案与动作都跟着改成指向它。
   */
  STASH_CONFLICT: {
    title: '恢复贮藏时发生冲突，贮藏未删除',
    hint: '冲突文件已经在冲突视图里打开了：逐块选好保留哪一侧，再标记为已解决 —— 这一步不需要提交。',
    actions: [],
    showDetail: true,
  },
  NOTHING_TO_COMMIT: {
    title: '暂存区为空，先暂存文件才能提交',
    hint: '在「未暂存」框里点行右侧的「暂存」，或点组头的「全部暂存」。',
    actions: [],
    showDetail: false,
  },
  NOTHING_TO_STASH: {
    title: '工作区没有改动',
    hint: '没有可贮藏的内容；改点东西再来。',
    actions: [],
    showDetail: false,
  },
  INVALID_BRANCH_NAME: {
    title: '分支名不合法',
    hint: '分支名不能为空、不能含空格或 ~ ^ : ? * [ \\ 等字符，且不能以 / 结尾。',
    actions: [],
    showDetail: false,
  },
  BRANCH_EXISTS: {
    title: '同名分支已存在',
    hint: '换一个名字，或直接在侧栏切到已有分支。',
    actions: [],
    showDetail: false,
  },
  BRANCH_NOT_MERGED: {
    title: '这个分支还有没合并的提交',
    hint: '确认不要了就勾上「强制删除」再点一次；或者先把它合并到目标分支。',
    actions: [],
    showDetail: false,
  },
  COMMIT_IDENTITY_MISSING: {
    title: '请先配置 Git 用户名与邮箱',
    hint: '在终端里执行下面两条命令后，点「我已配置好，重新检测」。',
    actions: [{ kind: 'open-terminal', label: '打开终端' }],
    showDetail: false,
  },
  TOO_LARGE: {
    title: '内容过大，已省略展示',
    hint: '这个文件超出了单次展示上限（5MB / 20000 行），请在编辑器中查看。',
    actions: [{ kind: 'open-editor', label: '在编辑器中打开', primary: true }],
    showDetail: false,
  },
  TIMEOUT: {
    title: '操作超时，已终止',
    hint: '网络较慢或仓库过大；请稍后重试，或在终端里手动执行。',
    actions: [
      { kind: 'retry', label: '重试', primary: true },
      { kind: 'open-terminal', label: '打开终端' },
    ],
    showDetail: true,
  },
  BUSY: {
    title: '另一个操作正在进行中',
    hint: '等当前操作完成后再试。',
    actions: [],
    showDetail: false,
  },
  DIFF_WINDOW_FAILED: {
    title: '无法打开独立窗口，已改为应用内浮层',
    hint: '不影响查看；按 Esc 关闭浮层。',
    actions: [],
    showDetail: true,
  },
  WORKTREE_DIRTY: {
    title: '工作区有未提交的改动',
    hint: '先提交或贮藏这些改动再操作：重置 / 检出 / 回滚会覆盖它们。',
    actions: [],
    showDetail: false,
  },
  OPERATION_CONFLICT: {
    title: '有冲突需要手动解决',
    hint: '到终端里处理冲突，或点「放弃」回滚这次操作；界面已按当前状态刷新。',
    actions: [{ kind: 'open-terminal', label: '打开终端', primary: true }],
    showDetail: true,
  },
  LEASE_OUTDATED: {
    title: '远端在你确认之后又被改过',
    hint: '这次强制推送已被拒绝（--force-with-lease 的保护）。重新打开「强制推送」看一眼新的远端版本，再决定要不要覆盖。',
    actions: [{ kind: 'retry', label: '重新判断', primary: true }, { kind: 'show-detail', label: '查看详细输出' }],
    showDetail: true,
  },
  /*
   * v1.2.x：网络层失败单独一条。
   *
   * 以前这类失败落在 `GIT_FAILED`（「git 命令执行失败 · 展开看原文」），用户在私有仓库
   * 克隆失败时看到的是一大段英文 SSL 报错，第一反应是「我没登录」——方向完全错了。
   * 这句只说两件事：**不是登录问题**，以及**先重试 / 再看代理**。
   */
  NETWORK: {
    title: '连不上远端',
    hint: '不是账号密码的问题 —— 连接在认证之前就断了（公司网络 / 代理 / 节点把 TLS 掐了）。点「重试」再来一次；一直失败就换个节点或关掉代理再试。',
    actions: [
      { kind: 'retry', label: '重试', primary: true },
      { kind: 'show-detail', label: '查看详细输出' },
    ],
    showDetail: true,
  },
  GIT_FAILED: {
    title: 'git 命令执行失败',
    hint: '展开详细输出可以看到 git 的原始报错。',
    actions: [
      { kind: 'retry', label: '重试', primary: true },
      { kind: 'show-detail', label: '查看详细输出' },
    ],
    showDetail: true,
  },
};

/** 取某个错误码的文案（未知码兜底到 GIT_FAILED，防御后端新增码）。 */
export function errorInfoOf(err: AppError): ErrorInfo {
  return ERROR_INFO[err.code] ?? ERROR_INFO.GIT_FAILED;
}

/** toast 用的一行文案：优先后端 message（已面向用户），否则用表里的 title。 */
export function errorText(err: AppError): string {
  if (err.message && err.message.trim().length > 0 && err.message !== '操作失败') return err.message;
  return errorInfoOf(err).title;
}

/** 可折叠的 stderr 原文（可能为空串）。 */
export function errorDetail(err: AppError): string {
  return err.detail ?? '';
}
