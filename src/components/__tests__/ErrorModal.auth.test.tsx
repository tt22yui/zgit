// @vitest-environment jsdom
/**
 * v0.3.4 · R-11 闭环：`AUTH_REQUIRED` 弹窗里的内联令牌登录 + SSH 分流 + clone 走同一屏。
 *
 * 这一屏要回答用户的三件事，缺一条闭环就断：
 * 1. **在哪儿填令牌** —— 点「登录」展开「用户名 + 访问令牌」，提交调 `save_credential`；
 * 2. **填完会怎样** —— 存进系统凭据助手之后重跑刚才失败的那次推送（`retryAfterAuth`）；
 * 3. **令牌存哪去了** —— 按 `probe_credential_helper` 的 `hasGcm` 给出不同的一句话。
 *
 * 另外两条边界：
 * - `SSH_AUTH_REQUIRED` **不给**令牌表单（在 SSH 远端上填令牌永远没用）；
 * - clone 遇到 `AUTH_REQUIRED` 走同一个弹窗，而不是在克隆框里塞一行红字。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost, hostFromRemoteUrl } from '../Modal';
import { CloneModal } from '../CloneModal';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { AppError } from '../../lib/err';
import { useAppStore } from '../../store';

function reset(): void {
  useAppStore.setState({
    repo: null,
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    overlay: null,
    authRetry: null,
    busy: null,
    bgSync: null,
    toasts: [],
    recentRepos: [],
  });
}

let mock: MockGit;

beforeEach(() => {
  reset();
});

/** 打开假仓库（登录表单要从 `remoteUrls` 推出主机名）。 */
async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

function showError(error: AppError): void {
  act(() => {
    useAppStore.getState().setOverlay({ kind: 'error', error });
  });
}

describe('hostFromRemoteUrl', () => {
  it('四种远端写法都能取出主机名，取不出时给空串', () => {
    expect(hostFromRemoteUrl('https://github.com/a/b.git')).toBe('github.com');
    expect(hostFromRemoteUrl('https://user@github.com:443/a/b')).toBe('github.com');
    expect(hostFromRemoteUrl('git@github.com:a/b.git')).toBe('github.com');
    expect(hostFromRemoteUrl('ssh://git@github.com:22/a/b.git')).toBe('github.com');
    expect(hostFromRemoteUrl('')).toBe('');
    expect(hostFromRemoteUrl('not a url')).toBe('');
  });
});

