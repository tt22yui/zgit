// @vitest-environment jsdom
/**
 * 克隆仓库弹窗（v0.3 T13 / M-02）。
 *
 * 覆盖：三条校验文案逐字 + 顺序、实时回显 `将克隆到 <父目录>/<仓库名>`、
 * 成功后关弹窗并把新仓库作为新标签激活、失败不留残标签。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { CloneModal, cloneTargetPath, parentDirOf, repoNameFromUrl } from '../CloneModal';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

function reset(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    overlay: { kind: 'clone' },
    busy: null,
    toasts: [],
    recentRepos: [],
  });
}

beforeEach(() => {
  reset();
});

describe('repoNameFromUrl', () => {
  it('去掉尾斜杠与 .git', () => {
    expect(repoNameFromUrl('https://github.com/a/hello-zgit.git')).toBe('hello-zgit');
    expect(repoNameFromUrl('https://github.com/a/hello-zgit/')).toBe('hello-zgit');
    expect(repoNameFromUrl('git@github.com:a/b.git')).toBe('b');
  });
});

describe('cloneTargetPath · 分隔符（Windows / macOS）', () => {
  it('反斜杠输入 → 反斜杠拼接，不出现混排', () => {
    expect(cloneTargetPath('D:\\repo\\my', 'demo', 'windows')).toBe('D:\\repo\\my\\demo');
  });

  it('斜杠输入保持斜杠（PRD M-02③ 的回显形态）', () => {
    expect(cloneTargetPath('D:/repo/clone', 'hello-zgit', 'windows')).toBe(
      'D:/repo/clone/hello-zgit',
    );
  });

  it('macOS 恒用 `/`，Windows 反斜杠路径在 mac 上也会被统一', () => {
    expect(cloneTargetPath('/Users/me/code', 'demo', 'mac')).toBe('/Users/me/code/demo');
    expect(cloneTargetPath('D:\\repo', 'demo', 'mac')).toBe('D:/repo/demo');
  });

  it('末尾分隔符不叠成两个', () => {
    expect(cloneTargetPath('D:\\repo\\my\\', 'demo', 'windows')).toBe('D:\\repo\\my\\demo');
    expect(cloneTargetPath('/Users/me/code/', 'demo', 'mac')).toBe('/Users/me/code/demo');
  });

  it('缺地址或仓库名时不回显', () => {
    expect(cloneTargetPath('', 'demo', 'mac')).toBe('');
    expect(cloneTargetPath('D:\\repo', '', 'windows')).toBe('');
  });
});

describe('parentDirOf · 默认「克隆到」', () => {
  it('取最近仓库的父目录，按平台转分隔符', () => {
    expect(parentDirOf('D:/repo/my/zgit', 'windows')).toBe('D:\\repo\\my');
    expect(parentDirOf('D:/repo/my/zgit', 'mac')).toBe('D:/repo/my');
    expect(parentDirOf('/Users/me/code/zgit', 'mac')).toBe('/Users/me/code');
  });

  it('盘符根 / 系统根不能退化成 `D:` 或空串', () => {
    expect(parentDirOf('D:/work', 'windows')).toBe('D:\\');
    expect(parentDirOf('/zgit', 'mac')).toBe('/');
  });

  it('没有可用的最近仓库时返回空串', () => {
    expect(parentDirOf('', 'windows')).toBe('');
    expect(parentDirOf('zgit', 'mac')).toBe('');
  });
});

describe('CloneModal · 三条校验文案（逐字）', () => {
  it('空地址 → 「请填写仓库地址」', async () => {
    render(<CloneModal />);
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));
    expect(screen.getByText('请填写仓库地址')).toBeInTheDocument();
  });

  it('前缀非法 → 报出四个合法前缀', async () => {
    render(<CloneModal />);
    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, 'ftp://x/y.git');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));
    // 前缀清单是契约；后面那句补充说明（不支持工作副本）可以再改
    const hint = screen.getByText((text) =>
      text.startsWith('地址要以 http:// 、https:// 、ssh:// 或 git@ 开头'),
    );
    expect(hint).toBeInTheDocument();
    // 尾部说明也要守住：删掉它用户就不知道 svn:// 为什么被拒
    expect(hint.textContent).toContain('不支持 SVN 工作副本');
  });

  it('http:// （明文）也算合法前缀：不再报前缀错误，而是继续检查目录', async () => {
    render(<CloneModal />);
    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, 'http://h/a/b.git');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));
    expect(screen.getByText('请填写克隆到的目录')).toBeInTheDocument();
  });

  it('目录为空 → 「请填写克隆到的目录」', async () => {
    render(<CloneModal />);
    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, 'https://h/a/b.git');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));
    expect(screen.getByText('请填写克隆到的目录')).toBeInTheDocument();
  });

  it('实时回显 `将克隆到 D:/repo/clone/hello-zgit`', async () => {
    render(<CloneModal />);
    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, 'https://h/a/hello-zgit.git');
    await userEvent.type(document.getElementById('cloneDir') as HTMLElement, 'D:/repo/clone');
    expect(screen.getByText('将克隆到 D:/repo/clone/hello-zgit')).toBeInTheDocument();
  });
});

describe('CloneModal · 键盘与默认目录', () => {
  it('Enter 直接提交（不用点按钮）', async () => {
    render(<CloneModal />);
    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, '{Enter}');
    expect(screen.getByText('请填写仓库地址')).toBeInTheDocument();
  });

  it('Esc 关闭弹窗', async () => {
    render(<CloneModal />);
    await userEvent.type(document.getElementById('cloneDir') as HTMLElement, '{Escape}');
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('「克隆到」默认取最近仓库的父目录（按平台显示分隔符）', () => {
    useAppStore.setState({
      recentRepos: [
        { path: 'D:/repo/my/zgit', name: 'zgit', exists: true, dirty: null, openedAt: '' },
      ],
    });
    render(<CloneModal />);
    expect((document.getElementById('cloneDir') as HTMLInputElement).value).toBe('D:\\repo\\my');
  });
});

describe('CloneModal · 成功 / 失败', () => {
  it('成功 → 关闭弹窗 + 新仓库成为激活标签', async () => {
    const mock = installMockGit({});
    render(<CloneModal />);
    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, 'https://h/a/hello-zgit.git');
    await userEvent.type(document.getElementById('cloneDir') as HTMLElement, 'D:/repo/clone');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    await waitFor(() => {
      expect(mock.count('clone_repo')).toBe(1);
    });
    expect(mock.lastArgs('clone_repo')).toEqual({
      url: 'https://h/a/hello-zgit.git',
      parentDir: 'D:/repo/clone',
      // v0.1.5：默认不允许落进非空目录（后端会先回 TARGET_NOT_EMPTY 让用户确认）
      mergeNonEmpty: false,
    });
    await waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe('D:/repo/clone/hello-zgit');
    });
    expect(useAppStore.getState().openTabs).toContain('D:/repo/clone/hello-zgit');
    expect(useAppStore.getState().overlay).toBeNull();
  });

  /**
   * 普通失败（不是认证问题）仍在克隆框里显示一行红字。
   *
   * v0.3.4 起 `AUTH_REQUIRED` 不走这里了（改走统一错误弹窗，见
   * `ErrorModal.auth.test.tsx` 的「clone 遇 AUTH_REQUIRED」）——
   * 所以这里换成一个纯网络错误来守「红字 + 不留残标签」这条原有行为。
   */
  it('失败 → 显示错误、不建标签', async () => {
    const mock = installMockGit({});
    mock.failOnce('clone_repo', 'GIT_FAILED', 'fatal: unable to access: Could not resolve host');
    render(<CloneModal />);
    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, 'https://h/a/hello-zgit.git');
    await userEvent.type(document.getElementById('cloneDir') as HTMLElement, 'D:/repo/clone');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    await waitFor(() => {
      expect(screen.getByText(/Could not resolve host/)).toBeInTheDocument();
    });
    expect(useAppStore.getState().openTabs).toHaveLength(0);
    expect(useAppStore.getState().activeTab).toBeNull();
  });

  /*
   * v1.2.x：网络层失败（`NETWORK`）说人话，不把 SSL 原文糊进红字。
   *
   * 用户报的场景：私有仓库克隆报 `OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0`，
   * 那一大段英文让他以为「我没登录」。这行必须明确「不是账号密码的问题」。
   */
  it('网络层失败 → 说人话（不是账号密码问题），不出现 SSL 原文', async () => {
    const mock = installMockGit({});
    mock.failOnce(
      'clone_repo',
      'NETWORK',
      "fatal: unable to access 'https://github.com/a/b.git/': OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0",
    );
    render(<CloneModal />);
    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, 'https://github.com/a/hello-zgit.git');
    await userEvent.type(document.getElementById('cloneDir') as HTMLElement, 'D:/repo/clone');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    await waitFor(() => {
      expect(screen.getByText(/不是账号密码的问题/)).toBeInTheDocument();
    });
    // 关键：不再把 stderr 原文拼进这行红字（mock 的 message 是「模拟失败」，
    // 真实后端 `NETWORK` 的 message 是空串，这里只守「detail 不再上屏」）
    expect(screen.queryByText(/SSL_ERROR_SYSCALL/)).toBeNull();
    // 失败仍不留残标签
    expect(useAppStore.getState().openTabs).toHaveLength(0);
  });

  /*
   * v0.1.5：目标目录非空**不是失败**。
   * `git clone` 自己会拒绝（destination path already exists...），但 ZGit 能做
   * 合并式克隆。所以后端先回 `TARGET_NOT_EMPTY` 当作一次问句，前端换成确认态；
   * 用户点「仍然克隆」才带 `mergeNonEmpty: true` 再来一次。
   */
  it('目标目录非空 → 停一次问用户，点「仍然克隆」才带 mergeNonEmpty 重来', async () => {
    const mock = installMockGit({});
    mock.failOnce('clone_repo', 'TARGET_NOT_EMPTY');
    render(<CloneModal />);
    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, 'https://h/a/hello-zgit.git');
    await userEvent.type(document.getElementById('cloneDir') as HTMLElement, 'D:/repo/clone');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    // 确认态：出现「仍然克隆」，且不把 TARGET_NOT_EMPTY 写进错误区
    const go = await screen.findByRole('button', { name: '仍然克隆' });
    expect(screen.getByText(/目标目录不是空的/)).toBeInTheDocument();
    expect(document.querySelector('.err')?.textContent).toBe('');
    expect(screen.queryByRole('button', { name: '开始克隆' })).toBeNull();

    await userEvent.click(go);

    await waitFor(() => {
      expect(mock.count('clone_repo')).toBe(2);
    });
    // 第二次必须显式授权合并，否则后端还会再拒一次
    expect(mock.lastArgs('clone_repo')).toMatchObject({
      url: 'https://h/a/hello-zgit.git',
      parentDir: 'D:/repo/clone',
      mergeNonEmpty: true,
    });
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('非空确认态点「换个位置」→ 回到可再次提交的初始态', async () => {
    const mock = installMockGit({});
    mock.failOnce('clone_repo', 'TARGET_NOT_EMPTY');
    render(<CloneModal />);
    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, 'https://h/a/hello-zgit.git');
    await userEvent.type(document.getElementById('cloneDir') as HTMLElement, 'D:/repo/clone');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    await userEvent.click(await screen.findByRole('button', { name: '换个位置' }));

    expect(screen.getByRole('button', { name: '开始克隆' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '仍然克隆' })).toBeNull();
    // 只是收起确认，不是关弹窗：用户还要在弹窗里改路径
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();
    expect(mock.count('clone_repo')).toBe(1);
  });
});
