// @vitest-environment jsdom
/**
 * `memo` 行组件 · 在组件**内部** spread `{...tip()}` 不破浅比较（v0.5 第三批迁移的护栏）。
 *
 * ## 为什么要专门写这一条
 *
 * `HistoryRow` / `FileRow` / `DirRow` 都是 `memo(...)`，而这一批把它们的原生 `title`
 * 换成了自绘气泡 —— 气泡的 5 个 handler（`onMouseEnter` / `onMouseOver` / `onMouseLeave` /
 * `onFocus` / `onBlur`）是**每次渲染新建**的函数对象。
 *
 * 但 `memo` 的默认浅比较只看**父组件传进来的 props**：这些 handler 是在组件自己的
 * render 里 spread 到 DOM 上的，不进 props、不参与比较。所以「内部 spread」是安全的；
 * 真正会破比较的是**反过来的写法** —— 把 `tip()` 的结果当 props 传进 memo 组件，
 * 或每次渲染现造 `chips` / `Set` 这类引用（见 `HistoryRowProps` 各处的「稳定引用」注释）。
 *
 * ## 探针怎么工作
 *
 * 不读 DOM（DOM 相同不代表没重渲染），直接数**组件函数真的跑了几遍**：
 * - `FileRow`：`trailing` 是渲染期才调用的渲染函数 → 它的调用次数 = 行的渲染次数；
 * - `HistoryRow`：给 `commit.msg` 装一个计数 getter → 行每次渲染都会读它渲染 `.msg`。
 *
 * 父组件重渲染两次、行组件一次都不许多跑。这条红了基本只有一个原因：
 * 有人给行加了新的不稳定 prop，或者把 `tip()` 的结果提到了 props 上。
 */
import { describe, expect, it } from 'vitest';
import { useState, type ReactElement } from 'react';
import { fireEvent, render } from '@testing-library/react';

import { FileRow, type RowPickMods } from '../FileRow';
import { HistoryRow } from '../HistoryList';
import { computeGraph } from '../../lib/graph';
import type { Commit } from '../../lib/types';

/* ------------------------------ 稳定引用（模块级） ------------------------------ */

/** `FileRow` 的单击回调：必须每次都是同一个引用，否则 memo 一定会失效。 */
function onPick(_mods: RowPickMods): void {
  // 本用例不点击，只要引用稳定
}

/** `HistoryRow` 的两个回调同理。 */
function onHistoryPick(_hash: string): void {
  // 同上
}
function onHistoryContext(_hash: string, _x: number, _y: number): void {
  // 同上
}

const EMPTY_SET: ReadonlySet<string> = new Set<string>();
const NO_CHIPS: readonly never[] = [];

/**
 * 一个「读 `msg` 会计数」的提交。
 *
 * `msg` 只在渲染 `.msg` 那段文字时读到，所以计数 = 这一行渲染的次数。
 * `computeGraph` 会先读一遍（它要用 `parents` / `hash`），先把计数清零再渲染。
 */
function countedCommit(): { commit: Commit; reads: () => number; reset: () => void } {
  let count = 0;
  const commit: Commit = {
    hash: 'aaa1111bb',
    shortHash: 'aaa1111',
    msg: '',
    author: 'alex',
    authorEmail: 'alex@example.com',
    ts: '2026-11-20T10:00:00+08:00',
    parents: [],
    isMerge: false,
    unpushed: false,
    orphaned: false,
    offChain: false,
  };
  Object.defineProperty(commit, 'msg', {
    get: () => {
      count += 1;
      return 'feat: 一行提交';
    },
    enumerable: true,
    configurable: true,
  });
  return {
    commit,
    reads: () => count,
    reset: () => {
      count = 0;
    },
  };
}

/* ============================== FileRow（memo） ============================== */

describe('FileRow · 父组件重渲染不牵动 memo 行', () => {
  it('连续重渲染两次父组件，行组件的渲染次数不增加', () => {
    let rowRenders = 0;
    /** 渲染期才调用的渲染函数：调用次数就是 `FileRow` 的渲染次数。 */
    const trailing = (): ReactElement => {
      rowRenders += 1;
      return <span className="probe" />;
    };

    function Host({ tick }: { tick: number }): ReactElement {
      // `tick` 只挂在兄弟节点上，`FileRow` 收到的 props 两次完全一样
      return (
        <>
          <span data-tick={tick} />
          <FileRow
            className="chg-row"
            status="M"
            path="src/a.ts"
            add={3}
            del={1}
            trailing={trailing}
            onPick={onPick}
          />
        </>
      );
    }

    const { rerender } = render(<Host tick={0} />);
    expect(rowRenders).toBe(1);

    // 父组件真的重渲染了（兄弟节点跟着变），而行组件的 props 一个都没变
    rerender(<Host tick={1} />);
    rerender(<Host tick={2} />);

    // ⚠️ 这一行红了 = 有人给 FileRow 加了不稳定 prop，或把 tip() 提到了 props 上
    expect(rowRenders).toBe(1);
  });
});

/* ============================ HistoryRow（memo） ============================ */

