// @vitest-environment jsdom
/**
 * 「获取更新 / 推送所有」的**降级路径**（v0.3.17 · 计划第 28 条）。
 *
 * jsdom 没有 WAAPI，所以两个 `play*` 都会走「不发卡片、直接落结果」那一支 ——
 * 这正是最该有回归网的地方：动画可以没有，**结果不能没有**。
 *
 * 几何与时序在 `hooks/__tests__/allStuff.test.ts`（纯函数 12 条）；
 * 这里只钉三件事：
 * 1. 获取更新：行**真的长出来了**（`is-landed`）、侧栏分支行**真的标了已同步**；
 * 2. 更新失败：一行都不动、按钮泛红；
 * 3. 推送失败：行**恢复**（摘 `is-pruned`、清内联 transform/opacity）、按钮泛红、标签不动。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { useEffect, useRef, type ReactElement } from 'react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import {
  useAllStuff,
  type PushAllInput,
  type UpdateAllInput,
} from '../useAllStuff';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore, type PullOutcome, type PushOutcome } from '../../store';

/** jsdom 没有布局：给所有元素一个固定矩形，让「量得到几何」这条路能走通。 */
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
  document.querySelectorAll('.hist-row, .branch-row, .tag-row').forEach((node) => node.remove());
});

/** 造一条历史提交。 */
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

/** 一个本地分支（`behind > 0` 才会被 `branchesToFly` 放行）。 */
function branch(name: string, behind: number, isCurrent: boolean) {
  return {
    name,
    isRemote: false,
    commitHash: 'aaa1111',
    upstream: `origin/${name}`,
    ahead: 0,
    behind,
    isCurrent,
  };
}

/** 往 document 里塞一行（等价于 store 渲染完之后的样子）。 */
function seedRow(hash: string): HTMLElement {
  const row = document.createElement('div');
  row.className = 'hist-row';
  row.dataset.hash = hash;
  document.body.appendChild(row);
  return row;
}

