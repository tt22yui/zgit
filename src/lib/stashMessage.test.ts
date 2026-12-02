/**
 * `lib/stashMessage.ts` 的单测（v0.3.2）。
 *
 * 这个纯函数是「新建贮藏」弹窗预填消息与 `store.stashCreate()` 无参兜底的**唯一**来源，
 * 两处共用它才不会出现「弹窗写着 A、贮藏列表里是 B」。所以这里钉三件事：
 * 默认文案的格式（跟 git 原生 `WIP on …` 一致）、缺失输入时的兜底、长度上限。
 */
import { describe, expect, it } from 'vitest';

import { clampStashMessage, defaultStashMessage, MAX_STASH_MESSAGE_CHARS } from './stashMessage';

describe('defaultStashMessage', () => {
  it('按 git 原生格式拼：`WIP on <branch>: <7位hash> <标题>`', () => {
    expect(
      defaultStashMessage({
        branch: 'main',
        baseHash: '9b43b16aa0',
        subject: 'feat: ZGit 一期原型',
      }),
    ).toBe('WIP on main: 9b43b16 feat: ZGit 一期原型');
  });

  it('游离 HEAD（没有分支名）落成 `HEAD`', () => {
    expect(defaultStashMessage({ branch: null, baseHash: '9b43b16aa0', subject: null })).toBe(
      'WIP on HEAD: 9b43b16',
    );
  });

  it('没有提交标题时不留尾随空格', () => {
    const text = defaultStashMessage({ branch: 'dev', baseHash: 'abcdef1234', subject: '   ' });
    expect(text).toBe('WIP on dev: abcdef1');
    expect(text.endsWith(' ')).toBe(false);
  });

  it('超长提交标题被裁到 72 个字符（与弹窗输入框同一上限）', () => {
    const text = defaultStashMessage({
      branch: 'main',
      baseHash: '9b43b16aa0',
      subject: 'fix: '.concat('很长的标题'.repeat(20)),
    });
    expect(Array.from(text)).toHaveLength(MAX_STASH_MESSAGE_CHARS);
  });
});

describe('clampStashMessage', () => {
  it('按码点裁：emoji 只算一个字符', () => {
    const text = clampStashMessage('🙂'.repeat(MAX_STASH_MESSAGE_CHARS + 5));
    expect(Array.from(text)).toHaveLength(MAX_STASH_MESSAGE_CHARS);
  });

  it('没超长就原样返回（不 trim、不改写）', () => {
    expect(clampStashMessage('  fix: 收起临时改动  ')).toBe('  fix: 收起临时改动  ');
  });
});
