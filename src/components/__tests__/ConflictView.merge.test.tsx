// @vitest-environment jsdom
/**
 * 冲突视图（按 `prototype/merge-branch.html` 重做之后）。
 *
 * 覆盖三件事：
 * 1. **两行工具栏**：文件条只管「这份文件」（保存态、整份取某侧、标记、跳下一个），
 *    导航条只管「怎么看 + 跳到哪」（块视图|编辑全文、待决定 N / 共 M、↑↓、撤销重做）；
 * 2. **竖排着色块**：`<<<<<<<` → 动作行 → 当前侧（绿）→ `=======` → 传入侧（蓝）→ `>>>>>>>`，
 *    来源行带「分支名（角色）+ 作者 + 时间 + hash」；拿不到 tip 时只写角色，不编造；
 * 3. **变基等中间态绝不套用分支名**（ours/theirs 的语义是反的，套上去会把关系说反）。
 *
 * 断言尽量钉在结构与文案上，而不是「有没有这个类」——
 * 这几条用例真正要挡的是回归：按钮文案退回「取本地」、来源行丢掉时间、整份动作只改到
 * 第一块（正序替换的偏移错位）、↓ 不滚、编辑态切不回来。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { invokeMock, installMockGit } from '../../test/gitMock';
import { ConflictView } from '../ConflictView';
import { TooltipLayer } from '../Tooltip';
import { parseBlocks } from '../../lib/conflict';
import { useAppStore } from '../../store';
import type { Branch, ConflictVersions, OpState, RepoSnapshot } from '../../lib/types';

const REPO = 'D:/a';

/** `mergingOpState` 的两个尖端（与 `gitMock` 里的假数据逐字段一致）。 */
const OURS_TIP = { hash: '33f3dc7', author: 'Jane.Doe', date: '2026-07-15T14:09:43+08:00' };
const THEIRS_TIP = { hash: 'c94feb1', author: 'Jane.Doe', date: '2026-07-14T09:31:05+08:00' };

function branch(name: string): Branch {
  return {
    name,
    isRemote: false,
    commitHash: '9b43b16aa',
    upstream: null,
    ahead: 0,
    behind: 0,
    isCurrent: true,
  };
}

function repoOf(): RepoSnapshot {
  return {
    path: REPO,
    name: 'repo-a',
    gitVersion: 'git version test',
    currentBranch: 'main',
    detached: false,
    headHash: '9b43b16',
    ahead: 0,
    behind: 0,
    hasRemote: true,
    remotes: ['origin'],
    remoteUrls: {},
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: false,
    changeCount: 1,
  };
}

/**
 * 「仓库停在合并中间」。
 *
 * **不用 `gitMock.mergingOpState`**：它给的是 `from: 'feat'`，而原型与产品里
 * 用户看到的是完整分支名（`feat/user-profile`）—— 名字长度会直接影响工具条的换行与
 * 截断，用例里必须用真实形状。tip 仍取 `gitMock` 的那两份假数据（后端形状一致）。
 */
function mergeStateOf(paths: string[], extra: Partial<OpState> = {}): OpState {
  return {
    kind: 'merging',
    from: 'feat/user-profile',
    onto: 'main',
    oursTip: OURS_TIP,
    theirsTip: THEIRS_TIP,
    step: null,
    files: paths.map((path) => ({
      path,
      code: 'UU',
      baseExists: true,
      oursExists: true,
      theirsExists: true,
      binary: false,
      resolved: false,
    })),
    supports: { continueOp: true, abortOp: true, skipOp: false },
    unresolved: paths.length,
    ...extra,
  };
}

function mergeState(extra: Partial<OpState> = {}): OpState {
  return mergeStateOf(['src/a.txt'], extra);
}

/** 一个冲突文件的文本（单块，与 `gitMock` 的默认答案同形但能改内容）。 */
const ONE_BLOCK = '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feat\n';

