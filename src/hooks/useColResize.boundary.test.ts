// @vitest-environment jsdom
/**
 * QA 补测：`useColResize` 的**边界**与**落盘时机**（D-04 / D-05）。
 *
 * 已有 `useColResize.test.ts` 只覆盖 `clampWidth` 的正常位移与下界；本文件补三类真实风险：
 * 1. 起始宽度异常（0 / 小数 / 拖到极小值 / 拖到极大值）时的钳制；
 * 2. **拖动过程只写内存、`pointerup` 才写 localStorage**（D-05 明确禁止在 `pointermove` 落盘）；
 * 3. 双击复位**只复位那一列**（desc 是可缺省字段，复位要 `delete`，不能写成 `0`）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { clampWidth, minWidthOf, useColResize } from './useColResize';
import { cloneDefaults, loadUiPrefs, PREF_KEY, saveUiPrefs } from '../lib/prefs';
import { useAppStore } from '../store';

beforeEach(() => {
  localStorage.clear();
  const prefs = cloneDefaults();
  saveUiPrefs(prefs);
  useAppStore.setState({
    prefs,
    cols: { ...prefs.cols },
    toasts: [],
  });
});

/** 造一个带 `.h-desc` 的表头，并让它「实测宽度」是 300px（jsdom 没有布局）。 */
function makeHead(descWidth = 300): React.RefObject<HTMLElement | null> {
  const head = document.createElement('div');
  head.className = 'hist-head';
  const desc = document.createElement('div');
  desc.className = 'h-desc';
  desc.getBoundingClientRect = () =>
    ({ width: descWidth, height: 26, top: 0, left: 0, right: descWidth, bottom: 26, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  head.appendChild(desc);
  document.body.appendChild(head);
  return { current: head };
}

function move(clientX: number): void {
  act(() => {
    window.dispatchEvent(new MouseEvent('pointermove', { clientX }) as unknown as PointerEvent);
  });
}

function up(): void {
  act(() => {
    window.dispatchEvent(new MouseEvent('pointerup') as unknown as PointerEvent);
  });
}

describe('clampWidth · 边界', () => {
  it('desc 拖到极小值 → 钳到 180，不会出现负宽 / 0 宽', () => {
    expect(clampWidth(400, -10000, 'desc')).toBe(180);
    expect(minWidthOf('desc')).toBe(180);
  });

  it('起始宽度为 0（首帧 / 隐藏列）时也不会小于最小宽', () => {
    expect(clampWidth(0, 0, 'desc')).toBe(180);
    expect(clampWidth(0, 0, 'hash')).toBe(64);
    expect(clampWidth(0, -10, 'author')).toBe(64);
  });

  it('只钳下界、不设上界（超宽由横向滚动承担）', () => {
    expect(clampWidth(180, 5000, 'desc')).toBe(5180);
  });

  it('取整发生在「起始宽 + 位移」之和上，不产生半像素', () => {
    // Math.round(181.2 + 0.3) = Math.round(181.5) = 182（JS 的 .5 向大取整）
    expect(clampWidth(181.2, 0.3, 'hash')).toBe(182);
    expect(clampWidth(181.2, 0.1, 'hash')).toBe(181);
    expect(Number.isInteger(clampWidth(200.7, 0.7, 'desc'))).toBe(true);
  });
});

describe('useColResize · 拖动只在 pointerup 落盘（D-05）', () => {
  it('pointermove 改内存但不写 localStorage，pointerup 才写一次', () => {
    const headRef = makeHead(300);
    const { result } = renderHook(() => useColResize(headRef));

    act(() => {
      result.current.onPointerDown('desc', {
        clientX: 300,
        currentTarget: headRef.current?.querySelector('.h-desc') ?? null,
      });
    });
    expect(result.current.dragging).toBe('desc');
    expect(document.body.classList.contains('is-col-resizing')).toBe(true);

    move(340);
    expect(useAppStore.getState().cols.desc).toBe(340);
    // 关键断言：拖动中**未**落盘（localStorage 里仍是默认值，没有 desc）
    expect(loadUiPrefs().cols.desc).toBeUndefined();
    expect(localStorage.getItem(PREF_KEY) ?? '').not.toContain('"desc"');

    up();
    expect(result.current.dragging).toBeNull();
    expect(document.body.classList.contains('is-col-resizing')).toBe(false);
    // 松手后写盘一次，且读得回来
    expect(loadUiPrefs().cols.desc).toBe(340);
  });

  it('拖到面板左边外面也停在最小宽（不出现负值列）', () => {
    const headRef = makeHead(300);
    const { result } = renderHook(() => useColResize(headRef));

    act(() => {
      result.current.onPointerDown('hash', { clientX: 500, currentTarget: null });
    });
    move(-900);
    up();

    expect(useAppStore.getState().cols.hash).toBe(64);
    expect(loadUiPrefs().cols.hash).toBe(64);
  });
});

describe('useColResize · 双击复位单列（D-05①）', () => {
  it('复位 desc → 变回「自动」（undefined），hash / author 不受影响', () => {
    useAppStore.setState({ cols: { desc: 420, hash: 150, author: 200 } });
    const { result } = renderHook(() => useColResize(makeHead()));

    act(() => {
      result.current.onDoubleClick('desc');
    });

    const cols = useAppStore.getState().cols;
    expect(cols.desc).toBeUndefined();
    expect(cols.hash).toBe(150);
    expect(cols.author).toBe(200);
    expect(loadUiPrefs().cols.desc).toBeUndefined();
    expect(useAppStore.getState().toasts.at(-1)?.title).toBe('列宽已恢复默认');
  });
});
