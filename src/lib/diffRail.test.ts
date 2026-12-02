/**
 * 轨道纯函数（v0.3.14）。
 *
 * 这些函数是「全文件差异位置」轨道唯一的易错点，而 jsdom 量不出像素 —— 只能在这里
 * 把几何与合并规则钉死：
 * 1. `groupRuns` 的段划分与颜色档（`mod` 是「一删一加」两个计数，别只算一头）；
 * 2. `layoutClusters` 的比例几何、最小高度与「2px 内并簇」；
 * 3. `isDense` 的过半判定（整份新增不能被画成实心柱）；
 * 4. `nearestRunIndex` 取段中点最近的一段（段首滚出视口时仍算「正在看这一处」）；
 * 5. `describeCluster` 的并簇文案与真实行号跨度。
 *
 * v0.3.17 补：`thumbGeometry`（滑块下限 / 轨道内夹取）与两类极易画错的极端输入
 * ——「段数远超轨道可容纳的标记数」和「0 段」。这两类在 jsdom 里连一颗标记的
 * 像素都量不到，只能在这里钉住。
 *
 * v0.3.17（轨道收口）再补 `markBoxes`：标记位置从「行号比例」改成**真像素**。
 * 折行的行（长行折成 3 行高）会让行号比例与像素位置脱钩 —— 那条「前 3 行都是
 * 3 倍高」的用例是回归护栏：改回比例口径当场变红。
 */
import { describe, expect, it } from 'vitest';

import type { DiffRow } from './diff';
import {
  clampScrollTop,
  clusterOfRun,
  describeCluster,
  groupRuns,
  isDense,
  layoutClusters,
  markBoxes,
  nearestRunIndex,
  ratioMetrics,
  scrollTopForRatio,
  thumbGeometry,
  type DiffRun,
  type RailMetrics,
} from './diffRail';

/** 构造一组行：`s` = same、`a` = add、`d` = del、`m` = mod、`h` = hunk。 */
function rows(spec: string): DiffRow[] {
  let oldLine = 0;
  let newLine = 0;
  return [...spec].map((ch, index): DiffRow => {
    if (ch === 'h') {
      return { type: 'hunk', text: `@@ -${index} +${index} @@` };
    }
    if (ch === 'a') {
      newLine += 1;
      return { type: 'add', n: newLine, right: `+${index}` };
    }
    if (ch === 'd') {
      oldLine += 1;
      return { type: 'del', o: oldLine, left: `-${index}` };
    }
    oldLine += 1;
    newLine += 1;
    if (ch === 'm') {
      return { type: 'mod', o: oldLine, n: newLine, left: `-${index}`, right: `+${index}` };
    }
    return { type: 'same', o: oldLine, n: newLine, left: `${index}`, right: `${index}` };
  });
}

function run(start: number, end: number, add = 1, del = 0): DiffRun {
  return { start, end, add, del, kind: add > 0 && del > 0 ? 'mod' : add > 0 ? 'add' : 'del' };
}

describe('groupRuns · 段与颜色档', () => {
  it('连续的改动行并成一段，same 行断开', () => {
    const groups = groupRuns(rows('mmmssadds'));
    expect(groups.count).toBe(2);
    expect(groups.runs).toEqual([
      { start: 0, end: 2, add: 3, del: 3, kind: 'mod' },
      { start: 5, end: 7, add: 1, del: 2, kind: 'mod' },
    ]);
  });

  it('mod 行算「一删一加」两个计数；纯 add / 纯 del 只算一头', () => {
    const groups = groupRuns(rows('aamdd'));
    expect(groups.runs[0]).toMatchObject({ add: 3, del: 3, kind: 'mod' });
    const onlyAdd = groupRuns(rows('aaa'));
    expect(onlyAdd.runs[0]).toMatchObject({ add: 3, del: 0, kind: 'add' });
    const onlyDel = groupRuns(rows('ddd'));
    expect(onlyDel.runs[0]).toMatchObject({ add: 0, del: 3, kind: 'del' });
  });

  it('hunk 头不占段号，但归属紧随其后的那段（高亮时头行一起亮）', () => {
    const groups = groupRuns(rows('shas'));
    expect(groups.count).toBe(1);
    expect(groups.runOfRow[1]).toBe(0);
    expect(groups.anchorOfRow[1]).toBeNull();
    expect(groups.anchorOfRow[2]).toBe(0);
    expect(groups.runs[0]).toMatchObject({ start: 2, end: 2 });
  });

  it('只有 same 的 hunk 头留在 -1：不亮、也不是落点', () => {
    const groups = groupRuns(rows('hshs'));
    expect(groups.count).toBe(0);
    expect(groups.runOfRow).toEqual([-1, -1, -1, -1]);
    expect(groups.anchorOfRow.every((value) => value === null)).toBe(true);
  });

  it('锚点只挂段首：段内其余行是 null，跳转不会停在段中间', () => {
    const groups = groupRuns(rows('mmm'));
    expect(groups.anchorOfRow).toEqual([0, null, null]);
    expect(groups.runOfRow).toEqual([0, 0, 0]);
  });
});

