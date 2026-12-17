/**
 * ZGit · 「获取更新 / 一键推送」一对多动效的几何与时序（纯函数，v0.3.17 · 计划第 28 条）。
 *
 * 原型：`prototype/all-stuff-anim.html`（1307 行）。**语义必须对齐真实代码**，
 * 否则「单位」就错了 —— 单位错了，动作怎么画都是谎话：
 *
 * - 「获取更新」= `syncPull({ allBranches: true })`：拉**当前分支** + 把**其他本地分支
 *   快进到各自上游**（不碰别的内容）。所以它的单位是**分支**（一枚胶囊一支），
 *   当前分支那枚落到列表左端后把列表逐行撑开，其他分支各落进侧栏自己那行；
 * - 「一键推送」（原「推送所有」）= `pushAll()`：**当前分支的提交 + 全部本地标签**，不推其他分支。
 *   所以它的单位是「一摞提交」+「几片标签」。
 *
 * 与第 27 / 26 条的关系：落行直接用 `pullStuff.ts` 的 `landingY` / `landRow`；
 * 抵达推送按钮的回执沿用第 29 条的 `is-thunk` + `is-taken`（泛光 + 轻沉），
 * 这里**不发明第三种「进去了」的表达**。10 条封顶沿用第 26 条的 `flyCountOf` 口径。
 * 第②段的聚集点统一在底部消息提示上方（`hooks/motionDock.ts`）。
 */
import { DOCK } from './motionDock';

/** 一对多动效的时长（ms，原型实测：更新 1.54s/3 条、1.83s/6 条；推送 1.55s）。 */
export const ALL_T = {
  /** 一枚分支胶囊从按钮飞到落点 */
  chipFly: 520,
  /** 相邻两枚胶囊的错峰 */
  chipGap: 96,
  /** 胶囊的弧顶（奇偶交替 ±2° 旋转） */
  chipArc: 26,
  /** 胶囊落定后，列表逐行撑开的间隔 */
  rowGap: 96,
  /**
   * 未推送的行「轻收」：只轻微缩到 .98，**不降透明**（v1.2.12：原来降 .42，
   * 深色主题下几乎融进背景，一键推送读起来像「提交先黑一下、再飞出去」）。
   * 时长从 280 收到 140 —— 行只是轻轻收一下，随后立刻恢复原样。
   */
  prune: 140,
  pruneScale: 0.98,
  pruneOpacity: 1,
  /** 捆弹出 */
  bundlePop: 220,
  /** 捆站住一眼（它是这次动作的主体）；与其余四处统一成 `DOCK.hold` */
  bundleHold: DOCK.hold,
  /** 捆压进推送按钮 */
  plunge: 360,
  /** 触到按钮那一刻占飞行的比例 */
  slotAt: 0.82,
  /** 一片标签从侧栏飞到按钮 */
  tagFly: 340,
  /** 相邻两片的错峰 */
  tagGap: 84,
  /** 标签片的弧顶 / 终态缩放（.46 = 一路保持原大小，贴近按钮才收进去） */
  tagArc: 54,
  tagEndScale: 0.46,
  /**
   * 单条直飞（v0.3.17 · 计划第 28 条的单条分支）：只有**一条**待推送提交时，
   * 不建捆、不留停留，那一条的副本从自己那一行直接飞进按钮中心。
   * 取值与「轻收 + 站住 + 压入」那三段无关，是一段连续飞行（见 `planPushMs`）。
   */
  singleFly: 320,
  /** 收尾 */
  tail: 300,
  /** 失败：按钮红底留多久 */
  fail: 900,
} as const;

/** 一枚分支胶囊要飞的参数。 */
export interface BranchChipSpec {
  name: string;
  /** 落后上游几个提交（`↓N`；当前分支为 0 时不显示） */
  behind: number;
  /** 落点（侧栏那一行的中心，或列表左端） */
  to: { x: number; y: number };
  /** 是否是「当前分支」那一枚（它落定后会炸开成 n 行） */
  explode: boolean;
}

/** 一个点。 */
export interface Point {
  x: number;
  y: number;
}

/** 一个矩形。 */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * 当前分支那枚的落点：**列表左端**，不是行中心。
 *
 * 行有七八百像素宽，落在中心会显得「飘在列表上方偏右」，不像「进了列表」。
 * `+104` 是原生行里「泳道 + 行号 + 消息」开始的位置（原型实测）。
 */
