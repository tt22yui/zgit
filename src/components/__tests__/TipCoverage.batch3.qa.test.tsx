// @vitest-environment jsdom
/**
 * 第三批（补迁 10 处 + 4 处收尾）的独立验收 —— QA 补测。
 *
 * 这一轮的重点不是「改动好不好看」，而是**上一轮我报的 10 处漏到底补干净了没有**、
 * 以及补迁之后有没有把「坑 1」（容器气泡顶掉 disabled 子按钮的说明）又带回来。
 *
 * 与工程师那份 `RowTip.memo.test.tsx` 的分工：那份的「反向对照」里同时改了
 * `offDelay`（一个必然变化的基本类型 prop），所以它只证明「探针能测到重渲染」，
 * 不能证明「新造的 `Set` 这一条断言是有效的」。这里补一组**只改一个变量**的
 * 对照（其余 props 全部稳定），把 `new Set` / `new 闭包` 这两条单独钉住。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ChangeList } from '../ChangeList';
import { CommitBox } from '../CommitBox';
import { DirRow, FileRow, type RowPickMods } from '../FileRow';
import { HistoryRow } from '../HistoryList';
import { SettingsModal } from '../SettingsModal';
import { Sidebar } from '../Sidebar';
import { hideTip, TooltipLayer } from '../Tooltip';
import { computeGraph } from '../../lib/graph';
import { cloneDefaults } from '../../lib/prefs';
import type { RefChip } from '../../lib/refs';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import type { Commit, FileStatus } from '../../lib/types';

/* ==================================================================
 * 脚手架
 * ================================================================== */

interface Parts {
  title: string | null;
  t: string;
  d: string;
  c: string;
}

/** 悬停并读回「属性 + 气泡三段」。`title` 一并返回，省得每处单独取一遍。 */
async function hover(el: Element): Promise<Parts> {
  // 气泡是模块级单例：上一条用例没收掉的会被 waitFor 立刻读到（假绿）
  act(() => {
    hideTip();
  });
  fireEvent.mouseOver(el);
  const bubble = await waitFor(() => screen.getByRole('tooltip'), { timeout: 2000 });
  return {
    title: el.getAttribute('title'),
    t: bubble.querySelector('.ti-t')?.textContent ?? '',
    d: bubble.querySelector('.ti-d')?.textContent ?? '',
    c: bubble.querySelector('.ti-c')?.textContent ?? '',
  };
}

/** jsdom 不做布局：`scrollWidth` / `clientWidth` 恒为 0，得手动摆出「截断 / 不截断」。 */
function fakeWidth(el: HTMLElement, scrollWidth: number, clientWidth: number): void {
  Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
}

/** 等过 480ms 的排期窗口：真有 timer 的话这时候早就弹了。 */
async function expectNoTip(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 800));
  expect(screen.queryByRole('tooltip')).toBeNull();
}

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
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
    filter: null,
    q: '',
    msg: '',
    pushAfter: true,
    overlay: null,
    busy: null,
    logLoading: false,
    moreLoading: false,
    statusLoading: false,
    detailLoading: false,
    repoError: null,
    activeFile: null,
    toasts: [],
    pendingStage: null,
    committing: false,
    switching: false,
    switchEpoch: 0,
    switchSeen: 0,
    prefs: cloneDefaults(),
  });
}

beforeEach(() => {
  hideTip();
  resetStore();
});

/* ==================================================================
 * 一、HistoryRow（提交信息只在截断时弹 / 名条 / 当前 / 已丢弃 / chip / +N / hash）
 * ================================================================== */

const FULL_HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

function commitOf(extra: Partial<Commit> = {}): Commit {
  return {
    hash: FULL_HASH,
    shortHash: FULL_HASH.slice(0, 7),
    msg: 'feat: 常态提交',
    author: 'alex',
    authorEmail: 'alex@example.com',
    ts: '2026-11-20T10:00:00+08:00',
    parents: [],
    isMerge: false,
    unpushed: false,
    orphaned: false,
    offChain: false,
    ...extra,
  };
}

