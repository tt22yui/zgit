/**
 * 仓库标签的右键菜单（v0.9，PRD 4.1 / CTX-01~04）。
 *
 * **八项两组**（一条分隔线），顺序与截图逐项一致：
 * ```
 * 移动到分组 ›          子菜单：现有分组（当前项带 ✓）│ 新建分组…
 * 从分组中移除
 * 向左移动
 * 向右移动
 * 固定 / 取消固定
 * ────────────────────────────
 * 设置别名…
 * 复制仓库地址          多 remote 时是子菜单
 * 复制本地路径          按本机平台给 `\` 或 `/`
 * ```
 *
 * **组内标签**还会在菜单顶部多一条**组头**（2026-11-30）：色标 + 组名 + 标签数 +
 * 「重命名 / 删除分组」。它不是菜单项 —— 整行不可点，只有两颗图标按钮是动作；
 * 按钮带 `data-row`，同样能被 ↑↓ 选中（初始焦点仍在第一条菜单项上）。
 * 色号与标签连块同源（`zoneOf`）；未分组或组名没登记时不渲染。 *
 * **关闭标签走标签上的 ×**（v0.3.18 去掉了「关闭 / 关闭其他标签页 / 关闭右侧标签页 / 移除」）：
 * 那是浏览器式标签管理的语义，而本应用的标签是「已打开的仓库」，不是网页 ——
 * 用户要的是「关掉这张卡片」，就是标签上那颗 ×；「关闭其他」在这里既不可预期
 * （固定标签不受影响、分组标签按什么顺序关都不对），也没有对应的真实需求。
 * 去掉之后这份菜单只剩两件事：**把这张卡放哪**（组一）与**它是谁**（组二）。
 *
 * 三条设计约束：
 * 1. **右键不切换激活标签**（CTX-01④）：本组件只读 `tabMeta` / `groups` / `perRepo`，
 *    只有用户**点了菜单项**才会碰 store 动作；
 * 2. 禁用态一律给 `title` 写原因（CTX-02「绝不静默」）；
 * 3. 写操作期间（CLS-05）这里**不再置灰任何条目**：关闭族已删，剩下的都是可逆的
 *    元数据改动（分组 / 位置 / 固定 / 别名），与正在跑的 git 写操作没有冲突。
 */
import type { ReactElement } from 'react';

import { copyText } from '../lib/clipboard';
import { nativePath, truncateMiddle } from '../lib/paths';
import {
  GROUP_COLORS,
  sameZone,
  visualOrder,
  zoneOf,
  type TabZone,
} from '../lib/tabs';
import { sameRepo, useAppStore } from '../store';
import { IconPen, IconTrash } from './Icons';
import { FloatingMenu, withGroups, type MenuItem } from './FloatingMenu';

export interface TabContextMenuProps {
  /** 鼠标位置（视口坐标），贴鼠标弹出 */
  x: number;
  y: number;
  /** 右键命中的标签（`openTabs` 里的原样拼写） */
  path: string;
  onClose: () => void;
}