describe('layoutClusters · 轨道几何', () => {
  it('按行号比例换算 top / height', () => {
    const clusters = layoutClusters([run(10, 19)], 100, 200);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.top).toBeCloseTo(20);
    expect(clusters[0]?.height).toBeCloseTo(20);
  });

  it('最小高度兜底：一段改一行在 14px 轨道上也要 3px', () => {
    const clusters = layoutClusters([run(999, 999)], 10000, 100);
    expect(clusters[0]?.height).toBe(3);
  });

  it('两段间距 ≤2px 并成一颗（避免画成毛边）', () => {
    // 100 行 / 200px：每行 2px。段 0 行 → top 0 高 6；段 5 行 → top 10 > 6+2，不并
    const apart = layoutClusters([run(0, 2), run(10, 10)], 100, 200);
    expect(apart).toHaveLength(2);
    expect(apart[0]?.merged).toBe(false);

    // 段 0 行高 6，段 3 行 top=6 —— 正好落在「6 + 2」之内，并簇
    const merged = layoutClusters([run(0, 2), run(3, 3)], 100, 200);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.merged).toBe(true);
    expect(merged[0]?.runs).toEqual([0, 1]);
    expect(merged[0]?.firstRun).toBe(0);
    // 合并后高度覆盖到第二段末尾（top 6 + 最小高度 3 = 9）
    expect(merged[0]?.height).toBeCloseTo(9);
  });

  it('railHeight / rowCount 为 0（首帧还没量到）时返回空数组，调用方不必判空', () => {
    expect(layoutClusters([run(0, 1)], 100, 0)).toEqual([]);
    expect(layoutClusters([run(0, 1)], 0, 100)).toEqual([]);
  });
});

describe('isDense · 覆盖过半', () => {
  it('60% 是「不过半」，>60% 才压淡', () => {
    expect(isDense([run(0, 5)], 10)).toBe(false); // 6/10 = 60%
    expect(isDense([run(0, 6)], 10)).toBe(true); // 7/10 = 70%
    expect(isDense([run(0, 179)], 180)).toBe(true); // 整份新增
  });

  it('没有行时不算密集（0/0 不做除法）', () => {
    expect(isDense([], 0)).toBe(false);
  });
});

describe('nearestRunIndex · 当前段', () => {
  it('取段中点离视口中心最近的一段', () => {
    const runs = [run(0, 2), run(100, 120), run(300, 300)];
    expect(nearestRunIndex(runs, 0)).toBe(0);
    expect(nearestRunIndex(runs, 90)).toBe(1);
    expect(nearestRunIndex(runs, 320)).toBe(2);
  });

  it('没有段时返回 -1（轨道随之不点亮任何标记）', () => {
    expect(nearestRunIndex([], 42)).toBe(-1);
  });
});

describe('clusterOfRun · 并簇后的高亮映射', () => {
  it('簇内任一段都映射到同一颗标记', () => {
    const clusters = layoutClusters([run(0, 2), run(3, 3), run(80, 80)], 100, 200);
    expect(clusterOfRun(clusters, 0)).toBe(0);
    expect(clusterOfRun(clusters, 1)).toBe(0);
    expect(clusterOfRun(clusters, 2)).toBe(1);
    expect(clusterOfRun(clusters, 9)).toBe(-1);
  });
});

