/**
 * ZGit · 左右并排比对视图（`diff` 独立窗口与应用内浮层共用）。
 *
 * 结构与原型 `prototype/app.js` 的 `diffBodyHTML` / `sbsRowHTML`（699~723 行）**逐字对齐**：
 * ```text
 * .sbs-head                      28px 表头，grid 40px 1fr 40px 1fr，左右各 span 2 列
 *   .sh ×2                       <b>旧版本</b>  /  <b>新版本</b>（A / D 时多一句缺侧解释）
 * .sbs                           1fr 滚动区
 *   .sbs-row.is-hunk             hunk 头，单独占一行（`grid-column: 1 / -1`）
 *   .sbs-row.is-{same|mod|del|add}
 *     .ln .code .ln .code        同一逻辑行放在同一个 grid row；缺的一侧 `.is-blank`
 * ```
 *
 * v0.3.10 · 导航单元：工具条的「上一个 / 下一个差异」按**连续改动段**（change run）跳，
 * 不再按 git hunk。全文件模式（`git diff -U999999`）会把整份文件合成**一个** hunk，
 * 按 hunk 数算的话计数永远是 `1 / 1`、两颗按钮永远 disabled —— 那样「全文件」和
 * 「能逐处跳转」就互斥了。段的定义见 `groupRuns`。
 *
 * 刻意的取舍：
 * 1. **表头只写「旧版本 / 新版本」，不写文件路径**（v0.4.4）。左栏是 `a/<path>`、
 *    右栏是 `b/<path>`，两边**除了前缀一模一样** —— 那点前缀差异正是用户不需要的信息
 *    （谁都知道左边是旧、右边是新），却把表头占满了宽度、还让人以为在看两条不同路径。
 *    只有 `A`（新文件）/ `D`（已删除）时补一句中文说明 —— 那不是路径，是
 *    「这一侧为空，不是渲染坏了」的解释，删了会被当成 bug 上报；
 * 2. `parseDiffRows` 用 `useMemo` 缓存（依赖只有 `diffText`），单文件 2 万行只解析一次，
 *    窗口重渲染（切主题、浮层开关）不会重复解析；
 * 3. 「在所在目录打开」的行为由**调用方**注入（`onOpenFolder`）：独立窗口与浮层拿到
 *    仓库路径的方式不同（窗口走 localStorage 镜像 / 浮层直接用 `repo.path`），
 *    组件本身不关心；调用方不给回调时，退化成用 `repoPath` 自己调 `open_in_shell`，
 *    两者都没有就不渲染按钮（宁可不给入口，也不打开一个错目录）。
 */
import { useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';

import { parseDiffRows, type DiffRow } from '../lib/diff';
import { groupRuns, type RunGroups } from '../lib/diffRail';
import * as ipc from '../lib/ipc';
import type { DiffPayload } from '../lib/types';
import { splitChanged, type WordDiff, type WordSegment } from '../lib/wordDiff';
import { DiffRail } from './DiffRail';
import { IconEmpty } from './Icons';

/** `status === 'A'`：左栏（旧版本）表头文案，与原型 `diffBodyHTML` 一致。 */
const NEW_FILE_NOTE = '（新文件 · 旧版本为空）';

/** `status === 'D'`：右栏（新版本）表头文案，与原型一致。 */
const DELETED_NOTE = '（已删除 · 新版本为空）';

/**
 * 人类可读的体积文案（`byteSize` 是后端给的字节数）。
 *
 * - `< 1KB` → `512 B`
 * - `< 1MB` → `2 KB`（整数不补小数位）
 * - `≥ 1MB` → `3.0 MB`（固定一位小数，够用户判断量级）
 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${Number(kb.toFixed(1))} KB`;
  }
  return `${(kb / 1024).toFixed(1)} MB`;
}

export interface DiffColumnsProps {
  /** 后端构造好的比对数据 */
  payload: DiffPayload;
  /** 「在所在目录打开」的行为（调用方注入；不传则按 `repoPath` 兜底） */
  onOpenFolder?: () => void;
  /** 兜底用：仓库根绝对路径（`DiffPayload` 里没有，由调用方补） */
  repoPath?: string | null;
  /**
   * 当前高亮的那一段连续改动（0 基，v0.3.10）；`null` / 不传 = 不高亮。
   *
   * 「下一个差异」是窗口级的手势，游标状态属于 `DiffWindow`，这里只负责点亮。
   * v0.3.14 起右侧轨道也会在自己滚动时就地切 `.dm-mark.is-cur`（不进 state，避免
   * 大文件每帧重渲染），两处最终都以「视口中心所在段」为准。
   */
  activeRun?: number | null;
  /** 解析出的连续改动段数（没有任何改动行时为 0），供工具条的计数器显示 */
  onRunCount?: (count: number) => void;
  /**
   * 右侧轨道上点了某处标记（v0.3.14）。
   *
   * 组件内部已经把视口滚到那一处的**中间**，这里只用来同步工具条的游标
   * （`DiffWindow` 的 `gotoRun` 是顶部对齐，父组件别再滚一次，否则两者打架）。
   */
  onPickRun?: ((index: number) => void) | undefined;
}

