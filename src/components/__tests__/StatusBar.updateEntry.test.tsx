// @vitest-environment jsdom
/**
 * 状态栏右下角的版本号 = **纯展示**（v1.1.5 起更新改成纯手动）。
 *
 * 需求口径：「右下角版本号按钮不做更新操作，尽量少打扰用户」。
 * 这个文件钉住三件事：
 *
 * 1. 显示的是当前版本，不是「更新 vX」；
 * 2. 点它不查网络、不弹确认弹窗、不产生 toast；
 * 3. 即使 store 里有 `updateInfo`（例如设置页手动查到过），状态栏也不会变成催更入口。
 *
 * 更新入口只剩「设置 → 关于」，那一半由 `SettingsModal` 覆盖。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const ipcMock = vi.hoisted(() => ({
  appVersion: vi.fn(),
  checkUpdate: vi.fn(),
  installUpdate: vi.fn(),
}));

vi.mock('../../lib/ipc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/ipc')>();
  return {
    ...actual,
    appVersion: ipcMock.appVersion,
    checkUpdate: ipcMock.checkUpdate,
    installUpdate: ipcMock.installUpdate,
  };
});

import { StatusBar } from '../StatusBar';
import { useAppStore } from '../../store';
import type { UpdateInfo } from '../../lib/types';

const INFO: UpdateInfo = {
  version: '1.1.5',
  current: '1.1.4',
  notes: '',
  size: 0,
  pubDate: '2025-01-01T00:00:00Z',
};

beforeEach(() => {
  useAppStore.setState({ updateInfo: null, overlay: null, toasts: [] });
  ipcMock.appVersion.mockReset();
  ipcMock.checkUpdate.mockReset();
  ipcMock.installUpdate.mockReset();
  ipcMock.appVersion.mockResolvedValue('1.1.4');
  ipcMock.checkUpdate.mockResolvedValue(null);
});

/** 状态栏右下角的版本号（`.sb-ver`）。 */
function versionEl(container: HTMLElement): HTMLElement {
  const el = container.querySelector('.sb-ver');
  if (!(el instanceof HTMLElement)) {
    throw new Error('缺 .sb-ver 版本号');
  }
  return el;
}

describe('StatusBar · 版本号只展示', () => {
  it('显示当前版本，且不是 button', async () => {
    const { container } = render(<StatusBar />);
    const el = versionEl(container);

    await waitFor(() => {
      expect(el.textContent).toContain('泽吉 v1.1.4');
    });
    expect(el.tagName).toBe('SPAN');
    expect(el.textContent).not.toContain('更新');
  });

  it('点它不查更新、不装、不弹任何东西', async () => {
    const { container } = render(<StatusBar />);
    const el = versionEl(container);

    await userEvent.click(el);

    expect(ipcMock.checkUpdate).toHaveBeenCalledTimes(0);
    expect(ipcMock.installUpdate).toHaveBeenCalledTimes(0);
    expect(useAppStore.getState().overlay).toBeNull();
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('store 里有 updateInfo 也不会变成「更新 vX」', async () => {
    useAppStore.setState({ updateInfo: INFO });
    const { container } = render(<StatusBar />);
    const el = versionEl(container);

    await waitFor(() => {
      expect(el.textContent).toContain('泽吉 v1.1.4');
    });
    expect(el.textContent).not.toContain('更新 v1.1.5');
    expect(el.classList.contains('has-update')).toBe(false);
  });
});
