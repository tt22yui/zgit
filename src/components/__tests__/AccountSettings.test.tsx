// @vitest-environment jsdom
/**
 * 账号设置（v0.3.18 · 账号管理 V1）的组件契约。
 *
 * 只拦 `invoke`：组件走的是真实的 `ipc.*` → store / toast 链路。
 * 覆盖：署名草稿保存、凭据列表（测试连接 / 断开）、以及两个「把录入交给登录卡」的入口。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const h = vi.hoisted(() => ({
  calls: [] as { cmd: string; args?: Record<string, unknown> }[],
  creds: [] as Record<string, unknown>[],
  hasHelper: true,
  localName: null as string | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    h.calls.push({ cmd, args });
    switch (cmd) {
      case 'read_git_identity':
        return { name: '张三', email: 'zhang@example.com', localName: h.localName, localEmail: null };
      case 'list_credentials':
        return h.creds;
      case 'probe_credential_helper':
        return { helper: 'manager', hasHelper: h.hasHelper, hasGcm: h.hasHelper };
      case 'write_git_identity':
        return {
          name: args?.['name'],
          email: args?.['email'],
          localName: null,
          localEmail: null,
        };
      case 'save_credential':
        h.creds = [
          {
            protocol: 'https',
            host: 'github.com',
            username: 'me',
            addedAt: '2026-11-28T02:00:00Z',
            checkedAt: null,
            status: 'unknown',
          },
        ];
        return undefined;
      case 'check_credential':
        h.creds = h.creds.map((cred) => ({
          ...cred,
          status: 'ok',
          checkedAt: '2026-11-28T02:01:00Z',
        }));
        return { found: true, status: 'ok', detail: '已连接 github.com' };
      case 'forget_credential':
        h.creds = [];
        return h.creds;
      default:
        return undefined;
    }
  }),
}));

import { AccountSettings } from '../AccountSettings';
import { useAppStore } from '../../store';

function lastCall(cmd: string): { cmd: string; args?: Record<string, unknown> } | undefined {
  return [...h.calls].reverse().find((call) => call.cmd === cmd);
}

beforeEach(() => {
  h.calls.length = 0;
  h.creds = [];
  h.hasHelper = true;
  h.localName = null;
  useAppStore.setState({ repo: null, toasts: [], overlay: null });
});

describe('账号 · 署名', () => {
  it('加载全局署名；改名后保存写全局并刷新输入框', async () => {
    const user = userEvent.setup();
    render(<AccountSettings />);

    const name = await screen.findByLabelText('姓名');
    expect((name as HTMLInputElement).value).toBe('张三');
    expect((screen.getByLabelText('邮箱') as HTMLInputElement).value).toBe(
      'zhang@example.com',
    );

    await user.clear(name);
    await user.type(name, '李四');
    await user.click(screen.getByRole('button', { name: '保存署名' }));

    await waitFor(() => {
      expect(lastCall('write_git_identity')?.args).toEqual({
        name: '李四',
        email: 'zhang@example.com',
      });
    });
    expect((name as HTMLInputElement).value).toBe('李四');
    expect(useAppStore.getState().toasts.at(-1)?.title).toBe('署名已保存');
  });

  it('仓库有局部覆盖时给出提示（只提示，不改变写入作用域）', async () => {
    const user = userEvent.setup();
    h.localName = '王五';
    render(<AccountSettings />);
    await screen.findByLabelText('姓名');
    expect(screen.getByText(/当前仓库单独设置了 user\.name/)).toBeInTheDocument();
    // 写入仍然是全局：点保存会调 write_git_identity，而不是写仓库配置
    await user.clear(screen.getByLabelText('姓名'));
    await user.type(screen.getByLabelText('姓名'), '李四');
    await user.click(screen.getByRole('button', { name: '保存署名' }));
    await waitFor(() => expect(lastCall('write_git_identity')).toBeDefined());
  });
});

describe('账号 · 凭据', () => {
  it('添加凭据：改为打开登录卡，本站不再展开任何表单', async () => {
    const user = userEvent.setup();
    render(<AccountSettings />);
    await screen.findByLabelText('姓名');

    await user.click(screen.getByRole('button', { name: '添加凭据' }));
    // 录入整块搬去了登录卡（站点 / 用户名 / 密码 / 网页授权 / 助手探测都在那张卡上）：
    // 这里只负责把 overlay 切过去，站点留空由卡片自己填
    expect(useAppStore.getState().overlay).toEqual({ kind: 'login', host: undefined });
    // 内联表单已经删掉：站点 / 访问令牌这些输入框在本页一个都不该再有
    expect(screen.queryByLabelText('站点')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('访问令牌')).not.toBeInTheDocument();
  });

  it('添加凭据：仓库有远端时把该站点预填进登录卡', async () => {
    useAppStore.setState({
      repo: {
        path: 'D:/repo',
        name: 'repo',
        gitVersion: '2.45.0',
        currentBranch: 'main',
        detached: false,
        headHash: 'abc1234',
        ahead: 0,
        behind: 0,
        hasRemote: true,
        remotes: ['origin'],
        remoteUrls: { origin: 'https://github.com/a/b.git' },
        lastFetchAt: null,
        userConfigured: true,
        worktreeClean: true,
        changeCount: 0,
      },
    });
    const user = userEvent.setup();
    render(<AccountSettings />);
    await screen.findByLabelText('姓名');

    await user.click(screen.getByRole('button', { name: '添加凭据' }));
    // 用户多半就是推送被拒之后来补凭据，那么首个远端就是要登录的站点；站点栏仍可改
    expect(useAppStore.getState().overlay).toEqual({ kind: 'login', host: 'github.com' });
  });

  it('测试连接：状态从未验证变成已连接', async () => {
    h.creds = [
      {
        protocol: 'https',
        host: 'github.com',
        username: 'me',
        addedAt: '2026-11-28T02:00:00Z',
        checkedAt: null,
        status: 'unknown',
      },
    ];
    const user = userEvent.setup();
    render(<AccountSettings />);
    await screen.findByText('github.com');

    await user.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => {
      expect(screen.getByText('已连接')).toBeInTheDocument();
    });
    expect(lastCall('check_credential')?.args).toEqual({
      repo: null,
      protocol: 'https',
      host: 'github.com',
      username: 'me',
    });
  });

  it('断开要二次确认，确认后删元数据并回到空态', async () => {
    h.creds = [
      {
        protocol: 'https',
        host: 'github.com',
        username: 'me',
        addedAt: '2026-11-28T02:00:00Z',
        checkedAt: '2026-11-28T02:01:00Z',
        status: 'ok',
      },
    ];
    const user = userEvent.setup();
    render(<AccountSettings />);
    await screen.findByText('github.com');

    await user.click(screen.getByRole('button', { name: '断开' }));
    // 第一下只是展开确认，不发 IPC
    expect(lastCall('forget_credential')).toBeUndefined();
    await user.click(screen.getByRole('button', { name: '确认断开' }));

    await waitFor(() => {
      expect(lastCall('forget_credential')?.args).toEqual({
        repo: null,
        protocol: 'https',
        host: 'github.com',
        username: 'me',
      });
    });
    expect(screen.getByText(/还没有保存任何凭据/)).toBeInTheDocument();
  });

  it('重新登录：打开登录卡并带上该行的站点 / 用户名', async () => {
    h.creds = [
      {
        protocol: 'https',
        host: 'github.com',
        username: 'me',
        addedAt: '2026-11-28T02:00:00Z',
        checkedAt: '2026-11-28T02:01:00Z',
        status: 'expired',
      },
    ];
    const user = userEvent.setup();
    render(<AccountSettings />);
    await screen.findByText('github.com');

    await user.click(screen.getByRole('button', { name: '重新登录' }));
    expect(useAppStore.getState().overlay).toEqual({
      kind: 'login',
      host: 'github.com',
      username: 'me',
    });
  });

  it('没有凭据助手：显示警告，入口照旧可达（假成功由登录卡拦住）', async () => {
    h.hasHelper = false;
    render(<AccountSettings />);
    await screen.findByLabelText('姓名');

    expect(screen.getByText('这台机器没有配置凭据助手')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: '添加凭据' }));
    // 「没有助手就不给表单、不制造一次假成功」这条判据在登录卡里（probe.hasHelper），
    // 本页只保证入口不因为缺助手而变成死按钮
    expect(useAppStore.getState().overlay).toEqual({ kind: 'login', host: undefined });
  });
});