describe('滚动换算', () => {
  it('clampScrollTop 夹在 [0, scrollHeight - clientHeight] 内', () => {
    expect(clampScrollTop(-40, 1000, 200)).toBe(0);
    expect(clampScrollTop(5000, 1000, 200)).toBe(800);
    expect(clampScrollTop(120, 1000, 200)).toBe(120);
  });

  it('内容比视口短时下限是 0，不返回负数', () => {
    expect(clampScrollTop(30, 100, 400)).toBe(0);
  });

  it('「点哪儿到哪儿」按比例居中：50% → 内容中点减半屏', () => {
    expect(scrollTopForRatio(0.5, 1000, 200)).toBe(400);
    expect(scrollTopForRatio(0, 1000, 200)).toBe(0);
    expect(scrollTopForRatio(1, 1000, 200)).toBe(800);
  });

  it('比例越界 / NaN 都收敛到合法区间', () => {
    expect(scrollTopForRatio(1.6, 1000, 200)).toBe(800);
    expect(scrollTopForRatio(-0.2, 1000, 200)).toBe(0);
    expect(scrollTopForRatio(Number.NaN, 1000, 200)).toBe(0);
  });
});

describe('thumbGeometry · 自绘滑块（v0.3.17）', () => {
  it('按比例走：半程时滑块居中，高度按视口占内容的比例', () => {
    // 内容 1000 / 视口 200 → 可见比例 20%，轨道 600 → 滑块 120 高
    expect(thumbGeometry(400, 1000, 200, 600)).toEqual({ top: 240, height: 120 });
  });

  it('滚到底部时下缘对齐轨道底部，不越界', () => {
    const box = thumbGeometry(800, 1000, 200, 600);
    expect(box.height).toBeCloseTo(120);
    expect(box.top + box.height).toBeCloseTo(600);
  });

  it('超长文件（视口只占 0.67%）滑块被 24px 下限顶住，仍然夹在轨道内', () => {
    // 30000 行内容 / 200 视口 = 0.67% → 600px 轨道上只有 4px，被下限抬到 24px。
    // 旧写法 top = ratio * 600 会在底部把滑块顶出 4px（`.dm` 没有 overflow:hidden）
    const bottom = thumbGeometry(29800, 30000, 200, 600);
    expect(bottom.height).toBe(24);
    expect(bottom.top + bottom.height).toBeCloseTo(600);
    expect(bottom.top).toBeCloseTo(576);
  });

  it('内容比视口矮（没有可滚的）时滑块铺满整条轨道', () => {
    expect(thumbGeometry(0, 120, 400, 600)).toEqual({ top: 0, height: 600 });
  });

  it('轨道还没量到高度（首帧）返回全零，不产生负值', () => {
    expect(thumbGeometry(100, 1000, 200, 0)).toEqual({ top: 0, height: 0 });
  });

  it('scrollTop 越界 / NaN / 负值都夹回轨道内', () => {
    expect(thumbGeometry(9999, 1000, 200, 600).top).toBeCloseTo(480);
    expect(thumbGeometry(-50, 1000, 200, 600).top).toBe(0);
    expect(thumbGeometry(Number.NaN, 1000, 200, 600).top).toBe(0);
  });

  it('scrollHeight 为 0（内容还没渲染）时按 1 处理，不做除零', () => {
    const box = thumbGeometry(0, 0, 200, 600);
    expect(box).toEqual({ top: 0, height: 600 });
  });
});

