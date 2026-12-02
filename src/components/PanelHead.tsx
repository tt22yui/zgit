/**
 * D 区头部（v0.3 D-01 / D-02）。
 *
 * `[分支选择框（仅历史视图）] [摘要] [grow] [搜索框]`
 *
 * 页签与「只看 xxx ×」芯片**全部删除**（视图切换搬到工具行、清除筛选由选择框的
 * 「所有分支」承担）；摘要文案逐字：`提交历史 · N 条` / `工作区改动 · N 个文件`。
 *
 * v0.3.17（计划第 1 条 · C8）：搜索框聚焦时按比例放宽、失焦回弹（试点，只这一处）。
 * 宽度写在**外层占位槽** `.search-grow` 上，内层 `.search` 自己变宽 —— 见 `styles.css`
 * 那段注释（父级 flex 行看不到宽度变化，所以不会推挤邻居）。
 * 状态用 React 类而不是纯 `:focus-within`：过渡要在「有内容时失焦也回弹」这条上
 * 可断言，而 jsdom 不跑 `:focus-within`。
 */
import { useState, type ReactElement } from 'react';

import { useAppStore } from '../store';
import { BranchFilter } from './BranchFilter';
import { IconSearch } from './Icons';

export function PanelHead(): ReactElement {
  const view = useAppStore((state) => state.view);
  const repo = useAppStore((state) => state.repo);
  const status = useAppStore((state) => state.status);
  const log = useAppStore((state) => state.log);
  const q = useAppStore((state) => state.q);
  const setQuery = useAppStore((state) => state.setQuery);
  const logLoading = useAppStore((state) => state.logLoading);
  const statusLoading = useAppStore((state) => state.statusLoading);
  /** 搜索框是否处于「放宽」态（persistent 到失焦为止，与输入内容无关） */
  const [searchGrowing, setSearchGrowing] = useState(false);

  const changeCount = status?.changes.length ?? 0;
  /*
   * 首次加载时不要报「0 条 / 0 个文件」：那是个假数字（数据还没到），
   * 下结论太早。这时只留标题，右侧本来就有「读取中…」的提示。
   */
  const lead =
    view === 'history'
      ? log.length === 0 && logLoading
        ? '提交历史'
        : `提交历史 · ${log.length} 条`
      : status === null && statusLoading
        ? '工作区改动'
        : `工作区改动 · ${changeCount} 个文件`;

  return (
    <div className="panel-head">
      {/*
        D-02④：变更视图不渲染选择框，也不占位。
        v0.4.11：svn 也不渲染 —— 它只显示「工作副本挂着的那个目录」，没有别的分支可筛
        （后端连 get_svn_refs 都删了），留一个只有一项的下拉框等于骗人。
      */}
      {view === 'history' && repo?.vcs !== 'svn' ? <BranchFilter /> : null}

      <span className="panel-lead">{lead}</span>

      <div className="grow" />

      {/*
       * 外层 `.search-grow` 永久占住「最大宽」（`flex: none` + `--search-w-grow`），
       * 内层 `.search` 在这个槽里 210 → 223 变宽：父级 flex 行看到的尺寸恒定，
       * 所以右边的任何控件都不会被推走，窗口窄到 `.grow` 归零时也不会顶动左侧。
       */}
      <span className="search-grow">
        <label className={searchGrowing ? 'search is-grow' : 'search'}>
          <IconSearch />
          <input
            id="searchInput"
            type="text"
            value={q}
            placeholder="搜索提交信息 / 作者"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
            /*
             * 放宽只跟「焦点」走，与内容无关：有内容时失焦同样回弹 ——
             * 否则宽度会随输入内容忽宽忽窄，旁边的东西跟着漂。
             */
            onFocus={() => {
              setSearchGrowing(true);
            }}
            onBlur={() => {
              setSearchGrowing(false);
            }}
          />
          {/*
           * 加载指示放在搜索框**里面**，并且占的是一个**定宽槽**。
           *
           * 原来它是 `<label>` 后面的条件渲染 `<span>读取中…</span>`：出现时会把固定
           * 210px 的搜索框整体往左推 50 多像素，每打一个字、每换一次筛选，搜索框就跳
           * 一下 —— 这正是「搜索时位置乱动」的来源。
           * 现在槽本身永远存在（18px），只换里面的内容：`/` 提示 ↔ 转圈。输入区的可用
           * 宽度因此恒定，聚焦时 kbd 被隐藏也不会让输入区变宽。
           */}
          <span className="search-slot">
            {logLoading && view === 'history' ? (
              <span className="search-busy" role="status" aria-label="正在读取提交">
                <span className="loading-spin is-sm" aria-hidden="true" />
              </span>
            ) : (
              <kbd>/</kbd>
            )}
          </span>
        </label>
      </span>
    </div>
  );
}
