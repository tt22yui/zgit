/**
 * 区域编号标注层（`Shift+R` 切换，S-27 辅助功能 / 架构 §A8.2）。
 *
 * 作用：截图沟通时可以直接说「A 区的分支 chip」「D-1 未暂存框」。
 * 移植自 `prototype/app.js:paintRegions`（786~845 行），行为一致：
 * - A~F 六个主区按 `[data-region]` 定位（`getBoundingClientRect`）；
 * - 变更页再补 D-1 / D-2 / D-3 三个子块（未暂存框 / 已暂存框 / 提交框），历史页补 D-1 列表；
 * - **仅在开发构建生效**：`import.meta.env.DEV` 为常量，生产构建里整块会被摇掉
 *   （`vite build` 后 `dist/*.js` 中搜不到 `region-box`，见 T5b 汇报）。
 */
import { useCallback, useEffect, useLayoutEffect, useState, type ReactElement } from 'react';

import { useAppStore } from '../store';

/** 单个区域框的测量结果 + 标签排布方式。 */
interface RegionBox {
  key: string;
  label: string;
  name: string;
  sub: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
  /** 标签位置：`in` 垂直居中、`in-top` 顶部内嵌、`top` 贴在框上方 */
  mode: 'in' | 'in-top' | 'top';
  align: 'left' | 'right' | 'center';
}

/** A~F 主区定义（选择器与原型一致）。 */
const MAIN_REGIONS: ReadonlyArray<{ sel: string; label: string; name: string; mode: RegionBox['mode']; align?: RegionBox['align'] }> = [
  { sel: '.titlebar', label: 'A', name: '标题栏', mode: 'in' },
  { sel: '.toolbar', label: 'B', name: '操作栏', mode: 'in' },
  { sel: '.sidebar', label: 'C', name: '侧边栏', mode: 'top' },
  { sel: '.panel', label: 'D', name: '列表面板', mode: 'top', align: 'center' },
  { sel: '.detail', label: 'E', name: '详情面板', mode: 'in-top', align: 'right' },
  { sel: '.statusbar', label: 'F', name: '状态栏', mode: 'in', align: 'right' },
];

/** 判断用的最小按键形状（`KeyboardEvent` 天然满足，便于单测构造）。 */
export interface RegionKeyLike {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  key: string;
}

/**
 * 是否触发「区域标注层」开关（`Shift+R`）—— 纯函数，可单测。
 *
 * 必须把 `metaKey` 也排除：mac 上 ⌘⇧R 是**常见组合**（浏览器 / 编辑器里的
 * 「强制刷新」「重命名」一类），漏掉它会让用户按 ⌘⇧R 时莫名其妙弹出一堆区域框。
 * Windows 上 `metaKey` 恒为 false，行为不变。
 */
export function isRegionToggleKey(event: RegionKeyLike): boolean {
  return (
    event.shiftKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    event.key.toLowerCase() === 'r'
  );
}

/** 采集当前 DOM 里所有区域的几何信息。 */
function collect(view: 'history' | 'changes'): RegionBox[] {
  const boxes: RegionBox[] = [];

  const push = (
    element: Element | null,
    label: string,
    name: string,
    mode: RegionBox['mode'],
    align: RegionBox['align'],
    sub: boolean,
  ): void => {
    if (!(element instanceof HTMLElement)) {
      return;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return;
    }
    boxes.push({
      key: `${label}-${name}`,
      label,
      name,
      sub,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      mode,
      align,
    });
  };

  for (const def of MAIN_REGIONS) {
    push(document.querySelector(def.sel), def.label, def.name, def.mode, def.align ?? 'left', false);
  }

  if (view === 'changes') {
    push(document.querySelector('.chg-pane.is-unstaged'), 'D-1', '未暂存框', 'in-top', 'left', true);
    push(document.querySelector('.chg-pane.is-staged'), 'D-2', '已暂存框', 'in-top', 'left', true);
    push(document.querySelector('.commit-box'), 'D-3', '提交框', 'top', 'left', true);
  } else {
    push(document.querySelector('.hist-scroll'), 'D-1', '提交列表', 'top', 'left', true);
  }

  return boxes;
}

export function RegionLayer(): ReactElement | null {
  const view = useAppStore((state) => state.view);
  const [on, setOn] = useState(false);
  const [boxes, setBoxes] = useState<RegionBox[]>([]);

  const remeasure = useCallback((): void => {
    // 冲突视图没有 D/E 分栏，按「变更」量一遍就够（这个工具只在 dev 里用）
    setBoxes(collect(view === 'conflict' ? 'changes' : view));
  }, [view]);

  // `Shift+R` 切换（只在开发构建里注册）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isRegionToggleKey(event)) {
        event.preventDefault();
        setOn((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  // 打开时测量；窗口尺寸变化 / 列表滚动时重测，避免框线漂移
  useLayoutEffect(() => {
    if (!on) {
      setBoxes([]);
      return;
    }
    remeasure();
    const onResize = (): void => remeasure();
    window.addEventListener('resize', onResize);
    const scroller = document.querySelector('.hist-scroll, .chg-rows');
    scroller?.addEventListener('scroll', onResize, { passive: true });
    return () => {
      window.removeEventListener('resize', onResize);
      scroller?.removeEventListener('scroll', onResize);
    };
  }, [on, remeasure]);

  if (!import.meta.env.DEV || !on) {
    return null;
  }

  return (
    <div className="region-layer">
      {boxes.map((box) => {
        const tagStyle: React.CSSProperties = {};
        if (box.mode === 'in') {
          tagStyle.top = '50%';
          tagStyle.transform = 'translateY(-50%)';
        } else if (box.mode === 'in-top') {
          tagStyle.top = '6px';
        }
        if (box.align === 'right') {
          tagStyle.left = 'auto';
          tagStyle.right = '8px';
        } else if (box.align === 'center') {
          tagStyle.left = '50%';
          tagStyle.transform = 'translateX(-50%)';
        }
        return (
          <div
            key={box.key}
            className={`region-box${box.sub ? ' is-sub' : ''}`}
            style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
          >
            <span className="region-tag" style={tagStyle}>
              {box.label}
              <b>{box.name}</b>
            </span>
          </div>
        );
      })}
    </div>
  );
}
