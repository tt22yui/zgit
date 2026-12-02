/**
 * B 区视图切换：变更（带角标）/ 历史（v0.3 B-03）。
 *
 * 顺序照原型：**变更在前、历史在后**；角标显示未提交改动数（0 时不渲染）。
 * 原来这个切换住在 D 区头部的页签里，v0.3 提到工具行中间。
 */
import type { ReactElement } from 'react';

import { useAppStore } from '../store';
import { IconChanges, IconHistory } from './Icons';
import { tip } from './Tooltip';

export function ViewSwitch(): ReactElement {
  const view = useAppStore((state) => state.view);
  const status = useAppStore((state) => state.status);
  const setView = useAppStore((state) => state.setView);
  const changeCount = status?.changes.length ?? 0;

  return (
    <div className="view-switch" role="tablist" aria-label="视图切换">
      <button
        className={`vs-btn ${view === 'changes' ? 'is-active' : ''}`}
        type="button"
        role="tab"
        aria-selected={view === 'changes'}
        data-view="changes"
        {...tip('工作区改动：未暂存 / 已暂存')}
        onClick={() => {
          setView('changes');
        }}
      >
        <IconChanges />
        变更
        {changeCount === 0 ? null : <span className="tab-badge">{changeCount}</span>}
      </button>
      <button
        className={`vs-btn ${view === 'history' ? 'is-active' : ''}`}
        type="button"
        role="tab"
        aria-selected={view === 'history'}
        data-view="history"
        {...tip('提交历史')}
        onClick={() => {
          setView('history');
        }}
      >
        <IconHistory />
        历史
      </button>
    </div>
  );
}
