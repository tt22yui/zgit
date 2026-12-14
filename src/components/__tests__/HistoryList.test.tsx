// @vitest-environment jsdom
/**
 * D 区历史列表（v0.3 T11）。
 *
 * 覆盖：表头 5 列 + 文案「提交信息」；7 位短 sha（`title` 全 sha）；
 * ref chip 折叠成 `+N`（悬停看全量）；`prefs.time=absolute` 影响时间列。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { HistoryList } from '../HistoryList';
import { hideTip, TooltipLayer } from '../Tooltip';
import { installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { BranchSet, Commit } from '../../lib/types';

/*
 * v0.5：行内所有原生 `title` 都换成了自绘三段式气泡（在 `memo(HistoryRow)` 内部
 * spread —— `memo` 只比父传的 props，所以不破浅比较）。断言随之从「读属性」
 * 改成「悬停读气泡」。
 */

/** 气泡三段文本（缺哪段就是空串）。 */
async function tipOf(el: Element): Promise<{ t: string; d: string; c: string }> {
  // 单例气泡：上一个用例/上一次悬停没收掉的会立刻被 waitFor 读到（= 假绿）
  act(() => {
    hideTip();
  });
  fireEvent.mouseOver(el);
  const bubble = await waitFor(() => screen.getByRole('tooltip'));
  return {
    t: bubble.querySelector('.ti-t')?.textContent ?? '',
    d: bubble.querySelector('.ti-d')?.textContent ?? '',
    c: bubble.querySelector('.ti-c')?.textContent ?? '',
  };
}

/** 等过气泡 480ms 的排期窗口：判「不该弹」的用例用它。 */
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** 列表 + 气泡层（断言气泡必须挂上 `TooltipLayer`）。 */
function renderList(): HTMLElement {
  return render(
    <>
      <HistoryList />
      <TooltipLayer />
    </>,
  ).container;
}

function reset(prefs = cloneDefaults()): void {
  useAppStore.setState({
    prefs,
    cols: { ...prefs.cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    commit: null,
    q: '',
    logLoading: false,
    moreLoading: false,
    hasMore: false,
    switching: false,
    switchEpoch: 0,
    switchSeen: 0,
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

beforeEach(() => {
  reset();
});

describe('HistoryList · 五列与哈希列（D-03 / D-06）', () => {
  it('表头是 泳道 / 提交信息 / 时间 / 作者 / 哈希，共 5 个单元格', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<HistoryList />);
    const head = container.querySelector('.hist-head');
    expect(head).not.toBeNull();
    expect(head?.querySelectorAll(':scope > div')).toHaveLength(5);
    // DOM 顺序必须与栅格轨道一致（哈希 / 时间已互换位置）
    expect([...(head?.querySelectorAll(':scope > div') ?? [])].map((cell) => cell.className)).toEqual([
      'h-graph',
      'h-desc',
      'h-time',
      'h-author',
      'h-hash',
    ]);
    expect(head?.querySelector('.h-desc')?.textContent).toContain('提交信息');
    /* v1.2.9：这一格的头是一枚**图形**，不是文字 —— 仍然没有「泳道」两个字
       （格子只有 66px，写两个字挤掉的是图形的位置）。图形本体见下一条用例。 */
    expect(head?.querySelector('.h-graph')?.textContent).toBe('');
    // 泳道列可拖（v0.1.5）：把手挂在泳道格右边界
    expect(head?.querySelector('.h-graph .col-res[data-col="graph"]')).not.toBeNull();
    expect(head?.querySelector('.h-hash')?.textContent).toContain('哈希');
    expect(head?.querySelector('.h-author')?.textContent).toContain('作者');
    expect(head?.querySelector('.h-time')?.textContent).toContain('时间');
  });

  it('泳道列的头是一颗蘑菇：伞盖 + 柄 + 白斑，柄落在 lane 0（x=9）上（2026-12-13）', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<HistoryList />);
    const tree = container.querySelector('.hist-head .h-graph svg.tree');
    expect(tree).not.toBeNull();
    /* 读屏不吃这个图形：位置信息由行上的 `aria-current` 说（v1.2.8），
       这一层只是给眼睛的「这里开始是泳道」。 */
    expect(tree?.getAttribute('aria-hidden')).toBe('true');

    // 柄走 ink（lane-0，与竖线同色）、伞盖走 cap（主题强调色）、两颗斑点走 leaf（主题底色挖空）
    expect(tree?.querySelectorAll('path.ink')).toHaveLength(1);
    expect(tree?.querySelectorAll('path.cap')).toHaveLength(1);
    expect(tree?.querySelectorAll('.leaf')).toHaveLength(2);

    /* 落点是硬约束：柄的起点必须是 (9,26) —— 往下穿过表头那条 1px 分隔线，接着就是
       首行 lane 0 的线（`laneX(0) = 9`）。写成别的 x 就跟泳道错开，这一块会变成浮在
       表头上的装饰，而「与泳道线接成一条」正是它存在的理由。换蘑菇不改这条。 */
    const stemD = tree?.querySelector('path.ink')?.getAttribute('d') ?? '';
    expect(stemD).toMatch(/^M9,26 L9,[\d.]+\s*$/);
    /* 柄必须是一条纯直线（只有 M 起笔 + L 收笔），不能退回填充块：填充会让柄比泳道线
       粗好几倍，接缝鼓出来。粗细由 CSS 的 `stroke-width: 1.5` 钉死，和泳道线同规格。 */
    expect(stemD.match(/[MLQZA]/g)).toEqual(['M', 'L']);

    /* 白斑要落在伞盖上：伞盖 y 范围 5.6~15.6，斑点的 y 必须在这之间、且 x 不撞
       lane 1（x=22）。守住这条，蘑菇才不会散成一朵云或糊到隔壁泳道。 */
    const spots = [...(tree?.querySelectorAll('.leaf') ?? [])].map((dot) => ({
      cx: Number(dot.getAttribute('cx')),
      cy: Number(dot.getAttribute('cy')),
    }));
    expect(spots).toHaveLength(2);
    expect(spots.every((dot) => dot.cy > 5.6 && dot.cy < 15.6 && dot.cx < 22)).toBe(true);
    expect(spots.map((dot) => dot.cx).sort((a, b) => a - b)).toEqual([6.1, 11.9]);
  });

  it('行内哈希是 7 位短 sha，且不再挂气泡（完整 sha 在右侧详情）', async () => {
    installMockGit({});
    await openRepo();
    const container = renderList();
    const cell = container.querySelector('.hist-row .hash');
    expect(cell?.textContent).toBe('9b43b16');
    /* v1.2.8：时间 / 作者 / 哈希 / 徽标的悬停提示一律撤掉 —— 它们都在复述行里已有的字，
       完整 sha 与分支清单去右侧详情看（那里是「这一行到底是什么」的固定出口）。 */
    expect(cell?.getAttribute('title')).toBeNull();
  });

  it('每行有 5 列（泳道 / 描述 / 时间 / 作者 / 哈希），且顺序与表头一致', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<HistoryList />);
    const row = container.querySelector('.hist-row');
    expect(row?.querySelectorAll(':scope > div')).toHaveLength(5);
    expect([...(row?.querySelectorAll(':scope > div') ?? [])].map((cell) => cell.className)).toEqual([
      'g',
      'm',
      'time',
      'author',
      'hash',
    ]);
    expect(row?.querySelector('.g')).not.toBeNull();
    expect(row?.querySelector('.m')).not.toBeNull();
    expect(row?.querySelector('.author')).not.toBeNull();
    expect(row?.querySelector('.time')).not.toBeNull();
  });

  it('表头在 .hist-scroll 内部（sticky 吸顶 + 横向滚动）', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<HistoryList />);
    expect(container.querySelector('.hist-scroll > .hist-head')).not.toBeNull();
  });
});

