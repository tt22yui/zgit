/**
 * 「复制日志」的文本（v0.4.0，后续收窄为只复制提交说明）。
 *
 * 只保留提交说明本身：标题 +（可选）正文，段间空一行；不带 hash / 作者 / 时间，
 * 粘到 IM / 周报 / CHANGELOG 里直接就是那段说明，不用再删前缀。
 * 结尾不追加换行（粘进聊天框会多一个空消息泡）。
 */
import type { Commit } from './types';

/**
 * 拼出可粘贴的提交说明（标题 + 正文）；没有正文时就只有标题。
 *
 * @param commit 提交元信息（列表里已有的那一条就够，只取 `msg`）
 * @param body 正文（`get_commit_detail` 的 `body`，没有就传空串）
 */
export function formatCommitLog(commit: Commit, body: string): string {
  return [commit.msg.trim(), body.trim()].filter((part) => part !== '').join('\n\n');
}
