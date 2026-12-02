/**
 * 点击一次性动画的调度器（v0.3.2）。
 *
 * 解决的问题：工具行右侧那四颗图标键，按下态已经有了（底色 + 图标微缩），
 * 但「点完之后」什么都没有 —— 按一下刷新，界面毫无变化，用户会以为没点上。
 *
 * 为什么用原生 `classList` 而不是 React state：
 * 同一帧里「删掉类再加回来」会被浏览器合并成一次，样式没变过，动画不会重播 ——
 * 连点第二下就完全没反馈。这里强制读一次 `offsetWidth` 让样式计算落地，
 * 才真的从头播。（`Sidebar` 的 `is-switch-pop` 是同一个手法的单次版本。）
 *
 * 为什么用定时器收尾而不是 `animationend`：
 * 一颗按钮上可能同时挂着两条动画（按钮级 220ms、图标级 420ms），
 * 靠事件收尾会被短的那条提前摘掉类，长的那条当场断尾。
 * 定时器的时长由调用方按 `--dur-*` 令牌给，宁可多留 20ms 余量。
 *
 * v0.3.2：类名可配（默认 `is-anim`）。差分列表的行用的是 `is-tap` ——
 * 那一层的 CSS 是「缩一下 + 左竖条」，和工具行按钮的「图标弹一下」不是同一套规则，
 * 共用一个类名会让两处的样式互相打架。
 */
import { useCallback, useEffect, useRef } from 'react';

export function useClickAnim(className = 'is-anim'): (el: HTMLElement, ms: number) => void {
  const timers = useRef<Map<HTMLElement, number>>(new Map());

  // 卸载时把还挂着的定时器清掉：它们回调里要碰的节点已经不在了
  useEffect(() => {
    const map = timers.current;
    return () => {
      map.forEach((id) => {
        window.clearTimeout(id);
      });
      map.clear();
    };
  }, []);

  return useCallback(
    (el: HTMLElement, ms: number) => {
      el.classList.remove(className);
      // 读一次布局，强制浏览器认账「类真的被摘掉过」，否则连点不会重播
      void el.offsetWidth;
      el.classList.add(className);

      const prev = timers.current.get(el);
      if (prev !== undefined) {
        window.clearTimeout(prev);
      }
      const id = window.setTimeout(() => {
        el.classList.remove(className);
        timers.current.delete(el);
      }, ms);
      timers.current.set(el, id);
    },
    [className],
  );
}