describe('HistoryList · ref chip 收敛（D-07）', () => {
  /*
   * v0.3.17：`prefs.refLimit` 已删，上限固定 `REF_CHIP_LIMIT = 3`；
   * 同一条第 21 条又把「第一个分支」摘成了泳道名条 —— 于是 5 个 ref 的落点是
   * **1 枚名条 + 3 个 chip + `+1`**（名条不占那 3 个额度，但它占用掉的那个 ref 不再出 chip）。
   */
  it('同一提交挂 5 个 ref → 名条 1 枚 + 3 个 chip + `+1`（气泡给全量）', async () => {
    installMockGit({});
    await openRepo();
    const branches: BranchSet = {
      local: [
        { name: 'main', isRemote: false, commitHash: '9b43b16aa', upstream: 'origin/main', ahead: 0, behind: 0, isCurrent: true },
        { name: 'feature/a', isRemote: false, commitHash: '9b43b16aa', upstream: null, ahead: 0, behind: 0, isCurrent: false },
        { name: 'feature/b', isRemote: false, commitHash: '9b43b16aa', upstream: null, ahead: 0, behind: 0, isCurrent: false },
      ],
      remote: [
        { name: 'origin/main', isRemote: true, commitHash: '9b43b16aa', upstream: null, ahead: 0, behind: 0, isCurrent: false },
      ],
      tags: [{ name: 'v1.0.0', commitHash: '9b43b16aa', creatorDate: '2026-01-01T00:00:00+08:00' }],
    };
    await act(async () => {
      useAppStore.setState({ branches });
    });

    const container = renderList();
    const firstRow = container.querySelector('.hist-row');
    expect(firstRow?.querySelector('.nametag')?.textContent).toBe('main');
    // v1.2.8：「当前」徽标已删，`.m` 里的 `.ref` 只剩纯粹的 ref chip（+ `+N`）
    const chips = firstRow?.querySelectorAll('.ref');
    // 3 个正常 chip + 1 个 +N
    expect(chips).toHaveLength(4);
    const more = firstRow?.querySelector('.ref.more');
    expect(more?.textContent).toBe('+1');
    // main 已经是名条了，剩下的按权重排：本地两支 → 远程 → 标签，折掉的是殿后的标签
    expect((await tipOf(more as Element)).t).toBe('v1.0.0');
  });
});

/* ============ 徽标「被截断才弹气泡」（2026-12-14） ============ */

