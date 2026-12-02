/**
 * D 区头部的分支选择框（v0.3 D-02 / BranchFilter）。
 *
 * 面板结构（照原型 `.menu-branch` / `.mb-*`）：
 * 顶部搜索（`autoFocus`）→ `当前分支` → `所有分支` → 分组 `分支`（**只列本地分支**）。
 *
 * v0.1.6：远程分支与标签不再进这个选择器；想看它们的历史走侧栏右键菜单的「查看历史」。
 * 侧栏点击也不再回写 filter —— 这个选择器只由它自己控制。
 *
 * 行为：
 * - 选「所有分支」= `setFilter(null)`（清除统一入口）；
 * - 「当前分支」= `{kind:'local', name: 当前分支名, hash, short:'current'}`；
 * - 搜索只过滤列表，不回写 store；
 * - 关闭：选完 / Esc / 点外部（`FloatingMenu` 负责后两者）。
 */
import { useRef, useState, type ReactElement } from 'react';

import { useAppStore } from '../store';
import { IconChevron, IconSearch } from './Icons';
import { FloatingMenu, type MenuItem } from './FloatingMenu';
import { tip } from './Tooltip';

export function BranchFilter(): ReactElement {
  const filter = useAppStore((state) => state.filter);
  const branches = useAppStore((state) => state.branches);
  const setFilter = useAppStore((state) => state.setFilter);

  const menu = useAppStore((state) => state.menu);
  const setMenu = useAppStore((state) => state.setMenu);

  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [query, setQuery] = useState('');
  // 开合状态放在 store.menu：全局 Esc 与 `FloatingMenu` 都收同一处，不会两套状态打架
  const open = menu?.kind === 'branchFilter';
  const close = (): void => {
    setMenu(null);
  };
  const toggle = (): void => {
    if (open) {
      close();
      return;
    }
    setMenu({
      kind: 'branchFilter',
      rect: buttonRef.current?.getBoundingClientRect() ?? {
        left: 0,
        top: 0,
        width: 0,
        height: 0,
      },
    });
    setQuery('');
  };

  const current = branches.local.find((branch) => branch.isCurrent) ?? null;
  const label =
    filter === null ? '所有分支' : filter.short === 'current' ? '当前分支' : filter.name;

  const isActive = (kind: string, name: string | null, short?: 'current'): boolean =>
    filter !== null &&
    filter.kind === kind &&
    (name === null || filter.name === name) &&
    (short === undefined ? filter.short !== 'current' : filter.short === short);

  const q = query.trim().toLowerCase();
  const match = (name: string): boolean => q === '' || name.toLowerCase().includes(q);

  const items: MenuItem[] = [];
  // 「当前分支」、「所有分支」两档固定在最前（搜索时也保留，便于随时复位）
  if (current !== null) {
    items.push({
      key: 'current',
      label: `${isActive('local', current.name, 'current') ? '✓ ' : ''}当前分支`,
      title: current.name,
    });
  }
  items.push({ key: 'all', label: `${filter === null ? '✓ ' : ''}所有分支`, title: '不过滤' });

  /*
   * v0.1.6：这里**只列本地分支**。
   * 远程分支和标签不再进这个选择器 —— 侧栏也不再和历史联动，
   * 想看某个远程分支/标签的历史，走侧栏右键菜单的「查看历史」。
   * 保留「当前分支 / 所有分支」两档是因为它们是最常用的两个位置。
   */
  const local = branches.local.filter((branch) => match(branch.name));

  if (local.length > 0) {
    items.push({ key: 'group-branch', label: '分支', group: true });
    for (const branch of local) {
      items.push({
        key: `local:${branch.name}`,
        label: `${isActive('local', branch.name) ? '✓ ' : ''}${branch.name}`,
      });
    }
  }
  if (local.length === 0) {
    items.push({ key: 'none', label: `没有匹配「${query.trim()}」的分支`, disabled: true });
  }

  return (
    <>
      <button
        ref={buttonRef}
        className="branch-select"
        type="button"
        id="branchFilter"
        data-menu-anchor=""
        aria-haspopup="menu"
        aria-expanded={open}
        data-on={filter === null ? '0' : '1'}
        {...tip('按分支过滤提交列表')}
        onClick={toggle}
      >
        <b>{label}</b>
        <IconChevron />
      </button>

      {open ? (
        <FloatingMenu
          anchor={{
            kind: 'rect',
            rect: menu?.rect ?? { left: 0, top: 0, width: 0, height: 0 },
          }}
          className="menu menu-branch"
          width={240}
          items={items}
          header={
            <div className="mb-search">
              <IconSearch />
              <input
                // eslint-disable-next-line jsx-a11y/no-autofocus -- 菜单打开即输入（原型行为）
                autoFocus
                type="text"
                value={query}
                placeholder="搜索分支 / 标签"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
              />
            </div>
          }
          onClose={close}
          onPick={(key) => {
            if (key === 'all') {
              close();
              setFilter(null);
              return;
            }
            if (key === 'current') {
              close();
              if (current !== null) {
                setFilter({
                  kind: 'local',
                  name: current.name,
                  hash: current.commitHash,
                  short: 'current',
                });
              }
              return;
            }
            const [kind, name] = key.split(/:(.*)/s) as [string, string];
            if (kind === 'local') {
              const branch = branches.local.find((item) => item.name === name);
              if (branch !== undefined) {
                close();
                setFilter({ kind: 'local', name: branch.name, hash: branch.commitHash });
              }
              return;
            }
            if (kind === 'remote') {
              const branch = branches.remote.find((item) => item.name === name);
              if (branch !== undefined) {
                close();
                setFilter({ kind: 'remote', name: branch.name, hash: branch.commitHash });
              }
              return;
            }
            if (kind === 'tag') {
              const tag = branches.tags.find((item) => item.name === name);
              if (tag !== undefined) {
                close();
                setFilter({ kind: 'tag', name: tag.name, hash: tag.commitHash });
              }
            }
          }}
        />
      ) : null}
    </>
  );
}
