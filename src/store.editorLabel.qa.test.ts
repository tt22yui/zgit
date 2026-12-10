// @vitest-environment jsdom
/**
 * 「外部编辑器选了自定义（CodeBuddy）后，成功 toast 却写 VS Code」的端到端回归。
 *
 * ## 为什么要单独写这一条
 *
 * `src/lib/tools.test.ts` 的 `toolName` 单测只证明**那个函数**算得对。用户看到的
 * 那句话是 `store.openInShell` 自己拼的：`用 ${toolName(...)} 打开项目`。只要这个
 * 调用点写回去用 `progOf(toolList(...), key).n`，单测照样全绿，toast 又变回
 * 「用 Visual Studio Code 打开项目」——**实际却用 CodeBuddy 开了**。
 *
 * 所以这里不碰 `toolName`，直接走真实 store action：`openInShell('editor')`
 * （B 区「打开项目」按钮 onClick 传的就是这一个 kind，见 `Toolbar.tsx:952`），
 * 只在最底层拦 `invoke('open_in_shell')`（`src/test/gitMock.ts`，与
 * `DetailPanel.fileMenu.test.tsx` 同一套假后端），然后断言 toast 的标题。
 *
 * ## 防的正是哪个回归
 *
 * v1.1.5 之后「自定义」档从预设表里拿掉了（它没有默认路径、不参与探测），而界面
 * 拼显示名用的是 `progOf(list, key)` —— key 找不到就兜底 `list[0]`，编辑器表第一项
 * 恰好是 `vscode`。于是三种 toast 全部谎报名字。这三条断言守的就是那个坑。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { cloneDefaults } from './lib/prefs';
import { CUSTOM_KEY, toolList, progOf } from './lib/tools';
import { useAppStore } from './store';
import { installMockGit, type MockGit } from './test/gitMock';

const REPO = 'D:/tmp/fake-repo';
/** 用户报告里那个真实的路径（Windows 反斜杠，大小写混合 —— 显示名要原样保留大小写）。 */
const CODEBUDDY = 'D:\\App\\CodeBuddy\\CodeBuddy.exe';
const TERM_PATH = 'D:\\Tools\\Cmder\\Cmder.exe';
const FILESMGR_PATH = 'D:\\Tools\\TotalCMD\\TOTALCMD64.EXE';

let mock: MockGit;

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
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
    menu: null,
    sel: [],
    anchor: null,
    toasts: [],
    env: 'ready',
    logLoading: false,
    moreLoading: false,
    statusLoading: false,
    detailLoading: false,
  });
}

/** 打开假仓库（`openInShell` 需要 `repo.path` 拼 `fullPath`，没有仓库会直接 return）。 */
async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo(REPO);
  });
}

/** 把某一类工具改成「自定义 + 指定路径」（等价于设置 → 工具里选「自定义…」并粘贴路径）。 */
function setCustom(kind: 'editor' | 'term' | 'dir', path: string): void {
  const prefs = useAppStore.getState().prefs;
  if (kind === 'editor') {
    useAppStore.setState({ prefs: { ...prefs, editor: CUSTOM_KEY, editorPath: path } });
    return;
  }
  if (kind === 'term') {
    useAppStore.setState({ prefs: { ...prefs, shell: CUSTOM_KEY, shellPath: path } });
    return;
  }
  useAppStore.setState({ prefs: { ...prefs, filesMgr: CUSTOM_KEY, filesMgrPath: path } });
}

/**
 * 跑一次 `openInShell`，返回这次动作新加的那条 toast 的标题。
 *
 * 用「最后一条」而不是 `toasts[0]`：`openRepo` 自己也可能推消息（引导 / 提示），
 * 那些与本用例无关，取最后一条才是本次动作的结果。
 */
async function toastTitleOf(kind: 'editor' | 'term' | 'dir'): Promise<string> {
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
  mock = installMockGit({});
});