describe('HistoryList · 徽标截断才弹气泡', () => {
  /*
   * 名条 / chip 都是 `overflow: hidden` + `text-overflow: ellipsis` + `max-width`，
   * 长分支名在行内只剩前半截；而 v1.2.8 把这两处气泡整批撤了（理由：没截断时只是
   * 复述行里已有的字）。现在折中：**判据沿用提交信息那一套**（`isEllipsized`），
   * 只有真的被裁掉才弹。
   *
   * jsdom 没有布局，所有元素的 `scrollWidth` / `clientWidth` 都是 0 —— 所以
   * 「被截断」这一档必须手动把两个读数架上去；「没截断」就是默认的 0/0。
   */
  function truncate(el: Element): void {
    Object.defineProperty(el, 'scrollWidth', { configurable: true, value: 190 });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 150 });
  }

  const longBranches: BranchSet = {
    local: [
      { name: 'main', isRemote: false, commitHash: '9b43b16aa', upstream: null, ahead: 0, behind: 0, isCurrent: true },
      { name: 'feature/2026-12-history-badges', isRemote: false, commitHash: '9b43b16aa', upstream: null, ahead: 0, behind: 0, isCurrent: false },
    ],
    remote: [],
    tags: [],
  };

  async function mountWithLongBranch(): Promise<HTMLElement> {
    installMockGit({});
    await openRepo();
    await act(async () => {
      useAppStore.setState({ branches: longBranches });
    });
    return renderList();
  }

  it('名条被截断 → 悬停给全名', async () => {
    const container = await mountWithLongBranch();
    // main 是 head，被摘成名条；长分支留在 chip 里
    const nametag = container.querySelector('.hist-row .nametag') as HTMLElement;
    expect(nametag.textContent).toBe('main');
    truncate(nametag);
    expect((await tipOf(nametag)).t).toBe('main');
  });

  it('chip 被截断 → 悬停给完整分支名', async () => {
    const container = await mountWithLongBranch();
    const chip = container.querySelector('.hist-row .ref.local') as HTMLElement;
    expect(chip.textContent).toBe('feature/2026-12-history-badges');
    truncate(chip);
    expect((await tipOf(chip)).t).toBe('feature/2026-12-history-badges');
  });

  it('没被截断 → 悬停不弹（不重复行里已有的字）', async () => {
    const container = await mountWithLongBranch();
    const nametag = container.querySelector('.hist-row .nametag') as HTMLElement;
    const chip = container.querySelector('.hist-row .ref.local') as HTMLElement;
    fireEvent.mouseOver(nametag);
    await sleep(800);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseOver(chip);
    await sleep(800);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

/*
 * HEAD 位置标记（v0.3.12 → v1.2.8 换形）：原来是「左缘竖条 + 当前徽标」，
 * 现在只在泳道列画一枚小箭头（`.head-arrow`），行里不再出现「当前」字样。
 *
 * 回归点：`repo.headHash` 是 7 位**短** hash（`rev-parse --short HEAD`），`log[].hash` 是完整 hash，
 * 直接全等判定永远为假 —— 真机上这两处标记一次都没亮过，而当时的 mock 把 `headHash` 抄成了完整
 * hash，所以单测是绿的。下面第一条用例就是在「短 hash」这个真实形状下钉住它。
 */
describe('HistoryList · HEAD 位置标记（is-head）', () => {
  it('短 hash 的 headHash 也能点亮首行：`.is-head` + 泳道箭头 + aria-current，其余行没有', async () => {
    installMockGit({});
    await openRepo();
    // 前提：mock 与真后端同形，headHash 只有 7 位
    const headHash = useAppStore.getState().repo?.headHash ?? '';
    expect(headHash).toHaveLength(7);

    const { container } = render(<HistoryList />);
    const rows = [...container.querySelectorAll('.hist-row')];
    expect(rows[0]?.classList.contains('is-head')).toBe(true);
    // 位置改由泳道列里的圆角小箭头表达（v1.2.8）
    const arrow = rows[0]?.querySelector('svg .head-arrow');
    expect(arrow).not.toBeNull();
    /*
     * 形状契约（`d` 路径，不是 `<polygon>`）：
     * - 所有坐标都在**负 x**（行左内边距里）—— 只要有一个 x ≥ 0，深泳道上就会跨过
     *   邻道竖线、撞上节点；
     * - 三个顶点各一个二次贝塞尔（圆角），直角版会被这行断言拦下来；
     * - 高度 11，且**上下对称于节点的 cy** —— 箭头偏一条就说明行高常量与几何脱钩了。
     */
    const d = arrow?.getAttribute('d') ?? '';
    expect(d.startsWith('M-12,')).toBe(true);
    expect((d.match(/Q/g) ?? []).length, '三个顶点都该切圆').toBe(3);
    const nums = [...d.matchAll(/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g)].map(
      (m) => [Number(m[1]), Number(m[2])] as [number, number],
    );
    expect(nums.length).toBeGreaterThanOrEqual(6);
    expect(nums.every(([x]) => x <= -3), `箭头越界了：${d}`).toBe(true);
    const ys = nums.map(([, y]) => y);
    expect(Math.max(...ys) - Math.min(...ys)).toBe(11);
    const nodeCy = Number(rows[0]?.querySelector('svg circle')?.getAttribute('cy'));
    expect((Math.min(...ys) + Math.max(...ys)) / 2).toBeCloseTo(nodeCy, 5);
    // 徽标已删：`.m` 里不该再有任何一个「当前」文字块（名条 / chip / +N 之外没有它了）
    expect(container.querySelectorAll('.ref.cur')).toHaveLength(0);
    expect(
      [...(rows[0]?.querySelectorAll('.m > *') ?? [])].map((el) => el.textContent),
    ).not.toContain('当前');
    // 泳道图 `aria-hidden`，位置语义只能靠行根的这个属性递给读屏
    expect(rows[0]?.getAttribute('aria-current')).toBe('true');
    // 其他行不许带标记（否则「我在哪」就指不出唯一一行）
    expect(rows.slice(1).some((row) => row.classList.contains('is-head'))).toBe(false);
    expect(rows.slice(1).some((row) => row.querySelector('.head-arrow') !== null)).toBe(false);
    expect(rows.slice(1).some((row) => row.getAttribute('aria-current') !== null)).toBe(false);
  });

  it('游离 HEAD 没有「当前分支」可比 → 退回短 hash 前缀判定', async () => {
    installMockGit({ detached: true });
    await openRepo();
    // 把当前分支标记摘掉，模拟 `detached`：`isHeadCommit` 只能靠前缀比
    await act(async () => {
      const { branches } = useAppStore.getState();
      useAppStore.setState({
        branches: {
          ...branches,
          local: branches.local.map((branch) => ({ ...branch, isCurrent: false })),
        },
      });
    });

    const { container } = render(<HistoryList />);
    expect(container.querySelector('.hist-row')?.classList.contains('is-head')).toBe(true);
  });
});

describe('HistoryList · 时间显示方式（prefs.time）', () => {
  it('absolute → `MM-DD HH:mm` 形态', async () => {
    const prefs = { ...cloneDefaults(), time: 'absolute' as const };
    reset(prefs);
    installMockGit({});
    await openRepo();
    const { container } = render(<HistoryList />);
    const time = container.querySelector('.hist-row .time')?.textContent ?? '';
    expect(time).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
  });
});

/* ==================== 未推送区间：压泳道线，不改行底（v0.3.6） ==================== */

describe('HistoryList · 未推送区间', () => {
  it('只有 unpushed=true 的行带 is-unpushed 类，且列表里没有任何「未推送」文字', async () => {
    reset();
    installMockGit({ unpushed: ['feat: ZGit 一期原型'] }); // 精确点名第一条
    await openRepo();

    const { container } = render(<HistoryList />);
    const rows = [...container.querySelectorAll('.hist-row')];
    expect(rows).toHaveLength(3);

    const classes = rows.map((row) => row.className);
    expect(classes[0]).toContain('is-unpushed');
    for (const row of rows.slice(1)) {
      expect(row.className).not.toContain('is-unpushed');
    }
    // 关键：不再有任何徽标 / 文字 / 箭头
    expect(container.querySelector('.unpushed-badge')).toBeNull();
    expect(container.textContent).not.toContain('未推送');
    // 行内只剩 泳道 / 描述 / 时间 / 作者 / 哈希 五格（没有多出来的占位）
    expect(rows[0]?.querySelectorAll(':scope > div')).toHaveLength(5);
  });

  it('全部已推送时没有任何行带 is-unpushed', async () => {
    reset();
    installMockGit({});
    await openRepo();

    const { container } = render(<HistoryList />);
    expect(container.querySelector('.hist-row.is-unpushed')).toBeNull();
  });

  it('未推送不占版面、也不再有「未推送」气泡（状态只在泳道 / 详情里表达）', async () => {
    reset();
    installMockGit({ unpushed: ['feat: ZGit 一期原型'] });
    await openRepo();

    const container = renderList();
    const first = container.querySelector('.hist-row') as HTMLElement;
    expect(first.getAttribute('title')).toBeNull();
    // 行根不再挂气泡：悬停它不该冒出任何东西（等过 480ms 的排期窗口再判）
    fireEvent.mouseOver(first);
    await sleep(800);
    expect(screen.queryByRole('tooltip')).toBeNull();
    // 提交信息本身也没被截断（jsdom 无布局 → 判「没截断」），同样不弹
    const msg = container.querySelector('.hist-row .msg') as HTMLElement;
    fireEvent.mouseOver(msg);
    await sleep(800);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('is-unpushed 只是行级语义标记（背景不再由它承载），与 is-sel 可以并存', async () => {
    reset();
    installMockGit({ unpushed: ['feat: ZGit 一期原型'] });
    await openRepo();

    const { container } = render(<HistoryList />);
    // `applyLog` 首屏会自动选中最新一条，正是那条未推送的提交
    const first = container.querySelector('.hist-row') as HTMLElement;
    expect(first.className).toContain('is-sel');
    expect(first.className).toContain('is-unpushed');
  });

  it('未推送那几段线带 un 类；跨在分界上的那条边也算未推送', async () => {
    reset();
    /* 只点名最新一条：它未推送，它下面的父提交已推送 —— 那条边正好横跨分界 */
    installMockGit({ unpushed: ['feat: ZGit 一期原型'] });
    await openRepo();

    const { container } = render(<HistoryList />);
    const rows = [...container.querySelectorAll('.hist-row')];
    const lines = (index: number): Element[] => [...(rows[index]?.querySelectorAll('svg line:not(.cap-start):not(.cap-end)') ?? [])];
    const dim = (line: Element): boolean => line.getAttribute('class') === 'un';

    // 第 1 行未推送：连向父提交的那一段淡
    const first = lines(0);
    expect(first.length).toBeGreaterThan(0);
    expect(first.every(dim)).toBe(true);

    /*
     * 第 2 行已推送，但上一行未推送 → 上半格仍属于未推送区间，下半格才恢复实色。
     * 这一条守的正是「最后一个本地提交连向它已发布的父」那条跨界边：
     * 只按父端判定的话，它会是全图最亮的一段，分界反而读不出来。
     */
    // 34 行高 → 中线 17（原来 30 行高是 15）
    const upper = lines(1).filter((line) => line.getAttribute('y2') === '17');
    const lower = lines(1).filter((line) => line.getAttribute('y1') === '17');
    expect(upper.length).toBeGreaterThan(0);
    expect(upper.every(dim)).toBe(true);
    expect(lower.length).toBeGreaterThan(0);
    expect(lower.every((line) => line.getAttribute('class') === null)).toBe(true);

    // 离分界再远一行：整行都是实色
    expect(lines(2).every((line) => !dim(line))).toBe(true);
  });

  it('长提交信息仍然打点（线的透明度不影响文本溢出策略）', async () => {
    reset();
    installMockGit({ unpushed: ['feat: ZGit 一期原型'] });
    await openRepo();

    const { container } = render(<HistoryList />);
    const msg = container.querySelector('.hist-row .msg') as HTMLElement;
    expect(msg.className).toContain('msg');
    // 单测不加载 styles.css（视觉由 Playwright 探针验），这里只保证结构没被改坏
    expect(msg.textContent).toBeTruthy();
  });
});

describe('HistoryList · 分支切换入场动画（v0.1.8）', () => {
  it('首屏与普通刷新不播；只有 switchEpoch 变化才重建并挂 is-switch-in', async () => {
    reset();
    installMockGit({});
    await openRepo();

    const { container } = render(<HistoryList />);
    const rowsNode = (): Element | null => container.querySelector('.hist-rows');
    // 首屏（epoch = 0）不该空跑一次动画
    expect(rowsNode()?.className).not.toContain('is-switch-in');

    // 重新拉日志（聚焦刷新 / 搜索 / 筛选器都走这条）不播
    await act(async () => {
      await useAppStore.getState().reloadLog();
    });
    expect(rowsNode()?.className).not.toContain('is-switch-in');

    // 真正的切换成功：store 递增 epoch → 行容器重建（key 变化）+ 挂入场动画。
    // 重建这点很关键：快切时上一轮动画就算没播完也会从头再来一遍。
    const before = rowsNode();
    await act(async () => {
      useAppStore.setState({ switchEpoch: 1 });
    });
    expect(rowsNode()?.className).toContain('is-switch-in');
    expect(rowsNode()).not.toBe(before);
  });

  it('切换进行中：panel-body 挂 is-switching（旧内容压暗），结束后摘掉', async () => {
    reset();
    installMockGit({});
    await openRepo();

    const { container } = render(<HistoryList />);
    const panel = (): Element | null => container.querySelector('.panel-body');
    expect(panel()?.className).not.toContain('is-switching');

    const path = useAppStore.getState().repo?.path ?? '';
    await act(async () => {
      useAppStore.setState({ switching: true, busy: { kind: 'checkout', label: '切换中…', path } });
    });
    expect(panel()?.className).toContain('is-switching');

    // 切到一半换标签：`busy.path` 不再指向这个仓库 → 别把另一个仓库的历史也压暗
    await act(async () => {
      useAppStore.setState({ busy: { kind: 'checkout', label: '切换中…', path: 'D:/tmp/other-repo' } });
    });
    expect(panel()?.className).not.toContain('is-switching');

    await act(async () => {
      useAppStore.setState({ switching: false, busy: null });
    });
    expect(panel()?.className).not.toContain('is-switching');
  });
});

/* ====== 第三档状态：已不在任何 ref 上（后端 `Commit.orphaned`，被 reset 丢弃） ====== */

/**
 * 重置回列表里的提交之后，被摘下来那一截**不能**画成「已推送、还在分支上」。
 *
 * 后端按 `rev-list <分支> --not <上游>` 算 `unpushed`，这些提交已经不在分支上、
 * 远端也没有 → `unpushed = false` → 按既有规则画成实心圆点，正好是最错的那句话。
 * 所以后端另跑一次 `rev-list <rev> --not --all` 给出 `orphaned`（判据在
 * `src-tauri/src/log.rs::mark_orphaned`，有 Rust 用例守着），前端只消费它。
 */
describe('HistoryList · 已丢弃（后端 orphaned）', () => {
  /** 4 条线性历史（`[0]` 最新）；前两条标 orphaned = 被 reset 摘掉的那一截。 */
  function history(orphanedFlags: [boolean, boolean, boolean, boolean]): Commit[] {
    const heads = ['aaa1111', 'bbb2222', 'ccc3333', 'ddd4444'];
    const msgs = ['feat: 被丢弃的提交', 'fix: 也被丢弃', 'feat: 重置目标', 'docs: 根提交'];
    return heads.map((short, index) => ({
      hash: `${short}aa`,
      shortHash: short,
      msg: msgs[index] as string,
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: '2026-10-29T09:00:00+08:00',
      parents: index + 1 < heads.length ? [`${heads[index + 1]}aa`] : [],
      isMerge: false,
      // 前置事实：被丢弃的提交**一定**是 unpushed=false（它们已经不在分支上，
      // 后端按分支算不出来）—— 这正是必须有独立一档的原因
      unpushed: false,
      orphaned: orphanedFlags[index] as boolean,
    }));
  }

  /** 让当前分支指向第 3 条（= 重置目标），于是前两行是「被摘掉的那一截」。 */
  async function moveBranchToThird(): Promise<void> {
    await act(async () => {
      const { branches } = useAppStore.getState();
      useAppStore.setState({
        branches: {
          ...branches,
          local: branches.local.map((branch) => ({ ...branch, commitHash: 'ccc3333aa' })),
        },
      });
    });
  }

  it('orphaned 的两行：`.is-orphaned` + 「已丢弃」徽标 + 虚线灰圈 + 压淡的泳道线', async () => {
    installMockGit({ log: history([true, true, false, false]) });
    await openRepo();
    await moveBranchToThird();

    const container = renderList();
    const rows = [...container.querySelectorAll('.hist-row')];
    expect(rows).toHaveLength(4);

    for (const row of rows.slice(0, 2)) {
      expect(row.className).toContain('is-orphaned');
      // 2026-12-10：行根不挂气泡；v1.2.8 起连角标也不挂 —— 解释只在右侧详情（状态一栏）
      const chip = row.querySelector('.ref.orphaned') as HTMLElement;
      expect(chip?.textContent).toBe('已丢弃');
      expect(chip.getAttribute('title')).toBeNull();
      // 节点：空心 + 虚线 + 灰描边（实心会说「已推送、还在分支上」）
      const node = row.querySelector('svg circle');
      expect(node?.getAttribute('stroke-dasharray')).toBe('3 2');
      expect(node?.getAttribute('stroke')).toBe('var(--text-3)');
      expect(node?.getAttribute('fill')).toBe('var(--row-bg)');
      // 泳道线单独一档（`.orphaned`），不复用未推送的 `.un`
      const lines = [...row.querySelectorAll('svg line:not(.cap-start):not(.cap-end)')];
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every((line) => line.getAttribute('class') === 'orphaned')).toBe(true);
    }

    // 正常行不受影响：HEAD 照旧是「当前」，根提交照旧实心
    expect(rows[2]?.className).toContain('is-head');
    expect(rows[2]?.querySelector('.ref.orphaned')).toBeNull();
    expect(rows[3]?.className).not.toContain('is-orphaned');
    expect(rows[3]?.querySelector('svg circle')?.getAttribute('stroke-dasharray')).toBeNull();
  });

  it('orphaned 压过 unpushed：两个字段同时为真时不出现「可推送」的空心观感', async () => {
    // 直接构造「后端两个字段都为 true」的组合（现实里 unpushed 会是 false，
    // 但前端必须按「orphaned 优先」实现，否则换个后端口径就又漏了）
    const log = history([true, false, false, false]);
    log[0] = { ...(log[0] as Commit), unpushed: true };
    installMockGit({ log });
    await openRepo();

    const { container } = render(<HistoryList />);
    const first = container.querySelector('.hist-row') as HTMLElement;
    expect(first.className).toContain('is-orphaned');
    expect(first.className).not.toContain('is-unpushed');
    expect(first.querySelector('svg circle')?.getAttribute('fill')).toBe('var(--row-bg)');
  });

  it('这个状态跟着数据走：重拉历史（点刷新 / 切回页签）之后仍然标着', async () => {
    installMockGit({ log: history([true, true, false, false]) });
    await openRepo();

    const container = renderList();
    expect(container.querySelectorAll('.hist-row.is-orphaned').length).toBe(2);

    /*
     * 不存任何额外状态：`orphanedSet` 每次由 `log` 现算，而后端每一页都会重新打标
     * （`mark_orphaned` 跟着 `get_log` 走）→ 重拉之后必然还在。
     * 这条用例钉的是「别把它做成一次性标记」。
     */
    await act(async () => {
      await useAppStore.getState().reloadLog();
    });
    expect(container.querySelectorAll('.hist-row.is-orphaned').length).toBe(2);
    // 重拉之后行元素会被复用，节点引用要重新取（别用重拉前抓到的那一个）
    const second = container.querySelectorAll('.hist-row')[1] as HTMLElement;
    expect(second.querySelector('.ref.orphaned')?.textContent).toBe('已丢弃');
  });

  it('没标 orphaned 的仓库一条都不带（常态：锚点 = HEAD）', async () => {
    installMockGit({ log: history([false, false, false, false]) });
    await openRepo();

    const { container } = render(<HistoryList />);
    expect(container.querySelector('.hist-row.is-orphaned')).toBeNull();
    expect(container.querySelector('.ref.orphaned')).toBeNull();
    expect(container.textContent).not.toContain('已丢弃');
  });
});

/*
 * 右键把焦点挪到这一行（计划第 19 条）。
 *
 * 浏览器的右键**不会移动焦点**：只换选中、不换焦点，之后按 Esc / ↑↓ 时键盘动作落在
 * 上一次点过的那一行。这里的判据是「关掉菜单后焦点回到右键的那一行」—— 菜单挂载时
 * 会先把焦点抢到第一项（既有行为），所以只在打开瞬间断言行焦点是抓不到的。
 */
describe('HistoryList · 右键同时挪焦点', () => {
  it('右键第 3 行 → 菜单拿到焦点；Esc 关闭后焦点回到该行', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<HistoryList />);
    const rows = [...container.querySelectorAll<HTMLElement>('.hist-row')];
    expect(rows.length).toBeGreaterThanOrEqual(3);

    rows[0]?.focus();
    expect(document.activeElement).toBe(rows[0]);

    act(() => {
      rows[2]?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
      );
    });
    // 选中换到这一行（菜单头部的「提交 …」才对得上），焦点进菜单第一项
    expect(useAppStore.getState().commit).toBe(rows[2]?.getAttribute('data-hash'));
    expect(useAppStore.getState().menu?.kind).toBe('commitCtx');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useAppStore.getState().menu).toBeNull();
    expect(document.activeElement).toBe(rows[2]);
  });
});

