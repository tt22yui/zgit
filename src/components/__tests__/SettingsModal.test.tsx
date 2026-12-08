// @vitest-environment jsdom
/**
 * 设置弹窗（v0.3 T13 / S-01~S-06）。
 *
 * 覆盖：7 个左侧分组（「账号」已剥离成独立弹窗）、切分组只换右侧、
 * 快捷键恰好 5 行（+1 行灰色说明）、改主题立即写 `localStorage['zgit.prefs.v1']`、
 * 「恢复默认」全部回默认、「自动」时显示系统当前色。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { SettingsModal } from '../SettingsModal';
import { TooltipLayer } from '../Tooltip';
import { cloneDefaults, loadUiPrefs, PREF_KEY, saveUiPrefs } from '../../lib/prefs';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

beforeEach(() => {
  localStorage.clear();
  const prefs = cloneDefaults();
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
  });
});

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

describe('SettingsModal · 结构与分组', () => {
  /*
   * 「账号」已从设置弹窗里剥离成独立弹窗（标题栏那颗账号键 → `AccountModal`）。
   *
   * 这条用例同时钉两件事：① 左列确实是 7 项且**不含**「账号」—— 只删渲染、
   * 把 `SECTIONS` 里的那一项留着，用户会点进一片空白；② 其余 7 项的顺序没被
   * 顺手打乱（顺序是「最常改的排前面」，不是随便的集合）。
   */
  it('左列恰好 7 项（不含「账号」，它已独立成弹窗），默认停在「外观」', () => {
    const { container } = render(<SettingsModal />);
    const nav = container.querySelectorAll('.set-nav-item');
    expect(nav).toHaveLength(7);
    const labels = [...nav].map((item) => item.textContent);
    expect(labels).toEqual(['外观', '列表', '提交', '工具', 'Git', '快捷键', '关于']);
    expect(labels).not.toContain('账号');
    expect(container.querySelector('.set-nav-item.is-on')?.textContent).toBe('外观');
  });

  it('切分组只换右侧内容', async () => {
    const { container } = render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '列表' }));
    expect(container.querySelector('.set-nav-item.is-on')?.textContent).toBe('列表');
    expect(screen.getByText('历史列表的列宽')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '关于' }));
    expect(screen.getByText('localStorage · zgit.prefs.v1')).toBeInTheDocument();
  });

  /*
   * v0.3.18：欢迎页最近项目条数固定 8 条（`lib/recent.ts::RECENT_LIMIT_FIXED`），
   * 设置里**不再有**这一行 —— 那一页只是「一个仓库都没开」时的过渡页，
   * 为它长期维护一个四档分段控件不值当。
   *
   * 断言两件事：① 这一行真的没了（不是被挪到别的分组）；② 「列表」分组本身还在
   * （别把整个分组一起删掉）。
   */
  it('「列表」分组里不再有「欢迎页的最近项目」，其它项照旧', async () => {
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '列表' }));
    expect(screen.queryByText('欢迎页的最近项目')).toBeNull();
    expect(screen.queryByRole('button', { name: '8 条' })).toBeNull();
    // 同一分组里其它设置项照旧在（别把整段一起删掉）
    expect(screen.getByText('提交时间')).toBeInTheDocument();
    expect(screen.getByText('历史列表的列宽')).toBeInTheDocument();
    // 「恢复默认列宽」那一行自己的按钮也还在
    expect(rowButton('历史列表的列宽').textContent).toBe('恢复默认列宽');
    // prefs 里那个字段仍然保留（老 prefs 兼容），只是没有 UI 再写它
    expect(typeof useAppStore.getState().prefs.recentLimit).toBe('number');
  });

  /*
   * 标题栏右上角的关闭键（v0.3.8 · QA 补）。
   *
   * 它只是把「怎么退出」从底部搬到眼睛最先找的位置，所以出口必须与「完成」**完全一致**
   * （`setOverlay(null)`）—— 多写一个分支就多一种关闭语义。
   */
  it('右上角关闭键 → 关掉弹窗（与「完成」同一出口）', async () => {
    const { container } = render(<SettingsModal />);
    const close = container.querySelector('.modal-x');
    expect(close).not.toBeNull();
    expect(close).toHaveAttribute('aria-label', '关闭');

    await userEvent.click(close as HTMLElement);

    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('快捷键分组恰好 5 行 + 1 行灰色说明（F5 / ↑↓ 不算第 6 行）', async () => {
    const { container } = render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '快捷键' }));
    expect(container.querySelectorAll('.set-row')).toHaveLength(5);
    expect(container.querySelectorAll('.set-row kbd').length).toBeGreaterThanOrEqual(5);
    const note = container.querySelector('.set-note');
    expect(note?.textContent).toContain('F5');
    expect(note?.textContent).toContain('↑↓');
  });
});