/** 每行与「连续改动段」的对应关系由 `lib/diffRail.ts` 的 `groupRuns` 提供（v0.3.14 抽取：
 * 轨道标记要用每段的 `start/end/add/del`，渲染只要行归属 —— 共用一份实现）。 */

/**
 * 渲染一格的代码内容（v0.3.17 · 计划第 16 条）。
 *
 * `segments` 为空 / 只有一段且不是变化段时，退化成原来的纯字符串 —— 绝大多数行
 * （`same` / `del` / `add`，以及「不切分」的 `mod`）走的就是这条原路，不多一个节点。
 * 变化段用 `<span class="dw">`：只染背景，`.dw` 的规则里没有 `color` / `padding`。
 */
function renderCode(text: string, segments: readonly WordSegment[] | undefined): ReactNode {
  if (segments === undefined || segments.length === 0) {
    return text;
  }
  const only = segments[0];
  if (segments.length === 1 && only !== undefined && !only.changed) {
    // 单段且没变 → 就是原文，别为一个纯文本片段套 `<span>`
    return only.text;
  }
  return (
    <>
      {segments.map((segment, index) =>
        segment.changed ? (
          <span key={`dw-${index}`} className="dw">
            {segment.text}
          </span>
        ) : (
          <span key={`tx-${index}`}>{segment.text}</span>
        ),
      )}
    </>
  );
}

/**
 * 单行：hunk 头单独跨栏，其余四格（行号 / 代码 / 行号 / 代码）。
 *
 * v0.3.10：`anchor` 是行上的 `data-run` 值（只有每段第一行有），`hit` 表示它就在
 * 「当前高亮的那一段」里 —— 两者都只影响 class 与 `data-run`，排版一个字没动。
 * 段号本身由调用方算好（`groupRuns`），这里不需要再知道「第几段」。
 *
 * v0.3.17（计划第 16 条）：`word` 只对 `mod` 行有值，是 `lib/wordDiff.ts` 切好的
 * 「前缀 / 变化段 / 后缀」—— 变化段包一层 `<span class="dw">`（用 `span` 不用 `mark`：
 * `mark` 会被读屏念成「marked」，纯视觉增强不该改语义）。`del` / `add` 行不切分，
 * 它们本来就是整行色。
 */
