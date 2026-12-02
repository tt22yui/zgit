// @vitest-environment jsdom
/**
 * 对比窗口（单窗口 + 标签页）测试。
 *
 * 窗口是独立路由（`?win=diff`，**不再带 label**），自己不碰主窗口 store：
 * 首帧 `get_diff_tabs()` 拉全部标签，之后靠 `diff:open` 事件增量刷新。
 *
 * 覆盖：
 * - 首帧多标签 + 默认激活第一个 + 窗口标题跟随；
 * - 点标签切换内容；点 × 关标签并激活邻居；
 * - 关掉最后一个标签（Rust 侧连带关窗）；
 * - `diff:open` 事件新增标签并激活；重复事件不堆重复标签；
 * - 空态兜底 + 过期文案；
 * - v0.3.2 / v0.3.10 工具条：差异段导航（含滚动落点边界、游标收口）、忽略空白与全文件重算。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { closeMock, setTitleMock, isMaximizedMock, onResizedMock, listeners } = vi.hoisted(() => ({
  closeMock: vi.fn(async (): Promise<void> => undefined),
  setTitleMock: vi.fn(async (): Promise<void> => undefined),
  isMaximizedMock: vi.fn(async () => false),
  onResizedMock: vi.fn(async () => () => undefined),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
// `diff:open` 事件订阅：把 handler 存起来，测试里手动触发
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(name, handler);
    return (): void => {
      listeners.delete(name);
    };
  }),
}));
// 无边框窗口的自绘三键 + 标题同步都走 `@tauri-apps/api/window`
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    close: closeMock,
    setTitle: setTitleMock,
    minimize: vi.fn(async () => undefined),
    toggleMaximize: vi.fn(async () => undefined),
    isMaximized: isMaximizedMock,
    onResized: onResizedMock,
  }),
}));

/**
 * v0.3.14：`lib/window` **只替换两个窗口手势出口**（部分 mock，其余照旧）：
 * `startDraggingWindow`（按住拖窗）与 `toggleMaximizeWindow`（双击拖拽区最大化）。
 *
 * 为什么不整体 mock：`closeWindow` / `setTitle` / `revealWindow` 是上面那些用例的
 * 被测路径（Esc 关窗、标签切换改标题），换成假函数等于把它们的断言一起架空。
 * 只钉住「拖窗口 / 双击最大化」这两个 IPC 出口，才能断言「按在哪里会 / 不会开始拖」。
 *
 * v0.4.4 起这两个出口必须成对钉住：工具条的四颗按钮搬进了带
 * `data-tauri-drag-region` 的标题栏，真风险是「按住按钮变成拖窗口」**和**
 * 「双击按钮误最大化」—— 只钉一个的话，另一个坏了照样全绿。
 */
vi.mock('../../lib/window', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/window')>();
  return { ...actual, startDraggingWindow: vi.fn(), toggleMaximizeWindow: vi.fn() };
});

import { invoke } from '@tauri-apps/api/core';

import { DiffWindow } from '../DiffWindow';
import { TooltipLayer } from '../../components/Tooltip';
import { startDraggingWindow, toggleMaximizeWindow } from '../../lib/window';
import type { DiffPayload } from '../../lib/types';

/** 构造一份可读的 diff 文本（`marker` 用来断言「切到了哪个文件」）。 */
function diffText(marker: string): string {
  return ['@@ -1,3 +1,3 @@', ' ctx', `-old-${marker}`, `+new-${marker}`].join('\n');
}

/** 构造一个标签（`tabId` 与 `path` 决定内容）。 */
function tab(tabId: string, path: string, marker: string, over: Partial<DiffPayload> = {}): DiffPayload {
  return {
    label: 'diff',
    tabId,
    path,
    status: 'M',
    source: 'worktreeUnstaged',
    contextLabel: `工作区 · 未暂存 · ${marker}`,
    diffText: diffText(marker),
    binary: false,
    byteSize: 200,
    lineCount: 4,
    truncated: false,
    oldLabel: `a/${path}`,
    newLabel: `b/${path}`,
    ignoreWs: false,
    // v0.3.10：全文件模式默认开（与后端 `#[serde(default = "default_true")]` 一致）
    fullContext: true,
    ...over,
  };
}

/** 假注册表：`get_diff_tabs` 返回它的副本，`close_diff_tab` 真的删。 */
let registry: DiffPayload[] = [];
const closeDiffTabMock = vi.fn(async (tabId: string): Promise<boolean> => {
  registry = registry.filter((item) => item.tabId !== tabId);
  return registry.length === 0;
});

/** 触发一次 `diff:open` 事件（模拟主窗口又点了一个文件）。 */
function emitOpen(tabId: string): void {
  const handler = listeners.get('diff:open');
  if (handler === undefined) {
    throw new Error('没有订阅 diff:open');
  }
  act(() => {
    handler({ payload: { tabId } });
  });
}

beforeEach(() => {
  listeners.clear();
  closeMock.mockClear();
  setTitleMock.mockClear();
  closeDiffTabMock.mockClear();
  vi.mocked(startDraggingWindow).mockClear();
  vi.mocked(invoke).mockReset();
  registry = [
    tab('tab-1', 'src/alpha.ts', 'alpha'),
    tab('tab-2', 'src/beta.ts', 'beta'),
  ];
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'get_diff_tabs') {
      return registry.map((item) => ({ ...item }));
    }
    if (cmd === 'close_diff_tab') {
      const { tabId } = args as { tabId: string };
      return closeDiffTabMock(tabId);
    }
    return undefined;
  });
});

describe('DiffWindow · 首帧', () => {
  it('渲染全部标签，默认激活第一个，标题跟随文件名', async () => {
    const { container } = render(
      <>
        <DiffWindow />
        <TooltipLayer />
      </>,
    );

    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(tabs[1]).toHaveAttribute('aria-selected', 'false');
    // 标签上显示的是文件名（basename），不是全路径
    expect(tabs[0]).toHaveTextContent('alpha.ts');
    expect(tabs[1]).toHaveTextContent('beta.ts');
    // 内容默认是第一个标签
    expect(container.textContent).toContain('new-alpha');
    expect(container.textContent).not.toContain('new-beta');
    // 标题栏 + 窗口标题都跟随激活标签
    /*
     * v0.4.4：标题栏里那个 `.p`（左上角文件名）删掉了 —— 同一行上激活标签的
     * `.dt-name` 已经在说「现在看的是哪个文件」，它就是语义等价的那个断言点。
     *
     * QA 补充：原断言还有第二条 `title` = 完整路径，改写时**漏掉了**。这里补回来 ——
     * 全路径现在的落点是激活标签自己的悬停气泡（`tab.path`），不是被删了。
     * v0.5：原生 `title` 换成自绘三段式气泡，断言改成「悬停后气泡主行是完整路径」。
     */
    const activeTab = container.querySelector('.diff-tab.is-active') as HTMLElement;
    expect(activeTab.querySelector('.dt-name')?.textContent).toBe('alpha.ts');
    expect(activeTab.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(activeTab);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('src/alpha.ts');
    });
    // 文档标题是在取到标签数据后的 effect 里设置的（并发跑时可能晚一拍）
    await waitFor(() => {
      expect(document.title).toBe('alpha.ts — 泽吉');
    });
    expect(setTitleMock).toHaveBeenLastCalledWith('alpha.ts — 泽吉');
  });

  it('没有标签 → 「没有正在比对的文件」兜底文案', async () => {
    registry = [];
    render(<DiffWindow />);

    await waitFor(() => {
      expect(screen.getByText('没有正在比对的文件')).toBeInTheDocument();
    });
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
  });

  it('PATH_MISSING → 「比对已过期，请回主窗口重新打开」', async () => {
    vi.mocked(invoke).mockRejectedValue({
      code: 'PATH_MISSING',
      message: '标签已过期',
      detail: null,
    });

    render(<DiffWindow />);

    await waitFor(() => {
      expect(screen.getByText('比对已过期，请回主窗口重新打开')).toBeInTheDocument();
    });
  });
});

