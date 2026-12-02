/**
 * SVN → Git 形态的纯函数映射层（docs/14 §3.3 白名单第 7 条的「数据源切换」）。
 *
 * **零 React、零 IPC、零 store**：只做形状转换，好让 `ChangeList` / `HistoryList` /
 * `StatusBar` **一行都不用改**就能渲染 SVN 数据 —— 这是「不改变更 / 历史视图」的全部原因。
 *
 * 三张表：
 * - `svnToRepo()`：`WcInfo` → `RepoSnapshot`（`vcs:'svn'` + `wc`）
 * - `svnToStatus()`：`SvnStatusSnapshot` → `StatusSnapshot`（两框靠 `staged` 分）
 * - `svnToCommits()`：`SvnLogPage` → `LogPage`（`hash = rN`，`HistoryList` 自会显示 `rN`）
 *
 * 分支 / 标签**没有对应表**：svn 下侧栏只显示工作副本挂着的那个目录（`WcInfo.branchDir`），
 * 不去列 `branches/` / `tags/`（产品口径：只做更新、提交、看历史）。
 *
 * 状态字母的映射是有损的，这里的选择写清楚（`FileStatus` 只有 5 个字母 A/M/D/R/U）：
 * - `C`（冲突）→ `U`：`ChangeList` 已经把 `U` 当冲突处理（`:187`、`:639`），
 *   `StatusBadge` 的 `U` 文案就是「冲突」；
 * - `?`（未版本化）→ `A`：Git 侧未跟踪文件也走 `A`，语义一致（「还没进版本库」）；
 * - `!`（missing）→ `D`：行还在、文件没了，与 Git 的 deleted 同渲染。
 */

import type {
  Commit,
  FileChange,
  FileStatus,
  LogPage,
  RepoSnapshot,
  StatusSnapshot,
  SvnChange,
  SvnLogPage,
  SvnStatusSnapshot,
  WcInfo,
} from './types';

/** SVN 单字母 → `FileStatus`（有损，见文件头）。 */
export function svnLetter(letter: string): FileStatus {
  switch (letter) {
    case 'M':
      return 'M';
    case 'A':
      return 'A';
    case 'D':
    case '!':
      return 'D';
    case 'C':
      return 'U';
    case '?':
      return 'A';
    default:
      // 未知字母按「修改」渲染：宁可显示一个铅笔，也不要让这一行消失
      return 'M';
  }
}

/**
 * 分支短名：`trunk` / `art-v2` / `v1.0`。
 *
 * 后端已经把 `branches/` `tags/` 前缀剥掉了（docs/14 §7-10），这一层只兜两件事：
 * ① 空串 → 用 `null`（上层再退到 WC 目录名）；② 顺手去掉前导 `/`。
 */
