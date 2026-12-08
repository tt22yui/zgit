/**
 * `openExternal` 的协议白名单（安全收窄：opener 只放行 http / https）。
 *
 * 覆盖：
 * - `https:` / `http:` 照旧交给 `plugin-opener`，且 URL **原样**传递（不改写、不编码）；
 * - 放行时返回 `true`，被拦 / 调用失败时返回 `false`（v1.2.x：调用方要据此换文案 ——
 *   「浏览器已打开」不能是假话，见 `errorModal` 的授权码面板）；
 * - `file:` / `javascript:` / `data:` 与解析失败的随手字符串一律**不调用** `openUrl`，
 *   并且**不抛异常**；
 * - `openUrl` 自己 reject 时也不往上抛（保持改造前的行为，不给界面加错误路径）。
 *
 * 纯逻辑测试，不需要 DOM（`vite.config.ts` 的 `test.environment` 默认 `node`）：
 * 这条路只做字符串判定 + 一次裸调用，没有依赖 webview 的 API。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }));

import { openUrl } from '@tauri-apps/plugin-opener';

import { openExternal } from './external';

const mockedOpenUrl = vi.mocked(openUrl);

beforeEach(() => {
  mockedOpenUrl.mockClear();
});

describe('openExternal · 放行 http / https', () => {
  it('交给 opener 成功时返回 true（调用方据此说「浏览器已打开」）', async () => {
    await expect(openExternal('https://github.com/login/device')).resolves.toBe(true);

    expect(mockedOpenUrl).toHaveBeenCalledTimes(1);
  });

  it('https 地址交给 opener，参数原样（不增删不编码）', async () => {
    const url = 'https://github.com/tt22yui/zgit/releases/latest';

    await openExternal(url);

    expect(mockedOpenUrl).toHaveBeenCalledTimes(1);
    expect(mockedOpenUrl).toHaveBeenCalledWith(url);
  });

  it('http 地址同样放行（本地/内网文档站是真实用法）', async () => {
    const url = 'http://127.0.0.1:8080/docs/index.html?a=1&b=2#top';

    await openExternal(url);

    expect(mockedOpenUrl).toHaveBeenCalledTimes(1);
    expect(mockedOpenUrl).toHaveBeenCalledWith(url);
  });

  it('协议大小写不影响判定（HTTPS:// 仍放行，且原文传递）', async () => {
    const url = 'HTTPS://Example.com/path';

    await openExternal(url);

    expect(mockedOpenUrl).toHaveBeenCalledTimes(1);
    expect(mockedOpenUrl).toHaveBeenCalledWith(url);
  });

  it('带中文与空格的搜索结果式 URL 仍按原文传递', async () => {
    const url = 'https://example.com/s?q=%E6%B3%BD%E5%90%89%20zgit';

    await openExternal(url);

    expect(mockedOpenUrl).toHaveBeenCalledWith(url);
  });
});

describe('openExternal · 拦截非 http(s) 与无效 URL', () => {
  it('file: 不交给系统（否则能拉起本机程序 / 目录）', async () => {
    await expect(openExternal('file:///C:/x')).resolves.toBe(false);

    expect(mockedOpenUrl).not.toHaveBeenCalled();
  });

  it('javascript: 不交给系统', async () => {
    await expect(openExternal('javascript:alert(1)')).resolves.toBe(false);

    expect(mockedOpenUrl).not.toHaveBeenCalled();
  });

  it('data: 不交给系统', async () => {
    await expect(openExternal('data:text/html,x')).resolves.toBe(false);

    expect(mockedOpenUrl).not.toHaveBeenCalled();
  });

  it('自定义 scheme（如 ms-settings:）不交给系统', async () => {
    await expect(openExternal('ms-settings:windowsupdate')).resolves.toBe(false);

    expect(mockedOpenUrl).not.toHaveBeenCalled();
  });

  it('解析失败的字符串不抛异常，也不调用 opener', async () => {
    await expect(openExternal('not a url')).resolves.toBe(false);

    expect(mockedOpenUrl).not.toHaveBeenCalled();
  });

  it('空串不抛异常，也不调用 opener', async () => {
    await expect(openExternal('')).resolves.toBe(false);

    expect(mockedOpenUrl).not.toHaveBeenCalled();
  });

  it('一批非 http(s) 输入连续调用后，opener 一次都没被调用', async () => {
    const rejected = [
      'file:///C:/Windows/System32/cmd.exe',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'not a url',
      '//example.com/no-scheme',
      '/relative/path',
    ];

    for (const url of rejected) {
      await openExternal(url);
    }

    expect(mockedOpenUrl).not.toHaveBeenCalled();
  });
});

describe('openExternal · 失败静默', () => {
  it('openUrl reject 时不往上抛，但回报 false（调用方要能看出「没开成」）', async () => {
    mockedOpenUrl.mockRejectedValueOnce(new Error('no handler'));

    await expect(openExternal('https://github.com/tt22yui/zgit')).resolves.toBe(false);

    expect(mockedOpenUrl).toHaveBeenCalledTimes(1);
  });
});