/* ==================== 泳道名条（v0.3.17，计划第 21 条 · 方案 B 无引线） ==================== */

describe('HistoryList · 泳道名条', () => {
  /** 造一个本地分支；`isCurrent` 决定它是不是「当前分支」（chip kind = head）。 */
  const local = (name: string, commitHash: string, isCurrent = false) => ({
    name,
    isRemote: false,
    commitHash,
    upstream: null,
    ahead: 0,
    behind: 0,
    isCurrent,
  });

  /** 分支头那一行（默认日志首条 `9b43b16aa` 的 tip）。 */
  async function withRefs(branches: BranchSet): Promise<HTMLElement> {
    installMockGit({});
    await openRepo();
    await act(async () => {
      useAppStore.setState({ branches });
    });
    return renderList();
  }

  it('分支头行有名条：显示分支名，同一个分支不再出 chip（一行只说一次）', async () => {
    const container = await withRefs({
      local: [local('main', '9b43b16aa', true)],
      remote: [],
      tags: [],
    });

    const first = container.querySelector('.hist-row');
    const tags = first?.querySelectorAll('.nametag');
    expect(tags).toHaveLength(1);
    expect(tags?.[0]?.textContent).toBe('main');
    // 名条写的分支不能再以 chip 出现（否则同一行说两遍「main」）；
    // v1.2.8：「当前」徽标已删，`.ref` 全是 ref chip，不必再排除它
    expect(first?.querySelectorAll('.ref').length).toBe(0);
  });

  it('提交信息是 .m 的第一个子元素，名条排在它后面（右对齐那一簇）', async () => {
    const container = await withRefs({
      local: [local('feature/lane-name', '9b43b16aa')],
      remote: [],
      tags: [],
    });

    const m = container.querySelector('.hist-row .m');
    /*
     * v1.2.8：名条 / 状态徽标 / ref chip 整体右对齐，靠「提交信息吃剩余宽度」把它们
     * 顶到列右边。所以顺序是「信息在前、徽标在后」—— 反过来（徽标先排）就没有任何
     * 子项会去撑开中间那段，右对齐无从谈起。CSS 侧的契约见 `nametag.css.test.ts`。
     */
    expect(m?.firstElementChild?.className).toBe('msg');
    expect(m?.querySelector('.nametag')?.textContent).toBe('feature/lane-name');
    // 不绝对定位：靠占位让开，才可能「永不压字」
    expect(getComputedStyle(m?.querySelector('.nametag') as Element).position).not.toBe('absolute');
  });

  it('tag 不出名条：只有标签的行照旧走 chip', async () => {
    const container = await withRefs({
      local: [],
      remote: [],
      tags: [{ name: 'v1.0.0', commitHash: '9b43b16aa', creatorDate: '2026-01-01T00:00:00+08:00' }],
    });

    const first = container.querySelector('.hist-row');
    expect(first?.querySelector('.nametag')).toBeNull();
    expect(first?.querySelector('.ref.tag')?.textContent).toBe('v1.0.0');
  });

  it('一行多分支：只出一枚名条，其余仍走 chip；+N 按剩余算（名条不占 3 个额度）', async () => {
    // 1 个 head + 4 个 local + 1 个 remote = 6 个 ref → 名条 1 枚 + 剩余 5 个 → 3 chip + 2
    const container = await withRefs({
      local: [
        local('main', '9b43b16aa', true),
        local('feature/a', '9b43b16aa'),
        local('feature/b', '9b43b16aa'),
        local('feature/c', '9b43b16aa'),
        local('feature/d', '9b43b16aa'),
      ],
      remote: [
        { name: 'origin/main', isRemote: true, commitHash: '9b43b16aa', upstream: null, ahead: 0, behind: 0, isCurrent: false },
      ],
      tags: [],
    });

    const first = container.querySelector('.hist-row');
    expect(first?.querySelectorAll('.nametag')).toHaveLength(1);
    expect(first?.querySelector('.nametag')?.textContent).toBe('main');
    // 名条没占额度：剩余 5 个里取 3 个 chip，折 2 个
    expect(first?.querySelectorAll('.ref')).toHaveLength(4); // 3 chip + 1 个 +N
    expect(first?.querySelector('.ref.more')?.textContent).toBe('+2');
    // 被名条占用的是 head（main），它不在 chip 里
    expect([...(first?.querySelectorAll('.ref.local') ?? [])].map((el) => el.textContent)).not.toContain('main');
  });

  it('没有任何 ref 的行：不出名条，也不出 chip', async () => {
    const container = await withRefs({ local: [], remote: [], tags: [] });
    const first = container.querySelector('.hist-row');
    expect(first?.querySelector('.nametag')).toBeNull();
    expect(first?.querySelectorAll('.ref').length).toBe(0);
  });

  it('远程分支被顶成 primary 时，名条用完整名 origin/main（不缩成 main）', async () => {
    const container = await withRefs({
      local: [],
      remote: [
        { name: 'origin/main', isRemote: true, commitHash: '9b43b16aa', upstream: null, ahead: 0, behind: 0, isCurrent: false },
      ],
      tags: [],
    });
    const tag = container.querySelector('.hist-row .nametag');
    expect(tag?.textContent).toBe('origin/main');
    // v1.2.8：名条不再挂气泡（名字就在行里，类型由泳道色 + 详情面板的分支栏回答）
    expect(tag?.getAttribute('title')).toBeNull();
  });
});

