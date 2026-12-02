// @vitest-environment jsdom
/**
 * 启动顺序：`gitPath` 必须在 `probe_git` **之前**生效（v0.3.9，计划第 9 条 · QA 补）。
 *
 * ## 为什么单开一个文件只钉这一件事
 *
 * `SettingsModal.gitPath.test.tsx` 盖的是「设置里改了路径 → 立刻重探测」这条**运行中**的路径。
 * 首启是另一条链：`bootstrap()` 里 `gitPath` 的镜像（localStorage）要推给 Rust，
 * 而 Rust 的进程级全局路径决定了 `probe_git` 怎么 spawn —— **顺序反了不会报错**，
 * 现象只是「第一次启动仍显示未找到 Git，改完路径得重启才生效」。
 * 这种错每一条断言单独看都是绿的（各自都对，只是先后不对），所以必须按调用序钉住。
 *
 * 三条断言：
 * 1. 本地有值 → 推给后端的那次 `set_git_path` 落在 `probe_git` 之前；
 * 2. 只有后端有值 → 采用它（`prefs.gitPath` 跟着变），且**不**重复推后端；
 * 3. 两边都没有 → 一次 `set_git_path` 都不打（空串不是「恢复默认」操作，不该每次启动写一次盘）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { setGitPath } from './lib/ipc';
import { cloneDefaults, saveUiPrefs } from './lib/prefs';
import { installMockGit, type MockGit } from './test/gitMock';
import { useAppStore } from './store';

let mock: MockGit;

/** 冷启动状态：偏好由 localStorage 提供（`bootstrap` 第 1 步就是这么读的）。 */
function seedLocal(gitPath: string): void {
  localStorage.clear();
  const prefs = cloneDefaults();
  saveUiPrefs({ ...prefs, gitPath });
  useAppStore.setState({
    prefs: { ...prefs, gitPath },
    // 首启：没有标签、没有仓库
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    log: [],
    toasts: [],
  });
}

beforeEach(() => {
  seedLocal('');
});

describe('bootstrap · Git 可执行文件路径的生效顺序', () => {
  it('本地有值 → set_git_path 排在 probe_git 之前（首启就按用户指定的 exe 探测）', async () => {
    mock = installMockGit({});
    seedLocal('D:/Git/cmd/git.exe');

    await act(async () => {
      await useAppStore.getState().bootstrap();
    });

    const order = mock.calls.map((call) => call.cmd);
    const pushed = order.indexOf('set_git_path');
    const probed = order.indexOf('probe_git');
    expect(pushed).toBeGreaterThanOrEqual(0);
    expect(probed).toBeGreaterThanOrEqual(0);
    expect(pushed).toBeLessThan(probed);
    // 推上去的必须是用户填的那条路径（不是空串、也不是归一化到的别的值）
    expect(mock.lastArgs('set_git_path')).toMatchObject({ path: 'D:/Git/cmd/git.exe' });
  });

  it('只有后端有值 → 采纳后端那条，且不再推回去（避免每次启动都写盘）', async () => {
    mock = installMockGit({});
    // 后端 prefs.json 里已经有值（换机器 / 手工改过 data 目录）：先写进假后端
    await setGitPath('C:/Program Files/Git/cmd/git.exe');
    const before = mock.count('set_git_path');
    expect(before).toBe(1);

    await act(async () => {
      await useAppStore.getState().bootstrap();
    });

    expect(useAppStore.getState().prefs.gitPath).toBe('C:/Program Files/Git/cmd/git.exe');
    // 采纳不需要回写：后端本来就是权威
    expect(mock.count('set_git_path')).toBe(before);
  });

  it('两边都没有 → 一次 set_git_path 都不打', async () => {
    mock = installMockGit({});

    await act(async () => {
      await useAppStore.getState().bootstrap();
    });

    expect(mock.count('set_git_path')).toBe(0);
  });
});
