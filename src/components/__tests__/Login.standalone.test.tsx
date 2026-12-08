// @vitest-environment jsdom
/**
 * **独立登录**：账号弹窗的「添加凭据 / 重新登录」借用的那张登录卡（v1.3）。
 *
 * 背景：账号页原来有一段内联的「站点 / 用户名 / 访问令牌」表单，跟推送被拒时弹出的
 * 登录卡（`ErrorModal` 的 `loginOpen` 分支）功能重合 —— 探测凭据助手、GitHub Device
 * Flow 网页授权都只有卡上有。两份实现迟早对不上，所以内联表单整块删掉，两个入口
 * 都改成「打开同一张卡」：`Overlay{kind:'login'}` → `ErrorModal` 的 `standalone` 模式。
 *
 * 这个文件钉住**独立登录与错误路径的四处差别**，以及「一件事都不许顺手做」：
 * 1. 多一栏可编辑的「站点」（错误路径上主机名是从远端地址推导的、用户改不了）；
 * 2. 站点 / 用户名按调用方给的预填（「重新登录」带的就是当前行那两个值）；
 * 3. 主按钮写「保存凭据」—— 它只存，不会重试任何操作；
 * 4. 保存成功 / 取消都**回到账号弹窗**，不是关掉一切回主界面。
 *
 * 错误路径的行为（`login === undefined`）不在这里守 —— 那是
 * `ErrorModal.auth.test.tsx` 的 30 多条，一条都不该被这轮改动碰到。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { normalizeSiteHost } from '../modals/remoteUrl';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

/** 用例里用的假密码（只是个字符串，不指向任何真令牌）。 */
const FAKE_SECRET = 'secret-for-test';

let mock: MockGit;

/**
 * 把 store 洗回「刚启动」的样子。
 *
 * `repo: null` 是这套用例的前提：独立登录的主机名**只能**来自「站点」栏，
 * 没有远端地址可以兜底 —— 否则「站点留空」那条会拿到一个藏起来的主机名，
 * 校验看上去生效了，其实是远端地址在帮忙。
 */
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

beforeEach(() => {
  reset();
  mock = installMockGit({});
});

/** 打开登录卡（`host` 省略 = 「添加凭据」，让用户在卡上填站点）。 */
function showLogin(host?: string, username?: string): void {
  useAppStore.getState().setOverlay({ kind: 'login', host, username });
}

describe('normalizeSiteHost · 站点栏认三种写法', () => {
  /**
   * 裸主机是最常见的一种，而 `hostFromRemoteUrl` **只认完整地址**（它给裸主机
   * 返回空串）—— 不补一层归一就会变成「明明填了站点，卡片却说认不出主机名」。
   */
  it('裸主机 / 带协议 / 带端口 三种写法都能取出 host', () => {
    expect(normalizeSiteHost('github.com')).toBe('github.com');
    expect(normalizeSiteHost('GitHub.com')).toBe('github.com');
    expect(normalizeSiteHost('https://gitlab.com')).toBe('gitlab.com');
    expect(normalizeSiteHost('http://gitea.internal:8080/g/r.git')).toBe('gitea.internal:8080');
    // 前后空白（粘贴来的）不算输入
    expect(normalizeSiteHost('  github.com  ')).toBe('github.com');
    /*
     * scp 风格（从 `git remote -v` 里原样抄来的那种）：`hostFromRemoteUrl` 已经认得，
     * 这里验的是「先按原样交过去」这一层没把它挡掉。拼着写是为了别让扫描器把这行
     * 当成一条真的远端地址。
     */
    const scpStyle = 'git@github.com:a/b.git';
    expect(normalizeSiteHost(scpStyle)).toBe('github.com');
  });

  it('非默认端口留着、默认可省、空输入给空串', () => {
    expect(normalizeSiteHost('gitea.internal:8080')).toBe('gitea.internal:8080');
    expect(normalizeSiteHost('https://github.com:443/a/b')).toBe('github.com');
    expect(normalizeSiteHost('')).toBe('');
    expect(normalizeSiteHost('   ')).toBe('');
  });
});

