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
 *
 * v1.4：搜索框里多了「清空」小按钮（`q !== ''` 才渲染，见下面的注释块）。
 * 它挂在 `input` 与 `.search-slot` 之间，不改外层的 `.search-grow` 机制 ——
 * 那个预留槽仍然是头部最后一个子节点，宽度仍然只由 `--search-w*` 决定。
 */
import { useRef, useState, type ReactElement } from 'react';

import { useAppStore } from '../store';
import { BranchFilter } from './BranchFilter';
import { IconClose, IconSearch } from './Icons';
import { tipIcon } from './Tooltip';

export function PanelHead(): ReactElement {
  const view = useAppStore((state) => state.view);
  const status = useAppStore((state) => state.status);
  const log = useAppStore((state) => state.log);
  const q = useAppStore((state) => state.q);
  const setQuery = useAppStore((state) => state.setQuery);
  const logLoading = useAppStore((state) => state.logLoading);
  const statusLoading = useAppStore((state) => state.statusLoading);
  /** 搜索框是否处于「放宽」态（persistent 到失焦为止，与输入内容无关） */
  const [searchGrowing, setSearchGrowing] = useState(false);
  /** 输入框本体：清空之后要把焦点交回这里（用户接着打字不用再点一次） */
  const inputRef = useRef<HTMLInputElement | null>(null);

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
        D-02④：变更视图不渲染选择框，也不占位 —— 分支筛选只在提交历史里有意义。
      */}
      {view === 'history' ? <BranchFilter /> : null}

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
            ref={inputRef}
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
           * 清空按钮（v1.4）。**输入为空时完全不渲染**，不是「渲染了再藏起来」：
           * 一个空串时永远点不出效果、却还能被 Tab 聚焦的按钮，既在 Tab 序列上白占
           * 一站，也会让读屏软件念一句此刻什么都不会发生的「清空搜索」。
           *
           * 位置在 `input` 与 `.search-slot` 之间：右边缘那颗 `/` / 转圈的槽位是「状态
           * 提示」，清空是「对输入的动作」，动作贴近它作用的对象。
           *
           * `onMouseDown` 里 `preventDefault()` 是**必须的**，不是顺手：
           * 按下立刻移走焦点 → 输入框 `onBlur` → `.search` 从 223 回弹到 210，
           * 紧接着 `focus()` 又把它长回去，用户看到搜索框抖一下。拦掉「按下即移焦点」，
           * 整个点击过程中焦点一直在输入框里，宽度一次都不动。键盘 Tab 过来照样能聚焦
           * （这只挡鼠标按下的默认行为）、Enter / 空格照样触发。
           *
           * `onClick` 里那次 `focus()` 是给键盘路径补的：按钮随后就随 `q === ''` 卸载，
           * 不主动交还焦点的话，焦点会掉到 `body` 上（Tab 序列从头开始）。
           */}
          {q === '' ? null : (
            <button
              className="search-clear"
              type="button"
              {...tipIcon('清空搜索')}
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
            >
              <IconClose />
            </button>
          )}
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