function DiffRowView({
  row,
  anchor,
  hit,
  word = null,
}: {
  row: DiffRow;
  anchor: number | null;
  hit: boolean;
  /** 词级切分结果（只有 `mod` 行给；其余行传 null / 不传） */
  word?: WordDiff | null;
}): ReactElement {
  if (row.type === 'hunk') {
    return (
      <div className={`sbs-row is-hunk${hit ? ' is-hit' : ''}`}>
        <span className="hunk-txt" style={{ gridColumn: '1 / -1' }}>
          {row.text}
        </span>
      </div>
    );
  }

  // 缺的一侧渲染空串 + `.is-blank`（灰底补位），行号也留空
  const oldLine = row.type === 'add' ? null : row.o;
  const newLine = row.type === 'del' ? null : row.n;
  const leftText = row.type === 'add' ? null : row.left;
  const rightText = row.type === 'del' ? null : row.right;

  return (
    <div
      className={`sbs-row is-${row.type}${hit ? ' is-hit' : ''}`}
      data-run={anchor === null ? undefined : anchor}
    >
      <span className="ln">{oldLine === null ? '' : oldLine}</span>
      <span className={`code${leftText === null ? ' is-blank' : ''}`}>
        {leftText === null ? '' : renderCode(leftText, word?.left)}
      </span>
      <span className="ln">{newLine === null ? '' : newLine}</span>
      <span className={`code${rightText === null ? ' is-blank' : ''}`}>
        {rightText === null ? '' : renderCode(rightText, word?.right)}
      </span>
    </div>
  );
}

interface NoticeProps {
  /** 主文案 */
  title: string;
  /** 次要文案（文件路径 / 体积） */
  meta: string;
  /** 「在所在目录打开」；undefined 时不渲染按钮 */
  onOpenFolder?: (() => void) | undefined;
}

/**
 * 无表格可画时的整块提示（二进制 / 超大截断 / 没有内容）。
 *
 * 复用 `.diff-trunc` 的既有样式；打开目录失败时就地显示错误，
 * 因为独立窗口里没有 toast 宿主，浮层也不该为一次目录打开弹 toast。
 */
function Notice({ title, meta, onOpenFolder }: NoticeProps): ReactElement {
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="diff-trunc">
      <div>
        <div className="dt-ico">
          <IconEmpty />
        </div>
        <div className="dt-t">{title}</div>
        <div className="dt-m">{meta}</div>
        {onOpenFolder === undefined ? null : (
          <div className="dt-actions">
            <button
              className="btn"
              type="button"
              onClick={() => {
                setError(null);
                try {
                  onOpenFolder();
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                }
              }}
            >
              在所在目录打开
            </button>
          </div>
        )}
        {error === null ? null : <div className="dt-m">{error}</div>}
      </div>
    </div>
  );
}

/**
 * 渲染左右并排比对。
 *
 * 分支优先级：`binary` > `truncated` > 空内容 > 正常双栏（与后端的字段语义一致：
 * `binary` / `truncated` 为 true 时 `diffText` 一定是 null）。
 */