describe('SettingsModal · 主题与偏好写盘', () => {
  it('选「浅色」立即生效并写 localStorage', async () => {
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '浅色' }));

    expect(useAppStore.getState().prefs.theme).toBe('light');
    expect(useAppStore.getState().resolvedTheme).toBe('light');
    expect(document.documentElement.dataset['theme']).toBe('light');
    expect(loadUiPrefs().theme).toBe('light');
    expect(JSON.parse(localStorage.getItem(PREF_KEY) ?? '{}').theme).toBe('light');
  });

  it('「自动」显示当前系统色，并跟随 store.systemDark', async () => {
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '自动' }));
    const hint = document.querySelector('.set-hint');
    expect(hint?.textContent).toContain('当前系统是');
    expect(hint?.textContent).toContain('深色');

    useAppStore.setState({ systemDark: false });
    useAppStore.getState().setPref('theme', 'auto');
    expect(useAppStore.getState().resolvedTheme).toBe('light');
  });

  it('密度 / 每行最多标记两行已删（设置页里不该再有这两个开关）', async () => {
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '外观' }));
    expect(screen.queryByText('列表密度')).toBeNull();
    expect(screen.queryByRole('button', { name: '紧凑' })).toBeNull();
    expect(document.body.classList.contains('is-compact')).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: '列表' }));
    expect(screen.queryByText('每行最多显示标记')).toBeNull();
    expect(screen.queryByRole('button', { name: '3 个' })).toBeNull();
    // 同一分组里其它设置项照旧在（别把整段一起删掉）
    expect(screen.getByText('提交时间')).toBeInTheDocument();
    expect(screen.getByText('历史列表的列宽')).toBeInTheDocument();
  });

  it('「恢复默认」全部回默认 + toast', async () => {
    useAppStore.getState().setPref('theme', 'light');
    useAppStore.getState().setPref('time', 'absolute');
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '恢复默认' }));

    const prefs = useAppStore.getState().prefs;
    // v0.3.9（计划第 11 条）：出厂默认改成「自动」
    expect(prefs.theme).toBe('auto');
    expect(prefs.time).toBe('relative');
    expect(useAppStore.getState().toasts.at(-1)?.title).toBe('已恢复默认设置');
  });
});