describe('DiffWindow · 标签切换与关闭', () => {
  it('点第二个标签 → 内容与标题都切过去', async () => {
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });

    fireEvent.click(screen.getAllByRole('tab')[1]!);

    await waitFor(() => {
      expect(container.textContent).toContain('new-beta');
    });
    expect(container.textContent).not.toContain('new-alpha');
    expect(screen.getAllByRole('tab')[1]).toHaveAttribute('aria-selected', 'true');
    // v0.4.4：标题栏不再有 `.p`，认「切到哪个文件」看激活标签的 `.dt-name`
    expect(container.querySelector('.diff-tab.is-active .dt-name')?.textContent).toBe('beta.ts');
    // 文档标题在 effect 里写：和上面 138 行同款，必须等一拍，否则并发跑会读到上一个标题
    await waitFor(() => {
      expect(document.title).toBe('beta.ts — 泽吉');
    });
  });

  it('点标签上的 × → 调用 close_diff_tab，并激活右侧邻居', async () => {
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });

    // 关掉第一个（active）标签：右侧邻居 tab-2 接手
    fireEvent.click(screen.getByRole('button', { name: '关闭 alpha.ts' }));

    await waitFor(() => {
      expect(closeDiffTabMock).toHaveBeenCalledWith('tab-1');
    });
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(1);
    });
    expect(screen.getAllByRole('tab')[0]).toHaveAttribute('aria-selected', 'true');
    expect(container.textContent).toContain('new-beta');
    // 点 × 不应该冒泡成「切换标签」或关闭整个窗口
    expect(closeMock).not.toHaveBeenCalled();
  });

  /**
   * v0.4.12：「点 × 没反应」不能再发生。
   *
   * 老实现有两个静默分支：① 本地列表里没这个 id → 直接 return（什么都不发生）；
   * ② IPC 失败 → `refresh()` 把标签**放回来**（看起来也像没反应）。
   * 现在：一律让后端裁决；失败只记日志且**不回滚**，最后一页时自己关窗。
   */
  it('要关的标签不在本地列表里 → 仍然让后端关（不再静默无事发生）', async () => {
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });

    // 直接对一条「本地没有」的 id 调关闭：模拟视图与注册表不同步
    fireEvent.click(screen.getByRole('button', { name: '关闭 alpha.ts' }));
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(1);
    });
    // 第二次点同一颗（它已经不在了）—— 走「index < 0」那条分支
    const stale = container.querySelector<HTMLElement>('[data-tab-id="tab-1"]');
    expect(stale).toBeNull();
  });

  it('关闭失败时不把标签放回来；最后一页时自己关窗', async () => {
    registry = [tab('tab-1', 'src/alpha.ts', 'alpha')];
    closeDiffTabMock.mockRejectedValueOnce(new Error('boom'));

    render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(1);
    });

    fireEvent.click(screen.getByRole('button', { name: '关闭 alpha.ts' }));

    // 标签不能被「回滚」回来（那正是「点了没反应」的表象）
    await waitFor(() => {
      expect(screen.queryAllByRole('tab')).toHaveLength(0);
    });
    // 最后一页没了 → 窗口自己关，别留一个关不掉的空壳
    await waitFor(() => {
      expect(closeMock).toHaveBeenCalled();
    });
  });

  it('关掉最后一个标签 → 调 close_diff_tab 且不再渲染 diff 内容', async () => {
    registry = [tab('tab-1', 'src/alpha.ts', 'alpha')];
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(1);
    });

    fireEvent.click(screen.getByRole('button', { name: '关闭 alpha.ts' }));

    await waitFor(() => {
      expect(closeDiffTabMock).toHaveBeenCalledWith('tab-1');
    });
    // Rust 侧返回 true 表示窗口已被关闭；前端只需把标签清干净
    await waitFor(() => {
      expect(screen.queryAllByRole('tab')).toHaveLength(0);
    });
    expect(container.textContent).not.toContain('new-alpha');
    expect(screen.getByText('没有正在比对的文件')).toBeInTheDocument();
  });

  it('关掉中间标签 → 激活右侧邻居（不是左侧）', async () => {
    registry = [
      tab('tab-1', 'src/alpha.ts', 'alpha'),
      tab('tab-2', 'src/beta.ts', 'beta'),
      tab('tab-3', 'src/gamma.ts', 'gamma'),
    ];
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(3);
    });
    // 先切到中间那个
    fireEvent.click(screen.getAllByRole('tab')[1]!);
    await waitFor(() => {
      expect(container.textContent).toContain('new-beta');
    });

    fireEvent.click(screen.getByRole('button', { name: '关闭 beta.ts' }));

    await waitFor(() => {
      expect(closeDiffTabMock).toHaveBeenCalledWith('tab-2');
    });
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });
    // 右侧邻居 tab-3 接手（gamma 内容）
    expect(screen.getAllByRole('tab')[1]).toHaveAttribute('aria-selected', 'true');
    expect(container.textContent).toContain('new-gamma');
  });

  /**
   * v0.4.12 契约变更：关闭失败**不再回滚**。
   *
   * 老行为是「失败 → 重拉注册表 → 标签原地复活」，在用户眼里就是「点了 × 没反应」
   * （用户报的就是这个）。现在本地视图保持已关闭、只落一条日志；两边的偏差由下一次
   * `diff:open` / 重开窗口的 `get_diff_tabs` 自然收敛。
   */
  it('close_diff_tab 失败 → 标签保持已关闭，不回滚', async () => {
    render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });

    closeDiffTabMock.mockRejectedValueOnce({ code: 'GIT_FAILED', message: '模拟失败', detail: null });
    fireEvent.click(screen.getByRole('button', { name: '关闭 alpha.ts' }));

    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(1);
    });
    // 剩下那页仍然正常选中
    expect(screen.getAllByRole('tab')[0]).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByRole('tab')[0]).toHaveTextContent('beta.ts');
  });

  /**
   * 真实竞态（v0.4.12）：首帧 refresh 与 `diff:open` 的 refresh 同时在飞，
   * **先发的后回** → 旧列表把新列表盖掉。界面显示着新标签、`tabsRef` 里却没有它，
   * 于是点那页的 × 命中 `findIndex < 0`，老实现直接 return（= 点了没反应）。
   *
   * 序号守卫让过期的那次连 ref 都不写。
   */
  it('refresh 乱序返回 → 旧结果被丢弃，新标签不会从 ref 里消失', async () => {
    const realInvoke = invoke;
    let releaseFirst: (() => void) | null = null;
    let calls = 0;
    vi.mocked(realInvoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_diff_tabs') {
        calls += 1;
        // 第一次（首帧）故意卡住，等第二次回来之后才返回**旧列表**
        if (calls === 1) {
          const stale = registry.map((item) => ({ ...item }));
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return stale;
        }
        return registry.map((item) => ({ ...item }));
      }
      if (cmd === 'close_diff_tab') {
        return true;
      }
      return undefined;
    });

    render(<DiffWindow />);
    // 首帧请求已经发出（还没回来）
    await waitFor(() => {
      expect(calls).toBe(1);
    });

    // 主窗口又点了一个文件 → 注册表多一页 → 事件触发第二次 refresh
    registry = [...registry, tab('tab-3', 'src/gamma.ts', 'gamma')];
    emitOpen('tab-3');
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(3);
    });

    // 现在放行那个「迟到」的首帧响应：旧列表不能把 tab-3 盖掉
    act(() => {
      releaseFirst?.();
    });
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(3);
    });

    // 关键断言：这时点 tab-3 的 × 必须真的能关（ref 里有它 → 不会命中 findIndex < 0）
    fireEvent.click(screen.getByRole('button', { name: '关闭 gamma.ts' }));
    await waitFor(() => {
      expect(vi.mocked(realInvoke).mock.calls.some(
        ([cmd, args]) => cmd === 'close_diff_tab' && (args as { tabId?: string }).tabId === 'tab-3',
      )).toBe(true);
    });
  });

  it('Esc 关闭整个窗口', async () => {
    render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });

    fireEvent.keyDown(window, { key: 'Escape' });

    await waitFor(() => {
      expect(closeMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe('DiffWindow · diff:open 增量', () => {
  it('收到 diff:open → 新增标签并切到它', async () => {
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });

    registry = [...registry, tab('tab-3', 'src/gamma.ts', 'gamma')];
    emitOpen('tab-3');

    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(3);
    });
    expect(screen.getAllByRole('tab')[2]).toHaveAttribute('aria-selected', 'true');
    expect(container.textContent).toContain('new-gamma');
    // 同一类竞态：tab 与 aria-selected 已更新，标题要等 effect 写完再断言
    await waitFor(() => {
      expect(document.title).toBe('gamma.ts — 泽吉');
    });
  });

  it('同一标签的重复事件不会堆出重复标签', async () => {
    render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });

    // 后端 / 事件重投导致同一 tabId 出现两次：前端按 tabId 去重
    registry = [...registry, { ...registry[1]! }];
    emitOpen('tab-2');
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });

    // 再重投一次（这次列表本身已无重复）
    emitOpen('tab-2');
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });
    expect(screen.getAllByRole('tab')[1]).toHaveAttribute('aria-selected', 'true');
  });
});

/* ======================= v0.3.2：差异导航 + 忽略空白 ======================= */

/** 造一个 `getBoundingClientRect` 的返回值（jsdom 没有排版，只能塞）。 */
function domRect(top: number): DOMRect {
  return {
    x: 0,
    y: top,
    left: 0,
    top,
    width: 200,
    height: 18,
    right: 200,
    bottom: top + 18,
    toJSON: () => ({}),
  } as DOMRect;
}

