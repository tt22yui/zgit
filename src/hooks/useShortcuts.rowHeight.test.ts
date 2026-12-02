// @vitest-environment jsdom
/**
 * 快捷键里的「行高」口径（review U7；v0.3.17 重写）。
 *
 * 原始 bug：`scrollRowIntoView` 的退化路径（目标行还没被虚拟滚动渲染出来）要靠行高估算，
 * 一旦这个数和 CSS 里的实际行高不一致，连按 ↓ 的落点就越滚越偏 —— 当时的表现是
 * 「紧凑模式下十几行就偏出大半屏」。
 *
 * v0.3.17：「列表密度」设置删掉了，行高只剩一档，`rowHeightOf(density)` 随之删除。
 * 但**那个 bug 的成因还在**（JS 估算 vs CSS 实际），所以这份用例不删，改成两条更硬的护栏：
 * 1. `ROW_HEIGHT` 必须等于 `styles.css` 里 `--row-h-hist` 的字面量（跨文件契约 ——
 *    以前只是「两个常量 + 一句注释」，现在由测试真的去读 CSS）；
 * 2. 按 ↓ 的滚动落点仍按这个行高累加（回归本身，不再是「按密度分流」）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ROW_HEIGHT, useShortcuts } from './useShortcuts';
import { cloneDefaults } from '../lib/prefs';
import { useAppStore } from '../store';
import type { Commit } from '../lib/types';

const commit = (hash: string): Commit => ({
  hash,
  shortHash: hash.slice(0, 7),
  parents: [],
  msg: `提交 ${hash}`,
  author: 'tester',
  authorEmail: 'tester@example.com',
  ts: '2026-11-01T10:00:00+08:00',
  unpushed: false,
  isMerge: false,
});

/** 造 5 条提交 + 一个空的 `.hist-scroll`（没有行节点，逼出「按行高估算」那条路径）。 */
function seed(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    repo: {
      path: 'D:/tmp/fake-repo',
      name: 'fake-repo',
      headHash: 'aaaaaaa',
      branch: 'main',
      detached: false,
    } as never,
    activeTab: 'D:/tmp/fake-repo',
    view: 'history',
    commit: 'aaaaaaa',
    log: ['aaaaaaa', 'bbbbbbb', 'ccccccc', 'ddddddd', 'eeeeeee'].map(commit),
  });
}

function mountScroller(): HTMLDivElement {
  const div = document.createElement('div');
  div.className = 'hist-scroll';
  document.body.appendChild(div);
  return div;
}

describe('ROW_HEIGHT · 与 CSS 是同一个数', () => {
  it('JS 常量 == styles.css 的 --row-h-hist（漂了就会「越滚越偏」）', () => {
    /*
     * 这里在 jsdom 环境里跑（要 `renderHook`），`import.meta.url` 不是 file: 协议，
     * 所以按 vitest 的工作目录（仓库根）拼路径 —— 与 `histAlign.css.test.ts` 读同一个文件。
     */
    const cssPath = join(process.cwd(), 'src', 'styles.css');
    const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
    const match = /--row-h-hist:\s*(\d+)px/.exec(css);
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBe(ROW_HEIGHT);
    // 密度设置已删：CSS 里不该再残留紧凑档的行高覆盖
    expect(css).not.toContain('--row-h-hist: 24px');
  });
});

describe('useShortcuts · ↓ 的滚动落点按行高算', () => {
  beforeEach(() => {
    useAppStore.setState({ prefs: cloneDefaults() });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('第 3 行 = 3 × 30（虚拟滚动里还没渲染时的退化路径）', () => {
    seed();
    const scroll = mountScroller();
    renderHook(() => useShortcuts());

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    });
    expect(scroll.scrollTop).toBe(3 * ROW_HEIGHT);
  });
});
