// @vitest-environment jsdom
/**
 * B 区「打开项目」按钮的**提示气泡**文案回归（v1.2.6）。
 *
 * 用户报告里被指出的两处谎话之一是这颗按钮的气泡：选了 CodeBuddy，
 * 实际也确实用 CodeBuddy 打开了，气泡却写「用 Visual Studio Code 打开项目」。
 *
 * `store.editorLabel.qa.test.ts` 守的是 toast（store 那一侧），这一份守的是**另一个
 * 调用点** —— `Toolbar.tsx` 自己拼的 `editorTitle`。两处是两段独立代码，
 * 只测一处会让另一处随便回退（工程师改了 store 不等于改了工具栏）。
 *
 * 走的是既有写法：渲染 `Toolbar` + `TooltipLayer`（气泡是应用级单例宿主），
 * 悬停后读 `.ti-d`（说明行）。不用「整段文本包含」判据 —— 那里还夹着标题「打开项目」，
 * `toHaveTextContent` 会退化成「有这几个字就算过」。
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

const CODEBUDDY = 'D:\\App\\CodeBuddy\\CodeBuddy.exe';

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

/** 取 #openEditorBtn（「打开项目」那颗图标按钮）。 */
function openEditorBtn(): HTMLElement {
  const node = document.querySelector('#openEditorBtn');
  if (node === null) {
    throw new Error('没有 #openEditorBtn');
  }
  return node as HTMLElement;
}

/**
 * 悬停并**等到气泡真的写成 `want`**。
 *
 * 为什么不直接取一次就断言：气泡状态是 `Tooltip.tsx` 里的**模块级单例**，跨用例不清空，
 * React 树 unmount 之后它仍然保留上一条。悬停有 480ms 延迟，取一次很可能读到
 * 上一个用例残留的那句话（假红 / 假绿各来一次）。`beforeEach` 里的 `hideTip()`
 * 清掉残留，这里的 `waitFor` 再用「等到期望文本」兜住延迟本身。
 */
async function expectTooltipDesc(want: string): Promise<void> {
  await userEvent.hover(openEditorBtn());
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
  // 气泡单例跨用例保留上一条文案：不清会让「读第一眼」读到别人的句子
  hideTip();
  installMockGit({});
});

describe('Toolbar · 「打开项目」气泡的编辑器名（v1.2.6 回归）', () => {
  it('自定义编辑器 → 气泡写 CodeBuddy，不写 Visual Studio Code', async () => {
    await openRepo();
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({
      prefs: { ...prefs, editor: CUSTOM_KEY, editorPath: CODEBUDDY },
    });

    renderToolbar();

    await expectTooltipDesc('用 CodeBuddy 打开项目');
  });

  it('自定义但路径为空 → 气泡仍是「用系统默认程序打开项目」', async () => {
    await openRepo();
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({
      prefs: { ...prefs, editor: CUSTOM_KEY, editorPath: '   ' },
    });

    renderToolbar();

    await expectTooltipDesc('用系统默认程序打开项目');
  });

  it('预设档（vscode）不受影响：仍是表里的全名', async () => {
    await openRepo();
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({
      prefs: {
        ...prefs,
        editor: 'vscode',
        editorPath: 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd',
      },
    });

    renderToolbar();

    await expectTooltipDesc('用 Visual Studio Code 打开项目');
  });
});
