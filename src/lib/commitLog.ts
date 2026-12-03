/**
 * 「复制提交日志」的文本排版（v0.4.0）。
 *
 * 目标：粘到别处（IM / 周报 / issue / CHANGELOG）**不用再整理**。所以格式照着
 * `git show -s` 来 —— 认得这个形状的人最多，粘贴后也最像「证据」而不是「转述」：
 *
 * ```text
 * commit 3f2a1b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a
 * Author: 张三 <zhangsan@example.com>
 * Date:   2026-12-03 14:20:00 +0800
 *
 *     fix(app): 标签条焦点环内收
 *
 *     正文按 git 的规矩整体缩进 4 格，多段之间保留空行。
 * ```
 *
 * 两处刻意的选择：
 *
 * 1. **日期用提交自带的时区**，不转本地。`git log` 显示的就是作者当时的
 *    `+0800`；转成本机会让「谁在什么时候提交的」在两个时区的人之间对不上。
 *    做法是纯文本切分，不经过 `Date` —— 也就没有夏令时 / 时区库的坑。
 * 2. **不追加结尾换行**。剪贴板里多一行空行，粘进聊天框就是多一个空消息泡。
 */
import type { Commit } from './types';

/**
 * 把 ISO 8601 的时区后缀压成 git 风格：`+08:00` → `+0800`（`Z` → `+0000`）。
 *
 * 解析失败（后端给了意外格式）时原样返回，宁可多带个冒号也不要凭空丢掉时间。
 */
function gitOffset(offset: string): string {
  const trimmed = offset.trim();
  if (trimmed === '' || trimmed === 'Z' || trimmed === 'z') {
    return '+0000';
  }
  return /^[+-]\d{2}:\d{2}$/.test(trimmed) ? trimmed.replace(':', '') : trimmed;
}

/**
 * ISO 8601 → `YYYY-MM-DD HH:mm:ss +0800`（保持提交自带的时区）。
 *
 * @param ts 后端 `%aI` 原样（`2026-12-03T14:20:00+08:00`）
 */
export function logDate(ts: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(.*)$/.exec(ts.trim());
  if (match === null) {
    return ts;
  }
  const [, date, time, rest] = match as unknown as [string, string, string, string];
  // 秒缺失时补 `:00`，让一列时间宽度一致
  const clock = time.length === 5 ? `${time}:00` : time;
  return `${date} ${clock} ${gitOffset(rest)}`;
}

/** 一行正文缩进 4 格（git 的 `%w(4,4,4)` 行为）；空行不缩进，免得留下尾随空白。 */
function indent(text: string): string {
  return text
    .split('\n')
    .map((line) => (line.trim() === '' ? '' : `    ${line}`))
    .join('\n');
}

/**
 * 拼出可粘贴的提交日志。
 *
 * @param commit 提交元信息（列表里已有的那一条就够）
 * @param body 正文（`get_commit_detail` 的 `body`，没有就传空串）
 */
export function formatCommitLog(commit: Commit, body: string): string {
  const who = [commit.author.trim(), commit.authorEmail.trim() === '' ? '' : `<${commit.authorEmail.trim()}>`]
    .filter((part) => part !== '')
    .join(' ');
  const head = [
    `commit ${commit.hash}`,
    // 作者 / 邮箱都空（脏数据）时也不能输出半行 `Author: ` —— 不如明说「未知」
    `Author: ${who === '' ? '未知作者' : who}`,
    `Date:   ${logDate(commit.ts)}`,
  ];
  const message = [commit.msg.trim(), body.trim()].filter((part) => part !== '').join('\n\n');
  if (message === '') {
    return head.join('\n');
  }
  return `${head.join('\n')}\n\n${indent(message)}`;
}
