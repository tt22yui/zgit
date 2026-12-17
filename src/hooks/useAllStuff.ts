/**
 * ZGit · 「获取更新 / 推送所有」一对多动效（v0.3.17 · 计划第 28 条）。
 *
 * 几何与时序在 `hooks/allStuff.ts`（纯函数 + 单测）；落行直接用第 27 条的
 * `landingY` / `landRow`（**不复制第二套**）；抵达推送按钮的回执沿用第 29 条的
 * `is-thunk` + `is-taken`（泛光 + 轻沉）——这里不发明第三种「进去了」的表达。
 *
 * 两条动作的**单位**不同，这是这一条最容易做错的地方：
 * - 获取更新 → 单位是**分支**（一枚胶囊一支）；当前分支那枚落定后把列表逐行撑开，
 *   其他分支各落进侧栏自己那行；
 * - 推送所有 → 单位是「**一摞提交**」+「几片标签」；提交行只轻收（缩 .98、**不降透明**），
 *   **不隐藏**（缩没会让列表顶上出现洞，像数据丢了）。
 *
 * 三条硬约束：不阻塞动作（`run()` 与动画并行，结局只认返回值）、不用 React 渲染每一帧、
 * 拿不到几何就不演（没有 WAAPI / reduced-motion / 落点量为 0 → 直接落到结果态）。
 *
 * 单条分支（v0.3.17 收口，与第 26/29 条同一口径）：「聚集到某处（**如果是一条则没有
 * 此步骤**），并短暂停留」—— 推送所有只有**一条**未推送提交时，不建捆、不留
 * `bundleHold` 那 240ms 的停留，也不做「轻收」（没有要聚集的对象），那一条的副本
 * 从自己那一行直接飞进按钮中心。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useAppStore, type PullOutcome, type PushOutcome } from '../store';
import { flyCountOf, needsBundle } from './commitStuff';
import { createBundle, DOCK, dockAnchor, gatherFrames, stackOffset } from './motionDock';
import { collapseRow, freshItems, landRow, landingY, PULL_T } from './pullStuff';

import {
  ALL_T,
  branchAnchor,
  branchesToFly,
  bundlePlungeFrames,
  chipFrames,
  listLeftAnchor,
  pruneFrames,
  singleRowFrames,
  tagChipFrames,
  type Box,
  type Point,
} from './allStuff';

/** 「获取更新」的输入。 */
export interface UpdateAllInput {
  /** 拉取分段按钮（按下回执 / 泛光 / 失败红底） */
  split: HTMLElement | null;
  /** 拉取按钮（胶囊的起飞点） */
  button: HTMLElement | null;
  /** 历史列表容器（当前分支那枚的落点 + 逐行撑开的基准） */
  list: HTMLElement | null;
  /** 侧栏某分支行（按名字取；取不到就只闪不着陆） */
  branchRowOf: (name: string) => HTMLElement | null;
  /** 真正的动作（`syncPull({ allBranches: true })`） */
  run: () => Promise<PullOutcome>;
}

/** 「推送所有」的输入。 */
export interface PushAllInput {
  split: HTMLElement | null;
  button: HTMLElement | null;
  /** 未推送的历史行（轻收成一摞） */
  rows: HTMLElement[];
  /** 「仅本地」标签行（逐片飞进按钮） */
  tagRows: HTMLElement[];
  /** 真正的动作（`pushAll`） */
  run: () => Promise<PushOutcome>;
}