const EMPTY: ReadonlySet<string> = new Set<string>();
/** 稳定的空 chip 数组（每次渲染现造数组同样会破 `memo` 的浅比较）。 */
const NO_CHIPS: RefChip[] = [];

/** 渲染一行历史 + 气泡层，返回容器（`HistoryRow` 这一轮为用例导出了）。 */
function renderHistoryRow(
  commit: Commit,
  opts: { chips?: RefChip[]; isHead?: boolean } = {},
): HTMLElement {
  const graph = computeGraph([commit]);
  return render(
    <>
      <HistoryRow
        row={graph[0]!}
        index={0}
        selected={false}
        chips={opts.chips ?? NO_CHIPS}
        timeMode="relative"
        rowHeight={26}
        pushSet={EMPTY}
        orphanedSet={EMPTY}
        prevHash={null}
        offChainSet={EMPTY}
        isHead={opts.isHead ?? false}
        offDelay={0}
        landing={false}
            terminal={null}
        onPick={noop}
        onContext={noop3}
      />
      <TooltipLayer />
    </>,
  ).container;
}

function noop(_hash: string): void {
  /* 本文件只验悬停，不点击 */
}
function noop3(_hash: string, _x: number, _y: number): void {
  /* 同上 */
}

/**
 * 提交信息气泡（2026-12-10 改版）：**只在该行文字被截断时弹**，且只放标题行。
 *
 * 旧版是「行根四档」（已丢弃 / 不在链上 / 未推送 / 「短 sha · 提交信息」）：未推送的
 * 几十行悬停出来全是同一句「已提交，还没推送到上游」，扫历史时既不给信息、还挡住下面
 * 两行。现在状态说明只挂在**能指认状态**的元素上（`已丢弃` 角标、右侧详情的状态一栏），
 * 行根一个气泡都没有。
 */