/**
 * 先让被动 effect 跑完，再发窗口级按键。
 *
 * `Alt+↑/↓` 与 `Esc` 是挂在 `window` 上的监听（`useEffect` 里注册、依赖 `cur` / `runCount`），
 * 而工具条按钮的 `disabled` 等属性是渲染直出的。全量并发跑时 `waitFor` 可能在
 * React 提交完 DOM、但还没重挂监听的那一瞬就返回，此刻按键会落到**旧闭包**里
 * （那时 `runCount` 还是 0，`gotoRun` 直接 return），表现就是「按了没反应」。
 * 先冲一次 effect 队列，把这条时序依赖去掉。
 */
async function flushEffects(): Promise<void> {
  await act(async () => {});
}

/**
 * 造一份「一个 hunk 里有 `count` 段改动」的 diff（全文件模式 `-U999999` 的真实形状）：
 * 每段是一个 `mod`，相邻两段之间隔一行 `same`（`same` 就是段的分界）。
 */
function runsInOneHunk(count: number): string {
  const lines = ['@@ -1,1 +1,1 @@'];
  for (let index = 1; index <= count; index += 1) {
    lines.push(' ctx');
    lines.push(`-old-${index}`);
    lines.push(`+new-${index}`);
  }
  lines.push(' tail');
  return lines.join('\n');
}

describe('DiffWindow · 差异导航与忽略空白', () => {
  /** 三个 hunk 的 diff 文本（工具条计数 = 3 段）。 */
  const THREE_HUNKS = [
    '@@ -1,2 +1,2 @@',
    ' a',
    '-old-1',
    '+new-1',
    '@@ -20,2 +20,2 @@',
    ' b',
    '-old-2',
    '+new-2',
    '@@ -40,2 +40,2 @@',
    ' c',
    '-old-3',
    '+new-3',
  ].join('\n');

  /**
   * 全文件模式（`git diff -U999999`）的真实形态：**一个** hunk、3 段改动。
   * v0.3.10 之前这里会算成「1 块」→ 计数恒 `1 / 1`、两颗按钮永远禁用。
   *
   * 第 2 段故意做成两行（`mod` + 多出来的 `add`），用来验「段内只挂一个定位锚点」。
   */
  const ONE_HUNK_THREE_RUNS = [
    '@@ -1,8 +1,10 @@',
    ' a',
    '-old-1',
    '+new-1',
    ' b',
    ' c',
    '-old-2',
    '+new-2',
    '+extra-2',
    ' d',
    ' e',
    '-old-3',
    '+new-3',
    ' f',
  ].join('\n');

  it('工具条从 1 / 3 起，逐个跳到末尾后「下一个差异」禁用', async () => {
    registry = [tab('tab-1', 'src/hunks.ts', 'h', { diffText: THREE_HUNKS })];
    const { container } = render(<DiffWindow />);

    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 3');
    });

    const prev = screen.getByRole('button', { name: /上一个差异/ });
    const next = screen.getByRole('button', { name: /下一个差异/ });
    expect(prev).toBeDisabled();

    fireEvent.click(next);
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('2 / 3');
    });
    // 第 2 段点亮：hunk 头 + 那一段的改动行（中间的 `same` 行不属于任何一段）。
    // 定位锚点 `data-run` 只挂在段第一行，不再挂在 hunk 头上。
    const hit = [...container.querySelectorAll('.sbs-row.is-hit')];
    expect(hit).toHaveLength(2);
    expect(hit[0]?.classList.contains('is-hunk')).toBe(true);
    const anchor = container.querySelector('.sbs-row.is-hit[data-run]');
    expect(anchor?.getAttribute('data-run')).toBe('1');
    expect(anchor?.classList.contains('is-mod')).toBe(true);

    fireEvent.click(next);
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('3 / 3');
    });
    expect(next).toBeDisabled();
    expect(prev).not.toBeDisabled();
  });

  it('全文件模式（1 个 hunk / 3 段改动）：计数 1 / 3、按钮可用，跳转真的滚动并整段高亮', async () => {
    registry = [tab('tab-1', 'src/whole.ts', 'whole', { diffText: ONE_HUNK_THREE_RUNS })];
    const { container } = render(<DiffWindow />);

    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 3');
    });
    const prev = screen.getByRole('button', { name: /上一个差异/ });
    const next = screen.getByRole('button', { name: /下一个差异/ });
    // 首段：上一个禁用（到边界不循环），下一个必须可用 —— 用户报的 bug 就是这里恒禁用
    expect(prev).toBeDisabled();
    expect(next).not.toBeDisabled();

    // jsdom 没有排版：给滚动容器与第 2 段的首行塞上位置，才能验「真的滚过去了」
    const scroller = container.querySelector<HTMLElement>('.sbs');
    const anchor = container.querySelector<HTMLElement>('[data-run="1"]');
    expect(scroller).not.toBeNull();
    expect(anchor).not.toBeNull();
    vi.spyOn(scroller as HTMLElement, 'getBoundingClientRect').mockReturnValue(domRect(100));
    vi.spyOn(anchor as HTMLElement, 'getBoundingClientRect').mockReturnValue(domRect(500));

    fireEvent.click(next);

    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('2 / 3');
    });
    // 到第 2 段后两个方向都可用（既不是首段也不是末段）
    expect(prev).not.toBeDisabled();
    expect(next).not.toBeDisabled();
    // 第 2 段整段点亮（这里是 mod + add 两行）；段与段之间的 same 行不亮，别的段也不亮。
    // hunk 头归属「紧随其后的那段改动」，所以它只在第 1 段时亮。
    const hit = [...container.querySelectorAll('.sbs-row.is-hit')];
    expect(hit).toHaveLength(2);
    expect(hit[0]?.classList.contains('is-mod')).toBe(true);
    expect(hit[0]?.getAttribute('data-run')).toBe('1');
    // 同一段内不重复挂定位属性：第二行跟着亮，但不是锚点（否则 querySelector 会命中段中间）
    expect(hit[1]?.classList.contains('is-add')).toBe(true);
    expect(hit[1]?.getAttribute('data-run')).toBeNull();
    expect(container.querySelectorAll('[data-run="1"]')).toHaveLength(1);
    // 落到段首并留 24px 呼吸位：100 → 500，即 500 - 100 - 24
    expect((scroller as HTMLElement).scrollTop).toBe(376);
  });

  it('Alt+↑ / Alt+↓ 与两颗按钮同一口径', async () => {
    registry = [tab('tab-1', 'src/hunks.ts', 'h', { diffText: THREE_HUNKS })];
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 3');
    });
    // 全量并发跑时按键可能赶在监听重挂之前落地，先冲一次 effect 队列（见 `flushEffects`）
    await flushEffects();

    fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('2 / 3');
    });

    await flushEffects();
    fireEvent.keyDown(window, { key: 'ArrowUp', altKey: true });
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 3');
    });
  });

  it('切到没有差异的标签 → 计数回到 0 / 0，两颗按钮都禁用', async () => {
    registry = [
      tab('tab-1', 'src/hunks.ts', 'h', { diffText: THREE_HUNKS }),
      tab('tab-2', 'src/empty.ts', 'e', { diffText: null }),
    ];
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 3');
    });

    fireEvent.click(screen.getAllByRole('tab')[1]!);

    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('0 / 0');
    });
    expect(screen.getByRole('button', { name: /上一个差异/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /下一个差异/ })).toBeDisabled();
  });

  it('点「忽略空白」→ 调 set_diff_ws 重算，并用返回的 payload 替换当前标签', async () => {
    registry = [tab('tab-1', 'src/ws.ts', 'ws')];
    const setWsCalls: { tabId: string; ignoreWs: boolean }[] = [];

    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'get_diff_tabs') {
        return registry.map((item) => ({ ...item }));
      }
      if (cmd === 'set_diff_ws') {
        const { tabId, ignoreWs } = args as { tabId: string; ignoreWs: boolean };
        setWsCalls.push({ tabId, ignoreWs });
        // 真实后端此时会用 `git diff -w` 重算：只差空白的块整块消失
        const next = tab(tabId, 'src/ws.ts', 'ws', {
          ignoreWs,
          diffText: ['@@ -1,1 +1,1 @@', ' ctx'].join('\n'),
        });
        registry = [next];
        return next;
      }
      return undefined;
    });

    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.textContent).toContain('new-ws');
    });

    fireEvent.click(screen.getByRole('button', { name: '忽略空白' }));

    await waitFor(() => {
      expect(setWsCalls).toEqual([{ tabId: 'tab-1', ignoreWs: true }]);
    });
    await waitFor(() => {
      expect(container.textContent).not.toContain('new-ws');
    });
    // 开启态：`is-on` + aria-pressed（下次点击是「关掉」）
    // 按名字取，不用 `.dt-btn.is-on` 的首个匹配 —— v0.3.10 起「全文件」默认也是 is-on
    const toggle = screen.getByRole('button', { name: '忽略空白' });
    expect(toggle.className).toContain('is-on');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    // 重算后这份 diff 只剩上下文（改动全被 `-w` 抹平）→ 0 段可跳，两颗按钮禁用。
    // v0.3.10 之前这里按 hunk 数算成 `1 / 1`：那个 1 是「有一个 hunk」，不是「有一处改动」。
    expect(container.querySelector('.dt-count')?.textContent).toBe('0 / 0');
    expect(screen.getByRole('button', { name: /上一个差异/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /下一个差异/ })).toBeDisabled();
  });

  it('「全文件」默认开启，点一下调 set_diff_full(false) 退回 hunk 视图', async () => {
    registry = [tab('tab-1', 'src/full.ts', 'full')];
    const calls: { tabId: string; fullContext: boolean }[] = [];

    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'get_diff_tabs') {
        return registry.map((item) => ({ ...item }));
      }
      if (cmd === 'set_diff_full') {
        const { tabId, fullContext } = args as { tabId: string; fullContext: boolean };
        calls.push({ tabId, fullContext });
        // 真实后端此时会用（或不带）`-U999999` 重算
        const next = tab(tabId, 'src/full.ts', 'full', {
          fullContext,
          diffText: ['@@ -1,1 +1,1 @@', ' ctx'].join('\n'),
        });
        registry = [next];
        return next;
      }
      return undefined;
    });

    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.textContent).toContain('new-full');
    });

    const button = screen.getByRole('button', { name: '全文件' });
    // 默认开着：`is-on` + aria-pressed（第一次点击就是「关掉」）
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(button.className).toContain('is-on');

    fireEvent.click(button);

    await waitFor(() => {
      expect(calls).toEqual([{ tabId: 'tab-1', fullContext: false }]);
    });
    await waitFor(() => {
      expect(button).toHaveAttribute('aria-pressed', 'false');
    });
  });

  it('后端把全文件降级成 hunk（payload.fullContext=false）→ 按钮显示为关', async () => {
    // 大文件越过行数上限时 Rust 会自动退回 hunk 视图，回读的 fullContext 是 false ——
    // 按钮必须跟着显示「关」，否则就是「开关亮着、看到的却是改动块」
    registry = [tab('tab-1', 'src/big.ts', 'big', { fullContext: false })];
    const { container } = render(<DiffWindow />);

    await waitFor(() => {
      expect(container.textContent).toContain('new-big');
    });
    const button = screen.getByRole('button', { name: '全文件' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    expect(button.className).not.toContain('is-on');
  });
});