describe('SettingsModal · 工具分组', () => {
  /**
   * 打开「工具」页，并等 `probe_tools` 的响应**落进 state**。
   *
   * v1.3 起下拉只列本机探到的程序（`probeRequest()` → `ipc.probeTools`），
   * 探完之前 `probes === null`，语义是「还不知道 → 全列」。不等这一帧就点菜单，
   * 看到的还是「全列」那一版 —— 测的根本不是过滤后的形态。
   *
   * 这里等两拍：先等 IPC 发出去（`count`），再用一个 0ms 定时器把 `then` 里的
   * `setProbes` 连同重渲染一起冲掉（微任务队列排空后定时器才触发）。
   */
  async function openTools(
    container: HTMLElement,
    mock: ReturnType<typeof installMockGit>,
  ): Promise<void> {
    await userEvent.click(screen.getByRole('button', { name: '工具' }));
    await waitFor(() => {
      expect(mock.count('probe_tools')).toBe(1);
    });
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(container.querySelectorAll('.set-trow')).toHaveLength(3);
  }

  it('换编辑器下拉 → 写 key + 该程序探到的实际路径', async () => {
    const mock = installMockGit();
    const { container } = render(<SettingsModal />);
    await openTools(container, mock);
    // v0.1.9：`.set-select` 从原生 `<select>` 换成自绘下拉（按钮 + FloatingMenu）；
    // v1.3 起按钮类名是 `.set-chip`，三组各一个，第一个就是「外部编辑器」
    await userEvent.click(container.querySelector('.set-chip') as HTMLButtonElement);
    // 菜单项现在带一行路径副行，可访问名是「程序名 + 路径」，只能模糊匹配
    await userEvent.click(screen.getByRole('button', { name: /Sublime Text/ }));
    expect(useAppStore.getState().prefs.editor).toBe('sublime');
    expect(useAppStore.getState().prefs.editorPath).toContain('sublime_text.exe');
  });

  it('选「系统默认程序」→ 路径清空，且**不渲染**路径输入框（预设不许改路径）', async () => {
    const mock = installMockGit();
    const { container } = render(<SettingsModal />);
    await openTools(container, mock);
    await userEvent.click(container.querySelector('.set-chip') as HTMLButtonElement);
    await userEvent.click(screen.getByRole('button', { name: /系统默认程序/ }));
    expect(useAppStore.getState().prefs.editor).toBe('system');
    // 「系统默认程序」没有固定路径：路径留空 = 交给后端按文件关联打开
    expect(useAppStore.getState().prefs.editorPath).toBe('');
    /*
     * v1.3 的核心改动：预设态**连输入框都不渲染**（不是置灰）。
     * 置灰的框仍然在说「这里能改」，而预设的语义就是「用它装在该在的地方」。
     */
    expect(container.querySelector('.set-tedit')).toBeNull();
    expect(container.querySelector('.set-trow .set-input')).toBeNull();
  });

  it('选「自定义…」→ 才出现路径输入框，且刚选中的路径不被清掉', async () => {
    const mock = installMockGit();
    const { container } = render(<SettingsModal />);
    await openTools(container, mock);
    const before = useAppStore.getState().prefs.editorPath;
    expect(before).not.toBe('');
    await userEvent.click(container.querySelector('.set-chip') as HTMLButtonElement);
    await userEvent.click(screen.getByRole('button', { name: /自定义…/ }));
    expect(useAppStore.getState().prefs.editor).toBe('custom');
    // 刻意不清空：起点就是刚才那个程序的路径，就地改成便携版比重新挑文件省事
    expect(useAppStore.getState().prefs.editorPath).toBe(before);
    const input = container.querySelector('.set-tedit .set-input') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe(before);
    // 自定义态才给 `%USER%` / `%HOME%` 的说明（预设用不上占位符）
    expect(container.querySelector('.set-trow')?.textContent).toContain('%USER%');
  });

  it('下拉只列本机探到的程序：没装的不出现，「系统默认程序」永远在', async () => {
    const mock = installMockGit({
      toolProbes: [
        { kind: 'editor', key: 'notepadpp', path: 'C:\\Program Files\\Notepad++\\notepad++.exe' },
      ],
    });
    const { container } = render(<SettingsModal />);
    await openTools(container, mock);
    await userEvent.click(container.querySelector('.set-chip') as HTMLButtonElement);
    expect(screen.getByRole('button', { name: /Notepad\+\+/ })).toBeInTheDocument();
    // 这台机器上只探到 Notepad++：Sublime 不该在菜单里
    expect(screen.queryByRole('button', { name: /Sublime Text/ })).toBeNull();
    // 当前值探不到时仍要留住（否则用户的选择凭空消失），所以 VS Code 那条会带「未找到」
    expect(screen.getByRole('button', { name: /Visual Studio Code/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /系统默认程序/ })).toBeInTheDocument();
  });
});

