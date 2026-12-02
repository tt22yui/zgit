/**
 * 克隆地址校验。
 *
 * 判定只做一件事：**地址前缀能不能被 git 接受**。真正的合法性由后端再校验一遍
 * （`clone_repo` 有一张前缀表），前端这层只负责把错误在点按钮时就说清楚，
 * 别让用户等一次网络往返。
 */

/**
 * 地址前缀是否被 git 接受（与后端那张表逐条对齐）：
 * `http://` `https://` `ssh://` `git@`。
 */
export function remoteAllowed(url: string): boolean {
  return /^(https?|ssh):\/\/|^git@/i.test(url.trim());
}

/** 校验失败时给用户的那句话（逐字对齐后端错误，用户在哪儿看到的都一样）。 */
export function remoteHint(): string {
  return '地址要以 http:// 、https:// 、ssh:// 或 git@ 开头（不支持 SVN 工作副本）';
}