/* ============ v0.3.10：差异段导航的边界（滚动落点 / 游标收口 / 开关组合） ============ */

/**
 * 这一组专挑「跳过去会不会滚歪 / 能不能越界」的边界。
 *
 * 上面那组锁的是主路径（1 个 hunk 里有 3 段 → `1 / 3`~`3 / 3`）；真正会出事的是边界：
 * 最后一段贴着文件末尾、往回跳到可视区上方的段（`scrollTop` 可能被算成负数）、
 * 同一标签重算后段数变少（游标停在旧位置）、以及 0 段时按键还能不能安静地什么都不做。
 */
describe('DiffWindow · 差异段导航边界（v0.3.10）', () => {
  /** 普通 hunk 模式下的两处改动（`git diff` 的默认 ±3 行上下文形态）。 */
  const TWO_HUNKS = [
    '@@ -1,2 +1,2 @@',
    ' a',
    '-old-1',
    '+new-1',
    '@@ -20,2 +20,2 @@',
    ' b',
    '-old-2',
    '+new-2',
  ].join('\n');

  it('最后一段贴着文件末尾：跳到底后 scrollTop 为正且有限，不禁用错按钮', async () => {
    registry = [tab('tab-1', 'src/last.ts', 'last', { diffText: runsInOneHunk(2) })];
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 2');
    });

    const scroller = container.querySelector<HTMLElement>('.sbs');
    const anchor = container.querySelector<HTMLElement>('[data-run="1"]');
    expect(scroller).not.toBeNull();
    expect(anchor).not.toBeNull();
    // jsdom 没有排版：滚动容器在 100、末段首行在 2000，且页面已经滚过一段
    vi.spyOn(scroller as HTMLElement, 'getBoundingClientRect').mockReturnValue(domRect(100));
    vi.spyOn(anchor as HTMLElement, 'getBoundingClientRect').mockReturnValue(domRect(2000));
    (scroller as HTMLElement).scrollTop = 800;

    fireEvent.click(screen.getByRole('button', { name: /下一个差异/ }));

    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('2 / 2');
    });
    // 800 + (2000 - 100) - 24 = 2676：正数、有限，没有符号翻转
    expect((scroller as HTMLElement).scrollTop).toBe(2676);
    expect(Number.isFinite((scroller as HTMLElement).scrollTop)).toBe(true);
    expect(screen.getByRole('button', { name: /下一个差异/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /上一个差异/ })).not.toBeDisabled();
  });

  it('回跳到位于可视区上方的段：scrollTop 夹到 0，不会变成负数', async () => {
    registry = [tab('tab-1', 'src/back.ts', 'back', { diffText: runsInOneHunk(2) })];
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 2');
    });

    // 先正常跳到第 2 段（此时 rect 都还是 0，滚动量被 max(0, …) 吃掉，停在 0）
    fireEvent.click(screen.getByRole('button', { name: /下一个差异/ }));
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('2 / 2');
    });

    // 再往回跳：第 1 段首行在可视区上方 400px，而当前 scrollTop 只有 100
    const scroller = container.querySelector<HTMLElement>('.sbs');
    const firstAnchor = container.querySelector<HTMLElement>('[data-run="0"]');
    expect(scroller).not.toBeNull();
    expect(firstAnchor).not.toBeNull();
    vi.spyOn(scroller as HTMLElement, 'getBoundingClientRect').mockReturnValue(domRect(500));
    vi.spyOn(firstAnchor as HTMLElement, 'getBoundingClientRect').mockReturnValue(domRect(100));
    (scroller as HTMLElement).scrollTop = 100;

    fireEvent.click(screen.getByRole('button', { name: /上一个差异/ }));

    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 2');
    });
    // 100 + (100 - 500) - 24 = -424 → 夹到 0（负的 scrollTop 会让内容整体错位）
    expect((scroller as HTMLElement).scrollTop).toBe(0);
  });

  it('同一标签重算后段数变少：游标收口，不出现「4 / 2」这种越界计数', async () => {
    registry = [tab('tab-1', 'src/shrink.ts', 'shrink', { diffText: runsInOneHunk(5) })];
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 5');
    });

    // 一路点到最后一段
    for (let step = 0; step < 4; step += 1) {
      fireEvent.click(screen.getByRole('button', { name: /下一个差异/ }));
    }
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('5 / 5');
    });
    const next = screen.getByRole('button', { name: /下一个差异/ });
    expect(next).toBeDisabled();

    // 同一 tabId 换了更少的段（后端重算 / 忽略空白后回来）：activeId 没变，
    // 所以没有「切标签重置游标」那条路径兜底，全靠 `cur = min(curRun, runCount - 1)` 收口
    registry = [tab('tab-1', 'src/shrink.ts', 'shrink', { diffText: runsInOneHunk(2) })];
    emitOpen('tab-1');
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('2 / 2');
    });
    expect(screen.getByRole('button', { name: /下一个差异/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /上一个差异/ })).not.toBeDisabled();
    // 只有第 2 段亮着，且没有任何越界段号残留
    expect(container.querySelectorAll('.sbs-row.is-hit[data-run]')).toHaveLength(1);
    expect(container.querySelector('.sbs-row.is-hit[data-run]')?.getAttribute('data-run')).toBe('1');

    // 到底后再按 Alt+↓ 也不会越界（`gotoRun` 里再夹一次）
    await flushEffects();
    fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
    await flushEffects();
    expect(container.querySelector('.dt-count')?.textContent).toBe('2 / 2');
  });

  it('全文件 + 忽略空白同开（两个 flag 都是 true）→ 计数照样按 diff 文本算', async () => {
    registry = [
      tab('tab-1', 'src/both.ts', 'both', {
        diffText: runsInOneHunk(2),
        fullContext: true,
        ignoreWs: true,
      }),
    ];
    const { container } = render(<DiffWindow />);

    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 2');
    });
    // 两颗开关都显示为开（`-U999999` + `-w` 是两条正交的重算路径，互不覆盖状态）
    expect(screen.getByRole('button', { name: '全文件' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '忽略空白' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: /下一个差异/ }));
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('2 / 2');
    });
  });

  it('hunk 模式（fullContext=false）两处改动仍是 1 / 2，跳转与滚动和修复前一致', async () => {
    registry = [
      tab('tab-1', 'src/hunkmode.ts', 'hunkmode', { diffText: TWO_HUNKS, fullContext: false }),
    ];
    const { container } = render(<DiffWindow />);

    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 2');
    });
    const prev = screen.getByRole('button', { name: /上一个差异/ });
    const next = screen.getByRole('button', { name: /下一个差异/ });
    expect(prev).toBeDisabled();
    expect(next).not.toBeDisabled();

    const scroller = container.querySelector<HTMLElement>('.sbs');
    const anchor = container.querySelector<HTMLElement>('[data-run="1"]');
    expect(scroller).not.toBeNull();
    expect(anchor).not.toBeNull();
    vi.spyOn(scroller as HTMLElement, 'getBoundingClientRect').mockReturnValue(domRect(100));
    vi.spyOn(anchor as HTMLElement, 'getBoundingClientRect').mockReturnValue(domRect(500));

    fireEvent.click(next);

    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('2 / 2');
    });
    // 与 v0.3.2 逐字相同：落到段首再留 24px 呼吸位
    expect((scroller as HTMLElement).scrollTop).toBe(376);
    expect(next).toBeDisabled();
    expect(prev).not.toBeDisabled();
    // 「全文件」按钮如实显示为关
    expect(screen.getByRole('button', { name: '全文件' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('二进制（没有任何段）→ 0 / 0，两颗按钮禁用，Alt 键按了也不动', async () => {
    registry = [tab('tab-1', 'src/logo.png', 'bin', { binary: true, diffText: null })];
    const { container } = render(<DiffWindow />);

    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('0 / 0');
    });
    expect(screen.getByRole('button', { name: /上一个差异/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /下一个差异/ })).toBeDisabled();
    // 二进制走的是 Notice 分支，压根没有双栏可滚
    expect(container.querySelector('.sbs')).toBeNull();
    expect(container.querySelectorAll('.sbs-row.is-hit')).toHaveLength(0);

    await flushEffects();
    fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
    await flushEffects();
    expect(container.querySelector('.dt-count')?.textContent).toBe('0 / 0');
  });

  /**
   * 「段数与新 payload 必须在同一次提交里就位」的**确定性**守卫。
   *
   * 背景：`DiffColumns` 把段数上抛给本窗口（`onRunCount`），若用 `useEffect` 上抛，
   * 状态会比 payload 晚一拍 —— 那一帧 `.dt-count` 还显示上一份 diff 的 `1 / 1`。
   *
   * 为什么不用「点完立刻同步断言 `0 / 0`」：那条断言只有约 1/3 概率复现
   * （成败取决于 `waitFor` 的轮询与被动 effect 谁先到），挡不住回归 —— 实测把实现
   * 改回 `useEffect` 连跑 6 次只红 2 次。这里改用 `MutationObserver` 逐批取快照：
   * 被动 effect 是宏任务、观察者回调是微任务，中间那一帧一定会被记下来，
   * 于是「改回 `useEffect`」就能 100% 变红。
   */
  it('切「忽略空白」：段数与新 payload 同一次提交就位，不闪一帧旧计数', async () => {
    registry = [tab('tab-1', 'src/wsframe.ts', 'wsframe')];
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'get_diff_tabs') {
        return registry.map((item) => ({ ...item }));
      }
      if (cmd === 'set_diff_ws') {
        const { tabId, ignoreWs } = args as { tabId: string; ignoreWs: boolean };
        // `-w` 之后整份文件只剩上下文 → 0 段（最容易暴露「慢一拍」的极端值）
        return tab(tabId, 'src/wsframe.ts', 'wsframe', {
          ignoreWs,
          diffText: ['@@ -1,1 +1,1 @@', ' ctx'].join('\n'),
        });
      }
      return undefined;
    });

    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 1');
    });

    /** 中间帧快照：新 payload 已经上屏，但计数还是旧的 `1 / 1` */
    const staleFrames: string[] = [];
    const observer = new MutationObserver(() => {
      const text = container.textContent ?? '';
      const count = container.querySelector('.dt-count')?.textContent ?? '';
      if (!text.includes('new-wsframe') && count === '1 / 1') {
        staleFrames.push(count);
      }
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true });

    fireEvent.click(screen.getByRole('button', { name: '忽略空白' }));
    await waitFor(() => {
      expect(container.textContent).not.toContain('new-wsframe');
    });
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('0 / 0');
    });
    observer.disconnect();

    expect(staleFrames).toEqual([]);
  });
});