export function listLeftAnchor(list: Box): Point {
  return { x: list.left + 104, y: list.top + 15 };
}

/** 侧栏某分支行的落点（行中心）。 */
export function branchAnchor(row: Box): Point {
  return { x: row.left + row.width / 2, y: row.top + row.height / 2 };
}

/**
 * 这一枚胶囊要不要飞？
 *
 * **已经同步的分支不飞** —— 让它飞一趟等于谎报一次操作（原型反复强调的一条）。
 * 判据是「落后上游 0 个提交」或「没有上游」：两种情况下「更新它」什么都不会发生。
 */
export function branchesToFly(
  branches: ReadonlyArray<{ name: string; behind: number; isCurrent: boolean; hasUpstream?: boolean }>,
): Array<{ name: string; behind: number; isCurrent: boolean }> {
  return branches
    .filter((branch) => branch.behind > 0)
    .map((branch) => ({ name: branch.name, behind: branch.behind, isCurrent: branch.isCurrent }));
}

/** 一次「获取更新」要飞的胶囊数（当前分支 + 需要快进的其他分支）。 */
export function chipCountOf(
  branches: ReadonlyArray<{ name: string; behind: number; isCurrent: boolean }>,
): number {
  return branchesToFly(branches).length;
}

/**
 * 分支胶囊的飞行帧：`sx0 .34` 起手、62% 处抬弧、终点回到 1（落进侧栏那行）。
 */
export function chipFrames(
  dx: number,
  dy: number,
  index: number,
): Array<Record<string, string | number>> {
  const rot = index % 2 === 0 ? -2 : 2;
  return [
    { transform: 'translate(0px,0px) scale(0.34)', opacity: 0, offset: 0 },
    {
      transform: `translate(${(dx * 0.08).toFixed(2)}px,${(dy * 0.08).toFixed(2)}px) scale(0.5)`,
      opacity: 1,
      offset: 0.12,
    },
    {
      transform: `translate(${(dx * 0.62).toFixed(2)}px,${(dy * 0.58 - ALL_T.chipArc).toFixed(2)}px) rotate(${rot}deg) scale(0.78)`,
      opacity: 1,
      offset: 0.62,
    },
    {
      transform: `translate(${dx.toFixed(2)}px,${dy.toFixed(2)}px) rotate(0deg) scale(1)`,
      opacity: 1,
      offset: 1,
    },
  ];
}

/**
 * 未推送的行「轻收」：只轻微缩到 .98、**不降透明**，朝聚集点轻靠一点点。
 *
 * v1.2.12：原来是「缩 .93 + 降到 .42」。42% 的行在深色主题上几乎融进背景，
 * 一键推送时先暗一下再飞出去，读起来像这些提交「黑了一下」；而它们推完
 * 仍然在列表里，没有理由压暗。现在只留 2% 的轻缩与很小的位移。
 *
 * 整行缩没并隐藏也不行：列表顶上会空出几个洞 —— 那一秒看起来像数据丢了。
 */
export function pruneFrames(dx: number, dy: number): Array<Record<string, string | number>> {
  return [
    { transform: 'translate(0px,0px) scale(1)', opacity: 1 },
    {
      transform: `translate(${dx.toFixed(2)}px,${dy.toFixed(2)}px) scale(${ALL_T.pruneScale})`,
      opacity: ALL_T.pruneOpacity,
    },
  ];
}

/** 捆压进推送按钮的帧（终态压扁成一条，与第 26/29 条同一套语言）。 */
export function bundlePlungeFrames(dx: number, dy: number): Array<Record<string, string | number>> {
  return [
    { transform: 'translate(0px,0px) scale(1)', opacity: 1, offset: 0 },
    {
      transform: `translate(${(dx * 0.5).toFixed(2)}px,${(dy * 0.46).toFixed(2)}px) scale(0.9,0.7)`,
      opacity: 1,
      offset: 0.48,
    },
    {
      transform: `translate(${dx.toFixed(2)}px,${dy.toFixed(2)}px) scale(0.6,0.08)`,
      opacity: 0,
      offset: 1,
    },
  ];
}