/* ==================== 便携模式：数据目录（P0 需求 A-5） ==================== */

describe('SettingsModal · 关于 → 数据目录', () => {
  it('便携模式：显示路径与浏览器目录，无「回退」标记，说明文案是便携口径', async () => {
    useAppStore.setState({
      dataDir: {
        path: 'D:/portable/data',
        webviewPath: 'D:/portable/data/webview',
        logPath: 'D:/portable/data/logs',
        portable: true,
        fallbackReason: null,
      },
    });
    const { container } = render(
      <>
        <SettingsModal />
        <TooltipLayer />
      </>,
    );
    await userEvent.click(screen.getByRole('button', { name: '关于' }));

    const paths = [...container.querySelectorAll('.set-path')].map((node) => node.textContent);
    expect(paths).toEqual([
      'D:/portable/data',
      'D:/portable/data/webview',
      'D:/portable/data/logs',
    ]);
    // 气泡给全文（路径可能被省略号截断）—— v0.5 起是自绘气泡，不再是原生 title
    const firstPath = container.querySelector('.set-path') as HTMLElement;
    expect(firstPath.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(firstPath);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent(
        'D:/portable/data',
      );
    });
    expect(container.querySelector('.set-tag')).toBeNull();
    expect(container.textContent).toContain('便携模式');
    expect(container.textContent).not.toContain('回退到系统目录');
  });

  it('非便携：路径后带「(回退到系统目录)」标记，tooltip 是后端给的原因', async () => {
    useAppStore.setState({
      dataDir: {
        path: 'C:/Users/u/AppData/Roaming/zgit',
        webviewPath: 'C:/Users/u/AppData/Roaming/zgit/webview',
        logPath: 'C:/Users/u/AppData/Roaming/zgit/logs',
        portable: false,
        fallbackReason: '程序目录不可写：C:/Program Files/ZGit/data',
      },
    });
    const { container } = render(
      <>
        <SettingsModal />
        <TooltipLayer />
      </>,
    );
    await userEvent.click(screen.getByRole('button', { name: '关于' }));

    const tag = container.querySelector('.set-tag') as HTMLElement;
    expect(tag.textContent).toBe('(回退到系统目录)');
    expect(tag.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(tag);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('Program Files');
    });
  });

  it('dataDir 还没拿到时显示「读取中…」且按钮禁用', async () => {
    useAppStore.setState({ dataDir: null });
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '关于' }));

    // 数据目录 / 浏览器数据目录 / 日志目录 三处都还是「读取中…」
    expect(screen.getAllByText('读取中…')).toHaveLength(3);
    expect(rowButton('数据目录')).toBeDisabled();
  });

  it('点「打开目录」→ open_in_shell 收到数据目录路径与 dir 类型', async () => {
    const mock = installMockGit({});
    useAppStore.setState({
      dataDir: {
        path: 'D:/portable/data',
        webviewPath: 'D:/portable/data/webview',
        logPath: 'D:/portable/data/logs',
        portable: true,
        fallbackReason: null,
      },
    });
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '关于' }));
    // 两个「打开目录」按钮（数据目录 / 日志目录），按所在行的标签区分
    await userEvent.click(rowButton('数据目录'));

    await waitFor(() => {
      expect(mock.count('open_in_shell')).toBe(1);
    });
    expect(mock.lastArgs('open_in_shell')).toMatchObject({
      path: 'D:/portable/data',
      kind: 'dir',
    });
  });

  it('点日志目录的「打开目录」→ open_in_shell 收到 logPath', async () => {
    const mock = installMockGit({});
    useAppStore.setState({
      dataDir: {
        path: 'D:/portable/data',
        webviewPath: 'D:/portable/data/webview',
        logPath: 'D:/portable/data/logs',
        portable: true,
        fallbackReason: null,
      },
    });
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '关于' }));
    await userEvent.click(rowButton('日志目录'));

    await waitFor(() => {
      expect(mock.count('open_in_shell')).toBe(1);
    });
    expect(mock.lastArgs('open_in_shell')).toMatchObject({
      path: 'D:/portable/data/logs',
      kind: 'dir',
    });
  });

  it('切换日志级别 → 调 set_log_level（正式版默认关闭）', async () => {
    const mock = installMockGit({});
    const { container } = render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '关于' }));
    await userEvent.click(screen.getByRole('button', { name: '详细' }));

    await waitFor(() => {
      expect(mock.count('set_log_level')).toBe(1);
    });
    expect(mock.lastArgs('set_log_level')).toMatchObject({ level: 'debug' });

    /*
     * 关闭也要能切回去（「正式版默认 off」靠这个入口让用户主动开/关）。
     *
     * v0.3.8：标题栏右上角多了一颗「关闭」键（`aria-label="关闭"`），与日志级别的
     * 那一档**同名** —— 全局按名字取会命中两颗。这里改成按 `.seg` 作用域取，
     * 点错那颗就会红；不用 `getAllByRole(...)[0]` 之类的写法，那只是把歧义糊过去。
     */
    const seg = container.querySelector('.seg');
    expect(seg).not.toBeNull();
    await userEvent.click(within(seg as HTMLElement).getByRole('button', { name: '关闭' }));
    await waitFor(() => {
      expect(mock.count('set_log_level')).toBe(2);
    });
    expect(mock.lastArgs('set_log_level')).toMatchObject({ level: 'off' });
  });
});

