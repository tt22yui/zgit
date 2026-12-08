// @vitest-environment jsdom
/**
 * 账号弹窗（账号设置从设置弹窗里剥离出来的独立弹窗）。
 *
 * 关心的只有**外壳**那几条契约 —— 署名 / 凭据 / 导入 / 测试连接的行为在
 * `AccountSettings.test.tsx` 里已经钉过了，这里重复一遍只会让两处断言互相漂移：
 *
 * 1. 标题是「账号」，正文直接就是 `<AccountSettings />`（署名区在）；
 * 2. 右上角 × 与底部「完成」是**同一个出口**（`setOverlay(null)`）；
 * 3. 复用没有把业务弄坏 —— 改完署名点「保存署名」，`write_git_identity` 真的发了；
 * 4. **经过 `ModalHost` 的那三条**（路由 + 与设置弹窗互斥 / `Esc` / 点蒙层）。
 *    这一组必须存在：前四条全是 `render(<AccountModal />)`，绕过宿主直接挂组件，
 *    路由分支写错（`kind === 'account'` 拼错、漏加 `else if`）一条都测不出来 ——
 *    而「点账号键 → 一片空白」正是这类错误唯一的症状。
 *
 * 假后端只实现账号页会打的那几条命令（`read_git_identity` / `list_credentials` /
 * `probe_credential_helper` / `write_git_identity`），其余一律抛错 ——
 * 这样「账号弹窗顺手多打了一条不该打的 IPC」会当场红，而不是被宽松的默认值盖住。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { invoke } from '@tauri-apps/api/core';

import { AccountModal } from '../AccountModal';
import { ModalHost } from '../Modal';
import { useShortcuts } from '../../hooks/useShortcuts';
import { useAppStore } from '../../store';

/** 一次 invoke 的记录（命令名 + 入参）。 */
interface Call {
  cmd: string;
  args: Record<string, unknown> | undefined;
}

/** 后端给的全局署名（初值；`localName` / `localEmail` 都是有值的反例，见下）。 */
const GLOBAL_IDENTITY = {
  name: '老张',
  email: 'lao.zhang@example.com',
  localName: null as string | null,
  localEmail: null as string | null,
};

const calls: Call[] = [];

/**
 * 装一个只有账号页会用的假后端。
 *
 * `write_git_identity` **有状态**：写进去的值会成为下一次 `read_git_identity` 的答案
 * （真实后端就是写 `git config --global`）。否则「保存成功后草稿回填」这条链
 * 在假后端里永远看不到变化，用例只能在「调了 IPC」这一层停住。
 */
function installAccountBackend(): void {
  let identity = { ...GLOBAL_IDENTITY };
  const invokeMock = vi.mocked(invoke);
  invokeMock.mockImplementation(async (cmd: string, args) => {
    const record =
      args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
    calls.push({ cmd, args: record });
    switch (cmd) {
      case 'read_git_identity':
        return { ...identity };
      case 'list_credentials':
        return [];
      case 'probe_credential_helper':
        return { helper: 'manager', hasHelper: true, hasGcm: true };
      case 'write_git_identity': {
        identity = {
          ...identity,
          name: String(record?.['name'] ?? ''),
          email: String(record?.['email'] ?? ''),
        };
        return { ...identity };
      }
      default:
        // 未 mock 的命令直接炸：账号弹窗不该顺手打别的 IPC
        throw { code: 'GIT_FAILED', message: `未 mock 的命令：${cmd}`, detail: null };
    }
  });
}

/** 某条命令被调用的次数。 */
function count(cmd: string): number {
  return calls.filter((call) => call.cmd === cmd).length;
}

/** 某条命令最后一次的入参。 */
function lastArgs(cmd: string): Record<string, unknown> | undefined {
  return [...calls].reverse().find((call) => call.cmd === cmd)?.args;
}

beforeEach(() => {
  calls.length = 0;
  installAccountBackend();
  useAppStore.setState({
    overlay: { kind: 'account' },
    repo: null,
    toasts: [],
  });
});