describe('layoutClusters · 段数远超轨道可容纳的标记数', () => {
  it('200 段挤进 220px：并簇收敛成一颗，段号不丢', () => {
    // 2000 行 / 220px：每行 0.11px，段间隔 10 行（1.1px）远小于最小高度 + 2px 缝
    const runs = Array.from({ length: 200 }, (_, index) => run(index * 10, index * 10));
    const clusters = layoutClusters(runs, 2000, 220);
    expect(clusters.length).toBeLessThan(runs.length / 10);
    expect(clusters[0]?.firstRun).toBe(0);
    // 并簇只合并几何，一颗簇里仍握着全部 200 个段号（悬停文案要报「共 K 处」）
    expect(clusters[0]?.runs).toHaveLength(200);
    for (const cluster of clusters) {
      expect(cluster.top).toBeGreaterThanOrEqual(0);
      expect(cluster.top).toBeLessThan(220);
      // 最小高度 3px 允许在轨道最底部多探出至多一档（原型同样如此，压在窗口底边上）
      expect(cluster.top + cluster.height).toBeLessThanOrEqual(220 + 3);
    }
  });

  it('0 段（整份都是上下文行）→ 没有标记，不画 0 宽柱子', () => {
    expect(layoutClusters([], 500, 300)).toEqual([]);
    expect(isDense([], 500)).toBe(false);
  });

  it('整份新增（一段覆盖全文件）：一颗标记、从顶部铺到底、不留重叠', () => {
    const clusters = layoutClusters([run(0, 399, 400)], 400, 300);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.top).toBe(0);
    expect(clusters[0]?.height).toBeCloseTo(300);
    expect(clusters[0]?.merged).toBe(false);
    // 覆盖 100% → 压淡，不画成一整条实心绿柱
    expect(isDense([run(0, 399, 400)], 400)).toBe(true);
  });
});

describe('markBoxes · 真像素标记（v0.3.17 轨道收口）', () => {
  /**
   * 造一份「按真实行高」的 metrics：`heights` 是每一行折行后的真实高度。
   *
   * 行上沿累加得到内容坐标系，末行之后的上沿就是内容总高 —— 与 `DiffRail` 里
   * `readRailMetrics` 的约定一致（`index >= rowCount` → 内容底）。
   */
  function pixelMetrics(heights: readonly number[], railHeight: number): RailMetrics {
    const tops: number[] = [];
    let cursor = 0;
    for (const height of heights) {
      tops.push(cursor);
      cursor += height;
    }
    const contentHeight = cursor;
    return {
      rowCount: heights.length,
      contentHeight,
      railHeight,
      rowTopOf: (index: number): number | null =>
        index >= heights.length ? contentHeight : (tops[index] ?? null),
    };
  }

  /** 10 行：前 3 行是长行折行（每行 3 倍高 = 54px），其余是单行（18px）。内容高 288。 */
  const WRAPPED_HEAD = pixelMetrics([54, 54, 54, 18, 18, 18, 18, 18, 18, 18], 300);

  it('长行折行时按真实像素排布，而不是按行号比例（回归护栏：比例口径会红）', () => {
    /*
     * 第 6 行（下标 5）在内容坐标 54×3 + 18×2 = 198，占内容高 288 的 68.75%
     * → 300px 轨道上落在 206.25。若按行号比例算，它是 5/10 × 300 = 150 ——
     * 两者差 56px，正是「800 行里 100 处折行、底部漂 5%~10%」那个 bug 的缩小版。
     */
    const clusters = markBoxes([run(0, 0), run(5, 5)], WRAPPED_HEAD);
    expect(clusters).toHaveLength(2);
    // 段在文件头：两种口径都是 0
    expect(clusters[0]?.top).toBeCloseTo(0, 5);
    expect(clusters[0]?.height).toBeCloseTo((54 / 288) * 300, 5);
    // 段在中段：按像素，不按行号
    expect(clusters[1]?.top).toBeCloseTo((198 / 288) * 300, 5);
    expect(clusters[1]?.top).not.toBeCloseTo((5 / 10) * 300, 1);
    expect(clusters[1]?.height).toBeCloseTo((18 / 288) * 300, 5);
  });

  it('一段改到文件尾时下沿 = 内容底（越过末行的下标按内容总高算）', () => {
    const flat = pixelMetrics(new Array<number>(10).fill(18), 300);
    const clusters = markBoxes([run(8, 9)], flat);
    expect(clusters).toHaveLength(1);
    // 第 9 行上沿 144，内容高 180 → 下沿就是 180（最后那 2 行 = 36px）
    expect(clusters[0]?.top).toBeCloseTo((144 / 180) * 300, 5);
    expect(clusters[0]?.height).toBeCloseTo((36 / 180) * 300, 5);
  });

  it('某段量不到（rowTopOf 返回 null）时**只有那一段**退回行号比例', () => {
    const base = WRAPPED_HEAD;
    const holed: RailMetrics = {
      ...base,
      rowTopOf: (index: number): number | null =>
        index === 5 || index === 6 ? null : base.rowTopOf(index),
    };
    const clusters = markBoxes([run(0, 0), run(5, 5)], holed);
    // 前一段照旧走像素
    expect(clusters[0]?.top).toBeCloseTo(0, 5);
    // 后一段的边界行量不到 → 退回比例（5/10 × 300 = 150，段长 1 行 → 30px）
    expect(clusters[1]?.top).toBeCloseTo((5 / 10) * 300, 5);
    expect(clusters[1]?.height).toBeCloseTo((1 / 10) * 300, 5);
  });

  it('量出来是 0 高（`bottom <= top`）也按量不到处理，不产生负高度', () => {
    const zero: RailMetrics = {
      rowCount: 100,
      contentHeight: 1000,
      railHeight: 200,
      rowTopOf: (): number | null => 0,
    };
    const clusters = markBoxes([run(10, 19)], zero);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.top).toBeCloseTo((10 / 100) * 200, 5);
    expect(clusters[0]?.height).toBeCloseTo((10 / 100) * 200, 5);
  });

  it('railHeight / contentHeight 为 0（首帧还没量到）时返回空数组', () => {
    expect(markBoxes([run(0, 1)], pixelMetrics([18, 18], 0))).toEqual([]);
    expect(
      markBoxes([run(0, 1)], { rowCount: 2, contentHeight: 0, railHeight: 100, rowTopOf: () => 0 }),
    ).toEqual([]);
  });

  it('ratioMetrics 复刻老口径：与 layoutClusters 逐字段相同（合并规则只有一处实现）', () => {
    const runs = [run(0, 2), run(3, 3), run(80, 80), run(999, 999)];
    expect(markBoxes(runs, ratioMetrics(1000, 220))).toEqual(layoutClusters(runs, 1000, 220));
  });
});

