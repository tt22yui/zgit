/**
 * 「复制提交日志」的排版契约（v0.4.0）。
 *
 * 这份文本会离开应用（IM / 周报 / issue），所以每一处格式都有人能看出来：
 * 时区被转成本地、秒被抹掉、正文没缩进、结尾多一行空行 —— 四个都试过。
 */
import { describe, expect, it } from 'vitest';

import { formatCommitLog, logDate } from './commitLog';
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

describe('logDate', () => {
  it('保持提交自带的时区，并压成 git 形状（+0800）', () => {
    expect(logDate('2026-12-03T14:20:00+08:00')).toBe('2026-12-03 14:20:00 +0800');
    expect(logDate('2026-12-03T06:20:00Z')).toBe('2026-12-03 06:20:00 +0000');
    expect(logDate('2026-12-03T06:20:00-05:00')).toBe('2026-12-03 06:20:00 -0500');
  });

  it('缺秒时补 `:00`（一列时间宽度一致）', () => {
    expect(logDate('2026-12-03T14:20+08:00')).toBe('2026-12-03 14:20:00 +0800');
  });

  it('意外格式原样返回，不吞掉时间', () => {
    expect(logDate('昨天下午')).toBe('昨天下午');
    expect(logDate('')).toBe('');
  });
});

describe('formatCommitLog', () => {
  it('形状同 git show -s：三行头 + 空行 + 缩进 4 格的说明', () => {
    expect(formatCommitLog(COMMIT, '')).toBe(
      [
        `commit ${COMMIT.hash}`,
        'Author: 张三 <zhangsan@example.com>',
        'Date:   2026-12-03 14:20:00 +0800',
        '',
        '    fix(app): 标签条焦点环内收',
      ].join('\n'),
    );
  });

  it('正文接在说明后面，段落之间保留空行（空行不缩进，避免尾随空白）', () => {
    const text = formatCommitLog(COMMIT, '第一段\n\n第二段\n  缩进过的第三行');
    expect(text).toContain(
      '\n\n    fix(app): 标签条焦点环内收\n\n    第一段\n\n    第二段\n      缩进过的第三行',
    );
  });

  it('没有正文时不留多余空行；结尾也不追加换行', () => {
    const text = formatCommitLog(COMMIT, '   ');
    expect(text.endsWith('fix(app): 标签条焦点环内收')).toBe(true);
    expect(text.includes('\n\n\n')).toBe(false);
  });

  it('作者或邮箱缺失时不会输出半行 `Author: `', () => {
    expect(formatCommitLog({ ...COMMIT, author: '', authorEmail: '' }, '')).toContain('Author: 未知作者');
    expect(formatCommitLog({ ...COMMIT, author: '', authorEmail: '' }, '')).not.toContain('Author:  <');
    // 只有邮箱也算有作者（老仓库的 author 常是空串）
    expect(formatCommitLog({ ...COMMIT, author: '' }, '')).toContain('Author: <zhangsan@example.com>');
  });

  it('说明为空（异常数据）时只给三行头，不留悬空的空行', () => {
    const text = formatCommitLog({ ...COMMIT, msg: '  ' }, '');
    expect(text.split('\n')).toHaveLength(3);
  });
});