describe('HistoryRow · 父组件重渲染不牵动 memo 行', () => {
  it('连续重渲染两次父组件，行组件的渲染次数不增加', () => {
    const { commit, reads, reset } = countedCommit();
    // `computeGraph` 自己会读一遍 commit（用它算泳道），先把计数清掉
    const graph = computeGraph([commit]);
    reset();

    function Host({ tick }: { tick: number }): ReactElement {
      return (
        <>
          <span data-tick={tick} />
          <HistoryRow
            row={graph[0]!}
            index={0}
            selected={false}
            chips={NO_CHIPS as never}
            timeMode="relative"
            rowHeight={26}
            pushSet={EMPTY_SET}
            orphanedSet={EMPTY_SET}
            prevHash={null}
            offChainSet={EMPTY_SET}
            isHead={false}
            offDelay={0}
            landing={false}
            terminal={null}
            onPick={onHistoryPick}
            onContext={onHistoryContext}
          />
        </>
      );
    }

    const { rerender } = render(<Host tick={0} />);
    // 一面渲染可能读多次同一条提交（`msg` 用在泳道文案与 `.msg` 两处），
    // 所以比的是「基准值有没有变」，不是「等于 1」
    const baseline = reads();
    expect(baseline).toBeGreaterThan(0);

    rerender(<Host tick={1} />);
    rerender(<Host tick={2} />);

    // ⚠️ 红了 = memo 被破坏（新增不稳定 prop / 用 tip() 的 handler 当 props）
    expect(reads()).toBe(baseline);
  });
});

/* ============== 反向对照：不稳定 prop 确实会让 memo 失效 ============== */

describe('反向对照 · 证明上面的探针真的能发现重渲染', () => {
  it('FileRow：父组件每次传新回调，行组件就会重渲染（探针有效）', () => {
    let rowRenders = 0;
    const trailing = (): ReactElement => {
      rowRenders += 1;
      return <span className="probe" />;
    };

    function Host(): ReactElement {
      const [n, setN] = useState(0);
      return (
        <>
          <button type="button" aria-label="bump" onClick={() => setN((v) => v + 1)}>
            {n}
          </button>
          <FileRow
            className="chg-row"
            status="M"
            path="src/c.ts"
            add={0}
            del={0}
            trailing={trailing}
            /* 每次渲染现造一个闭包 —— 正是「把 tip() 当 props 传」的同一种破坏 */
            onPick={() => undefined}
          />
        </>
      );
    }

    const { getByRole } = render(<Host />);
    expect(rowRenders).toBe(1);
    fireEvent.click(getByRole('button', { name: 'bump' }));
    // 这条必须涨 —— 否则说明 FileRow 的探针测不到重渲染
    expect(rowRenders).toBeGreaterThan(1);
  });

  it('HistoryRow：父组件传一个新造的 Set，行组件就会重渲染（探针有效）', () => {
    const { commit, reads, reset } = countedCommit();
    const graph = computeGraph([commit]);
    reset();

    function Host({ tick }: { tick: number }): ReactElement {
      /* `tick` 只用来逼父组件重渲染（两次传不同的值）；`offDelay` 必须是常量 ——
         它也是父传的 prop，跟着变就成了混淆变量，红了也归因不到「新 Set」。 */
      void tick;
      return (
        <>
          <span>control</span>
          <HistoryRow
            row={graph[0]!}
            index={0}
            selected={false}
            chips={NO_CHIPS as never}
            timeMode="relative"
            rowHeight={26}
            /* 每次渲染现造一个 Set —— `ai/02-lessons.md` 里记的那个坑 */
            pushSet={new Set<string>()}
            orphanedSet={EMPTY_SET}
            prevHash={null}
            offChainSet={EMPTY_SET}
            isHead={false}
            /* offDelay 必须钉死：它也是父传的 prop，一起变就成了混淆变量 ——
               QA 实测「只变 offDelay、pushSet 保持稳定」同样会重渲染，
               那样这条对照红了也证明不了「新 Set 单独导致重渲染」。 */
            offDelay={0}
            landing={false}
            terminal={null}
            onPick={onHistoryPick}
            onContext={onHistoryContext}
          />
        </>
      );
    }

    const { rerender } = render(<Host tick={0} />);
    const baseline = reads();

    rerender(<Host tick={1} />);
    // 这条必须比基准值大 —— 否则说明探针根本测不到重渲染，上面那条「不变」就没有意义
    expect(reads()).toBeGreaterThan(baseline);
  });
});

/* ======================= 顺带：useState 型父组件也成立 ======================= */

describe('真实一点的父组件（自己 setState）· 结论相同', () => {
  it('点三次按钮让父组件重渲染三次，行只渲染一次', () => {
    let rowRenders = 0;
    const trailing = (): ReactElement => {
      rowRenders += 1;
      return <span className="probe" />;
    };

    function Host(): ReactElement {
      const [n, setN] = useState(0);
      return (
        <>
          <button type="button" aria-label="bump" onClick={() => setN((v) => v + 1)}>
            {n}
          </button>
          {/* ⚠️ 行自己也是 `role="button"`，所以按钮要靠 `aria-label` 定位 */}
          <FileRow
            className="chg-row"
            status="M"
            path="src/b.ts"
            add={0}
            del={0}
            trailing={trailing}
            onPick={onPick}
          />
        </>
      );
    }

    const { getByRole } = render(<Host />);
    expect(rowRenders).toBe(1);
    const bump = getByRole('button', { name: 'bump' });
    fireEvent.click(bump);
    fireEvent.click(bump);
    expect(rowRenders).toBe(1);
  });
});
