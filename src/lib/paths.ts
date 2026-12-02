/**
 * ZGit · 路径与行数文案（纯函数）
 *
 * 约定（架构文档 §B4）：
 * - 路径全程 UTF-8 原样、`/` 分隔，绝不转义；
 * - `FileChange.add/del` 为 `null` 表示「二进制 / 超限 / 取不到」，必须渲染 `+?`，
 *   **不得**渲染 `+0`（`+0` 会被用户理解成「没有新增」，属于错误信息）。
 *
 * v0.3.17：仓库路径的归一化与相等判定（[`normalizeRepoPath`] / [`repoKey`] /
 * [`sameRepo`]）也收在这里，成为**全应用唯一一份**实现。
 *
 * 为什么放这个文件：以前有三份各写各的（`store.ts::sameRepo`、
 * `session.ts::normalize`、`scrollMemory.ts::keyOf`），其中 `scrollMemory` 那份的注释
 * 写着「不能 import store，会成环」—— 三份里有一份忘了去尾斜杠，于是
 * `D:/a/b/` 与 `D:/a/b` 被判成两个不同仓库（切标签时被当成「换了个仓库」）。
 * 本文件只依赖 `./types`（纯类型）与 `./platform`（纯 UA 判定，自己不 import 任何
 * Tauri / React），不 import store —— 任何模块都可以引用它而不成环，这是它能当
 * 唯一实现的前提。
 */
import { PLATFORM, type Platform } from './platform';
import type { FileChange, FileStatus, StatusSnapshot } from './types';

/** 按 `/` 切段（去掉空段与结尾斜杠）。 */
export function pathSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '');
}

/** 文件名（最后一段）；路径为空时返回空串。 */
export function baseName(path: string): string {
  const segments = pathSegments(path);
  return segments.length === 0 ? '' : segments[segments.length - 1] ?? '';
}

/** 所在目录（去掉最后一段）；文件在根目录时返回空串。 */
export function dirName(path: string): string {
  const segments = pathSegments(path);
  if (segments.length <= 1) {
    return '';
  }
  return segments.slice(0, -1).join('/');
}

/**
 * 仓库内部统一的 `/` 分隔路径 → **本机原生写法**（v0.3.18）。
 *
 * 为什么需要：`RepoSnapshot.path` 全程是正斜杠（架构 §B4：路径不转义、不转分隔符），
 * 但用户把它粘到资源管理器地址栏 / Finder「前往文件夹」/ 终端里时，
 * Windows 只认反斜杠 —— 正斜杠粘进 `cmd.exe` 会被当成开关，粘进地址栏则可能什么都不发生。
 * 这一条只影响**给人复制的文本**，绝不回写任何内部的路径字段。
 *
 * - Windows：`/` → `\`。UNC 的 `//server/share` 因此变成 `\\server\\share`，正是要的结果；
 * - macOS：POSIX 路径原样输出（反斜杠在 POSIX 里是合法文件名字符，不能动）。
 *
 * 与 Rust 侧 `native_path()` 同一口径（`ai/02-lessons.md` 第七节「正斜杠进 argv」那条）：
 * 单测必须显式传 `platform`，否则在开发机上钉不住另一条分支。
 *
 * @param path 仓库内部路径（正斜杠）
 * @param platform 目标平台，默认当前运行平台
 *
 * @example nativePath('D:/work/zgit', 'windows') === 'D:\\work\\zgit'
 * @example nativePath('/Users/me/repo', 'mac') === '/Users/me/repo'
 */
