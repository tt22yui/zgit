/**
 * `lib/graph.ts` 单测：泳道计算 + SVG 几何。
 *
 * 夹具刻意包含：线性历史、分叉 + 合并、中文提交信息、同一提交被两条泳道引用的收敛点。
 */
import { describe, expect, it } from 'vitest';

import { computeGraph, graphGeometry, laneColor, laneLineVar, laneTintVar, laneX } from './graph';
import type { Commit } from './types';

/** 构造提交夹具（默认中文作者与 ISO 时间，贴近真实仓库）。 */
function commit(hash: string, parents: string[], msg = `feat: 提交 ${hash}`): Commit {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    msg,
    author: '张三',
    authorEmail: 'zhangsan@example.com',
    ts: '2026-10-28T15:30:00+08:00',
    parents,
    isMerge: parents.length > 1,
    unpushed: false,
  };
}

/** 线性历史：c3 → c2 → c1。 */
const linear: Commit[] = [commit('ccc3333', ['bbb2222']), commit('bbb2222', ['aaa1111']), commit('aaa1111', [])];

/** 分叉后合并：m(merge) → a / b → base。 */
const forkMerge: Commit[] = [
  commit('mmm0000', ['aaa1111', 'bbb2222'], 'Merge branch "feature/中文分支"'),
  commit('aaa1111', ['base000']),
  commit('bbb2222', ['base000']),
  commit('base000', []),
];

describe('computeGraph · 线性历史', () => {
  it('每行都落在泳道 0，且 before/after 只描述一条泳道', () => {
    const rows = computeGraph(linear);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.lane)).toEqual([0, 0, 0]);
    expect(rows[0]?.before).toEqual([]);
    expect(rows[0]?.after).toEqual(['bbb2222']);
    expect(rows[1]?.before).toEqual(['bbb2222']);
    expect(rows[1]?.after).toEqual(['aaa1111']);
  });

  it('初始提交把泳道清空（after 为空数组）', () => {
    const rows = computeGraph(linear);
    expect(rows[2]?.after).toEqual([]);
    expect(rows[2]?.type).toBe('normal');
  });

  it('空输入返回空数组，不抛错', () => {
    expect(computeGraph([])).toEqual([]);
  });
});

describe('computeGraph · 分叉与合并', () => {
  it('合并提交的第二父提交占用新泳道，并产生一条 extra 连线', () => {
    const rows = computeGraph(forkMerge);
    const mergeRow = rows[0];
    expect(mergeRow?.type).toBe('merge');
    expect(mergeRow?.lane).toBe(0);
    expect(mergeRow?.extra).toEqual([{ from: 0, to: 1 }]);
    expect(mergeRow?.after).toEqual(['aaa1111', 'bbb2222']);
    expect(mergeRow?.laneCount).toBe(2);
  });

  it('分叉的两条分支各自占一条泳道', () => {
    const rows = computeGraph(forkMerge);
    expect(rows[1]?.lane).toBe(0);
    expect(rows[2]?.lane).toBe(1);
  });

  it('同一提交被两条泳道引用时收敛到一条泳道（merges）', () => {
    const rows = computeGraph(forkMerge);
    const baseRow = rows[3];
    expect(baseRow?.lane).toBe(0);
    expect(baseRow?.merges).toEqual([{ from: 1, to: 0 }]);
    // 收敛后尾部空闲泳道被裁掉
    expect(baseRow?.after).toEqual([]);
    expect(baseRow?.laneCount).toBe(2);
  });

  it('中文提交信息与 isMerge 标记原样保留', () => {
    const rows = computeGraph(forkMerge);
    expect(rows[0]?.commit.msg).toBe('Merge branch "feature/中文分支"');
    expect(rows[0]?.commit.isMerge).toBe(true);
    expect(rows[3]?.commit.isMerge).toBe(false);
  });
});

describe('laneColor / laneX', () => {
  it('颜色在 5 色内循环，负数也安全', () => {
    expect(laneColor(0)).toBe('var(--lane-0)');
    expect(laneColor(4)).toBe('var(--lane-4)');
    expect(laneColor(5)).toBe('var(--lane-0)');
    expect(laneColor(-1)).toBe('var(--lane-4)');
  });

  it('横坐标步长 13、起点 9', () => {
    expect(laneX(0)).toBe(9);
    expect(laneX(1)).toBe(22);
    expect(laneX(3)).toBe(48);
  });
});