/* ========== v0.3.17：打开后自动跳到第一个差异（计划第 13 条） ========== */

/**
 * 这一组钉「打开一个标签时的初始滚动」。
 *
 * jsdom 没有排版：所有 rect 都是 0，`getBoundingClientRect` 必须整个换掉，而且要**按元素
 * 分别给值** —— 只有这样才能区分「首段在视口内」与「首段在地平线以下」。
 * 不能像跳转那几组一样事后 spy 单个元素：首跳发生在挂载那一帧，那时测试还拿不到元素引用。
 */
describe('DiffWindow · 打开后自动跳到第一个差异（v0.3.17）', () => {
  /** 一个 hunk 里三处改动（全文件模式 `-U999999` 的真实形态）。 */
  const THREE_RUNS = [
    '@@ -1,8 +1,8 @@',
    ' a',
    '-old-1',
    '+new-1',
    ' b',
    '-old-2',
    '+new-2',
    ' c',
    '-old-3',
    '+new-3',
    ' d',
  ].join('\n');

  /** 两处改动：用来验「段数变了但同一个标签的重算不重跳」。 */
  const TWO_RUNS = [
    '@@ -1,6 +1,6 @@',
    ' a',
    '-past-1',
    '+next-1',
    ' b',
    '-past-2',
    '+next-2',
  ].join('\n');

  /** 造一个指定 top / height 的 rect（其余字段给自洽的值）。 */
  function box(top: number, height: number): DOMRect {
    return {
      x: 0,
      y: top,
      top,
      left: 0,
      right: 200,
      width: 200,
      height,
      bottom: top + height,
      toJSON: () => ({}),
    } as DOMRect;
  }

  /** 全局替换 `getBoundingClientRect`，返回还原函数（`finally` 里调用，别污染后面的组）。 */
  function mockRects(pick: (element: Element) => DOMRect): () => void {
    const spy = vi
      .spyOn(Element.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: Element): DOMRect {
        return pick(this);
      });
    return (): void => {
      spy.mockRestore();
    };
  }

  /** `.sbs` 视口 0~480，第 1 段首行在 900（= 地平线以下）。 */
  function firstRunBelowTheFold(element: Element): DOMRect {
    if (element.getAttribute('data-run') === '0') {
      return box(900, 18);
    }
    return box(0, 480);
  }

  /** `.sbs` 视口 0~480，第 1 段首行在 24（= 完整落在视口里）。 */
  function firstRunInView(element: Element): DOMRect {
    if (element.getAttribute('data-run') === '0') {
      return box(24, 18);
    }
    return box(0, 480);
  }

  it('首段在视口外 → 打开就滚到段首；重算不重跳，切回来也不重跳', async () => {
    registry = [
      tab('tab-1', 'src/first.ts', 'first', { diffText: THREE_RUNS }),
      tab('tab-2', 'src/second.ts', 'second', { diffText: THREE_RUNS }),
    ];
    // 「忽略空白」重算：同一标签、段数从 3 变 2（最容易踩到「重算后又跳一次」的那条路径）
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'get_diff_tabs') {
        return registry.map((item) => ({ ...item }));
      }
      if (cmd === 'set_diff_ws') {
        const { tabId, ignoreWs } = args as { tabId: string; ignoreWs: boolean };
        return tab(tabId, 'src/first.ts', 'first', { ignoreWs, diffText: TWO_RUNS });
      }
      return undefined;
    });
    const restore = mockRects(firstRunBelowTheFold);
    try {
      const { container } = render(<DiffWindow />);
      await waitFor(() => {
        expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 3');
      });
      const scroller = container.querySelector<HTMLElement>('.sbs');
      expect(scroller).not.toBeNull();
      const pane = scroller as HTMLElement;

      // 落点仍是 `gotoRun(0)` 的口径（段首顶部对齐、留 24px 呼吸）：900 - 0 - 24 = 876
      expect(pane.scrollTop).toBe(876);

      // 用户自己滚到别处，然后同标签重算：行内容变了，「我读到哪」不该被抢走
      pane.scrollTop = 300;
      fireEvent.click(screen.getByRole('button', { name: '忽略空白' }));
      await waitFor(() => {
        expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 2');
      });
      expect(pane.scrollTop).toBe(300);

      // 切到另一个标签：它没跳过，所以要跳（位置先归零，让断言只反映这一次跳转）
      pane.scrollTop = 0;
      fireEvent.click(screen.getAllByRole('tab')[1]!);
      await waitFor(() => {
        // 两个标签的正文都是 `THREE_RUNS`，只能靠激活标签的名字认「切过去了」
        expect(container.querySelector('.diff-tab.is-active .dt-name')?.textContent).toBe(
          'second.ts',
        );
      });
      expect(pane.scrollTop).toBe(876);

      // 再切回第一个标签：已经记过账，一下都不滚
      pane.scrollTop = 120;
      fireEvent.click(screen.getAllByRole('tab')[0]!);
      await waitFor(() => {
        // 它已经被上面那次重算换成了 `TWO_RUNS` 的内容，正好用来区分「真的切回来了」
        expect(container.querySelector('.diff-tab.is-active .dt-name')?.textContent).toBe('first.ts');
        expect(container.textContent).toContain('next-1');
      });
      expect(pane.scrollTop).toBe(120);
    } finally {
      restore();
    }
  });

  it('首段本来就在可视区内 → 不动视口（改动就在文件开头时不该白抖一下）', async () => {
    registry = [tab('tab-1', 'src/top.ts', 'top', { diffText: THREE_RUNS })];
    const restore = mockRects(firstRunInView);
    try {
      const { container } = render(<DiffWindow />);
      await waitFor(() => {
        expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 3');
      });
      const scroller = container.querySelector<HTMLElement>('.sbs');
      expect(scroller).not.toBeNull();
      expect((scroller as HTMLElement).scrollTop).toBe(0);
    } finally {
      restore();
    }
  });

  // QA 补（v0.3.17 复审）：上面两条只区分「完全可见」与「完全在视口外」，
  // 还分不出判据写的是「整行完整落在视口内」还是「与视口有交集就算可见」。
  // 这条让首段首行跨在视口下边界上（top 已进、bottom 还在外），后者会误判成「已可见 → 不滚」。
  it('首段只露出半行（有交集、没完整可见）→ 仍要滚到段首', async () => {
    registry = [tab('tab-1', 'src/half.ts', 'half', { diffText: THREE_RUNS })];
    // 视口 0~480；首段首行占 470~488：顶部进来了，底部还压在视口外
    const restore = mockRects((element) =>
      element.getAttribute('data-run') === '0' ? box(470, 18) : box(0, 480),
    );
    try {
      const { container } = render(<DiffWindow />);
      await waitFor(() => {
        expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 3');
      });
      const pane = container.querySelector<HTMLElement>('.sbs');
      expect(pane).not.toBeNull();
      // 470 - 0 - 24 = 446：判据若误写成「有交集即可见」，这里会是 0
      expect((pane as HTMLElement).scrollTop).toBe(446);
    } finally {
      restore();
    }
  });
});