/**
 * 两块的文件。
 *
 * 「使用 <分支> 版本」的倒序替换只有**多块**才验得出来：正序替换时第二块会拿第一块
 * 之前的偏移去切，单块文件永远正确。所以这条用例的文件必须是两块。
 */
const TWO_BLOCKS = [
  'top',
  '<<<<<<< HEAD',
  'mine-1',
  '=======',
  'theirs-1',
  '>>>>>>> feat/user-profile',
  'mid',
  '<<<<<<< HEAD',
  'mine-2',
  '=======',
  'theirs-2',
  '>>>>>>> feat/user-profile',
  'end',
  '',
].join('\n');

/**
 * 让假后端按给定文本作答，并记下每次 `save_resolution` 的内容。
 *
 * `installMockGit` 只提供一份固定的冲突文本；多块 / 空段这些形状得自己喂。
 * 其它命令仍然转交给 `installMockGit` 装好的实现（store 的收尾动作还在用）。
 */
function serveConflict(state: OpState, result: string): void {
  /* 装好的实现签名是 `invoke` 的泛型签名，这里统一收成「命令名 + 入参」两参形式 */
  const base = invokeMock.getMockImplementation() as
    | ((cmd: string, args?: unknown) => unknown)
    | undefined;
  const saved: string[] = [];
  /** 每次写盘带了没带 `mark=true`（自动标记就是靠它，不需要第二次 IPC）。 */
  const marks: boolean[] = [];
  invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
    const record = (args ?? {}) as Record<string, unknown>;
    if (cmd === 'read_conflict_versions') {
      const versions: ConflictVersions = {
        path: String(record['filePath'] ?? ''),
        base: null,
        ours: null,
        theirs: null,
        result,
        binary: false,
        blocks: parseBlocks(result),
      };
      return versions;
    }
    if (cmd === 'save_resolution') {
      saved.push(String(record['content'] ?? ''));
      marks.push(record['mark'] === true);
      return state;
    }
    /*
     * `git add` 之后那个路径就从 `git ls-files -u` 里消失了 —— 真实后端也是如此
     * （`get_op_state` 只报未解决项）。mock 必须照着做，否则「标记后按钮要变
     * 取消标记」这条永远测不出来。
     */
    if (cmd === 'mark_resolved') {
      const path = String(record['filePath'] ?? '');
      return {
        ...state,
        files: state.files.filter((file) => file.path !== path),
        unresolved: Math.max(0, state.unresolved - 1),
      };
    }
    if (cmd === 'mark_unresolved') {
      return state;
    }
    return base === undefined ? undefined : base(cmd, args);
  });
  lastSaved = saved;
  lastMarked = marks;
}

/** 最近一次 `serveConflict` 记下的写盘内容（按顺序）。 */
let lastSaved: string[] = [];
/** 每次写盘是否携带 `mark=true`。 */
let lastMarked: boolean[] = [];

function boot(op: OpState): void {
  useAppStore.setState({
    openTabs: [REPO],
    activeTab: REPO,
    repo: repoOf(),
    branches: { local: [branch('main')], remote: [], tags: [] },
    opState: op,
    view: 'conflict',
    overlay: null,
    busy: null,
    toasts: [],
    status: null,
  });
}

/** jsdom 没有实现 `scrollIntoView`：装上就能顺便看清「滚的是哪一块」。 */
let scrolled: Element[] = [];

beforeEach(() => {
  installMockGit({});
  lastSaved = [];
  lastMarked = [];
  scrolled = [];
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element): void {
    scrolled.push(this);
  };
});

/** 两个来源行（当前侧 / 传入侧）。 */
function sourceLines(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.cf-chip'));
}