/**
 * v0.6：设置 → Git 分组的 SSH 私钥。
 *
 * 关心的只有两件事：① 路径是「失焦/按钮」才提交（不是边打字边打后端）；
 * ② 提交成功后落进 `prefs.sshKey`（下次启动由 bootstrap 再同步给 Rust）。
 */
describe('SettingsModal · Git 分组（SSH 私钥）', () => {
  it('输入路径后失焦 → 调 set_ssh_key 并写进偏好', async () => {
    const mock = installMockGit({});
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: 'Git' }));

    const input = screen.getByPlaceholderText(/留空 = 用系统默认/);
    await userEvent.type(input, 'C:/Users/me/.ssh/id_ed25519');
    // 打字过程中不应该提交（半截路径必然是无效的）
    expect(mock.count('set_ssh_key')).toBe(0);

    await userEvent.tab();
    await waitFor(() => {
      expect(mock.count('set_ssh_key')).toBe(1);
    });
    expect(mock.lastArgs('set_ssh_key')).toEqual({ key: 'C:/Users/me/.ssh/id_ed25519' });
    expect(useAppStore.getState().prefs.sshKey).toBe('C:/Users/me/.ssh/id_ed25519');
  });

  it('「清除」把后端改回 null（= 系统默认查找）', async () => {
    const mock = installMockGit({});
    useAppStore.setState({ prefs: { ...cloneDefaults(), sshKey: 'C:/k/id_ed25519' } });
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: 'Git' }));
    await userEvent.click(screen.getByRole('button', { name: '清除' }));

    await waitFor(() => {
      expect(mock.count('set_ssh_key')).toBe(1);
    });
    expect(mock.lastArgs('set_ssh_key')).toEqual({ key: null });
    expect(useAppStore.getState().prefs.sshKey).toBe('');
  });

  it('没有打开仓库时「测试连接」不可点（不知道该测哪个远端）', async () => {
    installMockGit({});
    useAppStore.setState({ repo: null });
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: 'Git' }));
    expect(screen.getByRole('button', { name: '测试连接' })).toBeDisabled();
  });
});
