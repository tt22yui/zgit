/**
 * B 区左侧：项目名展示（原 v0.3 B-02 的分支下拉控件）。
 *
 * 只做静态展示，不再可点、不再有下拉：显示「项目名(别名)」+ 分支图标，
 * 没有别名时只显示项目名（括号不出现）；当前分支名放进悬停气泡（状态栏已有）。
 */
import type { ReactElement } from 'react';

import { baseName } from '../lib/paths';
import { useAppStore } from '../store';
import { IconBranch } from './Icons';
import { tip } from './Tooltip';

export function BranchPick(): ReactElement {
  const branches = useAppStore((state) => state.branches);
  const repo = useAppStore((state) => state.repo);
  const activeTab = useAppStore((state) => state.activeTab);
  const tabMeta = useAppStore((state) => state.tabMeta);

  const current = branches.local.find((branch) => branch.isCurrent) ?? null;
  const branchLabel = repo === null ? '—' : current?.name ?? repo.currentBranch ?? 'HEAD';

  // 显示「项目名(别名)」，没有别名时只显示项目名；当前分支名挪到悬停气泡里
  const repoName = repo === null ? '—' : repo.name !== '' ? repo.name : baseName(repo.path);
  const alias = activeTab === null ? null : tabMeta[activeTab]?.alias ?? null;
  const label = alias === null || alias === '' ? repoName : `${repoName}(${alias})`;

  return (
    <div className="branch-pick" {...tip({ title: label, desc: `当前分支：${branchLabel}` })}>
      <IconBranch className="branch-ico" />
      <span className="tl">
        <b>
          <span>{label}</span>
        </b>
      </span>
    </div>
  );
}
