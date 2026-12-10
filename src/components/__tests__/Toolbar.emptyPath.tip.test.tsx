// @vitest-environment jsdom
/**
 * B 区「打开目录」/「打开终端」两颗图标按钮的**提示气泡**文案。
 *
 * ## 为什么单独开一份
 *
 * `Toolbar.editorLabel.qa.test.tsx` 守的是「打开项目」那颗（编辑器名回落到 VS Code 的
 * 那个 Bug）。同样是这一排的三个图标里，`dir` / `term` 的说明行当初是直接
 * `在 ${名字}中打开`：程序路径为空时后端拿到 `null`、起的是**系统默认程序**，
 * 气泡却会写「在 自定义程序中打开」—— 一个现实里不存在的程序名。
 * 两段代码、两个调用点，只测一处会让另一处随便回退，所以这份与那份并存。
 *
 * ## 判据是「自定义档 + 空路径」，不是「空路径」
 *
 * 这条边界必须钉住：mac 的 Finder / 终端预设**默认就是空路径**
 * （`lib/tools.ts` 文件头写明这是设计 —— 系统没给它们稳定路径）。
 * 一旦实现退化成「空路径就写系统默认」，mac 用户看到的气泡会从
 * 「在 Finder中打开」变成一个更含糊的说法。所以两种形态各有一条用例。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Toolbar } from '../Toolbar';
import { TooltipLayer, hideTip } from '../Tooltip';
import { cloneDefaults } from '../../lib/prefs';
import { CUSTOM_KEY } from '../../lib/tools';
import { useAppStore } from '../../store';
import { installMockGit } from '../../test/gitMock';

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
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
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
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

/** 按 id 取按钮（`#openDirBtn` / `#openTermBtn` 是 `Toolbar.tsx` 里的固定 id）。 */
function btnOf(id: string): HTMLElement {
  const node = document.querySelector(id);
  if (node === null) {
    throw new Error(`没有 ${id}`);
  }
  return node as HTMLElement;
}

/**
 * 悬停并**等到气泡说明行真的写成 `want`**。
 *
 * 气泡是 `Tooltip.tsx` 里的模块级单例：跨用例、跨按钮都不自动清空，
 * 且悬停有延迟，所以每次先 `hideTip()` 清残留，再用 `waitFor` 兜住延迟本身。
 * 读 `.ti-d`（说明行）而不是整段文本：标题（「打开目录」）会把包含式断言惯坏。
 */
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

beforeEach(() => {
  reset();
  hideTip();
  installMockGit({});
});

describe('Toolbar · 「打开目录」/「打开终端」气泡的空路径文案', () => {
  it('自定义文件管理器 + 空路径 → 「用系统默认程序打开目录」', async () => {
    await openRepo();
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({
      prefs: { ...prefs, filesMgr: CUSTOM_KEY, filesMgrPath: '   ' },
    });

    renderToolbar();

    await expectTip('#openDirBtn', '用系统默认程序打开目录');
  });

  it('自定义终端 + 空路径 → 「用系统默认程序打开终端」', async () => {
    await openRepo();
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({
      prefs: { ...prefs, shell: CUSTOM_KEY, shellPath: '' },
    });

    renderToolbar();

    await expectTip('#openTermBtn', '用系统默认程序打开终端');
  });

  it('自定义但有路径 → 仍报真实程序名（空路径分支不能把这条吃掉）', async () => {
    await openRepo();
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({
      prefs: {
        ...prefs,
        filesMgr: CUSTOM_KEY,
        filesMgrPath: 'D:\\Tools\\TotalCMD\\TOTALCMD64.EXE',
        shell: CUSTOM_KEY,
        shellPath: 'D:\\Tools\\Cmder\\Cmder.exe',
      },
    });

    renderToolbar();

    await expectTip('#openDirBtn', '在 TOTALCMD64中打开');
    await expectTip('#openTermBtn', '在项目目录打开 Cmder');
  });

  /*
   * 反向护栏：预设档即使路径为空也照旧写名字。
   *
   * Windows 上没有「空路径」的 dir / term 预设，所以用「预设 + 被清空的路径」这种
   * 等价形态来钉规则 —— 断言的是「没有套用系统默认文案」。
   */
  it('预设档 + 空路径 → 仍写表里的名字（判据是自定义档，不是空路径）', async () => {
    await openRepo();
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({
      prefs: { ...prefs, filesMgr: 'explorer', filesMgrPath: '' },
    });

    renderToolbar();

    await expectTip('#openDirBtn', '在 Windows 资源管理器中打开');
  });
});