export function nativePath(path: string, platform: Platform = PLATFORM): string {
  return platform === 'windows' ? path.replace(/\//g, '\\') : path;
}

/* ------------------ 仓库路径：归一化与相等判定（v0.3.17） ------------------ */

/** Windows 盘符形态：`X:/…`（含裸 `X:`）。 */
const DRIVE_LETTER = /^[A-Za-z]:(\/|$)/;

/** 只有盘符、没有分隔符（`C:`）—— 归一化时补成盘符根（`C:/`）。 */
const DRIVE_ONLY = /^[A-Za-z]:$/;

/** 盘符根（`C:/`）—— 去尾斜杠时必须保住它，否则会变成 `C:`。 */
const DRIVE_ROOT = /^[A-Za-z]:\/$/;

/**
 * 是否是「Windows 形态」的路径（盘符形态，或 UNC 的 `//server/…`）。
 *
 * 只有这类路径在比较时忽略大小写：Windows 的文件系统本身不区分
 * `D:/Work` 与 `d:/work`，用户从别处粘贴进来的拼写也常常是任意大小写。
 */
function isWindowsForm(path: string): boolean {
  return DRIVE_LETTER.test(path) || path.startsWith('//');
}

/**
 * 大小写口径要看的平台：Win / macOS 的文件系统默认不区分大小写，Linux 区分。
 *
 * 复用 `./platform.ts` 的 `Platform`（`'windows' | 'mac'`）再加 `'linux'` ——
 * 前端运行时只可能是前两个，`'linux'` 只用于单测与显式传参。
 */
export type CasePlatform = Platform | 'linux';

/** 该平台上路径比较是否忽略大小写（Win 的 NTFS、mac 的 APFS 默认都不区分）。 */
function foldsCase(platform: CasePlatform): boolean {
  return platform !== 'linux';
}

/**
 * 归一化仓库路径（**只做无损改写，绝不 lowercase**）。
 *
 * 规则（逐条对应体检报告里三份实现的并集）：
 * 1. 反斜杠 → 正斜杠；折掉重复的 `/`（开头的 `//` 是 UNC 根，保留）；
 * 2. 去掉尾斜杠，但**根路径要保住**：`C:/` 不能变成 `C:`、`/` 不能变成空串；
 *    `D:/a/b/` → `D:/a/b`（这就是本轮修的 bug：旧 `store.ts::sameRepo` 没去尾斜杠，
 *    于是 `D:/a/b/` 与 `D:/a/b` 被当成两个不同仓库，切标签时表现为「换了仓库」）；
 * 3. 盘符统一大写（`d:/x` → `D:/x`）；
 * 4. 大小写**不在这里动**：`normalizeRepoPath('D:/Work')` 原样保留 `Work`。
 *    为什么不一律转小写 —— Linux 的 ext4 上 `/a/B` 与 `/a/b` 真是两个目录，
 *    一律小写会把它们合并成一个，用户会在「另一个仓库」里看到别人的文件。
 *    大小写只在**比较时**按平台决定（见 [`repoKey`]）。
 *
 * `C:`（只有盘符）补成 `C:/`：Windows 上两者指同一个盘根，用户手改
 * `prefs.json` 时也常写成 `C:`，不补就会多出一个「另一个仓库」的标签。
 *
 * 空串 / 纯斜杠 / 带空格与中文的路径都按原样处理，不抛错。
 */
export function normalizeRepoPath(path: string): string {
  if (path === '') {
    return '';
  }
  // 1. 分隔符统一 + 折重复斜杠（UNC 的前导 `//` 原样保留）
  const slashed = path.replace(/\\/g, '/');
  const unc = slashed.startsWith('//');
  let text = unc
    ? `//${slashed.slice(2).replace(/\/{2,}/g, '/')}`
    : slashed.replace(/\/{2,}/g, '/');
  // 2. 盘符大写
  const head = text.slice(0, 1);
  if (DRIVE_LETTER.test(text) && head !== head.toUpperCase()) {
    text = head.toUpperCase() + text.slice(1);
  }
  // 3. `C:` → `C:/`
  if (DRIVE_ONLY.test(text)) {
    return `${text}/`;
  }
  // 4. 去尾斜杠（盘符根与 POSIX 根 `/` 不动）
  while (text.length > 1 && text.endsWith('/') && !DRIVE_ROOT.test(text)) {
    text = text.slice(0, -1);
  }
  return text;
}

/**
 * 比较用的规范键（`Map` / `Set` 的 key，或 `===` 直接比）。
 *
 * `normalizeRepoPath` 之后再按平台折叠大小写：**Windows / macOS 折、Linux 不折**。
 * **这是全应用唯一一处决定「是否忽略大小写」的地方。**
 *
 * 为什么按平台而不是按「路径形态」（v0.3.17 的取舍）：
 * - NTFS（Windows）与 **APFS（macOS 默认不区分大小写）** 上 `/Users/x/Repo` 与
 *   `/Users/x/repo` 是**同一个目录**；把它们当成两个仓库，用户会得到两个标签、
 *   两套滚动位置、两套忙碌隔离 —— 而磁盘上只有一个仓库；
 * - ext4（Linux）区分大小写，那两个路径**真是**两个目录，合并就是错的。
 * 旧实现（`store.ts::sameRepo` / `session.ts::normalize` / `scrollMemory::keyOf`）
 * 是**全平台无条件 `toLowerCase()`** —— mac 上是对的，Linux 上是错的；
 * v0.3.17 先收紧成「只折盘符形态」，那又把 mac 的宽松性收掉了（QA P1），
 * 所以现在按平台判定：win + mac 折、linux 不折。
 *
 * 盘符 / UNC 形态**任何平台都折**：`d:/a` 这种拼写出现在 mac / linux 上必然是外部
 * 带进来的 Windows 路径，按 Windows 口径比较才是用户期望。
 *
 * @param path 仓库路径
 * @param platform 大小写口径所属平台（默认取 `./platform.ts` 的 `PLATFORM`，
 *   测试里显式传 `'mac'` / `'linux'` 就能钉住两条分支）
 *
 * @example repoKey('d:\\a\\b\\') === repoKey('D:/a/b')            // 盘符形态，恒折
 * @example repoKey('/Users/x/Repo', 'mac') === repoKey('/Users/x/repo', 'mac')
 * @example repoKey('/a/B', 'linux') !== repoKey('/a/b', 'linux')  // ext4 区分大小写
 */
export function repoKey(path: string, platform: CasePlatform = PLATFORM): string {
  const text = normalizeRepoPath(path);
  return isWindowsForm(text) || foldsCase(platform) ? text.toLowerCase() : text;
}

/**
 * 两个路径是否指向同一个仓库（`null` 与 `null` 相等，`null` 与任何字符串不等）。
 *
 * 唯一实现见 [`repoKey`]：三份重复实现（`store.ts` / `session.ts` /
 * `scrollMemory.ts`）已全部改为引用这里，不要再就地手写
 * `replace(/\\/g, '/')` + `toLowerCase()` —— 那样迟早有一处漏掉去尾斜杠。
 *
 * `platform` 默认跟当前运行平台走（`PLATFORM`），调用点无需传；只有单测需要显式指定。
 */
export function sameRepo(
  left: string | null,
  right: string | null,
  platform: CasePlatform = PLATFORM,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return repoKey(left, platform) === repoKey(right, platform);
}

/**
 * 长路径省略中间，保留末尾 `maxSegments` 段。
 *
 * `a/b/c/d/e.txt` + maxSegments=3 → `…/c/d/e.txt`；
 * 段数不超过上限时原样返回。
 */
export function shortenPath(path: string, maxSegments = 3): string {
  if (maxSegments <= 0) {
    return path;
  }
  const segments = pathSegments(path);
  if (segments.length <= maxSegments) {
    return path;
  }
  return `…/${segments.slice(segments.length - maxSegments).join('/')}`;
}

/**
 * 单行展示用的中段截断（按字符数，用于 title 之外的紧凑位置）。
 *
 * @param text 原文
 * @param max 最大字符数（含省略号）
 */
export function truncateMiddle(text: string, max: number): string {
  if (max <= 1 || text.length <= max) {
    return text;
  }
  const head = Math.ceil((max - 1) / 2);
  const tail = Math.floor((max - 1) / 2);
  return `${text.slice(0, head)}…${tail > 0 ? text.slice(text.length - tail) : ''}`;
}

/** 行数文案：null → `+?` / `-?`；0 → 空串（列表里不显示 `+0`）。 */
export function statParts(add: number | null, del: number | null): { add: string; del: string } {
  return {
    add: add === null ? '+?' : add > 0 ? `+${add}` : '',
    del: del === null ? '-?' : del > 0 ? `-${del}` : '',
  };
}

/**
 * `+N -M` 单串文案（详情面板 / 状态栏用）。
 *
 * @example formatStat(3, 0) → '+3'
 * @example formatStat(null, null) → '+? -?'
 */
export function formatStat(add: number | null, del: number | null): string {
  const parts = statParts(add, del);
  return [parts.add, parts.del].filter((part) => part !== '').join(' ');
}

/** 单个文件变更的 `+N -M`。 */
export function formatFileStat(change: Pick<FileChange, 'add' | 'del'>): string {
  return formatStat(change.add, change.del);
}

/** 变更类型的汉字标签（原型 `app.js:kindOf`）。 */
export function statusLabel(status: FileStatus): string {
  switch (status) {
    case 'A':
      return '新增';
    case 'D':
      return '删除';
    case 'R':
      return '重命名';
    case 'U':
      return '未合并';
    case 'M':
      return '修改';
    default:
      return '修改';
  }
}

/** 单字母状态 → CSS 类名（`.ch-st.m / .a / .d / .r / .u`）。 */
export function statusClassName(status: FileStatus): string {
  return status.toLowerCase();
}

/** 重命名展示文案：`旧名 → 新名`；非重命名只返回路径。 */
export function changeDisplayPath(change: Pick<FileChange, 'path' | 'origPath' | 'status'>): string {
  if (change.status === 'R' && change.origPath !== null && change.origPath !== '') {
    return `${change.origPath} → ${change.path}`;
  }
  return change.path;
}

/** 已暂存 / 未暂存计数文案（F 区状态栏）。 */
export function countsLabel(snapshot: StatusSnapshot | null): string {
  if (snapshot === null) {
    return '已暂存 0 · 未暂存 0';
  }
  return `已暂存 ${snapshot.stagedCount} · 未暂存 ${snapshot.unstagedCount}`;
}

/** 工作区是否干净。 */
export function isClean(snapshot: StatusSnapshot | null): boolean {
  return snapshot === null || snapshot.changes.length === 0;
}
