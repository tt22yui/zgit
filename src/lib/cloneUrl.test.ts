/**
 * 克隆地址校验。
 *
 * 判据只有一条：**前缀在 git 的白名单里**。这张表同时被弹窗（校验文案）使用，
 * 任何一侧改口径都在这里变红。
 */
import { describe, expect, it } from 'vitest';

import { remoteAllowed, remoteHint } from './cloneUrl';

describe('remoteAllowed', () => {
  it('收 http/https（明文 HTTP 也合法）、ssh:// 与 git@', () => {
    expect(remoteAllowed('http://h/a.git')).toBe(true);
    expect(remoteAllowed('https://h/a.git')).toBe(true);
    expect(remoteAllowed('ssh://h/a.git')).toBe(true);
    expect(remoteAllowed('git@h:a.git')).toBe(true);
  });

  it('不收 svn scheme / file:// / 裸主机名', () => {
    expect(remoteAllowed('svn://h/repo')).toBe(false);
    expect(remoteAllowed('svn+ssh://u@h/repo')).toBe(false);
    expect(remoteAllowed('file:///D:/repo')).toBe(false);
    expect(remoteAllowed('h/a.git')).toBe(false);
  });

  it('前后空白不影响判定', () => {
    expect(remoteAllowed('  https://h/a.git  ')).toBe(true);
  });
});

describe('remoteHint', () => {
  it('列出四个合法前缀', () => {
    expect(remoteHint()).toContain('http://');
    expect(remoteHint()).toContain('https://');
    expect(remoteHint()).toContain('ssh://');
    expect(remoteHint()).toContain('git@');
  });
});
