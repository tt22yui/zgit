/**
 * 自绘窗口三键：最小化 / 最大化（还原）/ 关闭。
 *
 * **只给 Windows 用**：窗口是 `decorations: false`（无系统标题栏），这三键是唯一入口。
 * macOS 用原生窗口装饰（`tauri.macos.conf.json` 的 `titleBarStyle: Overlay`），
 * 系统红绿灯已经在左上角 —— 再叠一套自绘键就是两套控件，所以 {@link WindowControls}
 * 在 mac 上直接返回 `null`。
 *
 * 放在标题栏最右侧、紧贴窗口右边缘（顺序与尺寸对齐 Windows 11）：
 * - 主窗口（44px 标题栏）：单键 46×44，图标 10×10，整块可点；
 * - diff 子窗口（38px 标题栏）：`compact` 变体，单键 46×38，图标尺寸不变。
 *
 * 状态：
 * - hover → `var(--bg-hover)`；关闭键 hover → `#c42b1c` + 白色图标（浅色主题同样用该色）；
 * - active（按下）→ 再深一档；
 * - 最大化时第二键渲染「还原」图标（两个重叠方框），`title` 同步变成「向下还原」。
 *
 * 最大化状态取一次（`isMaximized()`）+ 订阅 `onResized` 增量同步，
 * 这样用户双击标题栏、拖动贴边、Win+↑ 等原生操作之后图标也是对的。
 */
import { useEffect, useState, type ReactElement } from 'react';

import { IconClose, IconMaximize, IconMinus, IconRestore } from './Icons';
import { tipIcon } from './Tooltip';
import { PLATFORM } from '../lib/platform';
import {
  closeWindow,
  isWindowMaximized,
  minimizeWindow,
  onWindowResized,
  toggleMaximizeWindow,
} from '../lib/window';

/** 三键的属性。 */
export interface WindowControlsProps {
  /** 紧凑变体：用于 38px 高的 diff 子窗口标题栏。 */
  compact?: boolean;
}

/**
 * 跟踪当前窗口的最大化状态（初始化读一次 + `onResized` 增量同步）。
 *
 * 组件卸载时一定退订：`onResized` 的 Promise 可能在卸载之后才兑现，
 * 所以兑现时先看 `alive`，已卸载就立刻调用退订函数，避免监听器泄漏。
 */
export function useWindowMaximized(): boolean {
  const [maximized, setMaximized] = useState<boolean>(false);

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;

    const sync = (): void => {
      void isWindowMaximized().then((value) => {
        if (alive) {
          setMaximized(value);
        }
      });
    };

    // 初始化一次
    sync();

    // 之后由 resize 事件驱动（最大化 / 还原 / 拉伸 / 双击标题栏都会触发）
    void onWindowResized(sync).then((off) => {
      if (alive) {
        unlisten = off;
      } else {
        off();
      }
    });

    return () => {
      alive = false;
      if (unlisten !== null) {
        unlisten();
      }
    };
  }, []);

  return maximized;
}

/** 渲染「最小化 / 最大化-还原 / 关闭」三键（mac 上不渲染，见组件注释）。 */
export function WindowControls({ compact = false }: WindowControlsProps): ReactElement | null {
  // 平台判断放在**任何 hook 之前**：mac 上这三键根本不存在，没必要去订阅
  // `isMaximized` / `onResized`（还会让 mac 侧白跑一条 IPC）。判定用模块级常量
  // `PLATFORM`（UA 在 WebView 生命周期内不变），所以这里不会出现「hook 数量变化」。
  if (PLATFORM === 'mac') {
    return null;
  }
  return <WindowsControlsButtons compact={compact} />;
}

/** Windows 的三键本体（拆出来是为了让上面的平台早退不违反 hooks 规则）。 */
function WindowsControlsButtons({ compact }: { compact: boolean }): ReactElement {
  const maximized = useWindowMaximized();
  const className = compact ? 'win-ctl win-ctl-compact' : 'win-ctl';
  // v0.1.9：`title` → 自绘 tooltip（`tip()` 顺带提供 `aria-label`，不用再写一遍）
  const maxLabel = maximized ? '向下还原' : '最大化';

  return (
    <div className={className} data-win-controls="1">
      <button className="win-ctl-btn" type="button" {...tipIcon('最小化')} onClick={minimizeWindow}>
        <IconMinus />
      </button>

      <button className="win-ctl-btn" type="button" {...tipIcon(maxLabel)} onClick={toggleMaximizeWindow}>
        {maximized ? <IconRestore /> : <IconMaximize />}
      </button>

      <button className="win-ctl-btn win-ctl-close" type="button" {...tipIcon('关闭')} onClick={closeWindow}>
        <IconClose />
      </button>
    </div>
  );
}