describe('历史行 · 提交信息气泡（只在被截断时弹）', () => {
  it('行根不挂气泡：行 `title` 属性为 null，悬停也不弹', async () => {
    const container = renderHistoryRow(commitOf());
    const row = container.querySelector('.hist-row') as HTMLElement;
    expect(row.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(row);
    await expectNoTip();
  });

  it('未推送 / 不在链上：行根同样不弹，那句通用话术彻底没有入口', async () => {
    // 两个状态同时为真：旧实现里行根会给「不在链上」那一档，现在哪一档都不给
    const container = renderHistoryRow(commitOf({ unpushed: true, offChain: true }));
    const row = container.querySelector('.hist-row') as HTMLElement;
    fireEvent.mouseOver(row);
    await expectNoTip();
    expect(container.textContent).not.toContain('还没推送到上游');
  });

  it('已丢弃：行根不弹，「已丢弃」角标自己留着 reflog 说明', async () => {
    const container = renderHistoryRow(commitOf({ orphaned: true }));
    const row = container.querySelector('.hist-row') as HTMLElement;
    fireEvent.mouseOver(row);
    await expectNoTip();

    // 状态说明没丢：角标的气泡仍带 reflog 与右键重置（下面「已丢弃角标」那条有全文断言）
    const chip = container.querySelector('.ref.orphaned') as HTMLElement;
    const parts = await hover(chip);
    expect(parts.t).toBe('已丢弃');
    expect(parts.d).toContain('reflog');
  });

  it('没被截断 → 不弹（文字已经看全了，弹出来只是重复一遍）', async () => {
    const container = renderHistoryRow(commitOf());
    const msg = container.querySelector('.msg') as HTMLElement;
    fakeWidth(msg, 240, 240);
    fireEvent.mouseOver(msg);
    await expectNoTip();
  });

  it('被截断 → 弹全文，且只有标题行、没有「短 sha ·」前缀', async () => {
    const container = renderHistoryRow(commitOf({ msg: 'feat: 一段很长的提交信息\n\n正文段落不该出现在气泡里' }));
    const msg = container.querySelector('.msg') as HTMLElement;
    fakeWidth(msg, 900, 240);
    const parts = await hover(msg);
    expect(parts.t).toBe('feat: 一段很长的提交信息');
    expect(parts.t).not.toContain('正文段落');
    expect(parts.t).not.toContain(FULL_HASH.slice(0, 7));
    // 单行气泡，没有说明行 / 命令行
    expect(parts.d).toBe('');
    expect(parts.c).toBe('');
  });

  it('截断时走加宽变体（一行能多放字，折行更少）', async () => {
    const container = renderHistoryRow(commitOf({ msg: 'feat: 一段很长的提交信息' }));
    const msg = container.querySelector('.msg') as HTMLElement;
    fakeWidth(msg, 900, 240);
    await hover(msg);
    expect(screen.getByRole('tooltip').getAttribute('data-wide')).toBe('');
  });

  it('亚像素级的「多出 1px 以内」不算截断（正好铺满的行不该弹）', async () => {
    const container = renderHistoryRow(commitOf());
    const msg = container.querySelector('.msg') as HTMLElement;
    fakeWidth(msg, 240.6, 240);
    fireEvent.mouseOver(msg);
    await expectNoTip();
  });
});

describe('历史行 · 名条 / 当前 / 已丢弃 / chip / +N / hash', () => {
  const MAIN: RefChip = { kind: 'local', name: 'main', label: 'main' };
  const TAG: RefChip = { kind: 'tag', name: 'v1.0.0', label: 'v1.0.0' };

  it('名条：主行是分支名、说明行是「分支」', async () => {
    const container = renderHistoryRow(commitOf(), { chips: [MAIN] });
    const nametag = container.querySelector('.nametag') as HTMLElement;
    expect(nametag.getAttribute('title')).toBeNull();
    const parts = await hover(nametag);
    expect(parts.t).toBe('main');
    expect(parts.d).toBe('分支');
  });

  it('「当前」徽标：气泡是「当前所在提交」', async () => {
    const container = renderHistoryRow(commitOf(), { chips: [MAIN], isHead: true });
    const cur = container.querySelector('.ref.cur') as HTMLElement;
    expect(cur.getAttribute('title')).toBeNull();
    expect((await hover(cur)).t).toBe('当前所在提交');
  });

  it('「已丢弃」角标：只说后果与怎么找回，不复述状态', async () => {
    const container = renderHistoryRow(commitOf({ orphaned: true }));
    const chip = container.querySelector('.ref.orphaned') as HTMLElement;
    expect(chip).not.toBeNull();
    expect(chip.getAttribute('title')).toBeNull();
    const parts = await hover(chip);
    expect(parts.t).toBe('已丢弃');
    expect(parts.d).toContain('30 天后清理');
    expect(parts.d).toContain('重置…到此版本');
    // 「已不在任何分支上」由徽标与主行承担，说明里不再复述（两处文案已合并成一份常量）
    expect(parts.d).not.toContain('已不在任何分支上');
  });

  it('ref chip：被截断时给完整 ref 名；没截断就不弹', async () => {
    const container = renderHistoryRow(commitOf(), { chips: [MAIN, TAG] });
    const tagChip = container.querySelector('.ref.tag') as HTMLElement;
    expect(tagChip).not.toBeNull();
    expect(tagChip.getAttribute('title')).toBeNull();

    // 行里已经看得见全名时弹出来只是重复一遍
    fakeWidth(tagChip, 60, 60);
    act(() => {
      hideTip();
    });
    fireEvent.mouseOver(tagChip);
    await expectNoTip();

    // 被 150px 上限截断时才弹（`.hist-row .m .ref`）
    fakeWidth(tagChip, 200, 60);
    expect((await hover(tagChip)).t).toBe('v1.0.0');
  });

  it('`+N`：气泡是被折叠的名字列表（不是「+N」本身）', async () => {
    const many: RefChip[] = [
      { kind: 'local', name: 'main', label: 'main' },
      { kind: 'local', name: 'dev', label: 'dev' },
      { kind: 'tag', name: 'v1', label: 'v1' },
      { kind: 'tag', name: 'v2', label: 'v2' },
      { kind: 'remote', name: 'origin/feat', label: 'feat' },
    ];
    const container = renderHistoryRow(commitOf(), { chips: many });
    const more = container.querySelector('.ref.more') as HTMLElement;
    expect(more).not.toBeNull();
    expect(more.textContent).toBe('+1');
    expect(more.getAttribute('title')).toBeNull();
    // main 被名条摘走，余下 4 个里前 3 个出 chip，折掉的只有 origin/feat
    expect((await hover(more)).t).toBe('origin/feat');
  });

  it('hash 列：可见是 7 位，气泡是完整 40 位', async () => {
    const container = renderHistoryRow(commitOf());
    const hash = container.querySelector('.hash') as HTMLElement;
    expect(hash.textContent).toBe(FULL_HASH.slice(0, 7));
    expect(hash.getAttribute('title')).toBeNull();
    const parts = await hover(hash);
    expect(parts.t).toBe(FULL_HASH);
    expect(parts.t).toHaveLength(40);
  });
});

/* ==================================================================
 * 二、FileRow / DirRow 的 3 处
 * ================================================================== */

function pickNoop(_mods: RowPickMods): void {
  /* 本文件只验悬停 */
}
function clickNoop(): void {
  /* 同上 */
}

describe('文件行 / 目录行 · 原生 title 已撤，气泡挂在 `.p` 上', () => {
  it('文件行根没有 title；气泡在 `.p` 上，内容来自传入的 title', async () => {
    const { container } = render(
      <>
        <FileRow
          className="chg-row"
          status={'M' as FileStatus}
          path="src/app/a.ts"
          add={1}
          del={0}
          title="src/app/a.ts（单击选中 · 双击比对 · 右键更多）"
          onPick={pickNoop}
        />
        <TooltipLayer />
      </>,
    );
    const row = container.querySelector('.chg-row') as HTMLElement;
    expect(row.getAttribute('title')).toBeNull();
    const path = row.querySelector('.p') as HTMLElement;
    expect(path).not.toBeNull();
    const parts = await hover(path);
    expect(parts.t).toContain('src/app/a.ts');
    expect(parts.t).toContain('双击比对');
  });

  it('「本文件」角标：气泡是「当前历史列表正在看这个文件」，且自己不带 title', async () => {
    const { container } = render(
      <>
        <FileRow
          className="d-file"
          status={'M' as FileStatus}
          path="src/app/a.ts"
          add={0}
          del={0}
          tag
          onPick={pickNoop}
        />
        <TooltipLayer />
      </>,
    );
    const tag = container.querySelector('.tag-scope') as HTMLElement;
    expect(tag).not.toBeNull();
    expect(tag.getAttribute('title')).toBeNull();
    expect((await hover(tag)).t).toBe('当前历史列表正在看这个文件');
  });

  it('目录行根没有 title；气泡是传进来的「展开 / 收起 xxx」', async () => {
    const { container } = render(
      <>
        <DirRow className="chg-dir" name="src" count={3} folded={false} title="收起 src" onClick={clickNoop} />
        <TooltipLayer />
      </>,
    );
    const row = container.querySelector('.list-row') as HTMLElement;
    expect(row.getAttribute('title')).toBeNull();
    expect((await hover(row)).t).toBe('收起 src');
  });
});

/* ==================================================================
 * 三、memo 护栏：只改一个变量，确认探针真的会变色
 * ================================================================== */

describe('memo 护栏的反向对照（只改一个 prop，其余全稳定）', () => {
  it('HistoryRow：只有 pushSet 是新 Set（offDelay 等全不动）→ 必须重渲染', () => {
    const commit = commitOf();
    const graph = computeGraph([commit]);
    let reads = 0;
    Object.defineProperty(commit, 'msg', {
      get: () => {
        reads += 1;
        return 'feat: 计数';
      },
      enumerable: true,
      configurable: true,
    });
    // computeGraph 已经读过一遍（用 parents / hash），清零后再渲染
    reads = 0;

    function Host({ tick }: { tick: number }): ReactElement {
      return (
        <>
          <span data-tick={tick} />
          <HistoryRow
            row={graph[0]!}
            index={0}
            selected={false}
            chips={NO_CHIPS}
            timeMode="relative"
            rowHeight={26}
            /* ← 唯一变量：每次渲染现造一个 Set */
            pushSet={tick === 0 ? EMPTY : new Set<string>()}
            orphanedSet={EMPTY}
            prevHash={null}
            offChainSet={EMPTY}
            isHead={false}
            offDelay={0}
            landing={false}
            terminal={null}
            onPick={noop}
            onContext={noop3}
          />
        </>
      );
    }

    const { rerender } = render(<Host tick={0} />);
    const baseline = reads;
    expect(baseline).toBeGreaterThan(0);
    rerender(<Host tick={1} />);
    // 这条如果不涨，说明探针根本测不到重渲染 —— 那「= baseline」就是空转
    expect(reads).toBeGreaterThan(baseline);
  });

  it('HistoryRow：所有 props 都稳定 → 不重渲染（对照组的对照组）', () => {
    const commit = commitOf();
    const graph = computeGraph([commit]);
    let reads = 0;
    Object.defineProperty(commit, 'msg', {
      get: () => {
        reads += 1;
        return 'feat: 计数';
      },
      enumerable: true,
      configurable: true,
    });
    reads = 0;

    function Host({ tick }: { tick: number }): ReactElement {
      return (
        <>
          <span data-tick={tick} />
          <HistoryRow
            row={graph[0]!}
            index={0}
            selected={false}
            chips={NO_CHIPS}
            timeMode="relative"
            rowHeight={26}
            pushSet={EMPTY}
            orphanedSet={EMPTY}
            prevHash={null}
            offChainSet={EMPTY}
            isHead={false}
            offDelay={0}
            landing={false}
            terminal={null}
            onPick={noop}
            onContext={noop3}
          />
        </>
      );
    }

    const { rerender } = render(<Host tick={0} />);
    const baseline = reads;
    rerender(<Host tick={1} />);
    rerender(<Host tick={2} />);
    expect(reads).toBe(baseline);
  });

  it('FileRow：只有 onPick 是新闭包（其余全稳定）→ 必须重渲染', () => {
    let rowRenders = 0;
    const trailing = (): ReactElement => {
      rowRenders += 1;
      return <span />;
    };

    function Host({ tick }: { tick: number }): ReactElement {
      return (
        <>
          <span data-tick={tick} />
          <FileRow
            className="chg-row"
            status={'M' as FileStatus}
            path="src/a.ts"
            add={0}
            del={0}
            trailing={trailing}
            /* ← 唯一变量：每次渲染一个新闭包（= 把 tip() 当 props 传的同一种破坏） */
            onPick={tick === 0 ? pickNoop : () => undefined}
          />
        </>
      );
    }

    const { rerender } = render(<Host tick={0} />);
    expect(rowRenders).toBe(1);
    rerender(<Host tick={1} />);
    expect(rowRenders).toBeGreaterThan(1);
  });

  it('FileRow：所有 props 稳定 → 不重渲染', () => {
    let rowRenders = 0;
    const trailing = (): ReactElement => {
      rowRenders += 1;
      return <span />;
    };

    function Host({ tick }: { tick: number }): ReactElement {
      return (
        <>
          <span data-tick={tick} />
          <FileRow
            className="chg-row"
            status={'M' as FileStatus}
            path="src/a.ts"
            add={0}
            del={0}
            trailing={trailing}
            onPick={pickNoop}
          />
        </>
      );
    }

    const { rerender } = render(<Host tick={0} />);
    expect(rowRenders).toBe(1);
    rerender(<Host tick={1} />);
    rerender(<Host tick={2} />);
    expect(rowRenders).toBe(1);
  });
});

/* ==================================================================
 * 四、坑 1：行尾 disabled 按钮的气泡不被路径文案顶掉
 * ================================================================== */

describe('变更行 · 行尾按钮 disabled 时仍弹自己的说明', () => {
  let mock: MockGit;

  it('`pendingStage` 非空 → 行尾按钮全 disabled，悬停弹「暂存 / 取消暂存」而不是路径', async () => {
    mock = installMockGit({ files: [change('src/app/a.ts', false)] });
    expect(mock).toBeDefined();
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
      useAppStore.getState().setView('changes');
    });

    const { container } = render(
      <>
        <ChangeList />
        <TooltipLayer />
      </>,
    );
    // 造「别处正在暂存」：`locked = pendingStage !== null`
    await act(async () => {
      useAppStore.setState({ pendingStage: 'src/app/a.ts' });
    });

    const button = container.querySelector('.chg-row .row-act') as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.disabled).toBe(true);

    const parts = await hover(button);
    expect(parts.t).toBe('暂存');
    expect(parts.t).not.toContain('src/app/a.ts');
    expect(parts.title).toBeNull();
    // 按钮自己的可访问名还在（`aria-label="暂存 src/app/a.ts"`）
    expect(button.getAttribute('aria-label')).toBe('暂存 src/app/a.ts');
  });

  it('已暂存的行：disabled 时弹的是「取消暂存」', async () => {
    installMockGit({ files: [change('src/app/a.ts', true)] });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
      useAppStore.getState().setView('changes');
    });

    const { container } = render(
      <>
        <ChangeList />
        <TooltipLayer />
      </>,
    );
    await act(async () => {
      useAppStore.setState({ pendingStage: 'src/app/a.ts' });
    });

    const button = container.querySelector('.chg-row .row-act') as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.disabled).toBe(true);
    expect((await hover(button)).t).toBe('取消暂存');
  });
});