describe('graphGeometry', () => {
  it('宽度按 laneCount 计算，节点落在本行泳道中心线', () => {
    const row = computeGraph(forkMerge)[0];
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }
    const geometry = graphGeometry(row, false, 'var(--bg)');
    expect(geometry.width).toBe(laneX(1) + 9);
    expect(geometry.height).toBe(34);
    expect(geometry.node.cx).toBe(9);
    expect(geometry.node.cy).toBe(17);
    // v0.3.12：已推送 = 实心圆（填充泳道色、无描边），不再是「未选中一律空心」
    expect(geometry.node.fill).toBe('var(--lane-0)');
    expect(geometry.node.stroke).toBe('none');
    expect(geometry.node.r).toBe(4);
  });

  /*
   * v0.3.17：「紧凑」密度已删，行高只剩 30。这条用例保留但换了口径 ——
   * 它不是「紧凑模式」的验收，而是钉住「几何**跟着入参走**、不许写死 30」：
   * 拿 24 当探针，写死 30 的实现会立刻在这里露馅。
   */
  it('行高参数不是 30（探针 24）：中线下移、上下半段收在 24 内、弯线不越界', () => {
    const row = computeGraph(forkMerge)[0];
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }
    const geometry = graphGeometry(row, false, 'var(--bg)', 24);
    expect(geometry.height).toBe(24);
    expect(geometry.node.cy).toBe(12);
    for (const line of [...geometry.upper, ...geometry.lower]) {
      expect(line.y1).toBeGreaterThanOrEqual(0);
      expect(line.y2).toBeLessThanOrEqual(24);
    }
    // 主父连线落在下半段终点（行底），下一行的上半段从 0 起，接缝对齐
    const low = geometry.lower.find((line) => line.x === laneX(0));
    expect(low?.y1).toBe(12);
    expect(low?.y2).toBe(24);
  });

  it('选中态：半径 +1，实心/空心与配色都不变', () => {
    const row = computeGraph(forkMerge)[0];
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }
    const normal = graphGeometry(row, false);
    const geometry = graphGeometry(row, true);
    expect(geometry.node.r).toBe(normal.node.r + 1);
    expect(geometry.node.r).toBe(5);
    // 形态不跟着选中变：填充/描边与未选中时完全一致
    expect(geometry.node.fill).toBe(normal.node.fill);
    expect(geometry.node.stroke).toBe(normal.node.stroke);
    expect(geometry.node.strokeWidth).toBe(2);
    expect(geometry.mergeDot).toBeNull();
  });

  it('未推送：空心圆（填充吃行背景、描边泳道色）；选中也不取消空心', () => {
    const row = computeGraph(forkMerge)[0];
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }
    const pushSet = new Set([row.commit.hash]);
    const normal = graphGeometry(row, false, 'var(--row-bg)', 30, pushSet);
    expect(normal.node.fill).toBe('var(--row-bg)');
    expect(normal.node.stroke).toBe('var(--lane-0)');
    expect(normal.node.r).toBe(4);

    // 关键回归：选中只放大，不把「未推送」这条信息抹掉
    const selected = graphGeometry(row, true, 'var(--row-bg)', 30, pushSet);
    expect(selected.node.fill).toBe('var(--row-bg)');
    expect(selected.node.stroke).toBe('var(--lane-0)');
    expect(selected.node.r).toBe(5);
  });

  it('已丢弃（orphaned）：空心虚线灰圈，优先级高于「未推送」的空心实线圈', () => {
    const row = computeGraph(forkMerge)[0];
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }
    const hash = row.commit.hash;
    // 两个集合都含它：形态必须取 orphaned（它已经推不上去了，画成「等着推」同样是错的）
    const orphaned = graphGeometry(row, false, 'var(--row-bg)', 30, new Set([hash]), null, new Set([hash]));
    expect(orphaned.node.fill).toBe('var(--row-bg)');
    expect(orphaned.node.stroke).toBe('var(--text-3)');
    expect(orphaned.node.dash).toBe('3 2');
    expect(orphaned.lower.every((line) => line.orphaned)).toBe(true);

    // 常态：没有这一档时既不加虚线，也不会多出 orphaned 标记（老调用方行为不变）
    const normal = graphGeometry(row, false, 'var(--row-bg)', 30, new Set([hash]));
    expect(normal.node.dash).toBeNull();
    expect(normal.node.stroke).toBe('var(--lane-0)');
    expect(normal.lower.every((line) => line.orphaned)).toBe(false);
  });

  it('合并节点不再画内点；上下半段连线数量正确', () => {
    const rows = computeGraph(forkMerge);
    const mergeRow = rows[0];
    const baseRow = rows[3];
    expect(mergeRow).toBeDefined();
    expect(baseRow).toBeDefined();
    if (mergeRow === undefined || baseRow === undefined) {
      return;
    }
    // v0.3.12：形态只表达「推送与否」，合并提交不再额外画内点
    expect(graphGeometry(mergeRow, false).mergeDot).toBeNull();

    const baseGeometry = graphGeometry(baseRow, false);
    /*
     * before 里两条泳道都在等 base000，但只有节点所在的 0 号泳道该有一段竖线：
     * 1 号泳道是在本行收敛过来的，那半格由弯线表达。以前两条都画，1 号那条会一直
     * 画到中线然后悬在空中（节点其实在左边那条泳道上）。
     */
    expect(baseGeometry.upper).toHaveLength(1);
    expect(baseGeometry.upper[0]?.x).toBe(laneX(0));
    expect(baseGeometry.lower).toHaveLength(0); // after = []
    expect(baseGeometry.curves).toHaveLength(1); // merges 的贝塞尔弯线
  });
});

