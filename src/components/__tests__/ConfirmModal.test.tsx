// @vitest-environment jsdom
/**
 * 通用确认弹窗的「长任务进度条」（D 批：更新下载）。
 *
 * 只测真正会出错的判断：什么时候画条子、确定态 vs 不确定态、以及 aria 数值。
 * 动画本身交给 CSS，单测不碰。
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { UpdateProgress } from '../../lib/types';
import { ConfirmModal } from '../ConfirmModal';

function renderWith(progress: UpdateProgress | null): HTMLElement {
  const { container } = render(
    <ConfirmModal
      title="更新到 v0.9.0？"
      body="会从 GitHub Releases 下载新版本。"
      confirmLabel="下载并重启"
      onConfirm={() => undefined}
      progress={progress}
    />,
  );
  return container;
}

describe('ConfirmModal · 更新进度', () => {
  it('没有进度时不画进度条（普通确认框保持原样）', () => {
    const container = renderWith(null);
    expect(container.querySelector('.upd-progress')).toBeNull();
  });

  it('下载中：百分比 + 已下载/总量，条子宽度跟着走', () => {
    const container = renderWith({ phase: 'download', copied: 10 * 1024 * 1024, total: 20 * 1024 * 1024 });
    const bar = screen.getByRole('progressbar', { name: '更新下载进度' });
    expect(bar.getAttribute('aria-valuenow')).toBe('50');
    // 条子填充走 transform: scaleX（styles.css `.upd-bar > i`），不再写 width
    expect(container.querySelector<HTMLElement>('.upd-bar > i')?.style.transform).toBe('scaleX(0.5)');
    expect(screen.getByText('正在下载 50%（10.0 MB / 20.0 MB）')).toBeTruthy();
  });

  it('校验阶段：条子满格、文案换成校验', () => {
    renderWith({ phase: 'verify', copied: 20 * 1024 * 1024, total: 20 * 1024 * 1024 });
    expect(screen.getByText('校验安装包（sha256）…')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100');
  });

  it('清单没写 size（total=0）：走不确定态，不报假的百分比', () => {
    const container = renderWith({ phase: 'download', copied: 3 * 1024 * 1024, total: 0 });
    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBeNull();
    expect(container.querySelector('.upd-bar > i')?.classList.contains('is-indet')).toBe(true);
    expect(screen.getByText('正在下载 3.0 MB…')).toBeTruthy();
  });
});
