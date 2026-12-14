/**
 * 更新链路（`check_update` / `install_update`）的错误文案契约（2026-12-14）。
 *
 * 起因是一张截图：设置 → 关于里点「检查更新」，失败后的 toast 写着
 * 「检查更新失败 / git 命令执行失败」。
 *
 * 实际链路：这两个 Rust 命令返回 `Result<_, String>`，reject 出来的字符串本身
 * 已经是给用户看的中文（「更新服务器响应超时，稍后再试」「连不上更新通道…」）；
 * `normalizeError` 把纯字符串归一成 `AppError('GIT_FAILED', '操作失败', 原文)`，
 * 原文落进 `detail`，而 `errorText` 只读 `message` → 回退成 GIT_FAILED 的兜底标题
 * 「git 命令执行失败」。这里钉住「原文必须被提回 message」，避免再落回 git 的兜底。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
  listen: vi.fn(),
}));

import { AppError, errorText } from './err';
import { checkUpdate, installUpdate } from './ipc';

beforeEach(() => {
  invokeMock.mockReset();
});

describe('更新命令 · 错误文案不再落回「git 命令执行失败」', () => {
  it('checkUpdate：纯字符串 reject 的原文成为 toast 主文案', async () => {
    invokeMock.mockRejectedValue('更新服务器响应超时，稍后再试');

    const err = await checkUpdate().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AppError);
    expect(errorText(err as AppError)).toBe('更新服务器响应超时，稍后再试');
    expect(errorText(err as AppError)).not.toContain('git 命令');
  });

  it('installUpdate：同样的纯字符串 reject 也提回主文案', async () => {
    invokeMock.mockRejectedValue('更新包校验失败（sha256 不符），已丢弃');

    const err = await installUpdate().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AppError);
    expect(errorText(err as AppError)).toBe('更新包校验失败（sha256 不符），已丢弃');
  });

  it('结构化后端错误原样保留（有真实 message 时不改写）', async () => {
    invokeMock.mockRejectedValue({
      code: 'NETWORK',
      message: '连不上远端',
      detail: null,
    });

    const err = await installUpdate().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('NETWORK');
    expect(errorText(err as AppError)).toBe('连不上远端');
  });
});