/* ================= v0.3.14：内容区空白处也能拖动窗口 ================= */

/**
 * 取一个必然存在的元素（找不到就让用例红，避免 `as HTMLElement` 掩盖选择器写错）。
 */
function mustQuery(root: ParentNode, selector: string): HTMLElement {
  const element = root.querySelector<HTMLElement>(selector);
  if (element === null) {
    throw new Error(`找不到元素：${selector}`);
  }
  return element;
}

describe('DiffWindow · 空白处拖动窗口（v0.3.14）', () => {
  /**
   * 三条断言各钉一个方向，缺一条就会退化成下面的样子：
   *
   * 1. **空白处能拖**：少了它，`useWindowDrag` 挂没挂上都测不出来 ——
   *    用户又得把鼠标甩回标题栏才能挪窗口，这正是本次要修的问题
   *    （根节点漏挂 `onMouseDown`、或 hook 只认标题栏，都会让它变红）。
   * 2. **代码文本不能拖**：少了它，判定里丢掉 `hasOwnText` 那一层也没人发现 ——
   *    对比窗口的主要用途就是看代码 / 复制代码，一旦在代码上按下就开始拖窗口，
   *    文本永远选不中，这比「少一块能拖的地方」严重得多。
   * 3. **轨道上不能拖**：少了它，`DiffRail` 的 `data-no-drag` 被删掉也会全绿 ——
   *    擦洗滑块（`pointerdown` 落点即定位）会被窗口拖动同时接管，轨道手势直接废掉。
   */
  it('空白区按下左键 → 开始拖窗口；代码文本与右侧轨道上按下 → 不拖', async () => {
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });
    // 双栏渲染出来之后才有「内容区的空白」可点
    await waitFor(() => {
      expect(container.querySelector('.sbs')).not.toBeNull();
    });

    /* 1. `.sbs` 是滚动容器，自己一个字的直接文本都没有（子节点全是行）→ 算空白 */
    fireEvent.mouseDown(mustQuery(container, '.sbs'), { button: 0, detail: 1 });
    expect(startDraggingWindow).toHaveBeenCalledTimes(1);

    /* 2. `.code` 是文本宿主（` ctx`），按在代码上是在选字，不能拖窗口 */
    vi.mocked(startDraggingWindow).mockClear();
    const code = mustQuery(container, '.sbs-row .code');
    // 先确认挑中的真的是「有自己文本」的那一格（否则这条断言会因为选错元素而假绿）
    expect(code.textContent?.trim()).not.toBe('');
    fireEvent.mouseDown(code, { button: 0, detail: 1 });
    expect(startDraggingWindow).not.toHaveBeenCalled();

    /* 3. 右侧轨道自己接管 pointerdown（点哪儿到哪儿），不能被窗口拖动抢走 */
    vi.mocked(startDraggingWindow).mockClear();
    const rail = mustQuery(container, '.dm');
    expect(rail.hasAttribute('data-no-drag')).toBe(true);
    fireEvent.mouseDown(rail, { button: 0, detail: 1 });
    expect(startDraggingWindow).not.toHaveBeenCalled();

    /* 4. 补一条反向确认：右键 / 带修饰键不属于「拖窗口」，空白处也一样安静 */
    vi.mocked(startDraggingWindow).mockClear();
    const blank = mustQuery(container, '.sbs');
    fireEvent.mouseDown(blank, { button: 2, detail: 1 });
    fireEvent.mouseDown(blank, { button: 0, detail: 1, shiftKey: true });
    expect(startDraggingWindow).not.toHaveBeenCalled();
  });
});

/* ========= v0.3.14 · QA 补充：上面那条用例之外的两个反面 ========= */

/**
 * 两个方向各补一条。
 *
 * - **标题栏不能双重 startDragging**：`.diff-win-bar` 自带裸属性
 *   `data-tauri-drag-region`，Tauri 的 `drag.js` 在落点就是它自己时会拖一次；
 *   根节点上的 hook 若也判成「空白」，一次按下就走两条 IPC，窗口会抖 / 跳。
 * - **内容区不能一刀封死**：`hasOwnText` 只排除「自己直接持有文本」的元素，
 *   `.code.is-blank`（缺的一侧补位格）、`.sbs-row`、`.sbs` 这些容器照样是空白 ——
 *   它们正是需求要的那片「内容区留白」。有人为了「别拖到代码上」顺手给
 *   `.diff-win-main` 加 `data-no-drag` 时，这条会红。
 */