describe('AUTH_REQUIRED · 内联令牌登录', () => {
  it('点「登录」展开表单，提交后调 save_credential 并重跑推送', async () => {
    // ahead > 0：否则 syncPush 会在「没有需要推送的提交」处提前返回，重试就无从观察
    mock = installMockGit({ ahead: 2 });
    await openRepo();
    // 模拟「刚才那次推送因认证失败中断」留下的记录
    useAppStore.setState({ authRetry: { action: 'push', repo: 'D:/tmp/fake-repo' } });
    showError(new AppError('AUTH_REQUIRED', '需要凭据才能访问远端'));

    render(<ModalHost />);
    // 初始只有动作按钮，表单还没出现
    expect(screen.queryByLabelText('访问令牌')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '登录' }));

    const tokenInput = await screen.findByLabelText('访问令牌');
    expect(tokenInput).toHaveAttribute('type', 'password');
    expect(screen.getByLabelText('用户名')).toBeInTheDocument();

    await userEvent.clear(screen.getByLabelText('用户名'));
    await userEvent.type(screen.getByLabelText('用户名'), 'me');
    await userEvent.type(tokenInput, 'ghp_token');
    await userEvent.click(screen.getByRole('button', { name: '保存并重试' }));

    await waitFor(() => {
      expect(mock.count('save_credential')).toBe(1);
    });
    // 主机名从 remoteUrls 的地址里来，令牌原样交给后端（不拼进 URL）
    expect(mock.lastArgs('save_credential')).toMatchObject({
      repo: 'D:/tmp/fake-repo',
      host: 'github.com',
      username: 'me',
      password: 'ghp_token',
    });
    // 存成功后关弹窗，并真的重推了一次
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
    await waitFor(() => {
      expect(mock.count('push')).toBe(1);
    });
    // 重试记录用完即清
    expect(useAppStore.getState().authRetry).toBeNull();
  });

  it('保存失败时在表单下方就地报错，弹窗不关、也不重推', async () => {
    mock = installMockGit({ ahead: 2 });
    await openRepo();
    useAppStore.setState({ authRetry: { action: 'push', repo: 'D:/tmp/fake-repo' } });
    mock.failOnce('save_credential', 'GIT_FAILED', 'fatal: could not write credential');
    showError(new AppError('AUTH_REQUIRED', '需要凭据才能访问远端'));

    render(<ModalHost />);
    await userEvent.click(screen.getByRole('button', { name: '登录' }));
    await userEvent.type(await screen.findByLabelText('访问令牌'), 'ghp_token');
    await userEvent.click(screen.getByRole('button', { name: '保存并重试' }));

    // 错误对象包装后 message 是「模拟失败」（假后端统一这么抛）
    expect(await screen.findByText('模拟失败')).toBeInTheDocument();
    // 还停在表单上（用户改完能再试）
    expect(screen.getByRole('button', { name: '保存并重试' })).toBeInTheDocument();
    expect(mock.count('push')).toBe(0);
  });

  /**
   * v0.3.4（QA 复核）：**没有凭据助手的机器不能出现令牌表单**。
   *
   * `git credential approve` 在没有助手时是空操作（退出码 0 却什么都不写），
   * 让用户填完令牌再「保存成功」，只是把 401 推迟到下一次重试 —— 那是一次假成功。
   * 所以 `hasHelper === false` 时只给「去装 GCM / 改用 SSH」的说明，动作只留「打开终端」。
   */
  it('hasHelper=false → 不渲染令牌表单，只给安装提示与「打开终端」', async () => {
    mock = installMockGit({ credentialProbe: { helper: '', hasHelper: false, hasGcm: false } });
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要凭据才能访问远端'));

    render(<ModalHost />);
    await userEvent.click(screen.getByRole('button', { name: '登录' }));

    expect(
      await screen.findByText(
        '这台机器没有配置凭据助手，无法保存凭据。请安装 Git Credential Manager，或改用 SSH。',
      ),
    ).toBeInTheDocument();
    // 关键判据：输入框与提交按钮都不该出现（否则就是那条假成功）
    expect(screen.queryByLabelText('访问令牌')).toBeNull();
    expect(screen.queryByLabelText('用户名')).toBeNull();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(screen.queryByRole('button', { name: '保存并重试' })).toBeNull();
    // 出路只有终端
    expect(screen.getByRole('button', { name: '打开终端' })).toBeInTheDocument();
    expect(mock.count('probe_credential_helper')).toBe(1);
  });

  /**
   * 探测**失败**（IPC 抛错）必须有自己的界面与出口（v0.3.4 / QA P3-1）。
   *
   * 踩过的坑：`catch` 里 `setProbe(null)` 与「探测中」的初值撞车 → 界面永远停在
   * 「正在检查凭据助手…」、提交按钮永远禁用，只剩取消 / 打开终端 = 新的死胡同。
   * 现在 `probeFailed` 独立成状态：失败时不出现令牌表单，但给「重新检查」。
   */
  it('探测失败 → 不给令牌表单，给「重新检查」；点它会再探一次并回到表单', async () => {
    mock = installMockGit({});
    await openRepo();
    // 只失败一次：第一次点「登录」失败，点「重新检查」时恢复
    mock.failTimes('probe_credential_helper', 1, 'GIT_FAILED');
    showError(new AppError('AUTH_REQUIRED', '需要凭据才能访问远端'));

    render(<ModalHost />);
    await userEvent.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByText('没能检查本机的凭据助手（探测失败）。')).toBeInTheDocument();
    // 不知道能不能存，就不该让用户白填一遍
    expect(screen.queryByLabelText('访问令牌')).toBeNull();
    expect(screen.queryByLabelText('用户名')).toBeNull();
    // 也不能停在「正在检查…」上（那正是修复前的卡死状态）
    expect(screen.queryByText('正在检查凭据助手…')).toBeNull();
    // 两条出路：打开终端 / 重新检查
    expect(screen.getByRole('button', { name: '打开终端' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '重新检查' }));

    await waitFor(() => {
      expect(mock.count('probe_credential_helper')).toBe(2);
    });
    // 恢复正常：表单回来、失败提示消失
    expect(await screen.findByLabelText('访问令牌')).toBeInTheDocument();
    expect(screen.queryByText('没能检查本机的凭据助手（探测失败）。')).toBeNull();
    expect(
      screen.getByText('凭据会存进 Windows 凭据管理器，命令行 git 也能用。'),
    ).toBeInTheDocument();
  });

  /**
   * 有助手但没装 GCM（`store` / `cache`）：令牌照样存得下，措辞不能再说「只保存在 ZGit 里」
   * —— 应用里**没有**自己的存储，那句话是假的。
   */
  it('hasHelper=true & hasGcm=false → 说明凭据存进所配置的助手', async () => {
    mock = installMockGit({ credentialProbe: { helper: 'store', hasHelper: true, hasGcm: false } });
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要凭据才能访问远端'));

    render(<ModalHost />);
    await userEvent.click(screen.getByRole('button', { name: '登录' }));

    expect(
      await screen.findByText('凭据会存进你配置的凭据助手，命令行 git 也能用。'),
    ).toBeInTheDocument();
    // 表单照常出现（能存）
    expect(screen.getByLabelText('访问令牌')).toBeInTheDocument();
    expect(screen.queryByText(/只保存在 ZGit 里/)).toBeNull();
  });

  it('hasGcm=true → 说明凭据进了系统凭据管理器，命令行也能用', async () => {
    mock = installMockGit({ credentialProbe: { helper: 'manager', hasHelper: true, hasGcm: true } });
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要凭据才能访问远端'));

    render(<ModalHost />);
    await userEvent.click(screen.getByRole('button', { name: '登录' }));

    expect(
      await screen.findByText('凭据会存进 Windows 凭据管理器，命令行 git 也能用。'),
    ).toBeInTheDocument();
  });

  /**
   * 按钮文案必须说清「点下去会发生什么」：没有待重试的操作时不能写「保存并重试」。
   *
   * 拉取失败（`syncPull`）**不记** `authRetry`，所以这里只有「保存」。
   */
  it('没有待重试的操作时按钮是「保存」而不是「保存并重试」', async () => {
    mock = installMockGit({});
    await openRepo();
    expect(useAppStore.getState().authRetry).toBeNull();
    showError(new AppError('AUTH_REQUIRED', '需要凭据才能访问远端'));

    render(<ModalHost />);
    await userEvent.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByRole('button', { name: '保存' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存并重试' })).toBeNull();
  });
});

