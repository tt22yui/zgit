// @vitest-environment jsdom
/**
 * Git 安装目录（v0.3.9，计划第 9 条）。
 *
 * 要解决的真问题：应用启动靠 `git --version` 探测。用户把 Git 装在非默认位置
 * （或没进 PATH）时，界面会停在「未找到 Git」那一页，**没有任何出路**。
 * 这一版给两个入口：设置 → Git 分组的第一行，以及那一页上的「设置 Git 路径…」。
 *
 * 本文件钉四件事：
 * 1. 设置里那一行的**文案与位置**（在 SSH 私钥**上面**，因为它是前置条件）；
 * 2. 失焦即提交 → 调 `set_git_path` → 偏好落盘 → 触发一次重探测（`probe_git`）；
 * 3. 留空 = 恢复默认（`path: null`）；
 * 4. 失败时**不写偏好**，只给一条 warn toast（不能让界面显示一个没生效的路径）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { SettingsModal } from '../SettingsModal';
import { cloneDefaults, loadUiPrefs, PREF_KEY, saveUiPrefs } from '../../lib/prefs';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

let mock: MockGit;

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
  mock = installMockGit({});
});

/** 打开设置并切到「Git」分组。 */
async function openGitSection(): Promise<HTMLElement> {
  render(<SettingsModal />);
  await userEvent.click(screen.getByRole('button', { name: 'Git' }));
  return screen.getByPlaceholderText('留空 = 用 PATH 里的 git');
}

describe('SettingsModal · Git 安装目录', () => {
  it('Git 分组里有一行「Git 安装目录」，副文案说明留空的含义', async () => {
    const input = await openGitSection();

    expect(screen.getByText('Git 安装目录')).toBeInTheDocument();
    // 副文案是这句「留空就用 PATH 里的 git」（计划第 9 条逐字）
    expect(screen.getByText(/留空就用 PATH 里的 git/)).toBeInTheDocument();
    // 它在 SSH 私钥**上面**：找不到 git 连仓库都打不开，比私钥更前置
    const labels = Array.from(document.querySelectorAll('.set-label')).map((node) => node.textContent);
    expect(labels.indexOf('Git 安装目录')).toBeLessThan(labels.indexOf('SSH 私钥'));
    expect(input).toHaveValue('');
  });

  it('initialSection="git" → 打开就停在 Git 分组（「未找到 Git」页那条路）', () => {
    render(<SettingsModal initialSection="git" />);
    // Git 分组自带的面包屑：不用先点导航就能看到这一行
    expect(screen.getByText('Git 安装目录')).toBeInTheDocument();
    // 外观分组的内容不该在场（默认值是 appearance，传了才落到 git）
    expect(screen.queryByText('界面密度')).toBeNull();
  });

  it('粘路径 + 失焦 → 调 set_git_path、写进偏好、并重探测一次', async () => {
    const input = await openGitSection();
    const probeBefore = mock.count('probe_git');

    await userEvent.type(input, 'D:/Git/cmd/git.exe');
    // 失焦才提交（与 SSH 私钥同款：边打字边打 IPC 会让输入框疯狂报错）
    await act(async () => {
      input.blur();
    });

    await waitFor(() => {
      expect(mock.count('set_git_path')).toBe(1);
    });
    expect(mock.lastArgs('set_git_path')).toMatchObject({ path: 'D:/Git/cmd/git.exe' });
    // 偏好镜像跟着落盘
    await waitFor(() => {
      expect(useAppStore.getState().prefs.gitPath).toBe('D:/Git/cmd/git.exe');
    });
    expect(JSON.parse(localStorage.getItem(PREF_KEY) ?? '{}').gitPath).toBe('D:/Git/cmd/git.exe');
    // 必须重探测：否则「未找到 Git」那一页不会消失
    expect(mock.count('probe_git')).toBeGreaterThan(probeBefore);
  });

  /**
   * QA 缺陷 2 的回归（v0.3.9 修复）：改 git 路径**不能**顺带跑整条 `bootstrap()`。
   *
   * 现象：整条 bootstrap 会重读数据目录 / 最近仓库，末尾还会兜底「自动打开最近那个仓库」——
   * 在「首启 + 未找到 Git」的场景里，用户只是改了个路径，设置弹窗背后就多出一个仓库标签。
   *
   * 判据用「哪些 IPC 没被调用」：`open_repo`（打开仓库）、`get_data_dir`（重读数据目录）、
   * `list_recent_repos`（重读最近列表）任何一条出现，就说明又跑回了整条 bootstrap。
   */
  it('成功后只刷新探测，不触发打开仓库 / 重读数据目录 / 重读最近列表', async () => {
    const input = await openGitSection();
    const probeBefore = mock.count('probe_git');

    await userEvent.type(input, 'D:/Git/cmd/git.exe');
    await act(async () => {
      input.blur();
    });

    await waitFor(() => {
      expect(mock.count('set_git_path')).toBe(1);
    });
    // 探测要重跑（否则「未找到 Git」页不会消失）
    await waitFor(() => {
      expect(mock.count('probe_git')).toBeGreaterThan(probeBefore);
    });
    // 但整条 bootstrap 的三件副作用一件都不许发生
    expect(mock.count('open_repo')).toBe(0);
    expect(mock.count('get_data_dir')).toBe(0);
    expect(mock.count('list_recent_repos')).toBe(0);
    // 界面状态跟着探测结果走
    expect(useAppStore.getState().env).toBe('ready');
  });

  it('清空 + 失焦 = 恢复默认（path 传 null，而不是空串）', async () => {
    useAppStore.getState().setPref('gitPath', 'D:/Git/cmd/git.exe');
    const input = await openGitSection();

    await userEvent.clear(input);
    await act(async () => {
      input.blur();
    });

    await waitFor(() => {
      expect(mock.count('set_git_path')).toBe(1);
    });
    expect(mock.lastArgs('set_git_path')).toMatchObject({ path: null });
    await waitFor(() => {
      expect(useAppStore.getState().prefs.gitPath).toBe('');
    });
  });

  it('值没变时失焦不打 IPC（避免每点一下都重探测）', async () => {
    useAppStore.getState().setPref('gitPath', 'D:/Git/cmd/git.exe');
    const input = await openGitSection();

    await act(async () => {
      input.blur();
    });

    expect(mock.count('set_git_path')).toBe(0);
  });

  it('后端拒绝（不是可用的 git）→ 偏好保持原值，只给 warn toast', async () => {
    const input = await openGitSection();
    mock.failOnce('set_git_path', 'GIT_FAILED', '这个文件不是可用的 git');

    await userEvent.type(input, 'D:/not-git.txt');
    await act(async () => {
      input.blur();
    });

    /*
     * toast 只挂在 store 里（本文件没挂 `ToastHost`），所以断 store 的 toasts ——
     * 断「有没有这条反馈」这件事，不依赖宿主组件。
     */
    await waitFor(() => {
      const last = useAppStore.getState().toasts.at(-1);
      expect(last?.title).toBe('这个文件不是可用的 git');
      expect(last?.kind).toBe('warn');
    });
    // 失败不落盘：界面上不能出现一个没生效的路径
    expect(loadUiPrefs().gitPath).toBe('');
    expect(useAppStore.getState().prefs.gitPath).toBe('');
  });
});