describe('独立登录 · 登录卡本身', () => {
  it('overlay = login → 渲染登录卡，站点 / 用户名预填，主按钮是「保存凭据」', async () => {
    showLogin('github.com', 'octocat');
    render(<ModalHost />);

    // 同一张卡（`.modal-login`），不是另外造的一张
    await waitFor(() => {
      expect(document.querySelector('.modal-login')).not.toBeNull();
    });
    expect(document.querySelector('.modal-login [data-region="auth-login"]')).not.toBeNull();

    // 错误路径上没有的「站点」栏，这里必须有，且带上调用方给的值
    const site = (await screen.findByLabelText('站点')) as HTMLInputElement;
    expect(site.value).toBe('github.com');
    expect((screen.getByLabelText('用户名') as HTMLInputElement).value).toBe('octocat');
    expect(document.querySelector('input[type="password"]')).not.toBeNull();

    // 文案要说清点下去会怎样：只存，不重试任何操作
    expect(screen.getByRole('button', { name: '保存凭据' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存并重试' })).toBeNull();
    expect(screen.queryByRole('button', { name: '登录并克隆' })).toBeNull();
    // 标题是「登录站点」，不是错误路径的「你还未登录」（这里没有「被拒的操作」）
    expect(screen.getByText('登录站点')).toBeInTheDocument();
    expect(screen.queryByText('你还未登录')).toBeNull();
  });

  it('「添加凭据」（站点留空）→ 也能出现，站点框是空的、没有 GitHub 授权按钮', async () => {
    // `host` 省略 = 账号页的「添加凭据」：站点让用户自己填
    showLogin();
    render(<ModalHost />);

    const site = (await screen.findByLabelText('站点')) as HTMLInputElement;
    expect(site.value).toBe('');
    // 空 host 不认得任何站点：网页授权那块整体不出现（`webAuthPageUrl('')` 是 null）
    expect(screen.queryByRole('button', { name: '使用 GitHub 登录' })).toBeNull();
    expect(screen.queryByRole('button', { name: '使用网页授权' })).toBeNull();
  });
});

describe('独立登录 · 保存', () => {
  it('改站点为 gitlab.com 并填密码 → 按新站点 https 存凭据，然后回账号弹窗', async () => {
    showLogin('github.com', 'octocat');
    render(<ModalHost />);

    const site = (await screen.findByLabelText('站点')) as HTMLInputElement;
    await userEvent.clear(site);
    await userEvent.type(site, 'gitlab.com');
    await userEvent.type(screen.getByLabelText('密码'), FAKE_SECRET);
    await userEvent.click(screen.getByRole('button', { name: '保存凭据' }));

    await waitFor(() => {
      expect(mock.count('save_credential')).toBe(1);
    });
    // 存的是**改过之后**的站点，协议跟着站点走（裸主机默认 https）
    expect(mock.lastArgs('save_credential')).toMatchObject({
      protocol: 'https',
      host: 'gitlab.com',
      username: 'octocat',
      password: FAKE_SECRET,
    });

    // 收尾：回到账号弹窗 —— 不是关掉一切回主界面
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toEqual({ kind: 'account' });
    });
    // 也绝不「重试刚才失败的操作」：这条路根本没有失败的操作
    expect(mock.count('push')).toBe(0);
    expect(useAppStore.getState().authRetry).toBeNull();
  });

  it('站点留空 → 表单内报错，一条凭据都不存', async () => {
    showLogin();
    render(<ModalHost />);

    await userEvent.type(await screen.findByLabelText('用户名'), 'octocat');
    await userEvent.type(screen.getByLabelText('密码'), FAKE_SECRET);
    await userEvent.click(screen.getByRole('button', { name: '保存凭据' }));

    expect(await screen.findByText('请填写站点（例如 github.com）')).toBeInTheDocument();
    expect(mock.count('save_credential')).toBe(0);
    // 还停在卡上（用户改完能再试）
    expect(screen.getByRole('button', { name: '保存凭据' })).toBeInTheDocument();
    expect(useAppStore.getState().overlay).toMatchObject({ kind: 'login' });
  });

  it('保存失败 → 就地报错、不关卡、更不跳回账号页', async () => {
    showLogin('github.com', 'octocat');
    mock.failOnce('save_credential', 'GIT_FAILED', 'fatal: could not write credential');
    render(<ModalHost />);

    await userEvent.type(await screen.findByLabelText('密码'), FAKE_SECRET);
    await userEvent.click(screen.getByRole('button', { name: '保存凭据' }));

    expect(await screen.findByText('模拟失败')).toBeInTheDocument();
    expect(useAppStore.getState().overlay).toMatchObject({ kind: 'login' });
  });
});

describe('独立登录 · 取消', () => {
  it('点「取消」→ 回到账号弹窗（不是 null）', async () => {
    showLogin('github.com', 'octocat');
    render(<ModalHost />);

    await screen.findByLabelText('站点');
    await userEvent.click(screen.getByRole('button', { name: '取消' }));

    expect(useAppStore.getState().overlay).toEqual({ kind: 'account' });
    // 什么都别提早存了
    expect(mock.count('save_credential')).toBe(0);
  });

  /**
   * Esc 与「取消」是同一件事（见 `errorModal.tsx` 里那条捕获阶段的监听）。
   *
   * 错误路径上它关掉整个弹窗；独立登录时同样要回账号页 —— 两条出口对不上
   * 会让「Esc 比取消更彻底」，用户按一下就丢了刚打开的那一页。
   */
  it('按 Esc → 同样回账号弹窗', async () => {
    showLogin('github.com', 'octocat');
    render(<ModalHost />);

    await screen.findByLabelText('站点');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    await waitFor(() => {
      expect(useAppStore.getState().overlay).toEqual({ kind: 'account' });
    });
  });

  /**
   * 点蒙层是第三条「取消」的路（`ModalHost` 上那条 `onMouseDown`）。
   *
   * 三条出口对一个动作必须给同一个结果：卡里那颗「取消」回账号页、Esc 回账号页，
   * 蒙层却把一切关掉的话，用户只是点歪了一下就丢了刚打开的账号页。
   */
  it('点蒙层 → 也回账号弹窗', async () => {
    showLogin('github.com', 'octocat');
    render(<ModalHost />);

    await screen.findByLabelText('站点');
    const backdrop = document.querySelector('.modal-host');
    expect(backdrop).not.toBeNull();
    await userEvent.click(backdrop as HTMLElement);

    await waitFor(() => {
      expect(useAppStore.getState().overlay).toEqual({ kind: 'account' });
    });
  });
});
