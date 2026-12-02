/**
 * E 区详情面板「文件清单」行的右键菜单（v0.3.17，三段式）。
 *
 * 两个作用域都很窄，所以菜单只有两项，且**都作用于被右键的那一行**：
 *
 * - 查看历史（v0.3.17，计划第 5 条）→ `viewFileHistory(path)`：切到历史视图，
 *   列表上方出现 32px 范围条，只留「碰过这个文件」的提交（后端 `git log --follow`）。
 * - 打开目录 → `openInShell('reveal', path)`：Windows `explorer /select,"<path>"`、
 *   macOS `open -R <path>`，即「打开目录 + 选中这个文件」；Linux 没有通用的选中入口，
 *   后端退回打开目录（与菜单文案一致）。
 *   **兜底**：文件已不在工作区（后端回 `PATH_MISSING`）时，store 会自动改用
 *   `dirName` + `dir` 重试一次「只打开目录」—— 详情列的常常就是历史提交里的文件。
 * - 打开文件 → `openInShell('openFile', path)`：Windows `start`、
 *   macOS `open`、Linux `xdg-open`。
 *
 * 为什么不自己拼命令 / 不复用 `ChangeContextMenu` 的「打开目录」：
 * 那条走的是 `dir` kind（目标必须是目录），拿不到「选中这个文件」；而详情面板的菜单
 * 不该带变更列表的批量动作（放弃 / 贮藏 / 暂存 / 忽略在这儿没有作用域）。
 *
 * 定位与关闭一律交给 `FloatingMenu`（`clampToViewport` + 外部点击 + Esc + 失焦），
 * 与其它 8 处右键入口同一套，不另写。
 *
 * 二进制 / 已被删除的文件**不在这里预判**：后端 `shell::open` 会如实报
 * `PATH_MISSING`，由 store 的错误 toast 呈现（菜单里禁用/隐藏反而会让用户误以为
 * 「这个文件不能打开」）。
 */
import type { ReactElement } from 'react';

import { useAppStore } from '../store';
import { FloatingMenu, type MenuItem } from './FloatingMenu';

export interface DetailFileContextMenuProps {
  /** 鼠标位置（视口坐标） */
  x: number;
  y: number;
  /** 被右键的那一行：相对仓库根的文件路径 */
  path: string;
  onClose: () => void;
}

export function DetailFileContextMenu({
  x,
  y,
  path,
  onClose,
}: DetailFileContextMenuProps): ReactElement {
  const openInShell = useAppStore((state) => state.openInShell);
  const viewFileHistory = useAppStore((state) => state.viewFileHistory);
  /*
   * svn：`svn log` 没有「只看某个路径」的前端分页接口（后端 `get_svn_log` 只收
   * skip/limit/query），点了范围条会说「碰过这个文件的提交」而列表其实没过滤 ——
   * 与其给一个假的筛选，不如这一项整颗不渲染，只留「打开目录 / 打开文件」。
   */
  const isSvn = useAppStore((state) => state.repo?.vcs) === 'svn';

  /*
   * 顺序即优先级：「打开目录」是标定位（用户在找这个文件），
   * 「打开文件」是动作位。两项之间**不插分隔线** —— 只有两项时那条线纯属噪音。
   *
   * 文案（2026-11-30）：与变更列表的文件行、目录行统一成「打开目录 / 打开文件」。
   * 这里原来写「打开所在目录」「用系统默认程序打开文件」，同一件事在三处三个叫法，
   * 菜单宽度还被末一句撑到最长。具体行为（打开目录并选中该文件 / 用默认程序打开）
   * 交给 `title`，菜单项只留动词 + 对象。
   *
   * v0.3.17（计划第 8 条，八份右键菜单统一分组）复核对齐：这两项都落在「查看与复制」
   * 那一档（都无副作用，都是把文件**拿给人看**），本来就同组，所以这里一行都不用改；
   * 计划正文里没有这份菜单的落点，属于「本来就合规」，不用凑一组出来。
   */
  const items: MenuItem[] = [
    ...(isSvn
      ? []
      : [
          {
            key: 'file-history',
            /*
             * 「查看历史」（2026-11-30）：原「查看该文件的历史」标题太长、和下面两项不在
             * 一个语感上。菜单所在的位置已经说明对象是这个文件（右键的是文件行），
             * 功能说明放 `title`，菜单项统一成「动词 + 对象」。
             */
            label: '查看历史',
            // 入口的语义是「只看这个文件的提交」—— 说清它会换掉列表内容，别让人以为只是高亮
            title: `只看 ${path} 的提交历史`,
          } as MenuItem,
        ]),
    {
      key: 'reveal',
      label: '打开目录',
      title: '在文件管理器中打开，并选中这个文件',
    },
    {
      key: 'open-file',
      label: '打开文件',
      title: `用系统默认程序打开 ${path}`,
    },
  ];

  return (
    <FloatingMenu
      anchor={{ kind: 'point', x, y }}
      className="menu menu-ctx"
      width={236}
      items={items}
      onClose={onClose}
      onPick={(key) => {
        // 先关菜单再发起（与其它右键菜单一致）：IPC 可能要等一下，菜单不该挂在那儿
        onClose();
        if (key === 'file-history') {
          void viewFileHistory(path);
          return;
        }
        if (key === 'reveal') {
          void openInShell('reveal', path);
          return;
        }
        if (key === 'open-file') {
          void openInShell('openFile', path);
        }
      }}
    />
  );
}