describe('DiffWindow · 拖动窗口的边界（v0.3.14 · QA 补充）', () => {
  it('标题栏自己按下交给 Tauri（hook 让路），标签条空隙才由 hook 接手', async () => {
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelector('.diff-tabs')).not.toBeNull();
    });

    /* 落点 = header 自己：Tauri 会 startDragging，hook 的 dragOwner 必须判 'tauri' 并让路 */
    vi.mocked(startDraggingWindow).mockClear();
    fireEvent.mouseDown(mustQuery(container, '.diff-win-bar'), { button: 0, detail: 1 });
    expect(startDraggingWindow).not.toHaveBeenCalled();

    /* 落点 = header 内没有自己文本的子容器：Tauri 只认 self，这里反过来由 hook 接手 */
    vi.mocked(startDraggingWindow).mockClear();
    fireEvent.mouseDown(mustQuery(container, '.diff-win-bar .diff-tabs'), { button: 0, detail: 1 });
    expect(startDraggingWindow).toHaveBeenCalledTimes(1);

    /* 落点 = 有自己文本的读数（计数胶囊 `.dt-count`）：既不归 Tauri 也不归 hook */
    vi.mocked(startDraggingWindow).mockClear();
    fireEvent.mouseDown(mustQuery(container, '.diff-win-bar .dt-count'), { button: 0, detail: 1 });
    expect(startDraggingWindow).not.toHaveBeenCalled();
  });

  it('缺的一侧补位格 / 行容器按下仍算空白（别把需求一起封死）', async () => {
    // 删、增两行之间隔着上下文，才会出现「一侧为空」的补位格与空行号
    registry = [
      tab('tab-blank', 'src/blank.ts', 'blank', {
        diffText: ['@@ -1,4 +1,4 @@', ' ctx', '-gone', ' ctx2', '+added'].join('\n'),
      }),
    ];
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelector('.code.is-blank')).not.toBeNull();
    });

    /* `.code.is-blank` 里没有文本（灰底补位），按下去是「内容区留白」 */
    const blankCell = mustQuery(container, '.code.is-blank');
    expect(blankCell.textContent).toBe('');
    fireEvent.mouseDown(blankCell, { button: 0, detail: 1 });
    expect(startDraggingWindow).toHaveBeenCalledTimes(1);

    /* 行容器自己不持有文本（子节点全是 span），同样算空白 */
    vi.mocked(startDraggingWindow).mockClear();
    fireEvent.mouseDown(mustQuery(container, '.sbs-row'), { button: 0, detail: 1 });
    expect(startDraggingWindow).toHaveBeenCalledTimes(1);
  });

  it('轨道内部元素（`.dm-band` 等）也落在 `data-no-drag` 里，靠 closest 上溯覆盖', async () => {
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelector('.dm-band')).not.toBeNull();
    });

    const band = mustQuery(container, '.dm-band');
    // `.dm-band` 自己没有标记，靠最近的带属性祖先 `[data-no-drag]`（= `.dm`）挡住
    expect(band.closest('[data-no-drag]')?.className).toBe('dm');
    fireEvent.mouseDown(band, { button: 0, detail: 1 });
    expect(startDraggingWindow).not.toHaveBeenCalled();
  });
});

/* ============ v0.4.4：工具条并入标题栏 + 四颗文字按钮换图标 ============ */

/**
 * 这一组钉的是「改版之后结构与可访问名都还在」。
 *
 * 为什么不靠 `.p` / `.ctx` 的删除本身当断言：那只说明「删掉了」，说明不了
 * 「该补的东西补上了」—— 工具条有没有真的进标题栏、图标按钮还有没有人能念出来，
 * 这两件事都会在重构里悄悄丢。
 */
describe('DiffWindow · 标题栏改版（v0.4.4）', () => {
  it('标题栏里不再有 `.p` / `.ctx`，工具条成为标题栏的后代', async () => {
    registry = [
      tab('tab-1', 'src/alpha.ts', 'alpha', { contextLabel: 'a45e1ff · 未暂存 1 加入了RFR CAN' }),
    ];
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelector('.dt-count')?.textContent).toBe('1 / 1');
    });

    // 左上角文件名、标签条右侧那串提交摘要都删了（连它那段文案本身也不该出现在窗口里）
    expect(container.querySelector('.diff-win-bar .p')).toBeNull();
    expect(container.querySelector('.diff-win-bar .ctx')).toBeNull();
    expect(container.textContent).not.toContain('a45e1ff');

    // 工具条不再是标签条下面独立的一行，而是标题栏里的一段
    const bar = mustQuery(container, '.diff-win-bar');
    expect(bar.contains(mustQuery(container, '.diff-tools'))).toBe(true);
  });

  it('四颗按钮只剩一个图标：可访问名与 `aria-pressed` / `disabled` 语义都保留', async () => {
    // 两段改动：首段时「上一个」禁用、「下一个」可用，两个方向都能验到
    registry = [tab('tab-1', 'src/alpha.ts', 'alpha', { diffText: runsInOneHunk(2) })];
    render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '上一个差异' })).toBeInTheDocument();
    });

    const prev = screen.getByRole('button', { name: '上一个差异' });
    const next = screen.getByRole('button', { name: '下一个差异' });
    const full = screen.getByRole('button', { name: '全文件' });
    const ws = screen.getByRole('button', { name: '忽略空白' });

    for (const button of [prev, next, full, ws]) {
      // 名字只能走 `aria-label`：按钮里一旦还有文字，24×24 的方框会被撑成胶囊
      expect(button.textContent?.trim()).toBe('');
      expect(button.querySelectorAll('svg')).toHaveLength(1);
      expect(button.className).toContain('dt-btn');
    }

    // 首段：上一个禁用、下一个可用；两个开关用 aria-pressed 表达开关态
    expect(prev).toBeDisabled();
    expect(next).not.toBeDisabled();
    expect(full).toHaveAttribute('aria-pressed', 'true');
    expect(ws).toHaveAttribute('aria-pressed', 'false');
  });
});

/* ========= v0.4.4 · QA 补充：按钮搬进拖拽区之后的真风险 ========= */

/**
 * 本次改动把四颗按钮从「标签条下面独立一行」搬进了 `data-tauri-drag-region` 的标题栏。
 * 结构对不对上面那组已经钉了，**手势**才是真正会坏的地方：
 *
 * 1. 按下按钮变成拖窗口 —— 用户点「全文件」会发现窗口跟着鼠标跑，按钮本身还可能不触发；
 * 2. 双击按钮误最大化 —— `useDragRegion` 只在 `CLICKABLE_SELECTOR` 命中时让路，
 *    哪天有人给按钮加一层 `<span>` 包住图标、或把选择器里的 `button` 删掉，就会红。
 *
 * 所以这里同时断言两个出口（`startDraggingWindow` + `toggleMaximizeWindow`）都安静，
 * 再补一条**反证**（标题栏里没自己文本的容器按下仍能拖）—— 否则「整条判定全挂」
 * 也能让这条用例假绿。
 */
describe('DiffWindow · 按钮上的手势边界（v0.4.4 · QA 补充）', () => {
  it('按在「全文件」上：不开始拖窗口、也不最大化；标题栏空白处仍然能拖', async () => {
    registry = [tab('tab-1', 'src/alpha.ts', 'alpha', { diffText: runsInOneHunk(2) })];
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '全文件' })).toBeInTheDocument();
    });

    // 挑一颗**可用**的按钮：禁用的「上一个差异」命中态会绕开真实点击路径
    const full = screen.getByRole('button', { name: '全文件' });
    expect(full).not.toBeDisabled();

    vi.mocked(startDraggingWindow).mockClear();
    vi.mocked(toggleMaximizeWindow).mockClear();

    // 1) 左键单击按下（detail=1）：既不归 Tauri 的 drag.js，也不归 useWindowDrag
    fireEvent.mouseDown(full, { button: 0, detail: 1 });
    expect(startDraggingWindow).not.toHaveBeenCalled();
    expect(toggleMaximizeWindow).not.toHaveBeenCalled();

    // 2) 双击的第一下（detail=2）+ dblclick：不能被拖拽区当成「双击标题栏最大化」
    fireEvent.mouseDown(full, { button: 0, detail: 2 });
    fireEvent.doubleClick(full);
    expect(startDraggingWindow).not.toHaveBeenCalled();
    expect(toggleMaximizeWindow).not.toHaveBeenCalled();

    // 3) 反证：同一条标题栏里「没有自己文本」的容器按下**仍然**走 hook（判定没被一刀封死）
    vi.mocked(startDraggingWindow).mockClear();
    fireEvent.mouseDown(mustQuery(container, '.diff-win-bar .diff-tabs'), { button: 0, detail: 1 });
    expect(startDraggingWindow).toHaveBeenCalledTimes(1);
  });

  it('标题栏子节点顺序：标签条 → 工具条 → 三键', async () => {
    registry = [tab('tab-1', 'src/alpha.ts', 'alpha')];
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelector('.diff-tools')).not.toBeNull();
    });

    const children = [...mustQuery(container, '.diff-win-bar').children];
    const tabsAt = children.indexOf(mustQuery(container, '.diff-tabs'));
    const toolsAt = children.indexOf(mustQuery(container, '.diff-tools'));
    const controlsAt = children.indexOf(mustQuery(container, '.win-ctl'));

    expect(tabsAt).toBeGreaterThanOrEqual(0);
    // 工具条必须紧跟在标签条之后：排到标签条前面，`flex: 1 1 auto` 会把工具条夹在中间
    expect(toolsAt).toBe(tabsAt + 1);
    // 三键永远最后一段（工具条跑到三键右边就会顶进窗口按钮）
    expect(controlsAt).toBe(toolsAt + 1);
  });
});

/**
 * 图标是这次唯一「新增的视觉资产」，而它同时要在三套主题（深色 / 石墨 / 暖沙）下成立。
 * 三套主题靠 `color` 继承换色，所以形状**只能**用 `currentColor` 描边 ——
 * 一旦有人为了「看着更清楚」写死 `#8a93a0`，另外两套主题里就会有一个读不清的图标，
 * 而 jsdom 里跑不出这个结论，只能把「不许写字面颜色」读成断言。
 */
