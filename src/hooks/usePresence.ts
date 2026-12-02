/**
 * 「消失也要有动画」：值变 `null` 时先保留最后一帧，挂上 `closing`，等退场动画跑完再卸载。
 *
 * 为什么需要它：我们所有浮层都是 `store 里的值 !== null ? <组件/> : null` 的条件渲染，
 * React 一卸载节点，CSS 里的退场动画就没有宿主可跑 —— 这是"只有进场没有退场"的根因。
 * Radix 那套 `data-[state=closed]` 本质也是同一个思路（内部 Presence 延迟卸载），
 * 这里只取"延迟卸载"这一件事，不引入整套组件库。
 *
 * 用法（宿主组件，不要用在业务组件里）：
 * ```tsx
 * const overlayValue = useAppStore((s) => s.overlay);
 * const { value: overlay, closing } = usePresence(overlayValue);
 * if (overlay === null) return null;              // 后续代码照旧，不用改类型判断
 * return <div className={closing ? 'modal-host is-closing' : 'modal-host'}>…</div>;
 * ```
 *
 * 注意：
 * - `duration` 必须与 CSS 里那条退场动画的时长一致（默认对齐 `--dur-fast` = 90ms）；
 * - 退场期间宿主会加 `pointer-events: none`（见 styles.css），避免吃掉关闭后的第一次点击。
 */
import { useEffect, useState } from 'react';

/** 浮层退场时长，与 `--dur-fast` 对齐。 */
export const PRESENCE_EXIT_MS = 90;

export function usePresence<T>(
  value: T | null,
  duration: number = PRESENCE_EXIT_MS,
): { value: T | null; closing: boolean } {
  // 保留"最后一帧"的值：值被清空时还要用它把节点画完
  const [held, setHeld] = useState<T | null>(value);

  useEffect(() => {
    if (value !== null) {
      // 有值：立刻跟上（中途重新打开时也走这里，退场被取消）
      setHeld(value);
      return;
    }
    if (held === null) {
      return;
    }
    const timer = window.setTimeout(() => {
      setHeld(null);
    }, duration);
    return () => {
      window.clearTimeout(timer);
    };
  }, [value, held, duration]);

  return { value: held, closing: value === null && held !== null };
}
