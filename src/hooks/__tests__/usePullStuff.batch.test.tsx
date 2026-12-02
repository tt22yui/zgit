// @vitest-environment jsdom
/**
 * 拉取动效 · 段③ 改「一束展开」（v0.4.9）。
 *
 * 两条承诺：
 *
 * 1. **展开是同帧的**：捆飞到列表顶部之后，所有副本在**同一 tick** 建出来。
 *    旧实现是 `await wait(PULL_T.rowGap)`（150ms/条），所以「一次拉回 5 条」要近 2 秒，
 *    读起来是 N 次结果陆续到达。
 * 2. **只画可见行**：一屏放不下的那些不飞，直接长出来 —— 否则副本会飞出视口，
 *    白花几百毫秒。
 *
 * jsdom 没有 WAAPI / 布局，所以和推送那份一样：桩 `animate`、给固定矩形、用假定时器，
 * 让 `.fly-row` / `.cs-bundle` 真的被创建出来再数。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { useEffect, useRef, type ReactElement } from 'react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { usePullStuff, type PullStuffInput } from '../usePullStuff';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import { DOCK } from '../motionDock';
import { PULL_T, ROW_H } from '../pullStuff';

function stubRects(): void {
  /* 400×300 @ (100,200)：列表高 300 → 可见 8 行（300 / 34） */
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

function stubAnimate(): void {
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    writable: true,
    value: () => ({ cancel: vi.fn(), finished: Promise.resolve() }),
  });
}

function commit(hash: string) {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    msg: `提交 ${hash}`,
    author: 'tester',
    authorEmail: 't@example.com',
    ts: '2026-11-20T09:00:00+08:00',
    parents: [],
    isMerge: false,
    unpushed: false,
  };
}

function seed(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    view: 'history',
    log: [commit('old1'), commit('old2')],
    branches: { local: [], remote: [], tags: [] },
    status: null,
    toasts: [],
  });
}

interface Handle {
  play: (input: PullStuffInput) => void;
  latest: PullStuffInput | null;
}

function Driver(props: { incoming: string[]; onReady: (input: PullStuffInput) => void }): ReactElement {
  const button = useRef<HTMLButtonElement | null>(null);
  const split = useRef<HTMLSpanElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const tab = useRef<HTMLButtonElement | null>(null);
  const tagList = useRef<HTMLDivElement | null>(null);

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
          log: [...props.incoming.map((hash) => commit(hash)), ...state.log],
        });
        return 'ok' as const;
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
      <div className="hist-scroll" ref={list}>
        <div className="hist-head" />
        <div className="hist-row" data-hash="old1" />
        <div className="hist-row" data-hash="old2" />
      </div>
      <div ref={tagList} className="side-rows" />
    </div>
  );
}

async function start(incoming: string[]): Promise<Handle> {
  seed();
  const handle: Handle = { play: () => {}, latest: null };
  let playFn: ((input: PullStuffInput) => void) | null = null;

  function Probe(): ReactElement {
    const stuff = usePullStuff();
    playFn = stuff.play;
    return <Driver incoming={incoming} onReady={(input) => (handle.latest = input)} />;
  }

  stubRects();
  render(<Probe />);
  /* 新行已经由 store 渲染出来（真机是 reloadLog 之后），这里补进 DOM */
  for (const hash of incoming) {
    const row = document.createElement('div');
    row.className = 'hist-row';
    row.dataset.hash = hash;
    document.querySelector('.hist-scroll')?.appendChild(row);
  }
  handle.play = (input) => playFn?.(input);

  await act(async () => {
    handle.play(handle.latest as PullStuffInput);
    await Promise.resolve();
  });
  return handle;
}

/** 到「捆已建、还没开始展开」的那一刻：lead + gather + pop + hold */
const BEFORE_SPREAD = PULL_T.lead + DOCK.gather + DOCK.pop + DOCK.hold;

beforeEach(() => {
  stubAnimate();
  vi.useFakeTimers();
  document.querySelectorAll('.pull-fx').forEach((node) => node.remove());
});

afterEach(() => {
  vi.useRealTimers();
  delete (Element.prototype as unknown as { animate?: unknown }).animate;
  vi.restoreAllMocks();
  document.querySelectorAll('.pull-fx, .hist-row').forEach((node) => node.remove());
});

describe('拉取 · 段③ 一束展开', () => {
  it('展开前是 0 张，展开那一 tick 直接出现 4 张（不再逐条排队）', async () => {
    await start(['n1', 'n2', 'n3', 'n4']);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(BEFORE_SPREAD + PULL_T.spread - 5);
    });
    expect(document.querySelectorAll('.fly-row')).toHaveLength(0);
    expect(document.querySelector('.cs-bundle'), '捆应该还在往列表飞').not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    /* 同一 tick 全部建出来 —— 旧实现这里只会有一条（下一次要等 150ms） */
    expect(document.querySelectorAll('.fly-row')).toHaveLength(4);
    expect(document.querySelector('.cs-bundle')).toBeNull();
  });

  it('只画可见行：20 条里展开 8 张（300px / 34px），其余直接长出来', async () => {
    const many = Array.from({ length: 20 }, (_, index) => `n${index}`);
    await start(many);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BEFORE_SPREAD + PULL_T.spread + 10);
    });
    const rowSpan = Math.floor(300 / ROW_H);
    expect(rowSpan).toBe(8);
    expect(document.querySelectorAll('.fly-row')).toHaveLength(rowSpan);

    /* 放不下的那些不飞，但仍然要落成行（否则列表缺行）——等飞的那 8 条也落定 */
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PULL_T.unfold + 200);
    });
    const landed = document.querySelectorAll('.hist-row.is-landed').length;
    expect(landed).toBeGreaterThanOrEqual(20);
  });

  it('单条不走「一束」：不建捆，直接飞进去', async () => {
    await start(['only']);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BEFORE_SPREAD);
    });
    expect(document.querySelector('.cs-bundle')).toBeNull();
    expect(document.querySelectorAll('.fly-row')).toHaveLength(1);
  });
});
