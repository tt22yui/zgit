// @vitest-environment jsdom
/**
 * R-11 闭环：`AUTH_REQUIRED` 直接进登录卡 + SSH 分流 + clone 走同一屏。
 *
 * v1.2.5 起这条错误码**没有中间那一屏**了：以前先给一屏「需要登录这个站点」，
 * 下面两颗按钮（「登录」/「使用网页授权」），点「登录」才展开表单。现在一挂载就是
 * 登录卡，用户到这儿的唯一原因（这个站点没登录过）直接变成要做的事。
 *
 * 这一屏要回答用户的三件事，缺一条闭环就断：
 * 1. **在哪儿填令牌** —— 用户名 + 密码，提交调 `save_credential`；
 * 2. **填完会怎样** —— 存进系统凭据助手之后重跑刚才失败的那次推送（`retryAfterAuth`）；
 * 3. **令牌存哪去了** —— 按 `probe_credential_helper` 的结果决定能不能填（没有助手时
 *    填了也存不进去，那是一次假成功）。
 *
 * 另外两条边界：
 * - `SSH_AUTH_REQUIRED` **不给**令牌表单（在 SSH 远端上填令牌永远没用），也不探测助手；
 * - clone 遇到 `AUTH_REQUIRED` 走同一个登录卡，而不是在克隆框里塞一行红字。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
// 「使用网页授权」要调系统浏览器：替换掉，断言 URL 而不是真的开窗。
// 返回 `true` = 交给系统成功；要测「没打开成」的分支用 `mockResolvedValueOnce(false)`
vi.mock('../../lib/external', () => ({ openExternal: vi.fn(async () => true) }));

import { ModalHost, hostFromRemoteUrl } from '../Modal';
import { protocolFromRemoteUrl } from '../modals/remoteUrl';
import { CloneModal } from '../CloneModal';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { AppError } from '../../lib/err';
import { openExternal } from '../../lib/external';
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

/** 按 Esc（全局快捷键那条不在测试里挂，这里靠组件自己抢的那一层）。 */
function pressEscape(): void {
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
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

  /**
   * 端口只留「非默认」的那一半：默认端口 git 自己会规范掉，非默认端口必须留着，
   * 否则自建服务（`:8080`）永远匹配不上凭据。
   */
  it('非默认端口保留，默认端口去掉', () => {
    expect(hostFromRemoteUrl('http://192.168.8.160:8080/a/b.git')).toBe('192.168.8.160:8080');
    expect(hostFromRemoteUrl('http://192.168.8.160:80/a/b.git')).toBe('192.168.8.160');
    expect(hostFromRemoteUrl('https://github.com:443/a/b.git')).toBe('github.com');
  });
});

describe('protocolFromRemoteUrl', () => {
  /** 凭据按「协议 + 主机」存：http 远端拿 https 去写，就会一直弹登录（克隆死循环）。 */
  it('http / https 各自返回，ssh 与无协议按 https 兜底', () => {
    expect(protocolFromRemoteUrl('http://192.168.8.160/g/r.git')).toBe('http');
    expect(protocolFromRemoteUrl('HTTP://192.168.8.160/g/r.git')).toBe('http');
    expect(protocolFromRemoteUrl('https://github.com/a/b.git')).toBe('https');
    expect(protocolFromRemoteUrl('git@github.com:a/b.git')).toBe('https');
    expect(protocolFromRemoteUrl('ssh://git@github.com:22/a/b.git')).toBe('https');
    expect(protocolFromRemoteUrl('')).toBe('https');
  });
});

