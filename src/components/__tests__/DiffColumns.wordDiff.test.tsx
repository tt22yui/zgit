// @vitest-environment jsdom
/**
 * `mod` 行词级高亮的**渲染接线**（v0.3.17 · 计划第 16 条）。
 *
 * `lib/wordDiff.test.ts` 钉切分算法、`diffWord.css.test.ts` 钉样式契约，这里只钉
 * 「组件有没有把切分结果用对」—— 三件事：
 *
 * 1. `mod` 行的变化段渲染成 `<span class="dw">`，且**拼起来等于原文**（高亮不能改文本）；
 * 2. `del` / `add` 行**不切分**（它们本来就是整行色，切了是多一层噪声）；
 * 3. 用的是 `<span>` 不是 `<mark>`（`mark` 会被读屏念成「marked」，纯视觉增强不该改语义）。
 */
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { DiffColumns } from '../DiffColumns';
import type { DiffPayload } from '../../lib/types';

/** 一条 `mod`（只改中间两个字符）+ 一条纯 `add` + 一条纯 `del`。 */
const SAMPLE = [
  '@@ -1,4 +1,4 @@',
  ' keep one',
  '-const a = 1;',
  '+const a = 2;',
  '+brand new unrelated text line',
  ' keep two',
  '-removed line that has nothing similar',
].join('\n');

function payload(diffText: string): DiffPayload {
  return {
    label: 'diff',
    tabId: 'tab-1',
    path: 'src/a.ts',
    status: 'M',
    source: 'worktreeUnstaged',
    contextLabel: '工作区 · 未暂存',
    diffText,
    binary: false,
    byteSize: 400,
    lineCount: 8,
    truncated: false,
    oldLabel: 'a/src/a.ts',
    newLabel: 'b/src/a.ts',
    ignoreWs: false,
    fullContext: true,
  };
}

describe('mod 行词级高亮 · 渲染', () => {
  it('变化段渲染成 span.dw，且左右两栏各自只亮变的那个字符', () => {
    const { container } = render(<DiffColumns payload={payload(SAMPLE)} />);
    const mod = container.querySelector('.sbs-row.is-mod');
    expect(mod).not.toBeNull();

    const left = mod?.querySelectorAll('.code')[0];
    const right = mod?.querySelectorAll('.code')[1];
    expect(left?.textContent).toBe('const a = 1;');
    expect(right?.textContent).toBe('const a = 2;');

    const leftWords = [...(left?.querySelectorAll('.dw') ?? [])].map((node) => node.textContent);
    const rightWords = [...(right?.querySelectorAll('.dw') ?? [])].map((node) => node.textContent);
    expect(leftWords).toEqual(['1']);
    expect(rightWords).toEqual(['2']);
  });

  it('用的是 `<span>` 不是 `<mark>`（mark 会被读屏念成「marked」）', () => {
    const { container } = render(<DiffColumns payload={payload(SAMPLE)} />);
    expect(container.querySelector('mark')).toBeNull();
    for (const node of container.querySelectorAll('.dw')) {
      expect(node.tagName).toBe('SPAN');
    }
  });

  it('`del` / `add` 行不切分：没有 `.dw`，整行仍是原来的纯文本', () => {
    const { container } = render(<DiffColumns payload={payload(SAMPLE)} />);
    for (const selector of ['.sbs-row.is-add', '.sbs-row.is-del']) {
      const row = container.querySelector(selector);
      expect(row, selector).not.toBeNull();
      expect(row?.querySelectorAll('.dw')).toHaveLength(0);
    }
    const add = container.querySelector('.sbs-row.is-add');
    expect(add?.textContent).toContain('brand new unrelated text line');
  });

  it('高亮不改变整行文本：模过的行拼起来仍是原文（复制 / 读屏都不受影响）', () => {
    const { container } = render(<DiffColumns payload={payload(SAMPLE)} />);
    const mod = container.querySelector('.sbs-row.is-mod');
    const codes = [...(mod?.querySelectorAll('.code') ?? [])].map((node) => node.textContent);
    expect(codes).toEqual(['const a = 1;', 'const a = 2;']);
  });

  it('切不出上下文的行（整行都变了）不加 `.dw`：整行染色已经足够', () => {
    const text = ['@@ -1,1 +1,1 @@', '-旧一', '+新二'].join('\n');
    const { container } = render(<DiffColumns payload={payload(text)} />);
    const mod = container.querySelector('.sbs-row.is-mod');
    expect(mod).not.toBeNull();
    expect(mod?.querySelectorAll('.dw')).toHaveLength(0);
    expect(mod?.textContent).toContain('旧一');
    expect(mod?.textContent).toContain('新二');
  });
});
