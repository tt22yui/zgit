/**
 * B 区左侧：分支控件（v0.3 B-02）。
 *
 * 显示「项目名(别名)」+ ⌄：没有别名时只显示项目名（括号不出现）；
 * 当前分支名放进悬停气泡（控件本身留给项目身份，分支名状态栏已有）。
 * 点开是切换分支菜单（`FloatingMenu`，`menu-switch`）：
 * 分组「分支」列出本地分支（当前项前带 ✓），底部「新建分支…」。
 */
import { useRef, type ReactElement } from 'react';

import { baseName } from '../lib/paths';
import { isBusyFor, useAppStore } from '../store';
import { IconBranch, IconChevron } from './Icons';
import { FloatingMenu, type MenuItem } from './FloatingMenu';
import { tip } from './Tooltip';

export function BranchPick(): ReactElement {
  const branches = useAppStore((state) => state.branches);
  const repo = useAppStore((state) => state.repo);
  const busy = useAppStore((state) => state.busy);
  const activeTab = useAppStore((state) => state.activeTab);
  const busyHere = isBusyFor(busy, activeTab);
  const tabMeta = useAppStore((state) => state.tabMeta);
  const checkout = useAppStore((state) => state.checkout);
  const setOverlay = useAppStore((state) => state.setOverlay);

  const menu = useAppStore((state) => state.menu);
  const setMenu = useAppStore((state) => state.setMenu);

  const buttonRef = useRef<HTMLButtonElement | null>(null);
  // 开合状态放在 store.menu（Esc 只有一处入口）
  const open = menu?.kind === 'branchSwitch';
  const close = (): void => {
    setMenu(null);
  };

  const current = branches.local.find((branch) => branch.isCurrent) ?? null;
  const label = repo === null ? '—' : current?.name ?? repo.currentBranch ?? 'HEAD';

  // 控件上显示「项目名(别名)」，没有别名时只显示项目名；当前分支名挪到悬停气泡里
  const repoName = repo === null ? '—' : repo.name !== '' ? repo.name : baseName(repo.path);
  const alias = activeTab === null ? null : tabMeta[activeTab]?.alias ?? null;
  const caption = alias === null || alias === '' ? repoName : `${repoName}(${alias})`;

  const items: MenuItem[] = [
    ...branches.local.map<MenuItem>((branch) => ({
      key: `pick:${branch.name}`,
      label: `${branch.isCurrent ? '✓ ' : ''}${branch.name}`,
      disabled: busyHere || branch.isCurrent,
      title: branch.isCurrent
        ? `已经在 ${branch.name} 上`
        : branch.behind > 0
          ? `切换到 ${branch.name}（落后上游 ${branch.behind} 个提交）`
          : `切换到 ${branch.name}`,
    })),
    { key: 'new-branch', label: '新建分支…' },
  ];

  return (
    <>
      <button
        ref={buttonRef}
        className="branch-pick"
        type="button"
        data-menu-anchor=""
        aria-haspopup="menu"
        aria-expanded={open}
        {...tip({ title: '切换分支', desc: `当前分支：${label}` })}
        onClick={() => {
          if (open) {
            close();
            return;
          }
          setMenu({
            kind: 'branchSwitch',
            rect: buttonRef.current?.getBoundingClientRect() ?? {
              left: 0,
              top: 0,
              width: 0,
              height: 0,
            },
          });
        }}
      >
        <IconBranch className="branch-ico" />
        <span className="tl">
          <b>
            <span>{caption}</span>
            <IconChevron />
          </b>
        </span>
      </button>

      {open ? (
        <FloatingMenu
          anchor={{
            kind: 'rect',
            rect: menu?.rect ?? { left: 0, top: 0, width: 0, height: 0 },
          }}
          className="menu menu-switch"
          width={250}
          items={items}
          onClose={close}
          onPick={(key) => {
            close();
            if (key === 'new-branch') {
              setOverlay('newBranch');
              return;
            }
            if (key.startsWith('pick:')) {
              void checkout(key.slice('pick:'.length));
            }
          }}
        />
      ) : null}
    </>
  );
}