/* ==================================================================
 * 五、三条应修的收尾
 * ================================================================== */

describe('提交按钮 R-6 支 · cmd 两条都得在（分行）', () => {
  it('`.ti-c` 同时含 user.name 与 user.email，且保留换行（不是被折成一行）', async () => {
    installMockGit({ files: [change('src/a.ts', true)], userConfigured: false });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
      useAppStore.getState().setView('changes');
    });

    render(
      <>
        <CommitBox />
        <TooltipLayer />
      </>,
    );
    const button = screen.getByRole('button', { name: '提交' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    const parts = await hover(button);
    expect(parts.t).toBe('提交');
    expect(parts.d).toContain('（R-6）');
    expect(parts.c).toContain('git config --global user.name');
    expect(parts.c).toContain('git config --global user.email');
    // 换行必须真的在（CSS 不是 `pre-wrap` 的话它会被折成空格，等于没补第二条）
    expect(parts.c).toContain('\n');
  });
});

describe('读屏可访问名 · 两处纯图标控件', () => {
  it('侧栏过滤框的清除 × 有名字（清除过滤）', async () => {
    installMockGit({});
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    const { container } = render(
      <>
        <Sidebar />
        <TooltipLayer />
      </>,
    );
    // 过滤框只在侧栏搜索展开时渲染：直接写 store 造出来
    await act(async () => {
      useAppStore.setState({ sideQ: 'ma' });
    });
    const clear = container.querySelector('.sf-clear') as HTMLElement;
    expect(clear).not.toBeNull();
    expect(clear.getAttribute('aria-label')).toBe('清除过滤');
    // 有名字 = 能按 role+name 定位到
    expect(screen.getByRole('button', { name: '清除过滤' })).toBe(clear);
    expect((await hover(clear)).t).toBe('清除过滤');
  });

  it('设置页「提交后立即推送」开关有名字（不是只有 aria-checked）', async () => {
    const { container } = render(
      <>
        <SettingsModal initialSection="commit" />
      </>,
    );
    const sw = container.querySelector('[role="switch"]') as HTMLElement;
    expect(sw).not.toBeNull();
    expect(sw.getAttribute('aria-label')).toBe('提交后立即推送');
    expect(sw.getAttribute('aria-checked')).not.toBeNull();
    expect(screen.getByRole('switch', { name: '提交后立即推送' })).toBe(sw);
  });
});

/* ==================================================================
 * 六、CSS 契约：`.ti-c` 必须保留换行，否则「两条命令」等于一条
 * ================================================================== */

describe('`.tip .ti-c` 的换行契约', () => {
  it('规则里有 `white-space: pre-wrap`（少了它 `\\n` 会被折成空格）', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = /(^|\n)\.tip \.ti-c\s*\{([\s\S]*?)\}/.exec(css);
    expect(rule, '找不到 `.tip .ti-c` 规则').not.toBeNull();
    expect((rule as RegExpExecArray)[2]).toMatch(/white-space:\s*pre-wrap/);
  });
});