describe('AUTH_REQUIRED · 直接进登录卡', () => {
  it('一进来就是登录卡，提交后调 save_credential 并重跑推送', async () => {
    // ahead > 0：否则 syncPush 会在「没有需要推送的提交」处提前返回，重试就无从观察
    mock = installMockGit({ ahead: 2 });
    await openRepo();
    // 模拟「刚才那次推送因认证失败中断」留下的记录
    useAppStore.setState({ authRetry: { action: 'push', repo: 'D:/tmp/fake-repo' } });
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    // 中间那层错误屏整个没了：不再有标题「需要登录这个站点」，也没有那颗「登录」按钮
    expect(screen.queryByText('需要登录这个站点')).toBeNull();
    expect(screen.queryByRole('button', { name: '登录' })).toBeNull();

    const tokenInput = await screen.findByLabelText('密码');
    expect(tokenInput).toHaveAttribute('type', 'password');
    expect(screen.getByLabelText('用户名')).toBeInTheDocument();
    // 探测从「点登录」搬到了挂载：卡一出现就得知道这台机器能不能存凭据，而且是探一次
    expect(mock.count('probe_credential_helper')).toBe(1);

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
      protocol: 'https',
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

  /**
   * 回归（克隆弹窗无限循环）：`http://` 远端必须按 `http` 存凭据。
   *
   * 助手的键是「协议 + 主机」，把 http 站点按 https 存进去，git 每次 clone 都查不到，
   * 于是「填完 → 回克隆框 → 再点又弹」，用户永远进不去。
   * 顺带守住端口：非默认端口要原样留在 host 里（git 查凭据时是带端口的）。
   */
  it('http 远端（带非默认端口）：协议与端口都按远端来', async () => {
    mock = installMockGit({
      ahead: 2,
      remoteUrl: 'http://192.168.8.160:8080/group/repo.git',
    });
    await openRepo();
    useAppStore.setState({ authRetry: { action: 'push', repo: 'D:/tmp/fake-repo' } });
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    await userEvent.type(await screen.findByLabelText('用户名'), 'me');
    await userEvent.type(await screen.findByLabelText('密码'), 'glpat_x');
    await userEvent.click(screen.getByRole('button', { name: '保存并重试' }));

    await waitFor(() => {
      expect(mock.count('save_credential')).toBe(1);
    });
    expect(mock.lastArgs('save_credential')).toMatchObject({
      protocol: 'http',
      host: '192.168.8.160:8080',
      password: 'glpat_x',
    });
  });

  it('保存失败时在表单下方就地报错，弹窗不关、也不重推', async () => {
    mock = installMockGit({ ahead: 2 });
    await openRepo();
    useAppStore.setState({ authRetry: { action: 'push', repo: 'D:/tmp/fake-repo' } });
    mock.failOnce('save_credential', 'GIT_FAILED', 'fatal: could not write credential');
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    await userEvent.type(await screen.findByLabelText('用户名'), 'me');
    await userEvent.type(await screen.findByLabelText('密码'), 'ghp_token');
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
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);

    expect(
      await screen.findByText(
        '这台机器没有配置凭据助手，无法保存凭据。请安装 Git Credential Manager，或改用 SSH。',
      ),
    ).toBeInTheDocument();
    // 关键判据：输入框与提交按钮都不该出现（否则就是那条假成功）
    expect(screen.queryByLabelText('密码')).toBeNull();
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
    // 只失败一次：挂载时那次失败，点「重新检查」时恢复
    mock.failTimes('probe_credential_helper', 1, 'GIT_FAILED');
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);

    expect(await screen.findByText('没能检查本机的凭据助手（探测失败）。')).toBeInTheDocument();
    // 不知道能不能存，就不该让用户白填一遍
    expect(screen.queryByLabelText('密码')).toBeNull();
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
    expect(await screen.findByLabelText('密码')).toBeInTheDocument();
    expect(screen.queryByText('没能检查本机的凭据助手（探测失败）。')).toBeNull();
  });

  /**
   * 登录表单只剩两个输入框（v1.2.x）：不再解释凭据存哪、不再给令牌页链接。
   * 这两句原本是「说明」，用久了全是噪音 —— 用户要的只有「填完能登进去」。
   */
  it('登录表单只有用户名与密码，没有任何说明文字', async () => {
    mock = installMockGit({ credentialProbe: { helper: 'manager', hasHelper: true, hasGcm: true } });
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);

    expect(await screen.findByLabelText('用户名')).toBeInTheDocument();
    expect(screen.getByLabelText('密码')).toBeInTheDocument();
    // 三句旧提示全部退场
    expect(screen.queryByText(/凭据会存进/)).toBeNull();
    expect(screen.queryByText(/将保存到/)).toBeNull();
    expect(screen.queryByText(/在浏览器中创建令牌/)).toBeNull();
    // 中间屏那句「点「登录」填一下账号密码就能继续」也随它一起没了（那颗按钮已不存在）
    expect(screen.queryByText(/之前要先登录这个站点/)).toBeNull();
    // 输入框也不再挂占位提示
    expect(screen.getByLabelText('密码')).not.toHaveAttribute('placeholder');
    /*
     * 用户名**不预填**：原来默认 `git`（SSH 的约定账号名），在 HTTP(S) 这张表里几乎总是错的
     * ——GitLab 要登录名 / 邮箱，GitHub 要账号名。预填错值比留空更糟：用户不检查就提交，
     * 换回一次莫名其妙的 401。
     */
    expect((screen.getByLabelText('用户名') as HTMLInputElement).value).toBe('');
  });

  /**
   * 粘贴自动去掉前后空白（v1.2.x）。
   *
   * 令牌 / 密码从聊天或网页复制过来常带换行；在密码框里它们不可见，却足以让认证失败 ——
   * 用户只会以为「密码打错了」，然后一遍遍重输同一个值。
   */
  it('粘贴时前后空白自动删掉，提交的是干净的值', async () => {
    mock = installMockGit({ ahead: 2 });
    await openRepo();
    useAppStore.setState({ authRetry: { action: 'push', repo: 'D:/tmp/fake-repo' } });
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);

    const user = await screen.findByLabelText('用户名');
    await userEvent.click(user);
    await userEvent.paste('  zhenjia.zhang@example.com\n');

    const pwd = screen.getByLabelText('密码') as HTMLInputElement;
    await userEvent.click(pwd);
    await userEvent.paste('\r\n glpat-abc \t');

    // 输入框里就是干净的值：用户看得见、也不会以为是自己打错
    expect((user as HTMLInputElement).value).toBe('zhenjia.zhang@example.com');
    expect(pwd.value).toBe('glpat-abc');

    await userEvent.click(screen.getByRole('button', { name: '保存并重试' }));
    await waitFor(() => {
      expect(mock.count('save_credential')).toBe(1);
    });
    expect(mock.lastArgs('save_credential')).toMatchObject({
      username: 'zhenjia.zhang@example.com',
      password: 'glpat-abc',
    });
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
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);

    expect(await screen.findByRole('button', { name: '保存' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存并重试' })).toBeNull();
  });

  /**
   * 「取消」只有一个意思了（v1.2.5）：这次不登录，放弃刚才那个操作。
   *
   * 以前它退到那张错误屏上（登录卡是错误屏上面的一层），现在退无可退 —— 中间那层没了。
   */
  it('取消 → 关掉整个弹窗，不是退回错误屏', async () => {
    mock = installMockGit({});
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    await screen.findByLabelText('密码');

    await userEvent.click(screen.getByRole('button', { name: '取消' }));

    expect(useAppStore.getState().overlay).toBeNull();
  });

  /** Esc 同样是「关掉这张卡」：全局快捷键那条不在测试里，这里验组件自己抢到的那一层。 */
  it('Esc → 关掉整个弹窗', async () => {
    mock = installMockGit({});
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    await screen.findByLabelText('密码');

    pressEscape();

    expect(useAppStore.getState().overlay).toBeNull();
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
    expect(screen.queryByLabelText('密码')).toBeNull();
    // 探测也不该被触发（只有 HTTP 那条路需要它，SSH 走的是公钥）
    expect(mock.count('probe_credential_helper')).toBe(0);
  });
});

