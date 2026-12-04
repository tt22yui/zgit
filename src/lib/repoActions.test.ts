// @vitest-environment jsdom
/**
 * `lib/repoActions` 的**入口守卫**（T-04 / F-6）。
 *
 * 这一组钉的是「操作前就拦」：满员时连目录选择器都不弹、克隆框都不开。
 * 之前的判据只在 `addTab`（链路末端），用户选完目录 / 填完克隆配置才被告知开不了。
 *
 * 注意这里只测「拦不拦、弹不弹框」，真正的 IPC 侧效应在 `store.tabs.test.ts` 里钉
 * （满员时 `open_repo` / `init_repo` 一次都不发）。
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./folder', () => ({ pickFolder: vi.fn(async () => null) }));

import { useAppStore } from '../store';
import { pickFolder } from './folder';
import { MAX_SESSION_TABS } from './session';
import { openCloneDialog, pickAndInitRepo, pickAndOpenRepo } from './repoActions';

const pickFolderMock = pickFolder as unknown as Mock;

const FULL = Array.from({ length: MAX_SESSION_TABS }, (_, index) => `D:/tmp/repo-${index}`);
const FULL_TITLE = `最多同时打开 ${MAX_SESSION_TABS} 个仓库`;

/** 摆一个「标签已满、菜单开着」的界面状态。 */
function fullWithMenu(): void {
  useAppStore.setState({
    openTabs: FULL.slice(),
    tabMeta: {},
    activeTab: FULL[0] ?? null,
    overlay: 'repoMenu',
    toasts: [],
  });
}

beforeEach(() => {
  pickFolderMock.mockClear();
  useAppStore.setState({
    openTabs: [],
    tabMeta: {},
    activeTab: null,
    overlay: null,
    toasts: [],
  });
});

describe('repoActions · 满员时在操作前就拦', () => {
  it('打开仓库：不弹目录选择器，直接 toast 原因', async () => {
    fullWithMenu();

    await pickAndOpenRepo();

    expect(pickFolderMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().toasts.some((toast) => toast.title === FULL_TITLE)).toBe(true);
  });

  it('新建仓库：同样不弹选择器（否则 git init 跑完、目录却进不了标签）', async () => {
    fullWithMenu();

    await pickAndInitRepo();

    expect(pickFolderMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().toasts.some((toast) => toast.title === FULL_TITLE)).toBe(true);
  });

  it('克隆：不开克隆框（几十秒的网络写操作不该白跑）', () => {
    fullWithMenu();

    openCloneDialog();

    // 守卫顺手关掉 + 菜单，但绝不能变成 `{ kind: 'clone' }`
    expect(useAppStore.getState().overlay).toBeNull();
    expect(useAppStore.getState().toasts.some((toast) => toast.title === FULL_TITLE)).toBe(true);
  });

  it('未满：守卫不挡路，照常弹目录选择器', async () => {
    await pickAndOpenRepo();

    expect(pickFolderMock).toHaveBeenCalledTimes(1);
  });
});
