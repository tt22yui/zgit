/**
 * 账号管理 V1 的纯展示逻辑（v0.3.18）。
 *
 * 只测 `lib/account.ts`：站点 → 令牌创建页、状态文案 / 色调、头像首字母。
 * IPC 与命令行行为在 `AccountSettings.test.tsx` 与 Rust `credential::tests` 里。
 */
import { describe, expect, it } from 'vitest';

import {
  credentialStatusText,
  credentialStatusTone,
  hostInitial,
  tokenPageUrl,
} from './account';

describe('tokenPageUrl', () => {
  it('GitHub：带 repo + read:user 范围，描述写 ZGit', () => {
    expect(tokenPageUrl('github.com')).toBe(
      'https://github.com/settings/tokens/new?scopes=repo,read:user&description=ZGit',
    );
  });

  it('Gitee：个人访问令牌页', () => {
    expect(tokenPageUrl('gitee.com')).toBe('https://gitee.com/profile/personal_access_tokens');
  });

  it('GitLab / 极狐 / 自建域名：走 /-/profile/personal_access_tokens', () => {
    expect(tokenPageUrl('gitlab.com')).toBe('https://gitlab.com/-/profile/personal_access_tokens');
    expect(tokenPageUrl('jihulab.com')).toBe(
      'https://jihulab.com/-/profile/personal_access_tokens',
    );
    expect(tokenPageUrl('gitlab.corp.example.com')).toBe(
      'https://gitlab.corp.example.com/-/profile/personal_access_tokens',
    );
  });

  it('大小写与首尾空白不影响匹配', () => {
    expect(tokenPageUrl('  GitHub.com ')).toContain('github.com/settings/tokens');
  });

  it('未知站点返回 null（不猜路径）', () => {
    expect(tokenPageUrl('git.example.com')).toBeNull();
    expect(tokenPageUrl('')).toBeNull();
  });
});

describe('凭据状态文案与色调', () => {
  it('四态各有中文与色调', () => {
    expect(credentialStatusText('ok')).toBe('已连接');
    expect(credentialStatusText('expired')).toBe('已过期');
    expect(credentialStatusText('none')).toBe('未登录');
    expect(credentialStatusText('unknown')).toBe('未验证');

    expect(credentialStatusTone('ok')).toBe('ok');
    expect(credentialStatusTone('expired')).toBe('bad');
    expect(credentialStatusTone('none')).toBe('warn');
    expect(credentialStatusTone('unknown')).toBe('muted');
  });
});

describe('hostInitial', () => {
  it('取首字母大写；空串给问号', () => {
    expect(hostInitial('github.com')).toBe('G');
    expect(hostInitial('  gitee.com')).toBe('G');
    expect(hostInitial('')).toBe('?');
  });
});
