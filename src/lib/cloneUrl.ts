/**
 * 克隆地址 → 版本库类型（v0.4.13）。
 *
 * 克隆弹窗现在同时收 Git 与 SVN 地址，但**地址本身不总能说明类型**：
 * `svn://` / `svn+ssh://` 是 svn 独占的，可以直接判；`http(s)://` 两边都常见
 * （内网 git 服务、Apache + mod_dav_svn），只能让用户在界面上选。
 *
 * 判定只做一件事：**scheme → 哪个可执行文件**。真正的合法性由后端再校验一遍
 * （`clone_repo` / `clone_svn` 各自有一张前缀表），前端这层只负责把错误在点按钮时
 * 就说清楚，别让用户等一次网络往返。
 */

/** 用户在克隆弹窗里选的类型；`auto` = 按地址猜。 */
export type CloneVcs = 'auto' | 'git' | 'svn';

/** `svn://` / `svn+ssh://`（大小写不敏感）—— 仅凭地址就能确定的 svn。 */
export function isSvnScheme(url: string): boolean {
  return /^svn(\+ssh)?:\/\//i.test(url.trim());
}

/**
 * 这次该走哪条命令。
 *
 * @param url 用户填的地址
 * @param choice 界面上的类型选择（默认 `auto`）
 */
export function resolveCloneVcs(url: string, choice: CloneVcs = 'auto'): 'git' | 'svn' {
  if (choice !== 'auto') {
    return choice;
  }
  return isSvnScheme(url) ? 'svn' : 'git';
}

/**
 * 地址前缀是否被该类型接受（与后端两张表逐条对齐）。
 *
 * - svn：`svn://` `svn+ssh://` `http://` `https://` `file://`
 * - git：`http://` `https://` `ssh://` `git@`
 */
export function remoteAllowed(url: string, vcs: 'git' | 'svn'): boolean {
  const value = url.trim();
  if (vcs === 'svn') {
    return /^(https?|svn|svn\+ssh|file):\/\//i.test(value);
  }
  return /^(https?|ssh):\/\/|^git@/i.test(value);
}

/** 校验失败时给用户的那句话（逐字对齐后端错误，用户在哪儿看到的都一样）。 */
export function remoteHint(vcs: 'git' | 'svn'): string {
  return vcs === 'svn'
    ? 'SVN 地址要以 svn:// 、svn+ssh:// 、http:// 或 https:// 开头'
    : '地址要以 http:// 、https:// 、ssh:// 或 git@ 开头';
}

/** 类型的中文名（按钮、忙碌文案、确认提示共用一份）。 */
export function vcsLabel(vcs: 'git' | 'svn'): string {
  return vcs === 'svn' ? 'SVN' : 'Git';
}