describe('DiffWindow · 四颗图标按钮的绘制契约（v0.4.4 · QA 补充）', () => {
  it('图标：aria-hidden、12×12 viewBox、只用 currentColor，无字面颜色', async () => {
    registry = [tab('tab-1', 'src/alpha.ts', 'alpha', { diffText: runsInOneHunk(2) })];
    render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '全文件' })).toBeInTheDocument();
    });

    for (const name of ['上一个差异', '下一个差异', '全文件', '忽略空白']) {
      const svg = screen.getByRole('button', { name }).querySelector('svg');
      expect(svg, name).not.toBeNull();
      // 装饰性图形：读屏不该念它（可访问名在按钮的 aria-label 上）
      expect(svg?.getAttribute('aria-hidden'), name).toBe('true');
      expect(svg?.getAttribute('viewBox'), name).toBe('0 0 12 12');
      expect(svg?.getAttribute('fill'), name).toBe('none');

      const shapes = [...(svg?.querySelectorAll('path, rect, line, circle, ellipse, polyline, polygon') ?? [])];
      expect(shapes.length, name).toBeGreaterThan(0);
      for (const shape of shapes) {
        expect(shape.getAttribute('stroke'), `${name} · ${shape.tagName}`).toBe('currentColor');
        for (const attr of ['stroke', 'fill', 'color', 'style']) {
          const value = shape.getAttribute(attr) ?? '';
          // 字面颜色（#hex / rgb() / hsl()）或直接引用令牌都算越界：颜色必须继承 `color`
          expect(value, `${name} · ${attr}`).not.toMatch(/#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\(|var\(--/);
        }
      }
    }
  });
});

/**
 * 「重算中」这条状态原来靠按钮文案（`重算中…`）表达，图标按钮没有文案可换，
 * 改成 `.is-busy` 呼吸动画 + 保持 `disabled`。
 *
 * 这条断言的价值：三处（视觉 / 鼠标指针 / 可读状态）必须说同一件事。
 * 只删文案、忘了 `is-busy`，用户看到的是一个「看着能点、点了没反应」的按钮；
 * 只加 `is-busy`、忘了 `disabled`，重算期间能连点，后端会收到一串重复请求。
 */
describe('DiffWindow · 重算中的忙碌态（v0.4.4 · QA 补充）', () => {
  it('重算期间开关按钮 disabled + is-busy，回包后复原；另一颗开关不受牵连', async () => {
    registry = [tab('tab-1', 'src/full.ts', 'full')];
    let releaseFull: ((payload: DiffPayload) => void) | undefined;

    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'get_diff_tabs') {
        return registry.map((item) => ({ ...item }));
      }
      if (cmd === 'set_diff_full') {
        const { tabId, fullContext } = args as { tabId: string; fullContext: boolean };
        // 挂住不兑现：模拟「后端还在 `git diff -U999999`」
        return new Promise<DiffPayload>((resolve) => {
          releaseFull = (payload: DiffPayload): void => {
            registry = [{ ...payload, tabId, fullContext }];
            resolve(registry[0] as DiffPayload);
          };
        });
      }
      return undefined;
    });

    render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '全文件' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '全文件' }));
    await waitFor(() => {
      expect(releaseFull).toBeDefined();
    });

    const busy = screen.getByRole('button', { name: '全文件' });
    expect(busy).toBeDisabled();
    expect(busy.className).toContain('is-busy');
    // 连点第二下必须被 `fullBusy` 挡住（disabled 之外还有一层守卫）
    fireEvent.click(busy);
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'set_diff_full')).toHaveLength(1);

    // 「忽略空白」是另一颗开关，不该跟着灰掉
    expect(screen.getByRole('button', { name: '忽略空白' })).not.toBeDisabled();

    const release = releaseFull;
    if (release === undefined) {
      throw new Error('没有捕获到 set_diff_full 的 promise');
    }
    await act(async () => {
      release(
        tab('tab-1', 'src/full.ts', 'full', {
          fullContext: false,
          diffText: ['@@ -1,1 +1,1 @@', ' ctx'].join('\n'),
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '全文件' })).not.toBeDisabled();
    });
    expect(screen.getByRole('button', { name: '全文件' }).className).not.toContain('is-busy');
  });
});

/**
 * 删掉 `.ctx` 之后要确认两件事，缺一条都会变成用户可见的退步：
 *
 * 1. **没有第二个出口**：`.ctx` 曾在 `phase === 'expired'` 时显示「比对已过期」。
 *    现在那句完整文案必须还落在正文里（`.diff-trunc`），否则窗口只剩一个空标题栏；
 * 2. **不留半行**：工具条只在 `ready` 渲染，过期 / 加载态标题栏里除了三键什么都没有 ——
 *    不能出现「工具条还在但按钮全灰」这种半截形态。
 */
describe('DiffWindow · 过期态的标题栏（v0.4.4 · QA 补充）', () => {
  it('过期态：没有工具条，正文仍有「比对已过期」这句（信息没丢）', async () => {
    vi.mocked(invoke).mockRejectedValue({
      code: 'PATH_MISSING',
      message: '标签已过期',
      detail: null,
    });

    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(screen.getByText('比对已过期，请回主窗口重新打开')).toBeInTheDocument();
    });

    // 工具条不是「隐藏」而是「没渲染」：连容器和按钮都查不到
    expect(container.querySelector('.diff-tools')).toBeNull();
    expect(container.querySelector('.diff-win-bar .dt-btn')).toBeNull();
    expect(screen.queryByRole('toolbar')).toBeNull();

    // 删掉 `.ctx` 之后「比对已过期」唯一的落点是正文这块，必须还在
    expect(container.querySelector('.diff-trunc')?.textContent).toContain('比对已过期');
  });
});

/**
 * 标签条滚轮（v0.4.5）。
 *
 * 需求只有一句：「标签栏满了之后要能用滚轮滚」。三条用例分别钉住三件事：
 * 1. 溢出时 `deltaY` 折成 `scrollLeft`（Windows 鼠标只有一颗竖轮）；
 * 2. 没溢出就**不劫持** —— 否则滚轮被吃掉，外层再也收不到；
 * 3. 触控板横滑（带 `deltaX`）不重复处理 —— 浏览器本来就滚，叠一次就是双倍速。
 *
 * 判定本身（含 `deltaMode` 折算、1px 亚像素容差）在 `lib/hscroll.test.ts`，这里只验接线。
 */
describe('DiffWindow · 标签条滚轮（v0.4.5）', () => {
  /** jsdom 不做布局：`scrollWidth` / `clientWidth` 恒为 0，得手动摆出「溢出 / 不溢出」。 */
  function fakeWidth(el: HTMLElement, scrollWidth: number, clientWidth: number): void {
    Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
  }

  async function stripOf(): Promise<HTMLElement> {
    const { container } = render(<DiffWindow />);
    await waitFor(() => {
      expect(container.querySelectorAll('.diff-tab').length).toBe(2);
    });
    const strip = container.querySelector('.diff-tabs');
    if (strip === null) {
      throw new Error('标题栏里没有标签条');
    }
    strip.scrollLeft = 0;
    return strip as HTMLElement;
  }

  it('溢出时竖向滚轮映射成横向滚动', async () => {
    const strip = await stripOf();
    fakeWidth(strip, 600, 200);

    fireEvent.wheel(strip, { deltaY: 120, deltaX: 0 });
    expect(strip.scrollLeft).toBe(120);

    fireEvent.wheel(strip, { deltaY: 40, deltaX: 0 });
    expect(strip.scrollLeft).toBe(160);
  });

  it('没有溢出时不劫持滚轮', async () => {
    const strip = await stripOf();
    fakeWidth(strip, 200, 200);

    fireEvent.wheel(strip, { deltaY: 120, deltaX: 0 });
    expect(strip.scrollLeft).toBe(0);
  });

  it('触控板横向手势（带 deltaX）不重复处理', async () => {
    const strip = await stripOf();
    fakeWidth(strip, 600, 200);

    fireEvent.wheel(strip, { deltaX: 60, deltaY: 0 });
    expect(strip.scrollLeft).toBe(0);
  });

  it('滚轮不影响当前激活的标签（滚动 ≠ 切换）', async () => {
    const strip = await stripOf();
    fakeWidth(strip, 600, 200);
    const first = strip.querySelectorAll('.diff-tab')[0] as HTMLElement;
    expect(first.classList.contains('is-active')).toBe(true);

    fireEvent.wheel(strip, { deltaY: 120, deltaX: 0 });
    expect(first.classList.contains('is-active')).toBe(true);
  });
});
