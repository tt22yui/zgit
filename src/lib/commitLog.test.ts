/**
 * 「复制日志」的排版契约：只复制提交说明（标题 + 正文），不带 hash / 作者 / 时间。
 */
import { describe, expect, it } from 'vitest';

import { formatCommitLog } from './commitLog';
import type { Commit } from './types';

const COMMIT: Commit = {
  hash: '3f2a1b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a',
  shortHash: '3f2a1b9',
  msg: 'fix(app): 标签条焦点环内收',
  author: '张三',
  authorEmail: 'zhangsan@example.com',
  ts: '2026-12-03T14:20:00+08:00',
  parents: ['aaa'],
  isMerge: false,
  unpushed: false,
};

describe('formatCommitLog', () => {
  it('没有正文时只输出标题（不带 hash / 作者 / 时间）', () => {
    expect(formatCommitLog(COMMIT, '')).toBe('fix(app): 标签条焦点环内收');
  });

  it('正文接在标题后面，段落之间保留空行', () => {
    const text = formatCommitLog(COMMIT, '第一段\n\n第二段\n  缩进过的第三行');
    expect(text).toBe('fix(app): 标签条焦点环内收\n\n第一段\n\n第二段\n  缩进过的第三行');
  });

  it('正文全是空白时不留多余空行；结尾也不追加换行', () => {
    const text = formatCommitLog(COMMIT, '   ');
    expect(text).toBe('fix(app): 标签条焦点环内收');
    expect(text.endsWith('内收')).toBe(true);
  });

  it('说明为空（异常数据）时返回空串', () => {
    expect(formatCommitLog({ ...COMMIT, msg: '  ' }, '')).toBe('');
  });
});