/* ==========================================================================
   T5 追加：含**合并提交**的夹具（≥3 分支 + 分叉 + 合并）
   目的：锁死「悬空圆点 / 断头线」这类回归 —— 历史列表第 2 行曾被认为
   「两个相邻圆点且没有向下的连线」，这里用几何断言给出可证伪的判据。
   ========================================================================== */

/**
 * 三路夹具（模拟 `git log --all --date-order` 的输出顺序）：
 *
 * ```text
 *   tip0003  (hotfix 分支的最新提交，没有别的泳道期待它 → 独占一条泳道)
 *   mer0001  Merge branch "feature/x" into main  ← 合并提交（两个父）
 *   main001  main 上的提交
 *   fea0002  feature 上的提交
 *   base000  共同祖先（三条泳道在此收敛）
 * ```
 */
const threeWay: Commit[] = [
  commit('tip0003', ['base000'], 'feat: hotfix 分支上的提交'),
  commit('mer0001', ['main001', 'fea0002'], 'Merge branch "feature/x" into main'),
  commit('main001', ['base000'], 'feat: main 上的提交'),
  commit('fea0002', ['base000'], 'feat: feature 上的提交'),
  commit('base000', [], 'chore: 初始提交'),
];

describe('computeGraph · 三分支分叉 + 合并（T5 夹具）', () => {
  it('合并提交的第二父提交占据新泳道，并产生一条 extra 边', () => {
    const rows = computeGraph(threeWay);
    const mergeRow = rows[1];
    expect(mergeRow?.type).toBe('merge');
    expect(mergeRow?.extra).toEqual([{ from: 1, to: 2 }]);
    // 第一父接管本泳道、第二父落在右侧泳道
    expect(mergeRow?.after).toEqual(['base000', 'main001', 'fea0002']);
  });

  it('三条泳道在共同祖先处收敛，产生 2 条 merges 边并裁掉尾部空泳道', () => {
    const rows = computeGraph(threeWay);
    const baseRow = rows[4];
    expect(baseRow?.lane).toBe(0);
    expect(baseRow?.merges).toEqual([
      { from: 1, to: 0 },
      { from: 2, to: 0 },
    ]);
    expect(baseRow?.after).toEqual([]);
  });
});

describe('graphGeometry · 合并边必须是「从合并点弯向右侧泳道的曲线」', () => {
  it('第二父边不是水平断头线：起点是本行中线、终点是目标泳道的行底', () => {
    const rows = computeGraph(threeWay);
    const mergeRow = rows[1];
    expect(mergeRow).toBeDefined();
    if (mergeRow === undefined) {
      return;
    }
    const geometry = graphGeometry(mergeRow, false);
    const from = laneX(1);
    const to = laneX(2);
    // 第一父（本泳道）+ 第二父（右侧泳道）各一条曲线：merges 为空，curves 只有 extra
    expect(geometry.curves).toHaveLength(1);
    const curve = geometry.curves[0];
    expect(curve).toBeDefined();
    if (curve === undefined) {
      return;
    }
    /*
     * 起点在圆环内侧（中线 + 3.7 = 18.7）、终点落在目标泳道的行底，才能与下一行竖线接上。
     * 起点不再取圆心：曲线有斜率，从圆心出发时在圆的半径处已经偏出 1~2px，
     * 露在圆外的第一段就是个小三角尖（毛刺）。收进圆环后由圆盖住衔接处。
     */
    // 34 行高：中线 17、圆环内侧 17 + 3.7 = 20.70、行底 34
    expect(curve.d.startsWith(`M${from},20.70`)).toBe(true);
    expect(curve.d.endsWith(`${to},34`)).toBe(true);
    // 关键回归点：控制点不能全都压在中线上（那样画出来是直线，不是曲线）
    expect(curve.d).toContain('C');
    expect(curve.d).not.toBe(`M${from},17 C${from},17 ${to},17 ${to},17`);
  });

  it('第二父边的目标泳道不再补竖线：这条边整段只由弯线表达', () => {
    const rows = computeGraph(threeWay);
    const mergeRow = rows[1];
    expect(mergeRow).toBeDefined();
    if (mergeRow === undefined) {
      return;
    }
    const geometry = graphGeometry(mergeRow, false);
    const target = mergeRow.extra[0];
    expect(target).toBeDefined();
    if (target === undefined) {
      return;
    }
    /*
     * 这条泳道是本行由 extra 新建的（本行之前不存在），弯线本身就从节点走到行底，
     * 再补一根「中线→行底」的竖线，它的顶端会在弯线接点上方冒出一个小尖
     * （撤掉之后就是这个断言在守）。
     */
    const lowerAtTarget = geometry.lower.filter((line) => line.x === laneX(target.to));
    expect(lowerAtTarget).toHaveLength(0);
    /* 但不能因此断线：弯线必须正好落到行底，下一行的上半段才接得上 */
    const curve = geometry.curves.find((item) => item.d.endsWith(`${laneX(target.to)},34`));
    expect(curve).toBeDefined();
  });

  it('每一行的节点都不是悬空圆点：节点泳道至少有向上或向下的一条线', () => {
    const rows = computeGraph(threeWay);
    rows.forEach((row, index) => {
      const geometry = graphGeometry(row, false);
      const cx = geometry.node.cx;
      const hasUpper = geometry.upper.some((line) => line.x === cx);
      const hasLower = geometry.lower.some((line) => line.x === cx);
      expect({ index, connected: hasUpper || hasLower }).toEqual({ index, connected: true });
      // 合并内点必须与节点同心（同心才是一个点，不会出现「两个相邻圆点」）
      if (geometry.mergeDot !== null) {
        expect(geometry.mergeDot.cx).toBe(geometry.node.cx);
        expect(geometry.mergeDot.cy).toBe(geometry.node.cy);
        expect(geometry.mergeDot.r).toBeLessThan(geometry.node.r);
      }
    });
  });

  it('线性历史（真实仓库 3 提交形状）每行节点上下都有线，不会断连', () => {
    const rows = computeGraph(linear);
    expect(graphGeometry(rows[1] as never, false).upper).toHaveLength(1);
    const second = graphGeometry(rows[1] as never, false);
    expect(second.upper[0]?.x).toBe(second.node.cx);
    expect(second.lower[0]?.x).toBe(second.node.cx);
  });
});

