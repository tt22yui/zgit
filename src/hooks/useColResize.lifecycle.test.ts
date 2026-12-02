// @vitest-environment jsdom
/**
 * 列宽拖动的**生命周期**（review U7）。
 *
 * 现象：拖列宽拖到一半切标签 / 切视图，`HistoryList` 被卸载，但拖动挂的两个
 * `window` 监听和 `body.is-col-resizing` 都还在 —— 光标一直是「拖列宽」，
 * 文本也选不中，直到再拖一次列。
 *
 * 拖动本身的几何（`clampWidth`）在 `useColResize.test.ts` 里，这里只钉卸载。
 */
import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';

import { useColResize } from './useColResize';

describe('useColResize · 卸载时收掉拖动状态', () => {
  it('拖到一半卸载：body 上的 is-col-resizing 被摘掉', () => {
    const headRef = { current: null };
    const { result, unmount } = renderHook(() => useColResize(headRef));

    result.current.onPointerDown('hash', { clientX: 100, currentTarget: null });
    expect(document.body.classList.contains('is-col-resizing')).toBe(true);

    unmount();
    expect(document.body.classList.contains('is-col-resizing')).toBe(false);
  });
});