describe('竖排冲突块 · 来源行', () => {
  it('合并态：两侧各有「分支（角色）+ 作者 + 时间 + hash」，箭头一 → 一 ↔', async () => {
    serveConflict(mergeState(), ONE_BLOCK);
    boot(mergeState());
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-blk')).not.toBeNull();
    });

    const chips = sourceLines();
    expect(chips.length).toBe(2);

    const ours = chips[0] as HTMLElement;
    expect(ours.querySelector('b')?.textContent).toBe('main（当前更改）');
    expect(ours.querySelector('.who')?.textContent).toBe('Jane.Doe');
    expect(ours.querySelector('.when')?.textContent).toBe('2026-07-15 14:09:43');
    // 当前侧用 `→`（「这条线往这边来」），传入侧用 `↔`
    expect(ours.querySelector('.hash')?.textContent).toBe('→ 33f3dc7');

    const theirs = chips[1] as HTMLElement;
    expect(theirs.querySelector('b')?.textContent).toBe('feat/user-profile（传入的更改）');
    expect(theirs.querySelector('.when')?.textContent).toBe('2026-07-14 09:31:05');
    expect(theirs.querySelector('.hash')?.textContent).toBe('↔ c94feb1');
  });

  it('标记行取原文，不写死 HEAD', async () => {
    serveConflict(mergeState(), '<<<<<<< main\nours\n=======\ntheirs\n>>>>>>> feat/user-profile\n');
    boot(mergeState());
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-mk')).not.toBeNull();
    });
    const marks = Array.from(document.querySelectorAll('.cf-mk')).map((el) => el.textContent);
    expect(marks).toEqual(['<<<<<<< main', '=======', '>>>>>>> feat/user-profile']);
  });

  it('合并但 `op.from` 为空：来源行只剩角色，整份按钮退化成「使用本地 / 传入版本」', async () => {
    serveConflict(mergeState({ from: '' }), ONE_BLOCK);
    boot(mergeState({ from: '' }));
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-blk')).not.toBeNull();
    });
    const chips = sourceLines();
    expect(chips[0]?.querySelector('b')?.textContent).toBe('当前更改');
    expect(chips[1]?.querySelector('b')?.textContent).toBe('传入的更改');
    // tip 是真实数据，照旧显示（丢掉的只是分支名，不是作者时间）
    expect(chips[0]?.querySelector('.hash')?.textContent).toBe('→ 33f3dc7');
    expect(screen.getByRole('button', { name: '使用本地版本' })).not.toBeNull();
    expect(screen.getByRole('button', { name: '使用传入版本' })).not.toBeNull();
    // 不许出现「使用  版本」这种半截（两个空格 = 名字是空串）
    expect(screen.queryByRole('button', { name: /^使用\s+版本$/ })).toBeNull();
  });
});

describe('竖排冲突块 · 动作行', () => {
  it('三个链接按原型顺序排，点「采用当前更改」→ 块收起、内容来自 ours', async () => {
    serveConflict(mergeState(), ONE_BLOCK);
    boot(mergeState());
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-acts')).not.toBeNull();
    });
    const acts = document.querySelector('.cf-acts') as HTMLElement;
    expect(Array.from(acts.querySelectorAll('.cf-act')).map((el) => el.textContent)).toEqual([
      '采用当前更改',
      '采用传入的更改',
      '保留双方更改',
    ]);

    await userEvent.click(screen.getByRole('button', { name: '采用当前更改' }));

    // 收成结果行：块结构（连同标记行、动作行、两侧）整体消失
    await waitFor(() => {
      expect(document.querySelector('.cf-blk')).toBeNull();
    });
    expect(document.querySelector('.cf-acts')).toBeNull();
    expect(screen.queryByText('theirs')).toBeNull();
    // 取的是 ours 的内容，且已经写盘
    expect(document.querySelector('.cf-ctx .code')?.textContent).toBe('ours');
    expect(lastSaved.at(-1)).toBe('ours\n');
  });
});