describe('clone 遇 AUTH_REQUIRED · 走统一弹窗', () => {
  it('不再塞红字，而是直接弹登录卡（带父目录与待克隆地址）', async () => {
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

    // 同一个 ModalHost 渲染出的是登录卡（不是那张「需要登录这个站点」的中间屏）
    render(<ModalHost />);
    expect(await screen.findByText('你还未登录')).toBeInTheDocument();
    expect(screen.queryByText('需要登录这个站点')).toBeNull();
    // clone 不自动重试：认证失败不该在用户不知情时再克隆一次
    expect(mock.count('clone_repo')).toBe(1);
  });

  /**
   * clone 的完整回程：登录 → 保存 → **直接开始克隆**（v1.2.x 改了这里）。
   *
   * 以前是「把地址送回克隆框，让用户再点一次开始克隆」。实际用下来那一跳是纯多余：
   * 用户在这一屏点的就是「登录并克隆」，再弹一次相同表单只会被当成没生效
   * （在 http 远端上更是表现为无限循环）。失败时照样弹错误框，仍然带着同一张回程票。
   */
  it('保存成功后直接开始克隆，不再回到克隆框', async () => {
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
    await userEvent.type(await screen.findByLabelText('用户名'), 'me');
    await userEvent.type(await screen.findByLabelText('密码'), 'ghp_token');

    // 文案说清点下去会发生什么：直接克隆
    await userEvent.click(screen.getByRole('button', { name: '登录并克隆' }));

    // 第一次失败 + 这一次自动重试 = 2
    await waitFor(() => {
      expect(mock.count('clone_repo')).toBe(2);
    });
    // 用的正是回程票上的地址与父目录
    expect(mock.lastArgs('clone_repo')).toMatchObject({
      url: 'https://github.com/a/hello.git',
      parentDir: 'D:/repo',
    });
    expect(mock.count('save_credential')).toBe(1);
    // 弹窗收干净了，没有把克隆框再弹一次
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
    // clone 不记 authRetry，也不会去重推别的仓库
    expect(mock.count('push')).toBe(0);
    expect(useAppStore.getState().authRetry).toBeNull();
  });

  /**
   * 自动克隆失败时必须把错误摆出来，并且**同一张回程票**留在弹窗上 ——
   * 否则第二次登录就变成「只保存、不克隆」，用户又被弹回原地。
   */
  it('自动克隆失败 → 弹错误框且带着 prefill，再登录仍会重试同一个克隆', async () => {
    mock = installMockGit({});
    mock.failTimes('clone_repo', 2, 'AUTH_REQUIRED', 'fatal: could not read Username');
    useAppStore.setState({
      overlay: {
        kind: 'error',
        error: new AppError('AUTH_REQUIRED', '需要登录这个站点'),
        path: 'D:/repo',
        remoteUrl: 'https://github.com/a/hello.git',
        prefill: { url: 'https://github.com/a/hello.git', dir: 'D:/repo' },
      },
    });

    render(<ModalHost />);
    await userEvent.type(await screen.findByLabelText('用户名'), 'me');
    await userEvent.type(await screen.findByLabelText('密码'), 'ghp_token');
    await userEvent.click(screen.getByRole('button', { name: '登录并克隆' }));

    await waitFor(() => {
      expect(mock.count('clone_repo')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toMatchObject({
        kind: 'error',
        prefill: { url: 'https://github.com/a/hello.git', dir: 'D:/repo' },
      });
    });
  });
});

/**
 * 主按钮文案要按来源说话（v1.2.5）。
 *
 * 这句话以前是屏幕上的一段提示语（「推送之前要先登录这个站点…」），随中间那层一起删了。
 * 「这次是克隆还是推送」这层信息没丢 —— 它挪到了按钮上，而按钮本来就是动词发生的地方。
 */
describe('AUTH_REQUIRED · 主按钮文案按来源说话', () => {
  it('克隆来源 → 「登录并克隆」', async () => {
    mock = installMockGit({});
    await openRepo();
    act(() => {
      useAppStore.setState({
        overlay: {
          kind: 'error',
          error: new AppError('AUTH_REQUIRED', '需要登录这个站点'),
          path: 'D:/repo',
          remoteUrl: 'https://github.com/a/hello.git',
          prefill: { url: 'https://github.com/a/hello.git', dir: 'D:/repo' },
        },
      });
    });

    render(<ModalHost />);
    expect(await screen.findByRole('button', { name: '登录并克隆' })).toBeInTheDocument();
  });

  it('推送来源 → 「保存并重试」', async () => {
    mock = installMockGit({});
    await openRepo();
    useAppStore.setState({ authRetry: { action: 'push', repo: 'D:/tmp/fake-repo' } });
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    expect(await screen.findByRole('button', { name: '保存并重试' })).toBeInTheDocument();
  });
});

/**
 * 「使用网页授权」（v1.2.x）。
 *
 * 真 OAuth 需要注册应用（GitHub 的 device flow 要 client_id、Gitee 的授权码流程要
 * client_secret）：开源客户端做不了。这里做的是**能立刻跑通的那半段**：
 * GitHub 走 Device Flow（不用手粘），Gitee 把人送到令牌页、回来时焦点已经落在密码框。
 *
 * 两条约束必须守住：
 * 1. 认不出的站点（自建 GitLab 等）不能给一个打开 404 的按钮；
 * 2. 本机存不住凭据时也不能送人去网页（拿回来没地方放）。
 */
describe('登录弹窗 · 使用网页授权', () => {
  beforeEach(() => {
    mock = installMockGit({});
    vi.mocked(openExternal).mockClear();
    vi.mocked(openExternal).mockResolvedValue(true);
  });

  /**
   * GitHub 走 **Device Flow**（v1.2.x）：不用创建令牌、不用复制粘贴。
   * 用户只需要在浏览器里输一次 8 位码、点一次 Authorize，令牌由后端轮询拿回来。
   */
  it('GitHub 远端 → Device Flow：打开授权页、显示 8 位码、轮询到令牌后存成凭据', async () => {
    // 先 pending 再 ok：验证「等待中不弹错」
    mock = installMockGit({ devicePolls: ['pending', 'ok'] });
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    // 默认假仓库的远端就是 github.com/example/fake-repo：按钮认得出站点，写的是 GitHub
    await userEvent.click(await screen.findByRole('button', { name: '使用 GitHub 登录' }));

    // 打开的是设备授权页，不是令牌创建页
    expect(openExternal).toHaveBeenCalledWith('https://github.com/login/device');
    const code = await screen.findByLabelText('授权码');
    expect((code as HTMLInputElement).value).toBe('WDJB-MJHT');
    // 8 位码要用户手输，所以顺手复制一份
    expect(screen.getByText(/等待你在网页上确认/)).toBeInTheDocument();

    await waitFor(() => {
      expect(mock.count('save_credential')).toBe(1);
    });
    expect(mock.lastArgs('save_credential')).toMatchObject({
      protocol: 'https',
      host: 'github.com',
      username: 'tt22yui',
      password: 'gho_test_token',
      // 令牌刚被 `/user` 验过：元数据要直接记成「已连接」，别再让用户点一次测试连接
      verified: true,
    });
  });

  /**
   * v1.2.x 实机反馈：点「使用网页授权」后画面**先跳到账号密码**再跳到授权码。
   *
   * 那一跳来自 `startDeviceAuth` 开头的 `openLogin()`。现在那 1 秒由「正在向 GitHub
   * 申请授权码…」顶着，账号密码等申请失败才出现 —— 这条锁两件事：申请期间的探测
   * 只有挂载那一次（不是表单展开带出来的第二次），且授权码面板现身时表单字段不在。
   */
  it('Device Flow 不再先闪一下账号密码表单', async () => {
    mock = installMockGit({ devicePolls: ['pending'] });
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    await userEvent.click(await screen.findByRole('button', { name: '使用 GitHub 登录' }));

    expect(await screen.findByLabelText('授权码')).toBeInTheDocument();
    // 探测只有挂载那一次；展开表单会再探一次，这里不该有第二次
    expect(mock.count('probe_credential_helper')).toBe(1);
    expect(screen.queryByLabelText('用户名')).toBeNull();
  });

  /**
   * 浏览器没打开成（capability 少了 `opener:allow-default-urls` 就是这个后果）：
   * 「浏览器已打开」不能继续挂着，必须把地址摆到屏幕上并给复制入口。
   */
  it('浏览器没能打开 → 说出实情并给出授权页地址', async () => {
    mock = installMockGit({ devicePolls: ['pending'] });
    vi.mocked(openExternal).mockResolvedValueOnce(false);
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    await userEvent.click(await screen.findByRole('button', { name: '使用 GitHub 登录' }));

    expect(await screen.findByText(/没能自动打开浏览器/)).toBeInTheDocument();
    expect(screen.getByText('https://github.com/login/device')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制链接' })).toBeInTheDocument();
    // 旧的假话不该同时出现
    expect(screen.queryByText(/浏览器已打开/)).toBeNull();
  });

  /** 过期 / 被拒不是死胡同：给一条「重新获取授权码」的路。 */
  it('授权码过期 → 显示原因并给「重新获取授权码」', async () => {
    mock = installMockGit({ devicePolls: ['expired'] });
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    await userEvent.click(await screen.findByRole('button', { name: '使用 GitHub 登录' }));

    expect(await screen.findByText('这个码过期了，重新获取一个')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新获取授权码' })).toBeInTheDocument();
  });

  /** 授权码面板的「返回」是退回账号密码，不是关弹窗（v1.2.5：已经没有错误屏可退了）。 */
  it('授权码面板「返回」→ 回到账号密码表单，弹窗不关', async () => {
    mock = installMockGit({ devicePolls: ['pending'] });
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    await userEvent.click(await screen.findByRole('button', { name: '使用 GitHub 登录' }));
    expect(await screen.findByLabelText('授权码')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '返回' }));

    expect(await screen.findByLabelText('密码')).toBeInTheDocument();
    expect(screen.queryByLabelText('授权码')).toBeNull();
    expect(useAppStore.getState().overlay).toMatchObject({ kind: 'error' });
  });

  /** Gitee 没有 device flow（换令牌要 client_secret）：仍然打开令牌页。 */
  it('Gitee 远端 → 打开私人令牌页，回来手填', async () => {
    mock = installMockGit({});
    await openRepo();
    act(() => {
      useAppStore.setState({
        overlay: {
          kind: 'error',
          error: new AppError('AUTH_REQUIRED', '需要登录这个站点'),
          path: '',
          remoteUrl: 'https://gitee.com/a/b.git',
        },
      });
    });

    render(<ModalHost />);
    await userEvent.click(await screen.findByRole('button', { name: '使用网页授权' }));

    expect(openExternal).toHaveBeenCalledWith('https://gitee.com/profile/personal_access_tokens');
    expect(await screen.findByLabelText('密码')).toBeInTheDocument();
    // 没有设备码面板
    expect(screen.queryByLabelText('授权码')).toBeNull();
  });

  /**
   * 手填那条路（Gitee / GitHub 授权失败退回令牌页）才有「切回来粘令牌」这一步：
   * 焦点自动落到密码框，省得用户自己找。
   */
  it('切回窗口 → 焦点自动落在密码框（用户手里正拿着刚复制的令牌）', async () => {
    await openRepo();
    act(() => {
      useAppStore.setState({
        overlay: {
          kind: 'error',
          error: new AppError('AUTH_REQUIRED', '需要登录这个站点'),
          path: '',
          remoteUrl: 'https://gitee.com/a/b.git',
        },
      });
    });

    render(<ModalHost />);
    await userEvent.click(await screen.findByRole('button', { name: '使用网页授权' }));
    const pwd = await screen.findByLabelText('密码');

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(document.activeElement).toBe(pwd);
  });

  /**
   * 自建站点（认不出）不再有「打开终端」这个兜底位了（v1.2.5）。
   *
   * 那是错误屏 footer 上的事：那颗「使用网页授权」认不出站点时，同一个位置得放一个
   * 真能用的动作。现在卡片上只有一个「或 GitHub」，认不出就整块不出现，用户手填
   * 账号密码（自建 GitLab / Gitea 上 GCM 认这个）。
   */
  it('自建站点（认不出）→ 没有网页授权那一块，只有账号密码', async () => {
    await openRepo();
    act(() => {
      useAppStore.setState({
        overlay: {
          kind: 'error',
          error: new AppError('AUTH_REQUIRED', '需要登录这个站点'),
          path: '',
          remoteUrl: 'http://192.168.8.160/group/repo.git',
        },
      });
    });

    render(<ModalHost />);

    expect(await screen.findByLabelText('密码')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '使用网页授权' })).toBeNull();
    expect(screen.queryByRole('button', { name: '使用 GitHub 登录' })).toBeNull();
  });

  it('本机存不住凭据（没有助手）→ 那种机器的「网页授权」也不该有', async () => {
    mock = installMockGit({ credentialProbe: { helper: '', hasHelper: false, hasGcm: false } });
    await openRepo();
    showError(new AppError('AUTH_REQUIRED', '需要登录这个站点'));

    render(<ModalHost />);
    // 探测完成后 noHelper 生效：网页授权那一块整体不出现
    await screen.findByText(/这台机器没有配置凭据助手/);
    expect(screen.queryByRole('button', { name: '使用 GitHub 登录' })).toBeNull();
    expect(screen.queryByRole('button', { name: '使用网页授权' })).toBeNull();
    expect(screen.getByRole('button', { name: '打开终端' })).toBeInTheDocument();
  });
});