/** 一片标签飞进按钮的帧（`sx0 1` → `sx1 .46`：保持原尺寸跑完长距离）。 */
export function tagChipFrames(
  dx: number,
  dy: number,
  index: number,
): Array<Record<string, string | number>> {
  const rot = index % 2 === 0 ? -3 : 3;
  return [
    { transform: 'translate(0px,0px) scale(1)', opacity: 0, offset: 0 },
    {
      transform: `translate(${(dx * 0.08).toFixed(2)}px,${(dy * 0.08).toFixed(2)}px) scale(1)`,
      opacity: 1,
      offset: 0.12,
    },
    {
      transform: `translate(${(dx * 0.62).toFixed(2)}px,${(dy * 0.58 - ALL_T.tagArc).toFixed(2)}px) rotate(${rot}deg) scale(${(ALL_T.tagEndScale * 2).toFixed(2)})`,
      opacity: 1,
      offset: 0.62,
    },
    {
      transform: `translate(${dx.toFixed(2)}px,${dy.toFixed(2)}px) rotate(0deg) scale(${ALL_T.tagEndScale})`,
      opacity: 0,
      offset: 1,
    },
  ];
}

/**
 * 单条推送的帧：那一条提交的副本从自己那一行直接飞进按钮中心。
 *
 * 与多条那套（`pruneFrames` 轻收成摞 → 捆 → `bundlePlungeFrames` 压入）的区别只有
 * 「中间那一站」：一条时没有可聚集的对象，照搬会把一次推送演成假批量
 * （规范原话：「聚集到某处（**如果是一条则没有此步骤**），并短暂停留」）。
 * 末段压扁成 `0.2/0.08`，与捆的终态同一套缩放语言，进按钮时不会留一块方块。
 */
export function singleRowFrames(dx: number, dy: number): Array<Record<string, string | number>> {
  return [
    { transform: 'translate(0px,0px) scale(1)', opacity: 0, offset: 0 },
    {
      transform: `translate(${(dx * 0.1).toFixed(2)}px,${(dy * 0.06 - 18).toFixed(2)}px) scale(1)`,
      opacity: 1,
      offset: 0.16,
    },
    {
      transform: `translate(${(dx * 0.64).toFixed(2)}px,${(dy * 0.58 - 26).toFixed(2)}px) scale(0.66)`,
      opacity: 1,
      offset: 0.64,
    },
    {
      transform: `translate(${dx.toFixed(2)}px,${dy.toFixed(2)}px) scale(0.2,0.08)`,
      opacity: 0,
      offset: 1,
    },
  ];
}

/**
 * 「获取更新」从起手到可以再点一次的总时长。
 *
 * 胶囊飞 520 + 错峰 (chips−1)×96 + 列表逐行撑开 (rows−1)×96 + 高度 220 + 内容 150，
 * 实测 3 条 ≈1.54s、6 条 ≈1.83s。
 *
 * v0.4.7 起**多枚**时前面还有一段聚集（聚到统一聚集点 + 打捆 + 站住 240ms）；
 * 只有一枚时没有这一段（规范「如果是一条则没有此步骤」），公式跟着分叉。
 */
export function planUpdateMs(chips: number, rows: number): number {
  const count = Math.max(0, Math.trunc(chips));
  const gather =
    count > 1 ? DOCK.gather + (count - 1) * DOCK.stagger + DOCK.pop + DOCK.hold : 0;
  const chipPart = ALL_T.chipFly + Math.max(0, count - 1) * ALL_T.chipGap;
  const rowPart = Math.max(0, rows - 1) * ALL_T.rowGap + 220 + 150;
  return gather + chipPart + rowPart;
}

/**
 * 「一键推送」的总时长（ms）。
 *
 * 多条：轻收 140（`prune`）+ 站住 240（`bundleHold`）+ 压入 360（`plunge`）
 * + 标签 (tags−1)×84 + 340 + 收尾 300，实测 ≈1.38s（v1.2.12 轻收从 280 收到 140）。
 *
 * 单条（`commits === 1`）：**没有**「聚成摞 → 建捆 → 站住」这三段
 * （规范：「聚集到某处（如果是一条则没有此步骤）」），那一条直接飞进按钮，
 * 只剩 `singleFly` 一段。公式必须跟着分叉，否则会出现「动画早演完了、按钮还在按
 * 旧口径等着」的错位。`commits` 默认 2（=「多条」，保持既有调用与既有数字不变）。
 */
export function planPushMs(tags: number, commits = 2): number {
  const tail =
    Math.max(0, tags - 1) * ALL_T.tagGap + ALL_T.tagFly + ALL_T.tail;
  if (commits <= 1) {
    return ALL_T.singleFly + tail;
  }
  return ALL_T.prune + ALL_T.bundleHold + ALL_T.plunge + tail;
}