describe('AccountModal · 外壳', () => {
  it('标题是「账号」，正文直接是账号设置（署名区已就位）', async () => {
    const { container } = render(<AccountModal />);
    const head = container.querySelector('.modal-h');
    expect(head?.textContent).toContain('账号');
    // 副标题说明里面管什么（只有「账号」两个字看不出是署名 + 凭据）
    expect(head?.querySelector('.sub')?.textContent).toContain('凭据');

    // 首次进入是先转圈再渲染，等「署名」那一段出现
    await waitFor(() => {
      expect(screen.getByText('署名')).toBeInTheDocument();
    });
    expect(screen.getByText('凭据')).toBeInTheDocument();
    // 三块骨架一个都不能少（少一层 = 外壳写坏了）
    expect(container.querySelector('.modal-b')).not.toBeNull();
    expect(container.querySelector('.modal-f')).not.toBeNull();
    // 设置弹窗那套左列导航不该跟过来
    expect(container.querySelector('.set-nav')).toBeNull();
    // 账号页会打的三条都发了（且只发这三条）
    expect(count('read_git_identity')).toBe(1);
    expect(count('list_credentials')).toBe(1);
    expect(count('probe_credential_helper')).toBe(1);
  });

  it('右上角关闭键 → 关掉弹窗（与「完成」同一出口）', async () => {
    const { container } = render(<AccountModal />);
    const close = container.querySelector('.modal-x');
    expect(close).not.toBeNull();
    expect(close).toHaveAttribute('aria-label', '关闭');

    await userEvent.click(close as HTMLElement);

    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('底部「完成」→ 同样关掉弹窗', async () => {
    render(<AccountModal />);
    await userEvent.click(screen.getByRole('button', { name: '完成' }));

    expect(useAppStore.getState().overlay).toBeNull();
  });
});

describe('AccountModal · 复用的业务没被外壳弄坏', () => {
  it('改完署名点「保存署名」→ 真的写 write_git_identity 并回填', async () => {
    render(<AccountModal />);
    const nameInput = await screen.findByLabelText('姓名');
    await waitFor(() => {
      expect((nameInput as HTMLInputElement).value).toBe(GLOBAL_IDENTITY.name);
    });

    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, '老李');
    expect(count('write_git_identity')).toBe(0);

    await userEvent.click(screen.getByRole('button', { name: '保存署名' }));

    await waitFor(() => {
      expect(count('write_git_identity')).toBe(1);
    });
    expect(lastArgs('write_git_identity')).toEqual({
      name: '老李',
      email: GLOBAL_IDENTITY.email,
    });
    // 成功后 toast + 草稿回填成「刚写进去的值」
    await waitFor(() => {
      expect(useAppStore.getState().toasts.at(-1)?.title).toBe('署名已保存');
    });
    expect((screen.getByLabelText('姓名') as HTMLInputElement).value).toBe('老李');
  });
});

/**
 * 经过 `ModalHost` 的三条（路由 / `Esc` / 蒙层）。
 *
 * 宿主走 `usePresence`：`overlay` 变化后要等一个 effect 才落到 DOM 上，
 * 所以断言全部用 `waitFor` / `findBy*`，不要写成同步的 `expect(document...)`。
 */
describe('AccountModal · 经 ModalHost 的入口', () => {
  /** 挂 `useShortcuts` 的极小宿主（它把监听器挂在 `window` 上，必须真挂一次）。 */
  function ShortcutHost(): null {
    useShortcuts();
    return null;
  }

  it('overlay = account → 渲染账号弹窗；切成 settings → 只剩设置弹窗（单槽互斥）', async () => {
    useAppStore.setState({ overlay: { kind: 'account' } });
    render(<ModalHost />);

    await waitFor(() => {
      expect(document.querySelector('.modal-acct')).not.toBeNull();
    });
    // 账号的标题就在壳里（不是「一片空白」）
    expect(document.querySelector('.modal-acct .modal-h')?.textContent).toContain('账号');
    expect(document.querySelector('.modal-set')).toBeNull();

    // 换个 overlay 值：单槽语义 —— 打开设置就要把账号那个替换掉，不会两张叠着
    useAppStore.setState({ overlay: { kind: 'settings' } });
    await waitFor(() => {
      expect(document.querySelector('.modal-set')).not.toBeNull();
    });
    expect(document.querySelector('.modal-acct')).toBeNull();
  });

  it('Esc 关掉账号弹窗（快捷键走的是 overlay 那一档，与设置弹窗同一条路）', async () => {
    useAppStore.setState({ overlay: { kind: 'account' } });
    render(
      <>
        <ModalHost />
        <ShortcutHost />
      </>,
    );
    await waitFor(() => {
      expect(document.querySelector('.modal-acct')).not.toBeNull();
    });

    await userEvent.keyboard('{Escape}');

    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('点蒙层 → 关掉账号弹窗（点的是 `.modal-host` 本身，不是内容区）', async () => {
    useAppStore.setState({ overlay: { kind: 'account' } });
    render(<ModalHost />);

    const host = document.querySelector('.modal-host');
    expect(host).not.toBeNull();
    await userEvent.click(host as HTMLElement);

    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });
});
