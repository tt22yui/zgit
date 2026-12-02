// @vitest-environment jsdom
/**
 * 设置 → 关于 → 数据目录 · **macOS 口径**（F1 / F2 收尾）。
 *
 * 两个 mac 独有的坑，都是「文案与徽标说的是 Windows 的事」：
 *
 * 1. **F1**：`portable` 在 mac 上恒为 false（这是对的，数据按设计固定在
 *    `~/Library/Application Support/zgit`），但「(回退到系统目录)」徽标原本只看
 *    `!portable` —— 于是**每个** mac 用户都会看到一个暗示「出错了」的标签。
 * 2. **F2**：`webviewPath` 在 mac 上是空串（WKWebView 的数据目录由系统托管，
 *    后端不再伪造 `<data>/webview`）—— 空串时整行「浏览器数据目录」不该渲染，
 *    否则用户会照着一个永远不存在的路径去找。
 *
 * Windows 侧的反向保护（`portable:false` 仍打徽标、`webviewPath` 非空仍显示）由
 * `SettingsModal.windowsDataDir.test.tsx` 用显式 `PLATFORM='windows'` mock 覆盖 ——
 * 两个文件各自 mock 平台常量，避免 `vi.resetModules()` 造成两份 React 实例。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../../lib/platform', () => ({ PLATFORM: 'mac', platformOf: () => 'mac' }));

import { SettingsModal } from '../SettingsModal';
import { cloneDefaults, saveUiPrefs } from '../../lib/prefs';
import { useAppStore } from '../../store';

/**
 * 按**行标签**取那一行的按钮（v0.3.18）。
 *
 * 数据目录与日志目录那两颗按钮文字都是「打开目录」，原先靠各自的 `title` 区分；
 * 现在 `title` 换成了自绘 tooltip，属性没了 —— 改按 `.set-row > .set-k` 的标签找，
 * 这本来也更接近「我在测哪一行」的语义。
 */
function rowButton(label: string): HTMLButtonElement {
  const row = Array.from(document.querySelectorAll('.set-row')).find(
    (item) => item.querySelector('.set-k')?.textContent === label,
  );
  const button = row?.querySelector('button');
  if (button === undefined || button === null) {
    throw new Error(`「${label}」那一行没有按钮`);
  }
  return button as HTMLButtonElement;
}

/** mac 上 `get_data_dir` 的真实形态：`portable=false`、`webviewPath` 空串。 */
const MAC_DATA_DIR = {
  path: '/Users/alice/Library/Application Support/zgit',
  webviewPath: '',
  logPath: '/Users/alice/Library/Application Support/zgit/logs',
  portable: false,
  fallbackReason:
    'macOS 的数据固定放在 ~/Library/Application Support/zgit；没有使用便携目录 /Applications/ZGit.app/Contents/MacOS/data（写进 .app 包内会在升级时丢失，需要便携请设 ZGIT_DATA_DIR）',
};

beforeEach(() => {
  localStorage.clear();
  const prefs = cloneDefaults('mac');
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

describe('SettingsModal · macOS：数据目录不显示「回退」徽标（F1）', () => {
  it('portable=false 也不渲染 .set-tag', async () => {
    useAppStore.setState({ dataDir: MAC_DATA_DIR });
    const { container } = render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '关于' }));

    // 路径照常显示
    expect(container.querySelectorAll('.set-path')[0]?.textContent).toBe(MAC_DATA_DIR.path);
    // 但绝不出现「回退」徽标 / 字样（那是 Windows 的语义）
    expect(container.querySelector('.set-tag')).toBeNull();
    expect(container.textContent).not.toContain('回退到系统目录');
  });

  it('说明文案用 mac 口径（提到 Application Support，不提「便携模式 / 回退」）', async () => {
    useAppStore.setState({ dataDir: MAC_DATA_DIR });
    const { container } = render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '关于' }));

    const note = container.querySelector('.set-note');
    expect(note?.textContent).toContain('~/Library/Application Support/zgit');
    expect(note?.textContent).not.toContain('便携模式');
    expect(note?.textContent).not.toContain('回退');
  });

  it('「打开目录」按钮仍在（徽标没了不代表入口没了）', async () => {
    useAppStore.setState({ dataDir: MAC_DATA_DIR });
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '关于' }));

    expect(rowButton('数据目录')).toBeEnabled();
  });
});

describe('SettingsModal · macOS：webviewPath 为空时整行不渲染（F2）', () => {
  it('不出现「浏览器数据目录」，只留数据目录 / 日志目录两条路径', async () => {
    useAppStore.setState({ dataDir: MAC_DATA_DIR });
    const { container } = render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '关于' }));

    expect(screen.queryByText('浏览器数据目录')).toBeNull();
    const paths = [...container.querySelectorAll('.set-path')].map((node) => node.textContent);
    expect(paths).toEqual([MAC_DATA_DIR.path, MAC_DATA_DIR.logPath]);
  });

  it('加载中（dataDir=null）也不预渲染这一行，避免 mac 上闪一下再消失', async () => {
    useAppStore.setState({ dataDir: null });
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '关于' }));

    expect(screen.queryByText('浏览器数据目录')).toBeNull();
    // 只剩「数据目录」「日志目录」两处读取中
    expect(screen.getAllByText('读取中…')).toHaveLength(2);
  });
});
