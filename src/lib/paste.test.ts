// @vitest-environment jsdom
/**
 * 粘贴去空白（v1.2.x）。
 *
 * 守两件事：
 * 1. 前后真有空白才接管（`trimPaste` 判据），其余一律放行浏览器默认行为；
 * 2. 接管后写回的是「光标处的值 + 去掉空白的粘贴内容」，并且光标落在插入点之后
 *    —— 否则「粘在文本中间」会被挪到末尾。
 */
import { describe, expect, it, vi } from 'vitest';

import { applyTrimmedPaste, trimPaste, type PasteLikeEvent } from './paste';

describe('trimPaste', () => {
  it('前后有空白 → 返回去掉后的值', () => {
    expect(trimPaste('  ghp_token\n')).toBe('ghp_token');
    expect(trimPaste('\r\n\tglpat-abc ')).toBe('glpat-abc');
    // 常用域账号密码：中间的空格属于密码本身，不能动
    expect(trimPaste(' pa ss ')).toBe('pa ss');
  });

  it('没有空白 → null（让浏览器默认粘贴照旧）', () => {
    expect(trimPaste('ghp_token')).toBeNull();
    expect(trimPaste('')).toBeNull();
  });
});

/** 够 `applyTrimmedPaste` 用的假 input（只需要 value + 选区 + 恢复光标的入口）。 */
function fakeInput(value: string, start = value.length, end = start): HTMLInputElement {
  return {
    value,
    selectionStart: start,
    selectionEnd: end,
    setSelectionRange: vi.fn(),
  } as unknown as HTMLInputElement;
}

function fakeEvent(clipboard: string, input: HTMLInputElement): PasteLikeEvent & {
  preventDefault: ReturnType<typeof vi.fn>;
} {
  return {
    clipboardData: { getData: () => clipboard },
    currentTarget: input,
    preventDefault: vi.fn(),
  };
}

describe('applyTrimmedPaste', () => {
  it('有空白：接管、写回去掉空白的结果、光标落在插入点之后', () => {
    const input = fakeInput('abc', 0, 0);
    const event = fakeEvent('  xyz\n', input);
    const apply = vi.fn();

    expect(applyTrimmedPaste(event, apply)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledWith('xyzabc');
  });

  it('没有空白：不接管，交给浏览器（撤销栈与光标行为都别抢）', () => {
    const input = fakeInput('', 0, 0);
    const event = fakeEvent('ghp_token', input);
    const apply = vi.fn();

    expect(applyTrimmedPaste(event, apply)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('粘在中间：替换选区，而不是把整段清空重来', () => {
    // 「abXYcd」，选中 XY 后粘贴带空白的 "ZZ"
    const input = fakeInput('abXYcd', 2, 4);
    const apply = vi.fn();

    applyTrimmedPaste(fakeEvent(' ZZ ', input), apply);
    expect(apply).toHaveBeenCalledWith('abZZcd');
  });
});