describe('冲突块 · 变基等中间态绝不套用分支名', () => {
  it('变基：只写「当前更改 / 传入的更改」，按钮是「使用本地 / 传入版本」', async () => {
    /*
     * 变基时 ours 是**目标分支**、theirs 是**被重放的那条提交**，与合并相反。
     * 把 `onto` / `from` 贴在「当前 / 传入」上会把关系说反 —— 用户会照着反的提示做决定。
     * 这些中间态后端也不给 tip（`oursTip` / `theirsTip` 为 null），这里刻意让假数据仍带着
     * merging 的 tip：界面必须自己按 `kind` 掐掉，而不是指望后端清空。
     */
    const state = mergeState({ kind: 'rebasing' });
    serveConflict(state, ONE_BLOCK);
    boot(state);
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-blk')).not.toBeNull();
    });
    const chips = sourceLines();
    expect(chips[0]?.querySelector('b')?.textContent).toBe('当前更改');
    expect(chips[1]?.querySelector('b')?.textContent).toBe('传入的更改');
    // 没有 tip 就一个字段都不补：不许编造作者与时间
    expect(chips[0]?.querySelector('.who')).toBeNull();
    expect(chips[0]?.querySelector('.when')).toBeNull();
    expect(chips[0]?.querySelector('.hash')).toBeNull();

    expect(screen.getByRole('button', { name: '使用本地版本' })).not.toBeNull();
    expect(screen.getByRole('button', { name: '使用传入版本' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: '使用 main 版本' })).toBeNull();
    expect(screen.queryByRole('button', { name: '使用 feat/user-profile 版本' })).toBeNull();
  });

  it('拣选：同样不套用分支名', async () => {
    const state = mergeState({ kind: 'cherryPicking' });
    serveConflict(state, ONE_BLOCK);
    boot(state);
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-blk')).not.toBeNull();
    });
    expect(sourceLines()[0]?.querySelector('b')?.textContent).toBe('当前更改');
    expect(screen.getByRole('button', { name: '使用本地版本' })).not.toBeNull();
  });
});

