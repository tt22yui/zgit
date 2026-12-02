// @vitest-environment jsdom
/**
 * 自绘窗口三键的平台差异（M04）。
 *
 * mac 用系统原生装饰（Overlay 标题栏，红绿灯在左上角），自绘三键必须**整个不渲染** ——
 * 否则 macOS 上会同时出现「系统红绿灯 + 自绘三键」两套控件，而且右侧那套还会把
 * 标题栏挤歪。这里把平台模块整体 mock 成 `mac`，验两件事：
 * 1. `WindowControls` 返回空（连容器 `div` 都不留，避免撑开布局）；
 * 2. 紧凑变体（diff 子窗口）同样不渲染。
 *
 * Windows 侧的三键渲染由 `GuardLayout.test.tsx` 等既有用例覆盖（jsdom 的 UA 不是 mac，
 * `PLATFORM` 自然是 `windows`），两边合起来才是完整回归。
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/platform', () => ({
  PLATFORM: 'mac',
  platformOf: () => 'mac',
}));

import { WindowControls } from '../WindowControls';

describe('WindowControls · macOS 交给系统红绿灯', () => {
  it('主窗口三键不渲染', () => {
    const { container } = render(<WindowControls />);

    expect(container.querySelector('[data-win-controls="1"]')).toBeNull();
    expect(screen.queryByLabelText('最小化')).toBeNull();
    expect(screen.queryByLabelText('关闭')).toBeNull();
  });

  it('diff 子窗口的紧凑变体同样不渲染', () => {
    const { container } = render(<WindowControls compact />);

    expect(container.querySelector('.win-ctl-compact')).toBeNull();
    expect(container.childElementCount).toBe(0);
  });
});