export function TabContextMenu({ x, y, path, onClose }: TabContextMenuProps): ReactElement {
  const openTabs = useAppStore((state) => state.openTabs);
  const tabMeta = useAppStore((state) => state.tabMeta);
  const groups = useAppStore((state) => state.groups);
  const perRepo = useAppStore((state) => state.perRepo);
  const repo = useAppStore((state) => state.repo);
  const activeTab = useAppStore((state) => state.activeTab);

  const setOverlay = useAppStore((state) => state.setOverlay);
  const pushToast = useAppStore((state) => state.pushToast);
  const moveToGroup = useAppStore((state) => state.moveToGroup);
  const removeFromGroup = useAppStore((state) => state.removeFromGroup);
  const togglePin = useAppStore((state) => state.togglePin);
  const moveTab = useAppStore((state) => state.moveTab);

  const meta = tabMeta[path];
  const loaded = meta?.loaded !== false;
  const group = meta?.group ?? null;
  const pinned = meta?.pin ?? null;

  // 远程地址：激活标签读内存里的最新快照，非激活标签读它自己的数据片
  const remoteUrls =
    (sameRepo(path, activeTab)
      ? repo?.remoteUrls
      : perRepo[path]?.data.repo?.remoteUrls) ?? {};
  const remotes = Object.keys(remoteUrls);
  const originFirst = remotes.includes('origin')
    ? ['origin', ...remotes.filter((name) => name !== 'origin')]
    : remotes;

  // 视觉顺序：右键菜单的「向左 / 向右移动」要在**同区邻居**之间走（不是 `openTabs` 序）
  const visual = visualOrder(openTabs, tabMeta, groups);

  /*
   * 同区邻居：拖动排序的键盘 / 菜单等价入口。
   *
   * WCAG 2.2 的「指针手势替代」（2.5.7）要求同一个能力有不依赖拖动的入口 ——
   * 拖拽是鼠标专属手势，这里补一条菜单路径，顺带解决「拖不准」。
   * 固定区不参与：它的顺序由 `pin` 决定，`moveTab` 会直接拒绝。
   */
  const zone: TabZone = zoneOf(path, tabMeta, groups);
  const pinnedOut = zone.kind === 'fixed';
  const peers = pinnedOut
    ? []
    : visual.filter((tab) => sameZone(zoneOf(tab, tabMeta, groups), zone));
  const spot = peers.indexOf(path);
  const toLeft = spot > 0 ? peers[spot - 1] : undefined;
  const toRight = spot >= 0 && spot < peers.length - 1 ? peers[spot + 1] : undefined;

  /*
   * 组头（2026-11-30，方案 B）：分组从「一块颜色」变成「有名字、可管理的一组」。
   *
   * 为什么放在**菜单顶部**而不是标签条上：
   * - 标签条高 30px、标签只有 26px，加任何常驻控件都要挤掉标签宽度；
   * - 用户管理分组本来就从这个菜单进（移动到分组 / 从分组中移除），
   *   组头放在这里等于把「这组叫什么」和「能对它做什么」摆在同一处。
   *
   * 只在**登记过**的分组上出现（`zone.kind === 'group'`）：`tabMeta[].group` 可能是
   * 会话里残留的孤儿名字（`groups` 里没有），那种情况标签其实按未分组渲染，
   * 给它一个组头会凭空造出一个不存在的组。
   *
   * 计数含**固定区里同组的标签**：它们视觉上脱离连块，但归属还在这一组，
   * 删除 / 改名会一起作用到它们 —— 数字必须和实际受影响的数量一致。
   */
  const zoneGroup = zone.kind === 'group' ? zone : null;
  const groupCount =
    zoneGroup === null
      ? 0
      : openTabs.filter((tab) => tabMeta[tab]?.group === zoneGroup.name).length;
  const groupHeader =
    zoneGroup === null ? undefined : (
      <div className="menu-grp" role="group" aria-label={`分组 ${zoneGroup.name}`}>
        <span
          className="mg-sw"
          style={{ background: `var(--tag-g${zoneGroup.color})` }}
          aria-hidden="true"
        />
        <span className="mg-name">{zoneGroup.name}</span>
        <span className="mg-count">{groupCount} 个标签</span>
        <button
          className="mg-btn"
          type="button"
          data-row="1"
          title="重命名分组"
          onClick={() => {
            onClose();
            setOverlay({ kind: 'tabGroupRename', name: zoneGroup.name });
          }}
        >
          <IconPen />
        </button>
        <button
          className="mg-btn"
          type="button"
          data-row="1"
          data-danger="1"
          title="删除分组"
          onClick={() => {
            onClose();
            setOverlay({ kind: 'confirmDeleteGroup', name: zoneGroup.name });
          }}
        >
          <IconTrash />
        </button>
      </div>
    );

  const copyReasons: string[] = [];
  if (!loaded) {
    copyReasons.push('这个标签还没加载，先点一下标签');
  }
  if (remotes.length === 0) {
    copyReasons.push('这个仓库没有配置远程地址');
  }
  const copyReason = copyReasons.join('；');

  const copyRemote = (remote: string): void => {
    const url = remoteUrls[remote] ?? '';
    void copyText(url).then((ok) => {
      pushToast(
        ok ? 'ok' : 'warn',
        ok ? '已复制仓库地址' : '复制失败，请手动复制',
        ok ? truncateMiddle(url, 64) : url,
      );
    });
  };

  /*
   * 「复制本地路径」：给的是**本机原生写法**（Windows 反斜杠 / macOS POSIX）。
   *
   * 用途是「粘到资源管理器 / Finder / 终端里」，所以不能用仓库内部那份正斜杠文本
   * （Windows 的 `cmd.exe` 会把 `/` 开头的参数当开关）。转换只发生在复制的这一刻，
   * 内部的 `RepoSnapshot.path` 仍是正斜杠 —— 见 `lib/paths.ts::nativePath`。
   */
  const copyLocal = (): void => {
    const text = nativePath(path);
    void copyText(text).then((ok) => {
      pushToast(
        ok ? 'ok' : 'warn',
        ok ? '已复制本地路径' : '复制失败，请手动复制',
        ok ? text : path,
      );
    });
  };

  /*
   * 子菜单同样按「组」声明（v0.3.17）：已有分组一坨，「新建分组…」单独一档。
   * 原来那句 `...(groups.length > 0 ? [sep] : [])` 就是手写分隔线的典型脆弱处 ——
   * 没有分组时它得自己记得别画线，`withGroups` 直接把空组跳过。
   */
  const groupChildren: MenuItem[] = withGroups([
    groups.map<MenuItem>((name, index) => ({
      key: `group:${name}`,
      label: name,
      // 当前所属分组右侧带 ✓（CTX-03②）。用 `checked` 而不是在 label 前拼 "✓ "：
      // 拼字符串会让同名分组看起来像名字里带勾，且无法被读屏软件识别成「选中」。
      checked: group !== null && group === name,
      /*
       * 行首色标：色号必须与标签连块**同一个算法**（`groups` 下标 % 6，见 `zoneOf`），
       * 否则菜单里「my」是蓝的、标签条上却是绿的，比不给颜色更糟。
       * 色值走 `--tag-gN` 令牌，深浅主题各自解析，不在这里写死。
       */
      swatch: `var(--tag-g${String(index % GROUP_COLORS)})`,
    })),
    [{ key: 'group-new', label: '新建分组…' }],
  ]);

  /*
   * v0.3.18（在 v0.3.17 计划第 8 条 C10 的「不超过 4 组」之上再收一次）：**两组**，
   * 分隔线交给 `withGroups`（空组自动跳过，不手写 `sep`）。
   *
   * 组一「我把这张卡放哪」：「移动到分组」「从分组中移除」「向左 / 向右移动」「固定」——
   * 五件事都在改这张卡的位置或归属。组二「这张卡是谁」：别名、仓库地址、本地路径。
   *
   * v0.3.18 删掉原组三（关闭 / 关闭其他标签页 / 关闭右侧标签页 / 移除）：本应用不是浏览器，
   * 标签是「已打开的仓库」，关掉它就是点标签上那颗 ×  —— 详见文件头注释。
   *
   * 两处与原型的差异，都按「不新增、不删除条目」办：
   * - 「新建分组…」仍在「移动到分组」子菜单里（原型画在顶层）。它是那个子菜单的一个动作
   *   （先建组，再落到组里），挪到顶层要同时删掉子菜单那一条，属于结构改动而非排线，
   *   本条不做；
   * - 「固定 / 取消固定」在原型里没有，这里并进组一 —— 它改的是这张卡的位置
   *   （固定标签排在最前），和「移动」同一件事。
   */
  const items: MenuItem[] = withGroups([
    // 组一：分组与移动（我把这张卡放哪）
    [
      { key: 'move', label: '移动到分组', sub: true, children: groupChildren },
      {
        key: 'ungroup',
        label: '从分组中移除',
        disabled: group === null,
        title: group === null ? '这个标签还没有分组' : undefined,
      },
      /*
       * 排序两项放在「改归属」之后：它们只动同区内的顺序，语义上比「换组」轻一档。
       * 同时也是拖拽的等价入口（WCAG 2.5.7 指针手势替代）。
       */
      {
        key: 'move-left',
        label: '向左移动',
        disabled: toLeft === undefined,
        title: pinnedOut
          ? '固定标签的顺序由「固定先后」决定，取消固定后才能调整'
          : toLeft === undefined
            ? '已经是这一组的第一个'
            : '与拖动排序等价',
      },
      {
        key: 'move-right',
        label: '向右移动',
        disabled: toRight === undefined,
        title: pinnedOut
          ? '固定标签的顺序由「固定先后」决定，取消固定后才能调整'
          : toRight === undefined
            ? '已经是这一组的最后一个'
            : '与拖动排序等价',
      },
      { key: 'pin', label: pinned === null ? '固定' : '取消固定' },
    ],
    // 组二：这张卡的身份
    [
      { key: 'alias', label: '设置别名…' },
      remotes.length > 1
        ? {
            key: 'copy',
            label: '复制仓库地址',
            sub: true,
            disabled: copyReason !== '',
            title: copyReason === '' ? undefined : copyReason,
            children: originFirst.map<MenuItem>((name) => ({
              key: `copy:${name}`,
              label: name,
            })),
          }
        : {
            key: 'copy',
            label: '复制仓库地址',
            disabled: copyReason !== '',
            title: copyReason === '' ? undefined : copyReason,
          },
      /*
       * 「复制本地路径」不看 remote 也不看 `loaded`：本机路径在标签建出来的那一刻就有了，
       * 未加载的标签同样能复制（它甚至更适合「我先去磁盘上看看」这个场景）。
       */
      { key: 'copy-local', label: '复制本地路径' },
    ],
  ]);

  return (
    <FloatingMenu
      anchor={{ kind: 'point', x, y }}
      className="menu menu-ctx menu-tabctx"
      width={248}
      role="menu"
      items={items}
      header={groupHeader}
      focusFirstRow
      onClose={onClose}
      onPick={(key) => {
        onClose();
        if (key.startsWith('group:')) {
          moveToGroup(path, key.slice('group:'.length));
          return;
        }
        if (key.startsWith('copy:')) {
          copyRemote(key.slice('copy:'.length));
          return;
        }
        switch (key) {
          case 'move-left':
            if (toLeft !== undefined) {
              moveTab(path, toLeft, 'before');
            }
            return;
          case 'move-right':
            if (toRight !== undefined) {
              moveTab(path, toRight, 'after');
            }
            return;
          case 'group-new':
            setOverlay({ kind: 'tabGroup', path });
            return;
          case 'ungroup':
            removeFromGroup(path);
            return;
          case 'alias':
            setOverlay({ kind: 'tabAlias', path });
            return;
          case 'copy':
            // 只有 1 个 remote（或只有 origin）时直接复制，不出子菜单（CPY-02）
            copyRemote(originFirst[0] ?? 'origin');
            return;
          case 'copy-local':
            copyLocal();
            return;
          case 'pin':
            togglePin(path);
            return;
          default:
        }
      }}
    />
  );
}