describe('「使用 <分支> 版本」', () => {
  it('两块文件一次全取 main：两块都变成 ours，且只写盘一次', async () => {
    serveConflict(mergeState(), TWO_BLOCKS);
    boot(mergeState());
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelectorAll('.cf-blk').length).toBe(2);
    });
    await userEvent.click(screen.getByRole('button', { name: '使用 main 版本' }));

    await waitFor(() => {
      expect(document.querySelectorAll('.cf-blk').length).toBe(0);
    });
    // 两块都取了 ours，theirs 一个不剩（正序替换会让第二块留下垃圾）
    expect(document.body.textContent).toContain('mine-1');
    expect(document.body.textContent).toContain('mine-2');
    expect(document.body.textContent).not.toContain('theirs-1');
    expect(document.body.textContent).not.toContain('theirs-2');
    expect(lastSaved).toEqual(['top\nmine-1\nmid\nmine-2\nend\n']);
  });

  it('没有块时禁用（标记已解决后按钮不该还能点）', async () => {
    serveConflict(mergeState(), 'plain text\n');
    boot(mergeState());
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-doc-empty')).toBeNull();
    });
    expect((screen.getByRole('button', { name: '使用 main 版本' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole('button', { name: '使用 feat/user-profile 版本' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

describe('待决定计数与跳转', () => {
  it('计数是「待决定 N / 共 M 冲突」，决定一块后分子减、分母不变', async () => {
    serveConflict(mergeState(), TWO_BLOCKS);
    boot(mergeState());
    render(<ConflictView />);

    await waitFor(() => {
      expect(screen.getByText('待决定 2 / 共 2 冲突')).not.toBeNull();
    });
    await userEvent.click(screen.getAllByRole('button', { name: '采用当前更改' })[0] as HTMLElement);

    // 分母必须留在 2：靠 `blocks.length` 当分母会缩成「共 1 冲突」，等于抹掉用户干过的活
    await waitFor(() => {
      expect(screen.getByText('待决定 1 / 共 2 冲突')).not.toBeNull();
    });
  });

  it('点 ↓ 滚到下一块（第一次是第 1 块，再点是第 2 块）', async () => {
    serveConflict(mergeState(), TWO_BLOCKS);
    boot(mergeState());
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelectorAll('.cf-blk').length).toBe(2);
    });
    const nodes = Array.from(document.querySelectorAll('.cf-blk'));

    await userEvent.click(screen.getByRole('button', { name: '↓' }));
    expect(scrolled.length).toBe(1);
    expect(scrolled[0]).toBe(nodes[0]);

    await userEvent.click(screen.getByRole('button', { name: '↓' }));
    expect(scrolled.length).toBe(2);
    expect(scrolled[1]).toBe(nodes[1]);

    // 走到最后一块就停住：不环绕，否则「还有下一个」是假的
    await userEvent.click(screen.getByRole('button', { name: '↓' }));
    expect(scrolled[2]).toBe(nodes[1]);
  });
});

describe('块视图 | 编辑全文', () => {
  it('点「编辑全文」出现 textarea，点「块视图」回到块结构', async () => {
    serveConflict(mergeState(), ONE_BLOCK);
    boot(mergeState());
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-blk')).not.toBeNull();
    });
    const segButtons = Array.from(document.querySelectorAll('.cf-seg button'));
    expect(segButtons.map((el) => el.textContent)).toEqual(['块视图', '编辑全文']);
    expect(segButtons[0]?.getAttribute('aria-pressed')).toBe('true');

    await userEvent.click(screen.getByRole('button', { name: '编辑全文' }));
    expect(screen.getByRole('textbox', { name: '解决结果' })).not.toBeNull();
    expect(document.querySelector('.cf-blk')).toBeNull();
    expect(document.querySelectorAll('.cf-seg button')[1]?.getAttribute('aria-pressed')).toBe('true');

    await userEvent.click(screen.getByRole('button', { name: '块视图' }));
    await waitFor(() => {
      expect(document.querySelector('.cf-blk')).not.toBeNull();
    });
    expect(screen.queryByRole('textbox', { name: '解决结果' })).toBeNull();
  });
});

describe('左侧文件行 · 两段式', () => {
  it('文件名与元信息分属两段，meta 里含目录 / 类型 / 状态', async () => {
    serveConflict(mergeState(), ONE_BLOCK);
    boot(mergeState());
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-file')).not.toBeNull();
    });
    const row = document.querySelector('.cf-file') as HTMLElement;
    expect(row.querySelector('.cf-file-name')?.textContent).toBe('a.txt');
    expect(row.querySelector('.cf-file-main')).toBeNull();
    const meta = row.querySelector('.cf-file-meta') as HTMLElement | null;
    expect(meta).not.toBeNull();
    expect(meta?.querySelector('.cf-file-dir')?.textContent).toBe('src');
    expect(meta?.querySelector('.cf-kind')?.textContent).toBe('双方修改');
    expect(meta?.querySelector('.cf-state')?.textContent).toBe('未解决');
    const spans = Array.from(row.children).map((el) => el.className);
    expect(spans).toEqual(['cf-file-name', 'cf-file-meta']);
  });

  it('根目录文件：目录段不渲染，也绝不出现 `a.tx` 这种切错的残留', async () => {
    /*
     * 旧实现是 `path.slice(0, path.length - name.length - 1)`：对 `a.txt` 来说
     * `5 - 5 - 1 = -1`，`slice(0, -1)` 得到 `a.tx`。改成按最后一个 `/` 切。
     */
    serveConflict(mergeStateOf(['a.txt']), ONE_BLOCK);
    boot(mergeStateOf(['a.txt']));
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-file')).not.toBeNull();
    });
    const row = document.querySelector('.cf-file') as HTMLElement;
    expect(row.querySelector('.cf-file-name')?.textContent).toBe('a.txt');
    expect(row.querySelector('.cf-file-dir')).toBeNull();
    /*
     * 注意别写成 `not.toContain('a.tx')` —— `'a.txt'` 本身就含 `'a.tx'` 这个子串，
     * 那种断言永远失败且什么也证明不了。
     */
    expect(row.querySelector('.cf-file-meta')?.textContent).toBe('双方修改未解决');
  });

  it('深层路径：目录是最后一段之前的所有层级', async () => {
    serveConflict(mergeStateOf(['src/deep/a.txt']), ONE_BLOCK);
    boot(mergeStateOf(['src/deep/a.txt']));
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-file-dir')).not.toBeNull();
    });
    const row = document.querySelector('.cf-file') as HTMLElement;
    expect(row.querySelector('.cf-file-name')?.textContent).toBe('a.txt');
    expect(row.querySelector('.cf-file-dir')?.textContent).toBe('src/deep');
  });
});

