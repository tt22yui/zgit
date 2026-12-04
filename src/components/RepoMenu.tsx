/**
 * A 区浮层：仓库菜单（v0.3 M-01 / M-02 / Q-4；v0.8 精简）。
 *
 * 只留三个动作，每个都有图标（顺序：先克隆、再打开、最后新建）：
 * ```
 * ⧉ 克隆仓库…            ← 新机器第一件事就是从远端拉一份
 * 📁 打开仓库文件夹…      ← 已有仓库直接开
 * ＋ 新建仓库（git init）… ← 从零开始
 * ```
 *
 * v0.8 砍掉的两块，以及为什么：
 * - **最近仓库列表**：切仓库本来就有标题栏标签条（`RepoTabs`），菜单里再列一遍是重复入口，
 *   而且列表一长（5 个仓库就占满一屏）会把下面三个真正的动作挤到看不见；
 * - **刷新（F5）**：全局快捷键已经覆盖，菜单里再放一条只是噪音。
 *
 * 一期的三个「本机打开」入口也早已删除（M-01：与 B 区图标重复）。
 * 定位改用 `FloatingMenu` + `clampToViewport`（§5.5），锚点是标签条的 `+` 按钮。
 *
 * v0.8 起这三个动作的**实现**搬到 `lib/repoActions.ts`，起始界面（`Guard`）复用同一份，
 * 这里只负责长什么样 —— 两处再各写一遍必然漂移。
 */
import { useEffect, useRef, useState, type ReactElement, type RefObject } from 'react';

import { clampToViewport } from '../lib/menu';
import { openCloneDialog, pickAndInitRepo, pickAndOpenRepo } from '../lib/repoActions';
import { MAX_SESSION_TABS } from '../lib/session';
import { useAppStore } from '../store';
import { IconClone, IconFolder, IconPlus } from './Icons';

export interface RepoMenuProps {
  anchor: RefObject<HTMLElement | null>;
}

export function RepoMenu({ anchor }: RepoMenuProps): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  /*
   * 满员时三个入口都置灰，并把副文案换成原因。
   *
   * 放在菜单里而不是禁用 `+`：点开 `+` 是对的动作（用户就是要开新仓库），
   * 让他看见「为什么开不了、该怎么办」比按钮点不动更有用。
   */
  const full = useAppStore((state) => state.openTabs.length >= MAX_SESSION_TABS);
  const fullNote = `最多同时打开 ${MAX_SESSION_TABS} 个仓库，先关掉一个标签`;

  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const node = menuRef.current;
    if (node === null) {
      return;
    }
    const rect = anchor.current?.getBoundingClientRect();
    const point =
      rect === undefined
        ? { x: 8, y: 8 }
        : { x: rect.left, y: rect.bottom + 6 };
    const box = node.getBoundingClientRect();
    setPos(
      clampToViewport(
        point.x,
        point.y,
        box.width > 0 ? box.width : 320,
        node.offsetHeight,
        8,
      ),
    );
  }, [anchor]);

  // 点击菜单外关闭（`Esc` 由 FloatingMenu / 全局快捷键负责，这里只处理鼠标）
  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target === null) {
        return;
      }
      if (menuRef.current !== null && menuRef.current.contains(target)) {
        return;
      }
      if (target.closest('[data-menu-anchor]') !== null) {
        return;
      }
      setOverlay(null);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [setOverlay]);

  return (
    <div
      className="menu"
      role="menu"
      ref={menuRef}
      style={{
        left: pos === null ? 0 : `${pos.left}px`,
        top: pos === null ? 0 : `${pos.top}px`,
        visibility: pos === null ? 'hidden' : 'visible',
      }}
    >
      <button
        className="menu-item"
        type="button"
        disabled={full}
        onClick={openCloneDialog}
      >
        <IconClone />
        <span className="mi-main">
          克隆仓库…
          <span className="mi-sub">
            {full ? fullNote : '从远端复制一份到本机，克隆完直接打开'}
          </span>
        </span>
      </button>
      <button
        className="menu-item"
        type="button"
        disabled={full}
        onClick={() => void pickAndOpenRepo()}
      >
        <IconFolder />
        <span className="mi-main">
          打开仓库文件夹…
          <span className="mi-sub">
            {full ? fullNote : '选一个已有的 Git 仓库；都没有会提示在此处初始化'}
          </span>
        </span>
      </button>
      <button
        className="menu-item"
        type="button"
        disabled={full}
        onClick={() => void pickAndInitRepo()}
      >
        <IconPlus />
        <span className="mi-main">
          新建仓库（git init）…
          <span className="mi-sub">
            {full ? fullNote : '选一个文件夹，空文件夹会被变成 Git 仓库'}
          </span>
        </span>
      </button>
    </div>
  );
}
