// @vitest-environment jsdom
/**
 * mac 上的「空路径」预设不能被 F-2 的新文案吃掉（v1.2.7 收窄判据的护栏）。
 *
 * ## 这条守的是什么
 *
 * F-2 的判据从「路径为空」收窄成「**自定义档** + 路径为空」，理由是 mac 的 Finder /
 * 终端预设**默认就是空路径**（`lib/tools.ts` 文件头：系统没给它们稳定路径，空串让后端
 * 退回 `/usr/bin/open`）。收窄是对的，但它是**靠判据的正确性**成立的 —— 一旦实现退化成
 * `path === ''`，mac 用户看到的文案会从「在 Finder中打开」变成「用系统默认程序打开目录」。
 *
 * 工程师那份 `Toolbar.emptyPath.tip.test.tsx` / `store.test.ts` 用的是「Windows 预设 + 被清空
 * 的路径」这种等价形态；本文件补的是**真正的 mac 形态**（`cloneDefaults('mac')` 的出厂值：
 * `filesMgr:'finder'`/空、`shell:'terminal'`/空），两边合起来才是完整的判据证明。
 *
 * ## 为什么必须 mock 平台常量
 *
 * `lib/platform.ts` 的 `PLATFORM` 是模块级常量（UA 判定）。jsdom 在 Windows 上跑出来是
 * `'windows'`，所以这里按 `SettingsModal.mac.test.tsx` 的既有写法 mock 掉
 * `../../lib/platform` —— 不这么做就永远测不到 Finder / 终端这两档。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../../lib/platform', () => ({ PLATFORM: 'mac', platformOf: () => 'mac' }));

import { Toolbar } from '../Toolbar';
import { TooltipLayer, hideTip } from '../Tooltip';
import { cloneDefaults } from '../../lib/prefs';
import { CUSTOM_KEY } from '../../lib/tools';
import { useAppStore } from '../../store';
import { installMockGit, type MockGit } from '../../test/gitMock';

const REPO = 'D:/tmp/fake-repo';

let mock: MockGit;

function reset(): void {
  const prefs = cloneDefaults('mac');
  useAppStore.setState({
    prefs,
    cols: { ...prefs.cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    sel: [],
    anchor: null,
    env: 'ready',
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    commitDetail: null,
    stashDetail: null,
    view: 'changes',
    commit: null,
    stash: null,
    busy: null,
    overlay: null,
    toasts: [],
    logLoading: false,
    moreLoading: false,
    statusLoading: false,
    detailLoading: false,
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo(REPO);
  });
}

function renderToolbar(): void {
  render(
    <>
      <Toolbar />
      <TooltipLayer />
    </>,
  );
}

function btnOf(id: string): HTMLElement {
  const node = document.querySelector(id);
  if (node === null) {
    throw new Error(`没有 ${id}`);
  }
  return node as HTMLElement;
}

/** 悬停并等到气泡说明行写成 `want`（气泡是模块级单例，先 `hideTip()` 清残留）。 */
async function expectTip(id: string, want: string): Promise<void> {
  hideTip();
  await userEvent.hover(btnOf(id));
  await waitFor(
    () => {
      const desc = screen.getByRole('tooltip').querySelector('.ti-d')?.textContent ?? '';
      expect(desc).toBe(want);
    },
    { timeout: 2000 },
  );
}

/** 跑一次 `openInShell`，返回本次 toast 标题（最后一条 = 本次动作的结果）。 */
async function toastTitleOf(kind: 'dir' | 'term' | 'editor'): Promise<string> {
  const before = useAppStore.getState().toasts.length;
  await act(async () => {
    await useAppStore.getState().openInShell(kind);
  });
  const toasts = useAppStore.getState().toasts;
  expect(toasts.length).toBe(before + 1);
  return toasts[toasts.length - 1]?.title ?? '';
}

beforeEach(() => {
  reset();
  hideTip();
  mock = installMockGit({});
});

describe('mac · 空路径预设的文案（收窄判据的安全性）', () => {
  it('出厂态（finder / terminal 空路径）三个气泡都写名字，不套「系统默认」文案', async () => {
    await openRepo();
    // 前置断言：出厂值确实是「预设 + 空路径」——否则这一组用例什么都没在测
    const prefs = useAppStore.getState().prefs;
    expect([prefs.filesMgr, prefs.filesMgrPath]).toEqual(['finder', '']);
    expect([prefs.shell, prefs.shellPath]).toEqual(['terminal', '']);

    renderToolbar();

    await expectTip('#openDirBtn', '在 Finder中打开');
    await expectTip('#openTermBtn', '在项目目录打开 终端');
    // 编辑器出厂是 vscode + 真路径，与这次收窄无关，顺手确认没被牵连
    await expectTip('#openEditorBtn', '用 Visual Studio Code 打开项目');
  });

  it('mac 出厂态的 dir / term toast 同样写名字（store 侧同判据）', async () => {
    await openRepo();

    expect(await toastTitleOf('dir')).toBe(`在 Finder中打开目录 · ${REPO}`);
    expect(await toastTitleOf('term')).toBe(`在项目目录打开 终端 · ${REPO}`);
    // 空路径 → 后端收到 null（Finder / 终端本来就是「交给系统」）
    expect(mock.lastArgs('open_in_shell')?.['program']).toBeNull();
  });

  it('mac 上「自定义 + 空路径」才说系统默认（收窄的另一半也得在）', async () => {
    await openRepo();
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({
      prefs: { ...prefs, filesMgr: CUSTOM_KEY, filesMgrPath: '', shell: CUSTOM_KEY, shellPath: ' ' },
    });

    expect(await toastTitleOf('dir')).toBe(`用系统默认程序打开目录 · ${REPO}`);
    expect(await toastTitleOf('term')).toBe(`用系统默认程序打开终端 · ${REPO}`);

    renderToolbar();
    await expectTip('#openDirBtn', '用系统默认程序打开目录');
    await expectTip('#openTermBtn', '用系统默认程序打开终端');
  });

  it('mac 上皮毛：预设 finder 被塞了路径 → 走名字那支，不写系统默认', async () => {
    await openRepo();
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({ prefs: { ...prefs, filesMgrPath: '/Applications/ForkLift.app' } });

    // key 仍是预设 `finder`（非自定义），判据不成立 → 照旧写名字
    expect(await toastTitleOf('dir')).toBe(`在 Finder中打开目录 · ${REPO}`);
    expect(mock.lastArgs('open_in_shell')?.['program']).toBe('/Applications/ForkLift.app');
  });
});
