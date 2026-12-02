// @vitest-environment jsdom
/**
 * 设置 → 关于 → 数据目录 · **Windows 口径的反向保护**（F1 / F2 的回归护栏）。
 *
 * `SettingsModal.mac.test.tsx` 把平台 mock 成 `mac`，验证「不显示回退徽标」「不显示
 * 浏览器数据目录」。这里用显式 `PLATFORM='windows'` 反向钉住**旧行为一字未改**：
 *
 * 1. `portable: false` → 仍打「(回退到系统目录)」徽标，tooltip 是后端给的原因；
 * 2. `webviewPath` 非空 → 仍显示「浏览器数据目录」整行。
 *
 * 为什么不依赖 jsdom 的默认 UA：`PLATFORM` 是从 UA 推的，UA 一改（或将来换成 IPC 判定）
 * 这条护栏就会静默失效。显式 mock 之后，它只跟「设置页在 Windows 上该长什么样」有关。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../../lib/platform', () => ({ PLATFORM: 'windows', platformOf: () => 'windows' }));

import { SettingsModal } from '../SettingsModal';
import { TooltipLayer } from '../Tooltip';
import { cloneDefaults, saveUiPrefs } from '../../lib/prefs';
import { useAppStore } from '../../store';

/** Windows 上「装在 Program Files 里不可写 → 回退 %APPDATA%」的形态。 */
const WIN_DATA_DIR = {
  path: 'C:/Users/u/AppData/Roaming/zgit',
  webviewPath: 'C:/Users/u/AppData/Roaming/zgit/webview',
  logPath: 'C:/Users/u/AppData/Roaming/zgit/logs',
  portable: false,
  fallbackReason: '程序目录不可写：C:/Program Files/ZGit/data',
};

beforeEach(() => {
  localStorage.clear();
  const prefs = cloneDefaults('windows');
  saveUiPrefs(prefs);
  useAppStore.setState({
    prefs,
    resolvedTheme: 'dark',
    systemDark: true,
    overlay: { kind: 'settings' },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    toasts: [],
    dataDir: null,
  });
});

describe('SettingsModal · Windows：数据目录口径零变化', () => {
  it('portable=false 仍打「(回退到系统目录)」，气泡用后端原因', async () => {
    useAppStore.setState({ dataDir: WIN_DATA_DIR });
    const { container } = render(
      <>
        <SettingsModal />
        <TooltipLayer />
      </>,
    );
    await userEvent.click(screen.getByRole('button', { name: '关于' }));

    const tag = container.querySelector('.set-tag') as HTMLElement;
    expect(tag.textContent).toBe('(回退到系统目录)');
    // v0.5：原生 title 换成自绘气泡（内容一字未改，仍是后端给的原因）
    expect(tag.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(tag);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent(
        WIN_DATA_DIR.fallbackReason,
      );
    });
  });

  it('webviewPath 非空时仍显示「浏览器数据目录」整行', async () => {
    useAppStore.setState({ dataDir: WIN_DATA_DIR });
    const { container } = render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '关于' }));

    expect(screen.getByText('浏览器数据目录')).toBeInTheDocument();
    const paths = [...container.querySelectorAll('.set-path')].map((node) => node.textContent);
    expect(paths).toEqual([WIN_DATA_DIR.path, WIN_DATA_DIR.webviewPath, WIN_DATA_DIR.logPath]);
  });

  it('说明文案仍是 Windows 口径（便携 / 回退）', async () => {
    useAppStore.setState({ dataDir: WIN_DATA_DIR });
    const { container } = render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '关于' }));

    expect(container.querySelector('.set-note')?.textContent).toContain('回退到系统目录');
  });
});