describe('SSH_AUTH_REQUIRED · 不给令牌表单', () => {
  it('渲染「复制公钥」，没有「登录」也没有密码框', async () => {
    mock = installMockGit({});
    await openRepo();
    showError(new AppError('SSH_AUTH_REQUIRED', 'SSH 私钥没有被接受，检查密钥或把公钥加到站点'));

    render(<ModalHost />);

    expect(await screen.findByRole('button', { name: '复制公钥' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '打开终端' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
    // 关键判据：SSH 远端上填令牌永远没用，表单不该出现
    expect(screen.queryByRole('button', { name: '登录' })).toBeNull();
    expect(screen.queryByLabelText('访问令牌')).toBeNull();
    // 探测也不该被触发（只有 HTTP 那条路需要它）
    expect(mock.count('probe_credential_helper')).toBe(0);
  });
});

describe('clone 遇 AUTH_REQUIRED · 走统一弹窗', () => {
  it('不再塞红字，而是弹同一个错误弹窗（带父目录与待克隆地址）', async () => {
    mock = installMockGit({});
    mock.failOnce('clone_repo', 'AUTH_REQUIRED', 'fatal: could not read Username');
    useAppStore.setState({ overlay: { kind: 'clone' } });

    render(<CloneModal />);
    await userEvent.type(screen.getByLabelText('仓库地址'), 'https://github.com/a/hello.git');
    await userEvent.type(screen.getByLabelText('克隆到（父目录）'), 'D:/repo');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    await waitFor(() => {
      const overlay = useAppStore.getState().overlay;
      expect(typeof overlay === 'object' && overlay !== null && overlay.kind).toBe('error');
    });
    const overlay = useAppStore.getState().overlay;
    expect(overlay).toMatchObject({
      kind: 'error',
      path: 'D:/repo',
      remoteUrl: 'https://github.com/a/hello.git',
      // 回程票：保存凭据后把这两项送回克隆框
      prefill: { url: 'https://github.com/a/hello.git', dir: 'D:/repo' },
    });

    // 同一个 ModalHost 渲染出的是那张熟悉的认证弹窗（标题来自 ERROR_INFO）
    render(<ModalHost />);
    expect(await screen.findByText('需要凭据才能访问远端')).toBeInTheDocument();
    // clone 不自动重试：认证失败不该在用户不知情时再克隆一次
    expect(mock.count('clone_repo')).toBe(1);
  });

  /**
   * clone 的完整回程（v0.3.4）：登录 → 保存 → **回到克隆框且 url/dir 预填** → 用户再点一次。
   *
   * 为什么必须回到克隆框：`overlay` 是单槽，错误弹窗把 `CloneModal` 顶掉了 ——
   * 若只是关掉弹窗，用户辛苦填的地址与父目录就没了。文案也不是「保存并重试」
   * 而是「保存并重新克隆」：这里没有 `authRetry`，重试的是**克隆**这件事。
   */
  it('保存成功后回到克隆框，地址与父目录都已预填，且不自动克隆', async () => {
    mock = installMockGit({});
    mock.failOnce('clone_repo', 'AUTH_REQUIRED', 'fatal: could not read Username');
    useAppStore.setState({ overlay: { kind: 'clone' } });

    render(<CloneModal />);
    await userEvent.type(screen.getByLabelText('仓库地址'), 'https://github.com/a/hello.git');
    await userEvent.type(screen.getByLabelText('克隆到（父目录）'), 'D:/repo');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    // 等错误弹窗挂上（ModalHost 是新的宿主，与上面的 CloneModal 并存）
    render(<ModalHost />);
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toMatchObject({ kind: 'error' });
    });
    await userEvent.click(screen.getByRole('button', { name: '登录' }));
    await userEvent.type(await screen.findByLabelText('访问令牌'), 'ghp_token');

    // 文案说清点下去会发生什么：回到克隆框，而不是「重试」
    await userEvent.click(screen.getByRole('button', { name: '保存并重新克隆' }));

    await waitFor(() => {
      expect(mock.count('save_credential')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toMatchObject({
        kind: 'clone',
        prefill: { url: 'https://github.com/a/hello.git', dir: 'D:/repo' },
      });
    });
    // 关键判据：没有替用户偷偷再克隆一次（那是会落盘 / 建目录的网络写操作）
    expect(mock.count('clone_repo')).toBe(1);
    // 也没有去重推别的仓库（clone 不记 authRetry）
    expect(mock.count('push')).toBe(0);
    expect(useAppStore.getState().authRetry).toBeNull();

    // 克隆框带着预填内容回来：两个输入框都已经是刚才那份
    render(<CloneModal prefill={{ url: 'https://github.com/a/hello.git', dir: 'D:/repo' }} />);
    expect((document.getElementById('cloneUrl') as HTMLInputElement).value).toBe(
      'https://github.com/a/hello.git',
    );
    expect((document.getElementById('cloneDir') as HTMLInputElement).value).toBe('D:/repo');
  });
});
