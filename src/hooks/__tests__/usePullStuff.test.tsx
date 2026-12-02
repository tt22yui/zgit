// @vitest-environment jsdom
/**
 * 「拉取散落」动效的**接线与结果态**（v0.3.17 · 计划第 27 条）。
 *
 * jsdom 没有 WAAPI，所以这里覆盖的是**降级路径**：不生成任何飞行体，但三条路线的
 * 「落点结果」必须照样成立 —— 行落进列表、页签角上出现数字、失败时按钮泛红。
 * 飞行的几何与相位在 `hooks/__tests__/pullStuff.test.ts`（纯函数）。
 *
 * 直接驱动 hook（不渲染整个 Toolbar）：这一层的输入全是 DOM 句柄 + 一个 `run()`，
 * 用一个测试组件把两者接起来最省事，也不受 `gitMock` 的日志形状影响。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { useEffect, useRef, type ReactElement } from 'react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { usePullStuff, type PullStuffInput } from '../usePullStuff';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { PullOutcome } from '../../store';

/**
 * jsdom 没有布局：所有 `getBoundingClientRect()` 都是 0，而这一层的每一步都以
 * 「量不到就不演」为前提。统一给一个固定矩形（400×300 @ 100,200），
 * 让三条路线都能真的走一遍。
 */
function stubRects(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 100,
    y: 200,
    left: 100,
    top: 200,
    width: 400,
    height: 300,
    right: 500,
    bottom: 500,
    toJSON: () => ({}),
  } as DOMRect);
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** 造一条历史提交（只用到 hash / msg）。 */
function commit(hash: string, msg = `提交 ${hash}`) {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    msg,
    author: 'tester',
    authorEmail: 't@example.com',
    ts: '2026-11-20T09:00:00+08:00',
    parents: [],
    isMerge: false,
    unpushed: false,
  };
}

/** 把 store 重置成「有两条历史」的稳定初态。 */
function seed(view: 'history' | 'changes'): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    view,
    log: [commit('old1'), commit('old2')],
    branches: { local: [], remote: [], tags: [] },
    status: null,
    toasts: [],
  });
}