export function DiffColumns({
  payload,
  onOpenFolder,
  repoPath = null,
  activeRun = null,
  onRunCount,
  onPickRun,
}: DiffColumnsProps): ReactElement {
  const rows = useMemo<DiffRow[]>(
    () => (payload.diffText === null ? [] : parseDiffRows(payload.diffText)),
    [payload.diffText],
  );

  /** 行 → 连续改动段的归属（口径见 `groupRuns`）。 */
  const groups = useMemo<RunGroups>(() => groupRuns(rows), [rows]);

  /**
   * 每行的词级切分（v0.3.17 · 计划第 16 条）：**只算 `mod` 行**，其余行是 `null`。
   *
   * 在 `rows` 这一层用 `useMemo` 算，而不是在 `DiffRowView` 里现算：滚轮 / 轨道游标
   * 变化会重渲染整份行列表，2 万行里几千条 `mod` 每次都重扫前缀后缀没必要 —— 这里
   * 只在 payload 变化时算一次（与 `parseDiffRows` / `groupRuns` 同一层缓存）。
   */
  const wordMarks = useMemo<Array<WordDiff | null>>(
    () => rows.map((row) => (row.type === 'mod' ? splitChanged(row.left, row.right) : null)),
    [rows],
  );

  /** `.sbs` 滚动容器：轨道要拿它算视口带、擦洗与跳段（v0.3.14）。 */
  const sbsRef = useRef<HTMLDivElement | null>(null);

  /*
   * 段数上抛给调用方（工具条的计数器与按钮可用性都读它）。
   *
   * 用 `useLayoutEffect` 而不是 `useEffect`（v0.3.10）：`useEffect` 在提交后的**下一拍**
   * 才跑，于是「新 payload（比如 0 段）已经渲染出来」与「父组件的 `runCount` 变成 0」
   * 之间隔了一帧 —— 那一帧里 `.dt-count` 还显示上一份 diff 的旧值（`1 / 1`）。
   * 段数是工具条直接渲染的状态，必须在**同一次提交**里就位；这里只做状态上抛、
   * 不测量 DOM，所以换成 layout effect 没有额外代价。
   */
  useLayoutEffect(() => {
    onRunCount?.(groups.count);
  }, [groups.count, onRunCount]);

  // 「在所在目录打开」：优先用调用方注入的回调，否则用 repoPath 兜底
  let openFolder: (() => void) | undefined = onOpenFolder;
  if (openFolder === undefined && repoPath !== null && repoPath !== '') {
    const dir = repoPath;
    openFolder = (): void => {
      void ipc.openInShell(dir, 'dir').catch((e: unknown) => {
        console.warn('[zgit] 打开目录失败', e);
      });
    };
  }

  if (payload.binary) {
    return <Notice title="二进制文件，不展示内容" meta={payload.path} onOpenFolder={openFolder} />;
  }

  if (payload.truncated) {
    // 体积只在拿到过时才展示：numstat 预判那条分支（改动行数直接超限）不读文件内容，
    // `byteSize` 是 0，写成「文件过大（0 B / 3 万行）」会像 bug。
    const size = payload.byteSize > 0 ? `${formatByteSize(payload.byteSize)} / ` : '';
    return (
      <Notice
        title={`文件过大（${size}${payload.lineCount} 行），已省略展示`}
        meta={payload.path}
        onOpenFolder={openFolder}
      />
    );
  }

  if (rows.length === 0) {
    return <Notice title="没有可展示的行级差异" meta={payload.path} onOpenFolder={openFolder} />;
  }

  /*
   * v0.4.4：普通改动下两栏**只有**「旧版本 / 新版本」两个粗体标签。
   *
   * 原先这里还拼了 `payload.oldLabel` / `newLabel`（`a/source/…` 与 `b/source/…`）——
   * 两边除了 `a/` `b/` 前缀完全一样，等于把同一个地址写了两遍，白占满 28px 的表头宽度。
   * 所以现在只在 `A` / `D` 时有值，而那两句是「这一侧为空」的解释，不是路径。
   * `.sh` 上原来挂的 `title`（完整路径）一并去掉：路径还在，只是不再重复两遍 ——
   * 标签本身有 `title`，浮层的 `.fw-bar` 也写着路径。
   */
  const leftNote = payload.status === 'A' ? NEW_FILE_NOTE : '';
  const rightNote = payload.status === 'D' ? DELETED_NOTE : '';

  return (
    <>
      <div className="sbs-head">
        <span className="sh">
          <b>旧版本</b>
          {leftNote}
        </span>
        <span className="sh">
          <b>新版本</b>
          {rightNote}
        </span>
      </div>
      <div className="sbs-wrap">
        <div className="sbs" ref={sbsRef}>
          {rows.map((row, index) => {
            const run = groups.runOfRow[index] ?? -1;
            return (
              <DiffRowView
                key={`${row.type}-${index}`}
                row={row}
                anchor={groups.anchorOfRow[index] ?? null}
                hit={activeRun !== null && run >= 0 && run === activeRun}
                word={wordMarks[index] ?? null}
              />
            );
          })}
        </div>
        {/* 右侧「全文件差异位置」轨道：原生滚动条已在 CSS 里隐藏，由它接管这条 14px 通道 */}
        <DiffRail
          scrollerRef={sbsRef}
          rows={rows}
          runs={groups.runs}
          rowCount={rows.length}
          activeRun={activeRun}
          onPickRun={onPickRun}
        />
      </div>
    </>
  );
}

export default DiffColumns;