function canAnimate(): boolean {
  return typeof Element !== 'undefined' && typeof Element.prototype.animate === 'function';
}
function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function boxOf(el: HTMLElement | null): Box | null {
  if (el === null) {
    return null;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

function centreOf(box: Box): Point {
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

/** 分支胶囊的高度（`.fly-branch` 20px）—— 聚集点按它算「底边贴住」。 */
const CHIP_H = 20;

export function useAllStuff(): {
  active: boolean;
  playUpdateAll: (input: UpdateAllInput) => void;
  playPushAll: (input: PushAllInput) => void;
} {
  const [active, setActive] = useState(false);
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const timers = useRef<number[]>([]);
  const overlayRef = useRef<HTMLElement | null>(null);
  const gen = useRef(0);

  const clearTimers = useCallback(() => {
    timers.current.forEach((id) => window.clearTimeout(id));
    timers.current = [];
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      gen.current += 1;
      clearTimers();
      overlayRef.current?.remove();
      overlayRef.current = null;
      busyRef.current = false;
    };
  }, [clearTimers]);

  /** 两条动作共用的外壳：busy 保护、定时器、浮层、按下回执、收尾。 */
  const begin = useCallback(
    (
      split: HTMLElement | null,
    ): {
      after: (ms: number, fn: () => void) => void;
      wait: (ms: number) => Promise<void>;
      alive: () => boolean;
      overlay: HTMLElement;
      finish: () => void;
    } => {
      const my = (gen.current += 1);
      busyRef.current = true;
      setActive(true);
      const after = (ms: number, fn: () => void): void => {
        timers.current.push(window.setTimeout(fn, ms));
      };
      const wait = (ms: number): Promise<void> =>
        new Promise((resolve) => {
          timers.current.push(window.setTimeout(resolve, ms));
        });
      const alive = (): boolean => mounted.current && gen.current === my;
      split?.classList.add('is-press');
      after(PULL_T.press, () => split?.classList.remove('is-press'));
      const overlay = document.createElement('div');
      overlay.className = 'pull-fx';
      document.body.appendChild(overlay);
      overlayRef.current = overlay;
      const finish = (): void => {
        overlay.remove();
        overlayRef.current = null;
        split?.classList.remove('is-press', 'is-glow');
        busyRef.current = false;
        if (mounted.current) {
          setActive(false);
        }
      };
      return { after, wait, alive, overlay, finish };
    },
    [],
  );

  /* ------------------------------------------------------------------ */
  /* 获取更新                                                            */
  /* ------------------------------------------------------------------ */
  const playUpdateAll = useCallback(
    (input: UpdateAllInput): void => {
      if (busyRef.current) {
        return;
      }
      const beforeCommits = useAppStore.getState().log.map((commit) => commit.hash);
      const pending = input.run();
      const { after, wait, alive, overlay, finish } = begin(input.split);

      const collect = (): Array<{ hash: string }> => {
        const state = useAppStore.getState();
        return freshItems(
          beforeCommits.map((hash) => ({ hash })),
          state.log.map((commit) => ({ hash: commit.hash })),
          (item) => item.hash,
        );
      };

      /** 侧栏那一行「被写了一次」：换 hash 的观感 + 差量位变已同步 + 整行闪一下。 */
      const markBranch = (name: string): void => {
        const row = input.branchRowOf(name);
        if (row === null) {
          return;
        }
        row.classList.add('is-synced', 'is-touched');
        after(780, () => row.classList.remove('is-touched'));
      };

      /**
       * 这一批新行先**压成 0 高**（复用第 27 条的 `collapseRow`）。
       *
       * 必须在胶囊起飞前做：`landRow` 是「长回 `dataset.landHeight`」，行没被压过时
       * 它只能长到默认行高 —— 视觉上就是「什么都不发生」，白演一趟。
       */
      const collapseFreshRows = (rows: Array<{ hash: string }>): void => {
        rows.forEach((item) => {
          const row = document.querySelector<HTMLElement>(`.hist-row[data-hash="${item.hash}"]`);
          if (row !== null) {
            collapseRow(row);
          }
        });
      };

      /** 万一中途失败 / 卸载：把压扁的行恢复，别让它们永久 0 高。 */
      const restoreCollapsedRows = (): void => {
        document.querySelectorAll<HTMLElement>('.hist-row[data-land-height]').forEach((row) => {
          row.style.height = '';
          row.style.opacity = '';
          delete row.dataset.landHeight;
        });
      };

      /** 当前分支落定后：把新来的 n 条**逐行**撑开（不是几张卡同时飞）。 */
      const explodeRows = async (rows: Array<{ hash: string }>): Promise<void> => {
        const list = input.list;
        const firstRow = list?.querySelector<HTMLElement>('.hist-row');
        // 落点基准 = 第一行（上面的表头不算），与第 27 条同一口径
        void landingY(firstRow?.getBoundingClientRect().top ?? 0, 0);
        for (let index = 0; index < rows.length; index += 1) {
          if (!alive()) {
            return;
          }
          const row = document.querySelector<HTMLElement>(`.hist-row[data-hash="${rows[index]?.hash ?? ''}"]`);
          if (row !== null) {
            landRow(row, prefersReducedMotion(), timers.current);
          }
          await wait(ALL_T.rowGap);
        }
      };

      const run = async (): Promise<void> => {
        const outcome = await pending;
        if (!alive()) {
          return;
        }
        // 失败：**一个分支都不散**，按钮泛红抖一下
        if (outcome === 'fail') {
          input.split?.classList.add('is-fail');
          after(ALL_T.fail, () => input.split?.classList.remove('is-fail'));
          restoreCollapsedRows();
          finish();
          return;
        }
        if (outcome !== 'ok') {
          finish();
          return;
        }

        const from = boxOf(input.button);
        const listBox = boxOf(input.list);
        const chips = branchesToFly(
          useAppStore.getState().branches.local.map((branch) => ({
            name: branch.name,
            behind: branch.behind,
            isCurrent: branch.isCurrent,
          })),
        );
        const rows = collect();
        // 起飞前先把这批行压成 0 高：`landRow` 只会「长回记下的高度」
        collapseFreshRows(rows);

        // 降级：不散胶囊，直接把结果落到位（列表里出现 / 侧栏标已同步）
        if (prefersReducedMotion() || !canAnimate() || from === null) {
          if (listBox !== null) {
            rows.forEach((item) => {
              const row = document.querySelector<HTMLElement>(`.hist-row[data-hash="${item.hash}"]`);
              if (row !== null) {
                landRow(row, true, timers.current);
              }
            });
          }
          chips.forEach((chip) => markBranch(chip.name));
          finish();
          return;
        }

        input.split?.classList.remove('is-glow');
        void input.split?.offsetWidth;
        input.split?.classList.add('is-glow');
        after(ALL_T.chipGap * 3, () => input.split?.classList.remove('is-glow'));

        /*
         * 段① + 段②（v0.4.7）：多枚胶囊先聚到**统一聚集点**（底部消息提示上方）、
         * 打一个写着分支数的捆、站住 240ms，再各飞各的分支行。
         *
         * 原来是从按钮中心一枚一枚直接散向各分支 —— 错峰 96ms 读起来是「N 次独立操作」，
         * 而「获取更新」其实是一次动作（一次 fetch + 若干 fast-forward）。中间这一站
         * 就是让人先看清「一共几个分支」。
         *
         * 只有**一枚**时跳过（`needsBundle`：没有可聚集的对象，照搬就是假批量）。
         */
        const multi = needsBundle(chips.length);
        const dock = dockAnchor(CHIP_H);
        const makeChip = (chip: { name: string; behind: number }): HTMLElement => {
          const el = document.createElement('div');
          el.className = 'fly-branch';
          const strong = document.createElement('b');
          strong.textContent = chip.name;
          el.appendChild(strong);
          if (chip.behind > 0) {
            const behind = document.createElement('i');
            behind.textContent = `↓${chip.behind}`;
            el.appendChild(behind);
          }
          overlay.appendChild(el);
          return el;
        };
        /** 把胶囊摆到某个**中心点**（量完宽度再写 left/top，停的位置才是那个中心）。 */
        const placeChip = (el: HTMLElement, at: Point): void => {
          const rect = el.getBoundingClientRect();
          el.style.left = `${at.x - rect.width / 2}px`;
          el.style.top = `${at.y - rect.height / 2}px`;
        };

        if (multi) {
          const gatherStart = centreOf(from);
          const copies: HTMLElement[] = [];
          for (let index = 0; index < chips.length; index += 1) {
            if (!alive()) {
              return;
            }
            const chip = chips[index];
            if (chip === undefined) {
              break;
            }
            const el = makeChip(chip);
            placeChip(el, gatherStart);
            const fan = stackOffset(index);
            el.animate(gatherFrames(dock.x + fan.ox - gatherStart.x, dock.y + fan.oy - gatherStart.y, index), {
              duration: DOCK.gather,
              easing: 'cubic-bezier(.35,.1,.55,.9)',
              fill: 'forwards',
            });
            copies.push(el);
            await wait(DOCK.stagger);
          }
          await wait(DOCK.gather - DOCK.stagger);
          if (!alive()) {
            return;
          }
          // 副本被「打包」进捆里：淡掉（不淡的话会在捆角露出几片细条，还会挡在段③的路上）
          copies.forEach((el) => {
            el.animate([{ opacity: 1 }, { opacity: 0 }], {
              duration: 120,
              easing: 'linear',
              fill: 'forwards',
            });
          });
          after(140, () => copies.forEach((el) => el.remove()));
          const bundle = createBundle(overlay, dock, {
            strong: String(chips.length),
            text: ' 个分支',
          });
          // 捆等「散出去」那一拍再淡掉（它已经播报完「一共几个分支」）
          bundle.animate([{ opacity: 1 }, { opacity: 0 }], {
            duration: 160,
            easing: 'linear',
            fill: 'forwards',
            delay: DOCK.pop + DOCK.hold,
          });
          await wait(DOCK.pop);
          await wait(DOCK.hold);
          if (!alive()) {
            return;
          }
        }

        /** 段③ 的起点：多枚从聚集点出发，单枚仍从按钮中心直接飞 */
        const startCentre = multi ? dock : centreOf(from);
        // 已经同步的分支不飞（`branchesToFly` 已过滤）—— 飞一趟等于谎报一次操作
        for (let index = 0; index < chips.length; index += 1) {
          if (!alive()) {
            return;
          }
          const chip = chips[index];
          if (chip === undefined) {
            break;
          }
          const rowEl = chip.isCurrent ? null : input.branchRowOf(chip.name);
          const box = chip.isCurrent ? (listBox ?? from) : boxOf(rowEl);
          if (box === null) {
            continue;
          }
          const to = chip.isCurrent ? listLeftAnchor(box) : branchAnchor(box);
          const el = makeChip(chip);
          placeChip(el, startCentre);
          el.animate(chipFrames(to.x - startCentre.x, to.y - startCentre.y, index), {
            duration: ALL_T.chipFly,
            easing: 'cubic-bezier(.35,.1,.55,.9)',
            fill: 'forwards',
          });
          after(ALL_T.chipFly * 0.94, () => {
            if (!alive()) {
              return;
            }
            el.remove();
            if (chip.isCurrent) {
              void explodeRows(rows);
            } else {
              markBranch(chip.name);
            }
          });
          await wait(ALL_T.chipGap);
        }

        await wait(ALL_T.chipFly * 0.94 + Math.max(0, rows.length - 1) * ALL_T.rowGap + 370);
        if (!alive()) {
          return;
        }
        // 兜底：还剩没长出来的（几何缺失 / 被中断的）一并恢复，别留 0 高的洞
        restoreCollapsedRows();
        finish();
        useAppStore
          .getState()
          .pushToast('ok', `已获取 ${chips.length} 个分支的更新`, rows.length > 0 ? `拉到 ${rows.length} 条提交` : '已是最新');
      };
      void run();
    },
    [begin],
  );

  /* ------------------------------------------------------------------ */
  /* 推送所有                                                            */
  /* ------------------------------------------------------------------ */
  const playPushAll = useCallback(
    (input: PushAllInput): void => {
      if (busyRef.current) {
        return;
      }
      const pending = input.run();
      const { after, wait, alive, overlay, finish } = begin(input.split);

      const run = async (): Promise<void> => {
        const outcome = await pending;
        if (!alive()) {
          return;
        }
        const rows = input.rows;
        const from = boxOf(input.button);
        const firstRow = boxOf(rows[0] ?? null);

        /*
         * 这一轮「轻收」用的 WAAPI 动画（v0.3.17 修 · 收不回来的那个 bug）。
         *
         * `row.animate(pruneFrames(...), { fill: 'forwards' })` 是**动画层**的声明，
         * 优先级**高于内联样式**（`style` 属于样式层）。所以只做
         * 「`classList.remove('is-pruned')` + 清内联 `transform/opacity`」是收不回来的：
         * 动画仍在 fill 阶段，行会停在收着的终态。必须逐个 `cancel()` ——
         * 取消之后终态随即失效，元素回到「没有动画 + 没有内联样式」的本来样子。
         *
         * v1.2.12：轻收**不再降透明**，并且**轻收一结束就 restoreRows()**，不再把
         * `fill: 'forwards'` 挂到整段收尾（原来行按在 .42 一直撑到约 1.7s，深色主题
         * 上读起来就是「先黑一下、再飞出去」）。恢复时机在段① 末尾、建捆之前。
         *
         * 故意**不用** `row.getAnimations()`：那会把这个行上无关的 CSS 过渡 / 动画
         * 一起 `cancel()` 掉（比如 `.chg-row` 的底色过渡、别处正在播的 `is-fresh`）。
         */
        const pruneAnims: Animation[] = [];

        const restoreRows = (): void => {
          pruneAnims.forEach((anim) => anim.cancel());
          pruneAnims.length = 0;
          rows.forEach((row) => {
            row.classList.remove('is-pruned');
            row.style.transform = '';
            row.style.opacity = '';
          });
        };

        if (outcome === 'fail') {
          // 失败：按钮泛红、提交行恢复、「仅本地」标签保持不动
          input.split?.classList.add('is-fail');
          after(ALL_T.fail, () => input.split?.classList.remove('is-fail'));
          restoreRows();
          finish();
          return;
        }
        if (outcome !== 'ok' || from === null) {
          restoreRows();
          finish();
          return;
        }

        const bundleCount = rows.length;
        const reduced = prefersReducedMotion();

        // 抵达推送按钮：沿用第 29 条的 is-thunk + is-taken（不发明第三种回执）
        const arrive = (): void => {
          input.split?.classList.add('is-thunk', 'is-taken');
          after(340, () => input.split?.classList.remove('is-thunk', 'is-taken'));
        };

        if (reduced || !canAnimate() || firstRow === null) {
          arrive();
          restoreRows();
          input.tagRows.forEach((row) => row.classList.remove('is-local'));
          finish();
          return;
        }

        const at = dockAnchor(30);
        const target = centreOf(from);

        /*
         * 单条：不建捆、不留停留（规范：「聚集到某处（**如果是一条则没有此步骤**），
         * 并短暂停留」）。只有一条待推送提交时，照搬多条那套就是「轻收成 .98 →
         * 打一个写着『1 个提交』的捆 → 还站住 240ms」，把一次推送演成假批量。
         *
         * 这里只做一件事：把那一行做成一张副本（`.fly-row` 是既有的整行副本皮肤，
         * 与第 27 条同一套），从**它自己的位置**直接飞进按钮中心。那一行本身连
         * `is-pruned` 都不加 —— 没有要聚集的对象，压它一下只会像闪了一下。
         */
        if (!needsBundle(bundleCount)) {
          const row0 = rows[0];
          if (row0 === undefined) {
            arrive();
            restoreRows();
            finish();
            return;
          }
          const copy = document.createElement('div');
          copy.className = 'fly-row';
          copy.style.width = `${firstRow.width}px`;
          copy.style.left = `${at.x - firstRow.width / 2}px`;
          copy.style.top = `${at.y - 15}px`;
          copy.textContent = row0.querySelector('.msg')?.textContent ?? row0.textContent ?? '';
          overlay.appendChild(copy);
          copy.animate(singleRowFrames(target.x - at.x, target.y - at.y), {
            duration: ALL_T.singleFly,
            easing: 'cubic-bezier(.35,.1,.55,.9)',
            fill: 'forwards',
          });
          after(ALL_T.singleFly * ALL_T.slotAt, () => {
            if (!alive()) {
              return;
            }
            arrive();
          });
          await wait(ALL_T.singleFly);
          if (!alive()) {
            return;
          }
          copy.remove();
        } else {
          /*
           * 1) 未推送的行轻收（**不隐藏、不降透明**）：只轻微缩 .98、朝聚集点轻靠一点。
           *    v1.2.12：原来是缩 .93 + 降到 .42 并挂到收尾，深色主题上就是「黑一下再飞」。
           */
          rows.forEach((row) => {
            const box = boxOf(row);
            if (box === null) {
              return;
            }
            const centre = centreOf(box);
            row.classList.add('is-pruned');
            pruneAnims.push(
              row.animate(pruneFrames((at.x - centre.x) * 0.08, (at.y - centre.y) * 0.12), {
                duration: ALL_T.prune,
                easing: 'cubic-bezier(.4,.1,.5,1)',
                fill: 'forwards',
              }),
            );
          });
          await wait(ALL_T.prune);
          if (!alive()) {
            return;
          }
          // 轻收结束就立刻恢复行（不再等整段收尾）：捆随后才从底部聚集点弹出
          restoreRows();

          // 2) 捆：真实总数写在上面（封顶只影响「飞几张」，这里不封顶）
          const bundle = document.createElement('div');
          bundle.className = 'cs-bundle';
          bundle.style.left = `${at.x - 66}px`;
          bundle.style.top = `${at.y - 16}px`;
          const strong = document.createElement('b');
          strong.textContent = String(bundleCount);
          const label = document.createElement('span');
          label.append(strong, document.createTextNode(' 个提交'));
          bundle.appendChild(label);
          overlay.appendChild(bundle);
          bundle.animate(
            [
              { transform: 'scale(.42)', opacity: 0 },
              { transform: 'scale(1.04)', opacity: 1, offset: 0.7 },
              { transform: 'scale(1)', opacity: 1 },
            ],
            { duration: ALL_T.bundlePop, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'forwards' },
          );
          await wait(ALL_T.bundleHold);
          if (!alive()) {
            return;
          }

          // 3) 压进按钮：82% 处才是「进去了」
          bundle.animate(bundlePlungeFrames(target.x - at.x, target.y - at.y), {
            duration: ALL_T.plunge,
            easing: 'cubic-bezier(.5,.05,.85,.4)',
            fill: 'forwards',
          });
          after(ALL_T.plunge * ALL_T.slotAt, arrive);
          await wait(ALL_T.plunge);
          if (!alive()) {
            return;
          }
          bundle.remove();
        }

        // 4) 「仅本地」标签逐片跟着飞（保持原尺寸跑完长距离）
        for (let index = 0; index < input.tagRows.length; index += 1) {
          if (!alive()) {
            return;
          }
          const tagRow = input.tagRows[index];
          if (tagRow === undefined) {
            break;
          }
          const box = boxOf(tagRow);
          if (box === null) {
            continue;
          }
          const start = centreOf(box);
          const chip = document.createElement('div');
          chip.className = 'fly-tag';
          chip.textContent = tagRow.querySelector('.tag-name')?.textContent ?? '';
          chip.style.left = `${start.x}px`;
          chip.style.top = `${start.y}px`;
          overlay.appendChild(chip);
          chip.animate(tagChipFrames(target.x - start.x, target.y - start.y, index), {
            duration: ALL_T.tagFly,
            easing: 'cubic-bezier(.35,.1,.55,.9)',
            fill: 'forwards',
          });
          after(ALL_T.tagFly * 0.94, () => {
            chip.remove();
            tagRow.classList.remove('is-local');
          });
          await wait(ALL_T.tagGap);
        }

        await wait(ALL_T.tagFly + ALL_T.tail);
        if (!alive()) {
          return;
        }
        restoreRows();
        finish();
      };
      void run();
    },
    [begin],
  );

  return { active, playUpdateAll, playPushAll };
}

export { flyCountOf };
