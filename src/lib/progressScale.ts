import type { GitProgress } from '../store';

/**
 * 把「阶段内百分比」映射到「整件事的百分比」。
 *
 * ## 为什么必须映射
 *
 * git 的进度是**分段**的，而且各段分母不同：`Receiving objects` 走到 100% 之后，
 * `Resolving deltas` 会**从 0% 重新开始**。直接把 `percent` 当宽度喂给按钮，
 * 用户会看到进度条满了 → 突然归零 → 再爬一遍。那是很多 git GUI 的经典 bug，
 * 也是「它是不是失败了」这个疑问的来源。
 *
 * ## 怎么映射
 *
 * 给每个阶段划一个固定区间，段内做线性插值。区间按「典型耗时占比」分，
 * 不是为了精确（本来也不精确），是为了**让条永远向前**：
 *
 * ```
 * 枚举   3 ─ 8
 * 统计        8 ─ 12
 * 压缩             12 ─ 20
 * 写入 / 接收            20 ─ 70      ← 传输是大头
 * 解析                        70 ─ 88
 * 检出                             88 ─ 100
 * ```
 *
 * 写入（push）和接收（pull）共用 20-70：两者不会同时出现。
 *
 * ## 为什么还要单调化
 *
 * 即使映射了，`--progress` 的输出也可能因为缓冲抖动而回退一两格
 * （git 会重绘同一阶段的行）。取 `max(上一次, 本次)` 保证条只进不退 ——
 * 进度条倒退比进度条慢一点更让人怀疑程序出错。
 */
const RANGES: Array<{ match: string; from: number; to: number }> = [
  /*
   * 枚举对象从 3 起、不是 0。
   *
   * `Enumerating objects` 那行**没有百分号**（分母要枚举完才知道），后端按 0%
   * 上报。区间起点若还是 0，第一帧的条宽就是 0 —— 和「还在等」看不出区别，
   * 用户会以为点了没反应。留 3 个百分点：一有 tick 条就明显不是空的，
   * 而 3% 又少到不会让人误以为「快完了」。
   */
  { match: '枚举对象', from: 3, to: 8 },
  { match: '统计对象', from: 8, to: 12 },
  { match: '压缩对象', from: 12, to: 20 },
  { match: '写入对象', from: 20, to: 70 },
  { match: '接收对象', from: 20, to: 70 },
  { match: '解析增量', from: 70, to: 88 },
  { match: '检出文件', from: 88, to: 100 },
];

/**
 * 算整件事的百分比（0~100）。
 *
 * `prev` 是上一次的 `overall`（首帧传 0）：用来单调化。
 * 认不出的阶段退回 `percent`，并同样受 `prev` 约束。
 */
export function overallPercent(tick: Omit<GitProgress, 'overall'>, prev: number): number {
  // 先把阶段内百分比夹住：负数 / 超过 100 都是脏数据，不能带进插值
  const p = Math.max(0, Math.min(100, tick.percent));
  const hit = RANGES.find((range) => tick.phase.includes(range.match));
  const raw = hit === undefined ? p : hit.from + ((hit.to - hit.from) * p) / 100;
  const clamped = Math.max(0, Math.min(100, raw));
  return Math.max(prev, clamped);
}

/** 阶段变了要重新给条宽度：同一阶段的抖动才单调化，跨阶段用新区间。 */
export function nextOverall(
  tick: Omit<GitProgress, 'overall'>,
  prev: GitProgress | null,
): number {
  if (prev === null || prev.path !== tick.path || prev.kind !== tick.kind) {
    // 换了一个操作：从头算，不要沿用上一轮的进度
    return overallPercent(tick, 0);
  }
  return overallPercent(tick, prev.overall);
}