/** 测试驱动器：把 DOM 句柄 + 一个可编排的 `run` 交给 hook。 */
function Harness(props: {
  onReady: (input: PullStuffInput) => void;
  outcome: PullOutcome;
  incoming: Array<{ hash: string; msg: string }>;
  showList: boolean;
}): ReactElement {
  const stuff = usePullStuff();
  const button = useRef<HTMLButtonElement | null>(null);
  const split = useRef<HTMLSpanElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const tab = useRef<HTMLButtonElement | null>(null);
  const tagList = useRef<HTMLDivElement | null>(null);

  /*
   * ref 在**首次渲染之后**才挂上，所以句柄要在 effect 里交出去 ——
   * 渲染期读 `ref.current` 拿到的是 null，那样 hook 会当成「几何缺失」直接降级。
   */
  useEffect(() => {
    props.onReady({
      button: button.current,
      split: split.current,
      list: list.current,
      historyTab: tab.current,
      tagList: tagList.current,
      run: async () => {
        // 拉取回来：日志顶部多出几条（等价于 store 的 reloadLog）
        const state = useAppStore.getState();
        useAppStore.setState({
          log: [...props.incoming.map((item) => commit(item.hash, item.msg)), ...state.log],
        });
        return props.outcome;
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      <span ref={split} className="tool-split">
        <button ref={button} type="button">
          拉取
        </button>
      </span>
      <div className="view-switch">
        <button ref={tab} className="vs-btn" type="button">
          历史
        </button>
      </div>
      {props.showList ? (
        <div className="hist-scroll" ref={list}>
          <div className="hist-head" />
          <div className="hist-row" data-hash="old1" />
          <div className="hist-row" data-hash="old2" />
        </div>
      ) : null}
      <div ref={tagList} className="side-rows" />
      <span data-play={String(stuff.active)} />
    </div>
  );
}

/** 让 hook 拿到真实句柄后再 play 一次。 */
async function runPlay(
  opts: { view: 'history' | 'changes'; outcome: PullOutcome; incoming: Array<{ hash: string; msg: string }> },
): Promise<void> {
  seed(opts.view);
  let play: ((input: PullStuffInput) => void) | null = null;
  let latest: PullStuffInput | null = null;

  function Probe(): ReactElement {
    const stuff = usePullStuff();
    play = stuff.play;
    return <Harness onReady={(input) => (latest = input)} outcome={opts.outcome} incoming={opts.incoming} showList={opts.view === 'history'} />;
  }

  stubRects();
  render(<Probe />);
  // 给渲染补上新行（等价于 reloadLog 之后列表里已经有它们）
  for (const item of opts.incoming) {
    const row = document.createElement('div');
    row.className = 'hist-row';
    row.dataset.hash = item.hash;
    document.querySelector('.hist-scroll')?.appendChild(row);
  }
  await act(async () => {
    play?.(latest as PullStuffInput);
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

describe('拉取散落 · 列表路线（焦点在历史）', () => {
  it('新来的两条落进列表：加上 is-landed（长出来）+ is-fresh（位置条与扫光）', async () => {
    await runPlay({
      view: 'history',
      outcome: 'ok',
      incoming: [
        { hash: 'new1', msg: 'feat: 远端第一条' },
        { hash: 'new2', msg: 'fix: 远端第二条' },
      ],
    });
    const rows = [...document.querySelectorAll('.hist-row[data-hash^="new"]')];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.className).toContain('is-landed');
      expect(row.className).toContain('is-fresh');
    }
  });

  it('一条新提交都没有时不演（不加任何类）', async () => {
    await runPlay({ view: 'history', outcome: 'ok', incoming: [] });
    const fresh = document.querySelectorAll('.hist-row.is-fresh');
    expect(fresh).toHaveLength(0);
  });
});

describe('拉取散落 · 页签路线（焦点不在历史）', () => {
  it('变更视图下拉取：页签角上出现数字（绝对定位的元素，不撑宽页签）', async () => {
    await runPlay({
      view: 'changes',
      outcome: 'ok',
      incoming: [
        { hash: 'new1', msg: 'a' },
        { hash: 'new2', msg: 'b' },
      ],
    });
    const badge = document.querySelector('.vs-badge');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe('2');
  });

  it('没有新提交时不出现数字', async () => {
    await runPlay({ view: 'changes', outcome: 'ok', incoming: [] });
    expect(document.querySelector('.vs-badge')).toBeNull();
  });
});

describe('拉取散落 · 失败与降级', () => {
  it('失败：按钮泛红，且一条卡片都不发（没有 .pull-fx 浮层）', async () => {
    await runPlay({ view: 'history', outcome: 'fail', incoming: [] });
    expect(document.querySelector('.tool-split.is-fail')).not.toBeNull();
    expect(document.querySelector('.pull-fx')).toBeNull();
  });

  it('无 WAAPI / reduced-motion：不建飞行层，但结果照样落到列表', async () => {
    await runPlay({
      view: 'history',
      outcome: 'ok',
      incoming: [{ hash: 'new1', msg: 'x' }],
    });
    expect(document.querySelector('.pull-fx')).toBeNull();
    expect(document.querySelector('.hist-row[data-hash="new1"]')?.className).toContain('is-landed');
  });

  it('再次触发：busy 期间第二次点击被忽略（不会叠两轮）', async () => {
    seed('history');
    let play: ((input: PullStuffInput) => void) | null = null;
    let latest: PullStuffInput | null = null;
    function Probe(): ReactElement {
      const stuff = usePullStuff();
      play = stuff.play;
      return (
        <Harness
          onReady={(input) => (latest = input)}
          outcome="ok"
          incoming={[{ hash: 'new1', msg: 'x' }]}
          showList
        />
      );
    }
    render(<Probe />);
    await act(async () => {
      play?.(latest as PullStuffInput);
      play?.(latest as PullStuffInput);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // 只落了一遍（一次 run → 日志里只多一条 new1）
    expect(useAppStore.getState().log.filter((item) => item.hash === 'new1')).toHaveLength(1);
  });
});