/*
 * 收尾按钮的文案：「继续合并」暗示后面还有一截，而合并一次就结束，说「完成」才准确；
 * 变基 / 拣选是逐条重放，解决完这条还有下一条，必须留「继续」——两边的语义不能互换。
 */
describe('收尾按钮的文案', () => {
  /** 全部文件都标记过，按钮才可点 —— title 才是「动作说明」而不是「还差几个」。 */
  function allResolved(extra: Partial<OpState> = {}): OpState {
    const base = mergeState(extra);
    return {
      ...base,
      unresolved: 0,
      files: base.files.map((file) => ({ ...file, resolved: true })),
    };
  }

  it('合并态是「完成合并」，title 说清会生成提交', async () => {
    serveConflict(allResolved(), ONE_BLOCK);
    boot(allResolved());
    // v0.5：悬停提示改自绘气泡，断言从原生 `title` 改成气泡主行
    render(
      <>
        <ConflictView />
        <TooltipLayer />
      </>,
    );

    const btn = await screen.findByRole('button', { name: '完成合并' });
    expect(btn.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(btn);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent(
        '生成合并提交，结束这次合并',
      );
    });
    expect(screen.queryByText('继续合并')).toBeNull();
  });

  it('变基态仍是「继续变基」，绝不写成「完成」', async () => {
    const state = allResolved({ kind: 'rebasing', step: { index: 2, total: 5, hash: 'abc1234' } });
    serveConflict(state, ONE_BLOCK);
    boot(state);
    render(
      <>
        <ConflictView />
        <TooltipLayer />
      </>,
    );

    const btn = await screen.findByRole('button', { name: '继续变基' });
    expect(btn.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(btn);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('继续变基');
    });
    expect(screen.queryByText('完成变基')).toBeNull();
  });
});

/*
 * 两条「用户提出的手感问题」的护栏：
 * 1. 把最后一块解决完，文件里已经没有标记了 —— 还要再点一次「标记为已解决」纯属多余，
 *    而且忘了点就永远点不动「完成合并」；
 * 2. 合并完成之后历史列表不刷新 —— 用户看到「已完成」，却找不到那条合并提交。
 */
describe('收尾手感', () => {
  it('最后一块解决完：写盘直接带 mark=true，不需要第二次 IPC', async () => {
    serveConflict(mergeState(), ONE_BLOCK);
    boot(mergeState());
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-acts')).not.toBeNull();
    });
    await userEvent.click(screen.getByRole('button', { name: '采用当前更改' }));

    await waitFor(() => {
      expect(lastMarked.at(-1)).toBe(true);
    });
    // 一次写盘把「写文件 + git add」都做完，没有额外的 mark_resolved 往返
    expect(lastSaved).toEqual(['ours\n']);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'mark_resolved')).toBe(false);
    expect(
      useAppStore.getState().toasts.some((t) => t.title.includes('已自动标记为已解决')),
    ).toBe(true);
  });

  it('本来就没有标记的文件，不会被顺手标成已解决', async () => {
    serveConflict(mergeState(), 'plain text\n');
    boot(mergeState());
    render(<ConflictView />);

    await userEvent.click(await screen.findByRole('button', { name: '编辑全文' }));
    const area = screen.getByRole('textbox', { name: '解决结果' });
    await userEvent.type(area, 'x');

    await waitFor(() => expect(lastSaved.length).toBeGreaterThan(0), { timeout: 2000 });
    expect(lastMarked.every((marked) => marked === false)).toBe(true);
  });

  it('完成合并后：历史 / refs / 工作区状态一起刷新', async () => {
    const reloadLog = vi.fn(async () => {});
    const reloadRefs = vi.fn(async () => {});
    const refreshStatus = vi.fn(async () => {});
    const applyRepo = vi.fn();

    const allDone = mergeState({
      unresolved: 0,
      files: mergeState().files.map((file) => ({ ...file, resolved: true })),
    });
    serveConflict(allDone, 'ours\n');
    boot(allDone);
    // 收尾后的刷新是 store 动作；换成 spy 才能看清「有没有真的去刷」，而不是被 mock 挡住
    useAppStore.setState({ reloadLog, reloadRefs, refreshStatus, applyRepo });
    render(<ConflictView />);

    await userEvent.click(await screen.findByRole('button', { name: '完成合并' }));

    await waitFor(() => {
      expect(reloadLog).toHaveBeenCalled();
    });
    expect(reloadRefs).toHaveBeenCalled();
    expect(refreshStatus).toHaveBeenCalled();
  });
});