/* ============ v0.3.17：「不在当前链上」只压线，不动节点（计划第 20 条） ============ */

describe('offChainSet · 与「未推送」共用淡化档，节点保持实心', () => {
  const rows = computeGraph(linear);
  const target = rows[1];
  if (target === undefined) {
    throw new Error('夹具应有第二行');
  }
  const offSet = new Set([target.commit.hash]);

  it('离链的行：泳道线走 dim，节点仍是实心满色', () => {
    const geometry = graphGeometry(target, false, 'var(--row-bg)', 30, undefined, null, undefined, offSet);
    // 下半段那条线属于「本行 → 父提交」，本行离链 → 必须压淡
    expect(geometry.lower.some((line) => line.dim)).toBe(true);
    // 节点不看 offChainSet：实心 = 提交还在（孔洞填充仍是泳道色）
    expect(geometry.node.dim).toBe(false);
    expect(geometry.node.fill).toBe(laneColor(target.lane));
    expect(geometry.node.stroke).toBe('none');
  });

  it('不传 offChainSet 时几何与改动前逐字段一致（老调用方零影响）', () => {
    const before = graphGeometry(target, false, 'var(--row-bg)', 30);
    const empty = graphGeometry(target, false, 'var(--row-bg)', 30, undefined, null, undefined, new Set());
    expect(empty).toEqual(before);
    expect(before.lower.every((line) => !line.dim)).toBe(true);
  });

  it('两端任一端离链就压淡（跨越分界的那条边要整条读得出来）', () => {
    // 本行在链上、上一行离链 → 上半段那条边也要压淡
    const onChain = rows[2];
    if (onChain === undefined) {
      throw new Error('夹具应有第三行');
    }
    const geometry = graphGeometry(
      onChain,
      false,
      'var(--row-bg)',
      30,
      undefined,
      target.commit.hash,
      undefined,
      offSet,
    );
    expect(geometry.upper.some((line) => line.dim)).toBe(true);
  });
});

/* ============ v0.3.17：名条的泳道令牌（计划第 21 条） ============ */

describe('laneTintVar / laneLineVar · 与 laneColor 同一槽位', () => {
  it('三条泳道下标 → 同一槽位的三个令牌（不串色）', () => {
    expect(laneColor(2)).toBe('var(--lane-2)');
    expect(laneTintVar(2)).toBe('var(--lane-2-tint)');
    expect(laneLineVar(2)).toBe('var(--lane-2-line)');
  });

  it('超过 5 条泳道时与 laneColor 一样回绕，负数也安全', () => {
    expect(laneTintVar(5)).toBe('var(--lane-0-tint)');
    expect(laneLineVar(7)).toBe('var(--lane-2-line)');
    expect(laneTintVar(-1)).toBe('var(--lane-4-tint)');
  });
});