/*
 * 端头收口（2026-12-10，原型 prototype/lane-cap.html 选定的 E1）。
 *
 * 两端不对称是故意的：顶部是「当前最新」（再往上是表头那棵小树的梗）→ 桩子；
 * 底部是根提交（永远不会再有父提交）→ 横杠。
 *
 * v1.2.9：桩子从「渐隐」改成**实线**。表头泳道列长了一棵三杈小树，梗垂到表头底边；
 * 桩子再渐隐的话，「树梗 → 桩子」这一处就会有半截淡出的断口 —— 而这一版要修的
 * 正是那个虚化。横杠那边一直没吃压淡，现在两端终于是同一套画法。
 */
describe('HistoryList · 泳道端头', () => {
  const capStart = (row: Element | null): Element | null => row?.querySelector('.cap-start') ?? null;
  const capEnd = (row: Element | null): Element | null => row?.querySelector('.cap-end') ?? null;

  it('首行画实线桩、末行（根提交）画横杠，中间行两样都没有', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<HistoryList />);
    const rows = [...container.querySelectorAll('.hist-row')];
    expect(rows.length).toBe(3);

    expect(capStart(rows[0] ?? null)).not.toBeNull();
    // 首行已推送 → 端头不吃压淡（跟着未推送压是另一档，见下一条）
    expect(capStart(rows[0] ?? null)?.getAttribute('class')).toBe('cap-start');
    /* v1.2.9：桩子必须是**实线泳道色**。以前这里读的是 `url(#cap-<hash>)`（渐变），
       现在整段 `<defs><linearGradient>` 都删了 —— 留着它，就还有一处会渐隐。 */
    expect(capStart(rows[0] ?? null)?.getAttribute('stroke')).toBe('var(--lane-0)');
    expect(rows[0]?.querySelector('linearGradient')).toBeNull();
    expect(capEnd(rows[0] ?? null)).toBeNull();

    expect(capStart(rows[1] ?? null)).toBeNull();
    expect(capEnd(rows[1] ?? null)).toBeNull();

    // 末行 parents=[] → 两根线（竖线 + 横杠）都带 cap-end
    expect(capEnd(rows[2] ?? null)?.tagName.toLowerCase()).toBe('line');
    expect(rows[2]?.querySelectorAll('.cap-end')).toHaveLength(2);
    expect(capStart(rows[2] ?? null)).toBeNull();
  });

  it('端头跟「未推送」共用压淡档：首行未推送时实线桩带 un', async () => {
    installMockGit({});
    await openRepo();
    const log = useAppStore.getState().log.map((item, index) =>
      index === 0 ? { ...item, unpushed: true } : item,
    );
    useAppStore.setState({ log });
    const { container } = render(<HistoryList />);
    const first = container.querySelector('.hist-row');
    expect(first?.className).toContain('is-unpushed');
    expect(capStart(first)?.getAttribute('class')).toBe('cap-start un');
  });

  it('末行还有父提交时不封口 —— 分页只加载一页，不能谎报「这是最早的提交」', async () => {
    installMockGit({});
    await openRepo();
    // 去掉根提交那条，末行就变成「还有父提交」的行
    useAppStore.setState({ log: useAppStore.getState().log.slice(0, 2) });
    const { container } = render(<HistoryList />);
    const rows = [...container.querySelectorAll('.hist-row')];
    expect(rows).toHaveLength(2);
    expect(capEnd(rows[rows.length - 1] ?? null)).toBeNull();
    // 顶部仍然封口：首行永远是最新提交
    expect(capStart(rows[0] ?? null)).not.toBeNull();
  });

  it('搜索生效时不封口 —— 列表只是历史的子集，上下都还会继续', async () => {
    installMockGit({});
    await openRepo();
    useAppStore.setState({ q: 'feat' });
    const { container } = render(<HistoryList />);
    expect(container.querySelectorAll('.hist-row').length).toBeGreaterThan(0);
    expect(container.querySelector('.cap-start')).toBeNull();
    expect(container.querySelector('.cap-end')).toBeNull();
  });

  it('文件范围生效时不封口（同一条理由：这是子集，不是尽头）', async () => {
    installMockGit({});
    await openRepo();
    useAppStore.setState({ fileScope: 'src/App.tsx' });
    const { container } = render(<HistoryList />);
    expect(container.querySelectorAll('.hist-row').length).toBeGreaterThan(0);
    expect(container.querySelector('.cap-start')).toBeNull();
    expect(container.querySelector('.cap-end')).toBeNull();
  });
});