/*
 * 「标记为已解决」曾经可以无限点：标记之后 `git add` 让该路径从 `git ls-files -u`
 * 里消失，`op.files.find` 变 null，界面又判定成未解决，按钮就变回去了。
 * 现在前端自己记一份「已标记」，按钮与「已解决」分组都按它来。
 */
describe('标记为已解决的收尾状态', () => {
  it('标记后按钮变成「取消标记」，不会反复对同一个文件 git add', async () => {
    serveConflict(mergeState(), ONE_BLOCK);
    boot(mergeState());
    render(<ConflictView />);

    await userEvent.click(await screen.findByRole('button', { name: '标记为已解决（git add）' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '取消标记' })).not.toBeNull();
    });
    expect(screen.queryByRole('button', { name: '标记为已解决（git add）' })).toBeNull();
    // 只 add 过一次
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'mark_resolved')).toHaveLength(1);
    // 文件没有凭空消失：已解决分组里还能看到它
    expect(screen.getAllByText('已解决').length).toBeGreaterThan(0);
  });

  it('点「取消标记」会回到未解决状态', async () => {
    serveConflict(mergeState(), ONE_BLOCK);
    boot(mergeState());
    render(<ConflictView />);

    await userEvent.click(await screen.findByRole('button', { name: '标记为已解决（git add）' }));
    await userEvent.click(await screen.findByRole('button', { name: '取消标记' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '标记为已解决（git add）' })).not.toBeNull();
    });
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'mark_unresolved')).toHaveLength(1);
  });
});

/**
 * 全局快捷键只在「非输入态」生效。
 *
 * 这里的撤销栈是「一次写盘 = 一格」，而 textarea 有自己的原生撤销栈；
 * 若全局 handler 不判焦点，用户在编辑框里按 Ctrl+Z 撤掉的是**已经写盘的整段结果**，
 * 按 Esc 会直接把冲突视图关掉。两条都是不可逆的误解。
 */
describe('全局快捷键 · 输入态不抢键', () => {
  it('「编辑全文」框里按 Ctrl+Z / Esc：不改文本、不写盘、不退出冲突视图', async () => {
    const state = mergeState();
    serveConflict(state, ONE_BLOCK);
    boot(state);
    render(<ConflictView />);

    // 先让撤销栈非空：采用一次当前更改（会写盘，并压一条快照）
    await userEvent.click(await screen.findByRole('button', { name: '采用当前更改' }));
    await waitFor(() => {
      expect(lastSaved.length).toBeGreaterThan(0);
    });
    const savesBefore = lastSaved.length;

    await userEvent.click(screen.getByRole('button', { name: '编辑全文' }));
    const area = (await screen.findByLabelText('解决结果')) as HTMLTextAreaElement;
    area.focus();
    const textBefore = area.value;

    fireEvent.keyDown(area, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(area, { key: 'Escape' });
    await waitFor(() => {
      // 视图必须还在冲突页（没被 Esc 关掉）
      expect(useAppStore.getState().view).toBe('conflict');
    });

    expect(area.value).toBe(textBefore);
    expect(lastSaved.length).toBe(savesBefore);
  });
});