describe('获取更新 · 降级路径', () => {
  /** 驱动器：交出句柄与一个「拉取回来日志多一条」的 run。 */
  function Harness(props: {
    onReady: (input: UpdateAllInput) => void;
    outcome: PullOutcome;
  }): ReactElement {
    const stuff = useAllStuff();
    const split = useRef<HTMLSpanElement | null>(null);
    const button = useRef<HTMLButtonElement | null>(null);
    const list = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
      props.onReady({
        split: split.current,
        button: button.current,
        list: list.current,
        branchRowOf: (name) =>
          document.querySelector<HTMLElement>(`.side-rows .branch-row[data-branch="${name}"]`),
        run: async () => {
          if (props.outcome === 'ok') {
            const state = useAppStore.getState();
            useAppStore.setState({ log: [commit('new1'), ...state.log] });
          }
          return props.outcome;
        },
      });
      void stuff;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    return (
      <div>
        <span ref={split} className="tool-split">
          <button ref={button} type="button">
            拉取
          </button>
        </span>
        <div ref={list} className="hist-scroll">
          <div className="hist-row" data-hash="old1" />
        </div>
        <div className="side-rows">
          <div className="branch-row" data-branch="main" />
          <div className="branch-row" data-branch="docs" />
        </div>
      </div>
    );
  }

  it('成功：新行落进列表（is-landed）+ 侧栏两条分支标已同步', async () => {
    stubRects();
    useAppStore.setState({
      prefs: cloneDefaults(),
      log: [commit('old1')],
      branches: {
        local: [branch('main', 3, true), branch('docs', 2, false)],
        remote: [],
        tags: [],
      },
      toasts: [],
    });
    // store 刷新后列表里会有这一行（等价于 reloadLog 之后）
    seedRow('new1');

    let play: ((input: UpdateAllInput) => void) | null = null;
    let latest: UpdateAllInput | null = null;
    function Probe(): ReactElement {
      const stuff = useAllStuff();
      play = stuff.playUpdateAll;
      return <Harness onReady={(input) => (latest = input)} outcome="ok" />;
    }
    render(<Probe />);
    await act(async () => {
      play?.(latest as UpdateAllInput);
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(document.querySelector('.hist-row[data-hash="new1"]')?.className).toContain('is-landed');
    expect(document.querySelector('.branch-row[data-branch="main"]')?.className).toContain('is-synced');
    expect(document.querySelector('.branch-row[data-branch="docs"]')?.className).toContain('is-synced');
  });

  it('失败：行不加任何落地态，按钮泛红', async () => {
    stubRects();
    useAppStore.setState({
      prefs: cloneDefaults(),
      log: [commit('old1')],
      branches: { local: [branch('main', 3, true)], remote: [], tags: [] },
      toasts: [],
    });
    seedRow('new1');

    let play: ((input: UpdateAllInput) => void) | null = null;
    let latest: UpdateAllInput | null = null;
    function Probe(): ReactElement {
      const stuff = useAllStuff();
      play = stuff.playUpdateAll;
      return <Harness onReady={(input) => (latest = input)} outcome="fail" />;
    }
    render(<Probe />);
    await act(async () => {
      play?.(latest as UpdateAllInput);
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(document.querySelector('.hist-row[data-hash="new1"]')?.className).not.toContain('is-landed');
    expect(document.querySelector('.tool-split.is-fail')).not.toBeNull();
  });
});

describe('推送所有 · 降级路径', () => {
  function Harness(props: {
    onReady: (input: PushAllInput) => void;
    outcome: PushOutcome;
  }): ReactElement {
    const stuff = useAllStuff();
    const split = useRef<HTMLSpanElement | null>(null);
    const button = useRef<HTMLButtonElement | null>(null);

    useEffect(() => {
      const rows = [...document.querySelectorAll<HTMLElement>('.hist-row.is-unpushed')];
      const tagRows = [...document.querySelectorAll<HTMLElement>('.tag-row')];
      props.onReady({
        split: split.current,
        button: button.current,
        rows,
        tagRows,
        run: async () => props.outcome,
      });
      void stuff;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    return (
      <div>
        <span ref={split} className="tool-split">
          <button ref={button} type="button">
            推送
          </button>
        </span>
      </div>
    );
  }

  /** 造三行未推送 + 一片「仅本地」标签。 */
  function seedPushRows(): HTMLElement[] {
    const rows = ['p1', 'p2', 'p3'].map((hash) => {
      const row = seedRow(hash);
      row.classList.add('is-unpushed');
      return row;
    });
    const tagRow = document.createElement('div');
    tagRow.className = 'tag-row';
    const name = document.createElement('span');
    name.className = 'tag-name';
    name.textContent = 'v0.4.1';
    const local = document.createElement('span');
    local.className = 'tag-local';
    tagRow.append(name, local);
    document.body.appendChild(tagRow);
    return rows;
  }

  it('失败：行恢复（摘 is-pruned、清内联样式）、按钮泛红、标签保持不动', async () => {
    stubRects();
    useAppStore.setState({ prefs: cloneDefaults(), toasts: [] });
    const rows = seedPushRows();
    // 预置「正在轻收」的痕迹：失败后必须被清掉
    rows.forEach((row) => {
      row.classList.add('is-pruned');
      row.style.transform = 'translate(4px, -2px) scale(0.93)';
      row.style.opacity = '0.42';
    });

    let play: ((input: PushAllInput) => void) | null = null;
    let latest: PushAllInput | null = null;
    function Probe(): ReactElement {
      const stuff = useAllStuff();
      play = stuff.playPushAll;
      return <Harness onReady={(input) => (latest = input)} outcome="fail" />;
    }
    render(<Probe />);
    await act(async () => {
      play?.(latest as PushAllInput);
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    for (const row of rows) {
      expect(row.className).not.toContain('is-pruned');
      expect(row.style.transform).toBe('');
      expect(row.style.opacity).toBe('');
    }
    expect(document.querySelector('.tool-split.is-fail')).not.toBeNull();
    // 「仅本地」标签一片不动：`is-local` 还在
    expect(document.querySelector('.tag-row .tag-local')).not.toBeNull();
  });

  it('成功：抵达回执用 is-thunk + is-taken（第 29 条那套），行同样恢复', async () => {
    stubRects();
    useAppStore.setState({ prefs: cloneDefaults(), toasts: [] });
    const rows = seedPushRows();

    let play: ((input: PushAllInput) => void) | null = null;
    let latest: PushAllInput | null = null;
    function Probe(): ReactElement {
      const stuff = useAllStuff();
      play = stuff.playPushAll;
      return <Harness onReady={(input) => (latest = input)} outcome="ok" />;
    }
    render(<Probe />);
    await act(async () => {
      play?.(latest as PushAllInput);
      // 降级路径同步走到 `arrive()` 之后立即恢复行 —— 这一帧就能看到回执类
      await Promise.resolve();
    });

    const split = document.querySelector('.tool-split');
    expect(split?.className).toContain('is-taken');
    expect(split?.className).toContain('is-thunk');
    for (const row of rows) {
      expect(row.className).not.toContain('is-pruned');
    }
  });
});
