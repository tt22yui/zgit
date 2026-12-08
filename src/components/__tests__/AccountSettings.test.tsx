// @vitest-environment jsdom
/**
 * 设置 → 账号（v0.3.18 · 账号管理 V1）的组件契约。
 *
 * 只拦 `invoke`：组件走的是真实的 `ipc.*` → store / toast 链路。
 * 覆盖四条主链：署名草稿保存、添加凭据、测试连接、断开。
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
  useAppStore.setState({ repo: null, toasts: [] });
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
  it('添加凭据：站点 / 用户名 / 令牌交给 save_credential，列表随后出现', async () => {
    const user = userEvent.setup();
    render(<AccountSettings />);
    await screen.findByLabelText('姓名');

    await user.click(screen.getByRole('button', { name: '添加凭据' }));
    await user.type(screen.getByLabelText('站点'), 'github.com');
    await user.type(screen.getByLabelText('用户名'), 'me');
    await user.type(screen.getByLabelText('访问令牌'), 'ghp_test');
    await user.click(screen.getByRole('button', { name: '保存凭据' }));

    await waitFor(() => {
      expect(lastCall('save_credential')?.args).toEqual({
        repo: '',
        protocol: 'https',
        host: 'github.com',
        username: 'me',
        password: 'ghp_test',
        // 手填的令牌没人验过：不许冒充「已连接」，列表就该写「未验证」
        verified: false,
      });
    });
    expect(await screen.findByText('github.com')).toBeInTheDocument();
    expect(screen.getByText('未验证')).toBeInTheDocument();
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

  it('重新登录：表单预填该站点的 host / 用户名，令牌留空', async () => {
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
    expect((screen.getByLabelText('站点') as HTMLInputElement).value).toBe('github.com');
    expect((screen.getByLabelText('用户名') as HTMLInputElement).value).toBe('me');
    expect((screen.getByLabelText('访问令牌') as HTMLInputElement).value).toBe('');
  });

  it('没有凭据助手：显示警告，保存按钮不可用', async () => {
    h.hasHelper = false;
    render(<AccountSettings />);
    await screen.findByLabelText('姓名');

    expect(screen.getByText('这台机器没有配置凭据助手')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: '添加凭据' }));
    expect(screen.getByRole('button', { name: '保存凭据' })).toBeDisabled();
  });
});