export function svnShortName(branchDir: string | null): string | null {
  if (branchDir === null) return null;
  const trimmed = branchDir.replace(/^\/+/, '').trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * `WcInfo` → `RepoSnapshot`。
 *
 * 字段语义（与 Git 侧同名字段的对照写在 `commands/svn.rs` 的注释里）：
 * - `path` = **WC 根**（不是所选目录）；`name` = WC 根目录名；
 * - `gitVersion` 复用为 svn 版本串；`currentBranch` = 分支短名；
 * - `headHash` = `r<BASE revision>`（历史行的 hash 也是 `rN`，两者同形）；
 * - `ahead` / `behind` = `null`（svn 没有 upstream，F 区不画 `↑↓`）；
 * - `hasRemote` = false、`remotes` / `remoteUrls` 空 —— svn 的「远端」是仓库 URL；
 * - `userConfigured` = true（svn 不在客户端配署名）。
 *
 * `currentBranch` 只从 `WcInfo.branchDir` 推断（`trunk` / `branches/art-v2` →
 * `branches/art-v2` 的短名），取不到就用 WC 目录名兜底 —— **不再去问仓库**：
 * 列表里的其它分支与本客户端无关，svn 下不提供切换。
 */
export function svnToRepo(wc: WcInfo, changeCount: number): RepoSnapshot {
  const wcRoot = wc.wcRoot.replace(/\\/g, '/');
  const name = wcRoot.split('/').filter((part) => part !== '').pop() ?? wcRoot;
  const short = svnShortName(wc.branchDir) ?? name;
  return {
    path: wcRoot,
    name,
    gitVersion: wc.svnVersion,
    currentBranch: short,
    detached: false,
    headHash: `r${wc.revision}`,
    ahead: null,
    behind: null,
    hasRemote: false,
    remotes: [],
    remoteUrls: {},
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: changeCount === 0,
    changeCount,
    vcs: 'svn',
    wc,
  };
}

/**
 * `svn log -v` 的 `<path>` 是**仓库绝对路径**（`/trunk/docs/readme.md`），
 * 而变更列表 / 详情面板要的是**工作副本相对路径**（`docs/readme.md`）。
 *
 * 剥的是当前分支目录前缀（`trunk` / `branches/art-v2` / `tags/v1.0`）。
 * 剥不掉（历史里跨分支改的文件、trunk-less 布局）就只去掉前导 `/` —— 宁可多一层前缀，
 * 也不要拼出一个不存在的路径去打开 diff。
 */
export function svnRepoPathToWcPath(rawPath: string, branchDir: string | null): string {
  const full = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const dir = (branchDir ?? '').replace(/^\/+|\/+$/g, '');
  if (dir !== '' && (full === dir || full.startsWith(`${dir}/`))) {
    const rest = full.slice(dir.length).replace(/^\/+/, '');
    if (rest !== '') return rest;
  }
  return full;
}

/** 一条 `SvnChange` → 一行 `FileChange`（`staged` 由影子清单决定）。 */
export function svnChangeToFile(change: SvnChange): FileChange {
  return {
    path: change.path,
    origPath: null,
    status: svnLetter(change.status),
    // svn status 不给行数：`null` 让 ChangeList 渲染 `+?`（不是 `+0`）
    add: change.add,
    del: change.del,
    binary: change.binary,
    staged: change.staged,
  };
}

/**
 * `SvnStatusSnapshot` → `StatusSnapshot`。
 *
 * `stagedSet` 是客户端影子清单（M1 才有真值；M0 传空数组 → 全部落在「未暂存」框，
 * 与 docs/13 §11.4 末段「刷新 / 打开后 D-2 恒为空」一致）。
 *
 * `pendingCount`（后端算的 D-2 文件数）**不参与**这里的分框：分框只认 `staged`，
 * 两者在 M1 由 `reconcileSvnStage` 对齐。
 */
export function svnToStatus(raw: SvnStatusSnapshot, stagedSet: readonly string[] = []): StatusSnapshot {
  const stagedLookup = new Set(stagedSet.map((p) => p.replace(/\\/g, '/')));
  const changes: FileChange[] = [];
  for (const change of raw.changes) {
    // 目录行不进变更列表：ChangeList 只渲染文件（Git 侧本来就没有目录行）
    if (change.isDir) continue;
    const staged = stagedLookup.has(change.path);
    changes.push(svnChangeToFile({ ...change, staged }));
  }
  const stagedCount = changes.filter((c) => c.staged).length;
  return {
    changes,
    stagedCount,
    unstagedCount: changes.length - stagedCount,
    branch: null,
    countsPending: false,
  };
}

/**
 * 一条 `Revision` → `Commit`。
 *
 * `hash` = `r<rev>`：`HistoryList` 用 `commit.hash.slice(0, 7)` 取短串（`:175`），
 * `r123` 会原样显示成 `r123`，不需要给它加分支。`parents` 留空 —— 一旦填假值，
 * `computeGraph` 会画出并不存在的合并点（docs/14 §7-1）。
 */
export function svnRevisionToCommit(revision: { revision: number; author: string; ts: string; msg: string }): Commit {
  const firstLine = revision.msg.split('\n')[0] ?? '';
  return {
    hash: `r${revision.revision}`,
    shortHash: `r${revision.revision}`,
    msg: firstLine,
    author: revision.author,
    // svn log 不给 email（`<author>` 是服务端账号名）
    authorEmail: '',
    ts: revision.ts,
    parents: [],
    isMerge: false,
    unpushed: false,
    orphaned: false,
  };
}

/** `SvnLogPage` → `LogPage`（`applyLog` 直接吃这个形状）。 */
export function svnToCommits(page: SvnLogPage): LogPage {
  return {
    commits: page.revisions.map(svnRevisionToCommit),
    totalLoaded: page.totalLoaded,
    hasMore: page.hasMore,
  };
}