/*
 * 提交信息气泡的 **500 字上限**（2026-12-14，与详情标题同一条口径）。
 *
 * 首行本身就能有几千字（把整段日志写进 `-m`）：460px 宽的气泡会折成几十行、糊住
 * 半屏历史。所以气泡与详情标题共用 `lib/clip.ts` 的 `MSG_CLIP_CHARS`，
 * 超出的部分不进气泡，也不提供应用内入口（想看全走右键「复制提交日志」）。
 */
describe('HistoryList · 提交信息气泡的 500 字上限', () => {
  const hugeMsg = `fix: 一次性导入 TPMS 全量日志 ${'x'.repeat(900)}TAIL-UNIQUE-END`;

  /** jsdom 没有布局：要判「被截断」得手动把两个读数架上去。 */
  function ellipsize(el: Element): void {
    Object.defineProperty(el, 'scrollWidth', { configurable: true, value: 9000 });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 300 });
  }

  it('悬停气泡主行只到 500 字，说明行交代总字数', async () => {
    installMockGit({});
    await openRepo();
    // 换掉这一行的提交信息（后端 `msg` 就是 `%s`，本来就只可能是首行）
    act(() => {
      const log = useAppStore.getState().log as Commit[];
      useAppStore.setState({ log: log.map((row, i) => (i === 0 ? { ...row, msg: hugeMsg } : row)) });
    });

    const container = renderList();
    const msg = container.querySelector('.hist-row .msg') as HTMLElement;
    ellipsize(msg);

    hideTip();
    fireEvent.mouseOver(msg);
    const bubble = await waitFor(() => screen.getByRole('tooltip'), { timeout: 2000 });

    const line = bubble.querySelector('.ti-t')?.textContent ?? '';
    expect(Array.from(line)).toHaveLength(501); // 500 字 + 省略号
    expect(line.endsWith('…')).toBe(true);
    expect(line).not.toContain('TAIL-UNIQUE-END');
    expect(bubble.querySelector('.ti-d')?.textContent).toContain(String(hugeMsg.length));
  });
});
