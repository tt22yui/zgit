/**
 * 克隆地址 → 版本库类型（v0.4.13）。
 *
 * 判据只有一条：**`http(s)` 不能靠地址猜**，其余全靠 scheme。
 * 这张表同时被弹窗（校验文案）与 store（派发哪条 IPC）使用，任何一侧改口径都在这里变红。
 */
import { describe, expect, it } from 'vitest';

import {
  isSvnScheme,
  remoteAllowed,
  remoteHint,
  resolveCloneVcs,
  vcsLabel,
} from './cloneUrl';

describe('isSvnScheme', () => {
  it('只认 svn:// 与 svn+ssh://（大小写不敏感）', () => {
    expect(isSvnScheme('svn://host/repo')).toBe(true);
    expect(isSvnScheme('SVN+SSH://user@host/repo')).toBe(true);
    expect(isSvnScheme('https://host/repo')).toBe(false);
    expect(isSvnScheme('git@host:repo.git')).toBe(false);
  });
});

describe('resolveCloneVcs', () => {
  it('auto：svn scheme → svn，其余（含 http/https）→ git', () => {
    expect(resolveCloneVcs('svn://host/repo')).toBe('svn');
    expect(resolveCloneVcs('https://host/repo/trunk')).toBe('git');
    expect(resolveCloneVcs('http://host/repo.git')).toBe('git');
  });

  it('显式选择优先于 scheme（https 的 SVN 只能这样走对）', () => {
    expect(resolveCloneVcs('https://host/repo/trunk', 'svn')).toBe('svn');
    expect(resolveCloneVcs('svn://host/repo', 'git')).toBe('git');
  });
});

describe('remoteAllowed', () => {
  it('svn：收 http/https/svn/svn+ssh/file', () => {
    for (const url of [
      'http://h/svn/repo',
      'https://h/svn/repo',
      'svn://h/repo',
      'svn+ssh://u@h/repo',
      'file:///D:/repo',
    ]) {
      expect(remoteAllowed(url, 'svn')).toBe(true);
    }
    expect(remoteAllowed('git@h:repo.git', 'svn')).toBe(false);
  });

  it('git：收 http/https（明文 HTTP 也合法），不收 svn scheme', () => {
    expect(remoteAllowed('http://h/a.git', 'git')).toBe(true);
    expect(remoteAllowed('https://h/a.git', 'git')).toBe(true);
    expect(remoteAllowed('ssh://h/a.git', 'git')).toBe(true);
    expect(remoteAllowed('git@h:a.git', 'git')).toBe(true);
    expect(remoteAllowed('svn://h/repo', 'git')).toBe(false);
  });
});

describe('文案', () => {
  it('提示行与类型名成对出现', () => {
    expect(remoteHint('git')).toContain('http://');
    expect(remoteHint('svn')).toContain('svn+ssh://');
    expect(vcsLabel('git')).toBe('Git');
    expect(vcsLabel('svn')).toBe('SVN');
  });
});