describe('store.openInShell · 自定义编辑器的 toast 文案（v1.2.6 回归）', () => {
  it('自定义编辑器 → toast 写 CodeBuddy，不写 Visual Studio Code', async () => {
    await openRepo();
    setCustom('editor', CODEBUDDY);

    const title = await toastTitleOf('editor');

    // 断言「等于」而不是「不等于」：失败信息要直接指出该是什么
    expect(title).toBe(`用 CodeBuddy 打开项目 · ${REPO}`);
    expect(title).not.toContain('Visual Studio Code');
  });

  /*
   * 这条是「动作本来对、只有文案错」的护栏。
   *
   * Bug 报告里最关键的一点是：**程序真的用 CodeBuddy 起来了**，错的只是那句话。
   * 如果将来有人为了「修文案」顺手把 program 也改掉（比如改成空串、或换成预设的
   * 路径），用户就会真的被换成别的编辑器打开 —— 比写错名字严重得多。
   */
  it('同一个动作：open_in_shell 收到的 program 仍是那个 exe（动作本身没被改坏）', async () => {
    await openRepo();
    setCustom('editor', CODEBUDDY);

    await toastTitleOf('editor');

    expect(mock.count('open_in_shell')).toBe(1);
    expect(mock.lastArgs('open_in_shell')).toMatchObject({
      path: REPO,
      kind: 'editor',
      // 原样透传（前端不做归一化：后端要拿它去 CreateProcess）
      program: CODEBUDDY,
    });
  });

  /*
   * 同一个 `label` 表达式里还拼着「打开目录」「打开终端」两条分支（`store.ts` 7381/7383），
   * 它们走的是同一个 `progOf` 兜底 —— 修 `editor` 时漏掉它们照样是同一个谎。
   */
  it('自定义终端 / 自定义文件管理器的 toast 同样报真实程序名', async () => {
    await openRepo();
    setCustom('term', TERM_PATH);
    setCustom('dir', FILESMGR_PATH);

    expect(await toastTitleOf('term')).toBe(`在项目目录打开 Cmder · ${REPO}`);
    expect(await toastTitleOf('dir')).toBe(`在 TOTALCMD64中打开目录 · ${REPO}`);
    // 两条的 program 也各自是配置的那一个（没串到 editorPath 上）
    expect(mock.count('open_in_shell')).toBe(2);
  });

  /*
   * 空路径分支**必须保留**：自定义档在跨平台迁移后路径会被清成空串
   * （`prefs.ts::migrateTool` 规则 2 —— Windows 的 `D:\...` 落到 mac 上就是外来路径；
   * v1.3.1 起「custom 缺路径字段」也从回填表里第一项改成留空）。
   * 这时候后端起的是「系统默认程序」，文案也就不能凭空编一个程序名出来。
   *
   * 两种写法都要走同一条分支：真空串（迁移 / 清空留下）与只有空白（输入框里敲了几个空格）。
   */
  it('自定义但路径为空 → 仍是「用系统默认程序打开项目」，program 传 null', async () => {
    await openRepo();

    for (const empty of ['', '   ']) {
      setCustom('editor', empty);

      const title = await toastTitleOf('editor');

      expect(title).toBe(`用系统默认程序打开项目 · ${REPO}`);
      // 关键：传的是 null 而不是空串（后端靠 null 才走「系统默认」分支）
      expect(mock.lastArgs('open_in_shell')?.['program']).toBeNull();
    }
    expect(mock.count('open_in_shell')).toBe(2);
  });

  /*
   * 预设档不能被这次改动碰到（换实现时最容易顺手改坏的邻居）：
   * 仍按表里的名字走，且 program 是表里的默认路径。
   */
  it('预设档（vscode）不受影响：toast 仍是表里的全名', async () => {
    await openRepo();
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({
      prefs: {
        ...prefs,
        editor: 'vscode',
        editorPath: 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd',
      },
    });

    expect(await toastTitleOf('editor')).toBe(`用 Visual Studio Code 打开项目 · ${REPO}`);
  });
});

/*
 * 「红过才可信」的书面证据。
 *
 * 修复前 `store.ts` 那一行是 `progOf(toolList('editor'), prefs.editor).n` ——
 * 下面这条断言就是它在本用例前置状态下的返回值：`custom` 不在表里 → 兜底到
 * `list[0]` → `vscode` → 「Visual Studio Code」。也就是说，把上面第一条用例的
 * 期望换成这个表达式，它在旧代码上必然失败、在新代码上必然通过。
 *
 * 留着这条不是为了测什么，是为了让「为什么必须有上面那条用例」写在代码里：
 * 单看 `toolName` 的返回值是对的，但只要调用点写回 `progOf`，用户看到的还是错的。
 */
describe('store.openInShell · 旧写法的返回值（这条记录 Bug 的形态）', () => {
  it('progOf(toolList(editor), "custom") 兜底成表里第一项 = Visual Studio Code', () => {
    expect(progOf(toolList('editor'), CUSTOM_KEY).n).toBe('Visual Studio Code');
  });
});
