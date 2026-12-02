/**
 * `lib/branchName.ts` 单测：新建分支弹窗的校验规则（S-24）。
 */
import { describe, expect, it } from 'vitest';

import { validateBranchName } from './branchName';

const existing = ['main', 'feature/中文', 'origin/main'];

describe('validateBranchName', () => {
  it('合法名字通过（含 / 与中文）', () => {
    expect(validateBranchName('feature/新功能', existing)).toBe('');
    expect(validateBranchName('  hotfix/1.0.1  ', existing)).toBe('');
  });

  it('空名 / 纯空白被拒绝', () => {
    expect(validateBranchName('', existing)).toBe('分支名不能为空');
    expect(validateBranchName('   ', existing)).toBe('分支名不能为空');
  });

  it('含空格被拒绝', () => {
    expect(validateBranchName('feature new', existing)).toBe('分支名不能包含空格');
  });

  it('重名被拒绝', () => {
    expect(validateBranchName('main', existing)).toBe('同名分支已存在');
    expect(validateBranchName('feature/中文', existing)).toBe('同名分支已存在');
  });

  it('非法字符与形状被拒绝', () => {
    expect(validateBranchName('-bad', existing)).toContain('不能以 - 或 / 开头');
    expect(validateBranchName('bad/', existing)).toContain('不能以 / 结尾');
    expect(validateBranchName('a..b', existing)).toContain('不能包含 ..');
    expect(validateBranchName('a~b', existing)).toContain('不能包含');
    expect(validateBranchName('a?b', existing)).toContain('不能包含');
  });
});