describe('describeCluster · 悬停提示', () => {
  const parsed = rows('ssmssaassssddss');

  it('单段：第 N 处 / 共 M 处 + 增删统计 + 旧新行号', () => {
    const runs = groupRuns(parsed).runs;
    const clusters = layoutClusters(runs, parsed.length, 300);
    const tip = describeCluster(clusters[0]!, runs, parsed, runs.length);
    expect(tip).not.toBeNull();
    expect(tip?.title).toBe(`第 1 处 / 共 ${runs.length} 处`);
    expect(tip?.stats).toContain('+');
    expect(tip?.stats).toContain('−');
    expect(tip?.lines).toMatch(/^旧 \d+(–\d+)? · 新 \d+(–\d+)?$/);
  });

  it('并簇：标题写「第 N 处起 · 共 K 处相邻改动（已合并）」，行号跨度取整簇', () => {
    // 300 行 / 300px：每行 1px。两段挨着，必然并簇
    const runs = [run(10, 12), run(14, 16)];
    const clusters = layoutClusters(runs, 300, 300);
    expect(clusters[0]?.merged).toBe(true);
    const tip = describeCluster(clusters[0]!, runs, parsed, 2);
    expect(tip?.title).toBe('第 1 处起 · 共 2 处相邻改动（已合并）');
  });

  it('段内夹着「另一侧没有行号」的行时，行号取该侧的首末真实行号', () => {
    // a = 只有新行号，d = 只有旧行号
    const mixed = rows('aadd');
    const runs = groupRuns(mixed).runs;
    const clusters = layoutClusters(runs, mixed.length, 200);
    const tip = describeCluster(clusters[0]!, runs, mixed, runs.length);
    expect(tip?.lines).toBe('旧 1–2 · 新 1–2');
  });

  it('簇下标越界（切标签瞬间）返回 null，不抛错', () => {
    expect(describeCluster({ top: 0, height: 2, kind: 'add', runs: [0], merged: false, firstRun: 3 }, [], [], 0)).toBeNull();
  });
});
