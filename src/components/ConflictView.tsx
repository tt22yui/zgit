/**
 * 冲突解决视图。
 *
 * 结构与视觉按 `prototype/merge-branch.html` 的 `#viewConflict` 重做（v0.2.8）：
 *
 * ```text
 * .cf-view
 *   .cf-bar        全局操作条：正在合并/变基 + N 个文件未解决 + 跳过 / 放弃 / 完成
 *   .cf-main
 *     .cf-list     冲突文件清单（未解决 / 已解决，两段式行）
 *     .cf-doc      唯一滚动容器 = 文档流
 *       .cf-file-bar  ① 文件路径 + 保存态 + 整份取某侧 / 标记已解决 / → 下一个待决定
 *       .cf-nav-bar   ② 块视图|编辑全文 + 待决定 N / 共 M + ↑ ↓ + 撤销 / 重做
 *       .cf-doc-body  上下文行与冲突块交替；决定过的块就地变回普通行
 * ```
 *
 * 三条不变量（自 v0.3 起没变过，这轮改动一条都没碰）：
 * 1. **单一真源是文本**。块动作 = 按区间替换文本，块是从文本里现算的（`parseBlocks`），
 *    不做「块对象 + 全局偏移」那套增量维护 —— 那套一旦漏掉一处顺移就会串行。
 * 2. **实时保存**：改动后 500ms 写盘，切文件/标记/继续前先 flush。
 * 3. **撤销栈粒度 = 一次写盘**，与原型一致。
 *
 * 这轮为什么把头部拆成两行：原来 6 个控件（路径、保存态、编辑全文、撤销、重做、
 * 标记）挤在 32px 的单行里，「编辑全文」和「撤销」在同一条线上又没有分组，看起来
 * 像同一类动作。拆开之后，一行的职责是「这份文件」，另一行是「怎么看 + 跳去哪」。
 *
 * 这轮为什么把块改成竖排：左右两栏在中文/等宽混排下经常一侧只有两三行、另一侧
 * 十几行，横排会把短的一侧留在半空，读的时候视线要在两列之间来回跳。竖排（绿在上、
 * 蓝在下）+ 保留原始标记行，与用户熟悉的同类客户端一致，也让「这段两边各写了什么」
 * 顺着一个方向读下来。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import * as ipc from '../lib/ipc';
import { parseBlocks, replaceRange } from '../lib/conflict';
import { isEditableTarget } from '../lib/dom';
import { opVerb } from '../lib/opKind';
import type { ConflictBlock, ConflictFile, ConflictVersions, MergeSide } from '../lib/types';
import { useAppStore } from '../store';
import { errorText } from '../lib/err';
import { tip } from './Tooltip';

const SAVE_DEBOUNCE = 500;
const UNDO_LIMIT = 50;

/* ------------------------------ 小工具 ------------------------------ */

function codeLabel(code: ConflictFile['code']): string {
  switch (code) {
    case 'UU':
      return '双方修改';
    case 'AA':
      return '双方新增';
    case 'DU':
      return '本地删除';
    case 'UD':
      return '远端删除';
    case 'AU':
      return '本地新增';
    case 'UA':
      return '远端新增';
    case 'DD':
      return '双方删除';
    default:
      return code;
  }
}

/** 保存态的时间戳（`hh:mm:ss`）——只关心「刚刚写过没有」，不带日期。 */
function clock(ts: number): string {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

/**
 * 提交时间：`YYYY-MM-DD HH:mm:ss`。
 *
 * **不做时区换算**。后端给的 `date` 是 `%aI` 原样（带作者当时的偏移），换算到浏览器
 * 时区会让「谁先提交的」这类判断跟着机器跑；界面上要的是「这条提交是什么时候写的」，
 * 那就是作者本地时间。所以直接截 ISO 串的前两段，只有格式不标准时才回落到 `Date`，
 * 再解析不了就原样显示 —— 宁可露出原始串，也不编一个看起来对的时间。
 */
function stamp(iso: string): string {
  const matched = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(iso);
  const day = matched?.[1];
  const time = matched?.[2];
  if (day !== undefined && time !== undefined) {
    return `${day} ${time}`;
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  const two = (n: number): string => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  return `${date} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/** 一个块的三行标记原文。 */
interface BlockMarkers {
  head: string;
  mid: string;
  tail: string;
}

/**
 * 从块的原始片段里切出三行标记。
 *
 * **不写死 `HEAD`**：`<<<<<<<` 与 `>>>>>>>` 后面跟的是 git 自己写的 ref 名
 * （改了 `merge.conflictStyle`、或者用户在终端里手工改过冲突文件时会不一样），
 * 写死就等于替 git 撒谎。CRLF 文件的行尾 `\r` 一并去掉，否则标记行会多一个
 * 看不见的字符，复制出去也带着。
 */
function markersOf(payload: string): BlockMarkers {
  const lines = payload.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const head = lines[0] ?? '<<<<<<<';
  /* 块区间以 `>>>>>>>` 那行的最后一个字符结尾，正常不会多出空行；防御性地跳过尾部空串 */
  let tail = lines[lines.length - 1] ?? '>>>>>>>';
  if (tail === '' && lines.length > 1) {
    tail = lines[lines.length - 2] ?? '>>>>>>>';
  }
  const mid = lines.find((line) => line.startsWith('=======')) ?? '=======';
  return { head, mid, tail };
}

/* ------------------------------ 主体 ------------------------------ */

export function ConflictView(): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const op = useAppStore((state) => state.opState);
  const refreshOpState = useAppStore((state) => state.refreshOpState);
  const exitConflict = useAppStore((state) => state.exitConflict);
  const refreshAfterConflict = useAppStore((state) => state.refreshAfterConflict);
  const refreshStatus = useAppStore((state) => state.refreshStatus);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const pushToast = useAppStore((state) => state.pushToast);

  const [activePath, setActivePath] = useState<string | null>(null);
  const [versions, setVersions] = useState<ConflictVersions | null>(null);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState(0);
  const [saveError, setSaveError] = useState('');
  const [busy, setBusy] = useState(false);
  /** 全文编辑态：跨块改写（两边的改动要交错拼）只能在这里做 */
  const [editing, setEditing] = useState(false);
  /**
   * 这份文件**载入时**有几个冲突块 —— 也就是「共 M 冲突」的 M。
   *
   * 不能拿 `blocks.length` 当分母：决定一块之后文本里就没有标记了，`parseBlocks`
   * 自然不再产出它，分母会跟着分子一起缩水，最后显示成「待决定 0 / 共 0 冲突」——
   * 用户明明解决了两处冲突，界面却说他从来没遇到过冲突。用户手改文本新加了标记时
   * 取更宽的那个（`Math.max`），否则分子会超过分母，同样说不通。
   */
  const [loadedBlocks, setLoadedBlocks] = useState(0);

  /**
   * 本次冲突期间**已经标记过（git add）**的路径。
   *
   * 后端 `get_op_state` 的清单来自 `git ls-files -u`，只列还没 add 的路径 —— 一旦标记，
   * 那一行就从清单里消失，`op.files.find(...)` 拿到 `undefined`，界面于是又判定成
   * 「未解决」，按钮变回「标记为已解决」，可以无限点（而 git add 早已做过）。
   *
   * 所以「已解决」这件事前端自己记一份：它是当前视图里唯一稳定的真值来源。
   * 新的中间态开始时清空（同一次操作内切文件不清）。
   */
  const [markedPaths, setMarkedPaths] = useState<Set<string>>(() => new Set());

  /** 撤销 / 重做：只存文本快照（块是现算的，不需要一起存） */
  const undoStack = useRef<string[]>([]);
  const redoStack = useRef<string[]>([]);
  /** 上一次写盘落地时的文本；下一次写盘时它进撤销栈 */
  const savedText = useRef('');
  const timer = useRef<number>(0);
  /** 正在写盘时，切文件/标记要等它结束 */
  const inFlight = useRef<Promise<void> | null>(null);
  const textRef = useRef('');
  const pathRef = useRef<string | null>(null);
  /**
   * 这份文件**打开时**的冲突块数（`write` 里读它，不能读 state —— 闭包会拿到旧值）。
   *
   * 用来判断「用户是把冲突解决完了」还是「这文件本来就没有标记」：
   * 只有前者才自动 `git add`。后者（二进制、或 git 没写标记的罕见情况）不该被
   * 顺手标成已解决。
   */
  const blocksAtOpenRef = useRef(0);
  /** ↑ / ↓ 的游标：上一次跳到第几块（-1 = 还没跳过，第一次跳按方向选端点） */
  const jumpAt = useRef(-1);
  /** 每块一个节点，供 `scrollIntoView` 用 —— 块是现算的，没有稳定的 id 可查 */
  const blockNodes = useRef<Array<HTMLDivElement | null>>([]);

  textRef.current = text;
  pathRef.current = activePath;

  const blocks = useMemo(() => parseBlocks(text), [text]);
  const file = op?.files.find((f) => f.path === activePath) ?? null;
  /**
   * 当前文件是否已标记。
   *
   * 不能只看 `file.resolved`：已 add 的文件从后端清单里消失了，`file` 是 null。
   */
  const resolvedHere =
    file?.resolved === true || (activePath !== null && markedPaths.has(activePath));
  const totalBlocks = Math.max(loadedBlocks, blocks.length);

  const write = useCallback(
    async (next: string, noHistory = false): Promise<void> => {
      const path = pathRef.current;
      if (repo === null || path === null) {
        return;
      }
      window.clearTimeout(timer.current);
      timer.current = 0;
      setSaving(true);
      const task = (async () => {
        try {
          /*
           * 自动标记为已解决：这一份文件里已经一个冲突标记都不剩了 —— 让用户再去点
           * 一次「标记为已解决」纯属多余，而且他很容易忘；忘了就永远点不动「完成合并」。
           *
           * 走 `saveResolution(..., mark = true)` 而不是存完再调 `mark_resolved`：
           * 后端同一次往返里写完就 `git add`，少一次 IPC，也没有「写成功、add 失败」
           * 这种半完成态。
           *
           * 只在**打开时确实有块**的文件上这么做：本来就没有标记的文件（二进制、
           * 或 git 没写标记的罕见情况）不该被顺手标掉。
           */
          const alreadyResolved =
            useAppStore.getState().opState?.files.find((f) => f.path === path)?.resolved === true;
          const autoMark =
            blocksAtOpenRef.current > 0 && !alreadyResolved && parseBlocks(next).length === 0;
          const state = await ipc.saveResolution(repo.path, path, next, autoMark);
          if (autoMark) {
            // 标过一次就不再算「打开时有块」，否则后续每次编辑都会重复提示
            blocksAtOpenRef.current = 0;
            setMarkedPaths((prev) => new Set(prev).add(path));
            pushToast('ok', `${path.split('/').pop() ?? path} 已自动标记为已解决`, '文件里已经没有冲突标记');
          }
          setSaveError('');
          setSavedAt(Date.now());
          if (!noHistory && savedText.current !== next) {
            undoStack.current.push(savedText.current);
            if (undoStack.current.length > UNDO_LIMIT) {
              undoStack.current.shift();
            }
            redoStack.current = [];
          }
          savedText.current = next;
          useAppStore.setState({ opState: state });
        } catch (e: unknown) {
          setSaveError(errorText(e as never) || '写入失败');
        } finally {
          setSaving(false);
          inFlight.current = null;
        }
      })();
      inFlight.current = task;
      await task;
    },
    [pushToast, repo],
  );

  /** 改动后 500ms 写盘；期间再改就重新计时。 */
  const schedule = useCallback(
    (next: string): void => {
      window.clearTimeout(timer.current);
      if (saveError !== '') {
        setSaveError('');
      }
      timer.current = window.setTimeout(() => {
        void write(next);
      }, SAVE_DEBOUNCE);
    },
    [saveError, write],
  );

  /** 立即落盘（切文件 / 标记 / 继续 / 关窗前）。 */
  const flush = useCallback(async (): Promise<void> => {
    window.clearTimeout(timer.current);
    timer.current = 0;
    if (inFlight.current !== null) {
      await inFlight.current;
    }
    if (savedText.current !== textRef.current) {
      await write(textRef.current);
    }
  }, [write]);

  /* --------------------------- 载入文件 --------------------------- */

  const openFile = useCallback(
    async (target: string): Promise<void> => {
      if (repo === null) {
        return;
      }
      await flush();
      setActivePath(target);
      try {
        const v = await ipc.readConflictVersions(repo.path, target);
        setVersions(v);
        setText(v.result);
        textRef.current = v.result;
        savedText.current = v.result;
        undoStack.current = [];
        redoStack.current = [];
        /* 换了文件，块序号与节点全部重来（否则游标会指向上一份文件里的某一块） */
        jumpAt.current = -1;
        blockNodes.current = [];
        setLoadedBlocks(parseBlocks(v.result).length);
        blocksAtOpenRef.current = parseBlocks(v.result).length;
        setSavedAt(0);
        setSaveError('');
      } catch (e: unknown) {
        setVersions(null);
        pushToast('error', '读取冲突文件失败', errorText(e as never));
      }
    },
    [flush, pushToast, repo],
  );

  // 首屏：默认选第一个未解决文件
  useEffect(() => {
    if (op === null || repo === null) {
      return;
    }
    if (activePath !== null && op.files.some((f) => f.path === activePath)) {
      return;
    }
    const first = op.files.find((f) => !f.resolved) ?? op.files[0] ?? null;
    if (first !== null) {
      void openFile(first.path);
    }
  }, [op, activePath, openFile, repo]);

  // 卸载前把没落盘的写掉（关窗 / 切走）
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      const path = pathRef.current;
      if (path !== null && savedText.current !== textRef.current && repo !== null) {
        void ipc.saveResolution(repo.path, path, textRef.current, false).catch(() => {
          // 卸载时的兜底写盘失败无处可报，只能放弃；内容仍在 textarea 里，用户能重来
        });
      }
    },
    [repo],
  );

  /* --------------------------- 块动作 --------------------------- */

  const applyBlock = useCallback(
    (block: ConflictBlock, choice: 'ours' | 'theirs' | 'bothOF' | 'bothTF'): void => {
      const payload =
        choice === 'ours'
          ? block.ours.join('\n')
          : choice === 'theirs'
            ? block.theirs.join('\n')
            : choice === 'bothOF'
              ? [...block.ours, ...block.theirs].join('\n')
              : [...block.theirs, ...block.ours].join('\n');
      const next = replaceRange(textRef.current, block.start, block.end, payload);
      setText(next);
      textRef.current = next;
      // 块动作是离散决定：立刻写盘，同时产生一个撤销步
      void write(next);
    },
    [write],
  );

  /**
   * 「使用 <分支> 版本」：把这份文件**所有还带标记的块**一次取成某一侧。
   *
   * 从后往前替换：每替换一块，前面各块的长度就变了 —— 正序替换会让第二块拿着
   * 第一块之前的偏移去切，切出来是一段错位的内容。这类 bug 只在多块文件上现形，
   * 单块文件永远测不出来，所以顺序必须是倒序。
   *
   * 只动「还带标记」的块：`parseBlocks` 认的就是标记，已经决定过的块在文本里早就
   * 没有标记了 —— 它不需要也不允许被覆盖，否则会把用户在「编辑全文」里手写的内容
   * 一起冲掉。
   */
  const applySide = useCallback(
    (side: 'ours' | 'theirs'): void => {
      const current = textRef.current;
      const list = parseBlocks(current);
      if (list.length === 0) {
        return;
      }
      let next = current;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const block = list[i];
        if (block === undefined) {
          continue;
        }
        const payload = side === 'ours' ? block.ours : block.theirs;
        next = replaceRange(next, block.start, block.end, payload.join('\n'));
      }
      setText(next);
      textRef.current = next;
      jumpAt.current = -1;
      void write(next);
    },
    [write],
  );

  const undo = useCallback((): void => {
    const prev = undoStack.current.pop();
    if (prev === undefined) {
      return;
    }
    redoStack.current.push(textRef.current);
    setText(prev);
    textRef.current = prev;
    void write(prev, true);
  }, [write]);

  const redo = useCallback((): void => {
    const next = redoStack.current.pop();
    if (next === undefined) {
      return;
    }
    undoStack.current.push(textRef.current);
    setText(next);
    textRef.current = next;
    void write(next, true);
  }, [write]);

  /**
   * ↑ / ↓ / → 的落点：移动到相邻的冲突块，并把它滚到视口中间。
   *
   * 「跳过已决定的块」不需要额外判断：决定过的块在文本里连标记都没了，`parseBlocks`
   * 不再产出它 —— 列表里剩下的本来就全是待决定的。走到端点就停住而不是环绕，
   * 环绕会让人以为「后面还有」，一路点下去又回到了文件顶部。
   */
  const stepTo = useCallback(
    (direction: 1 | -1): void => {
      if (blocks.length === 0) {
        return;
      }
      const from = jumpAt.current;
      const target =
        from < 0
          ? (direction === 1 ? 0 : blocks.length - 1)
          : Math.min(Math.max(from + direction, 0), blocks.length - 1);
      jumpAt.current = target;
      const node = blockNodes.current[target] ?? null;
      if (node !== null) {
        node.scrollIntoView({ block: 'center' });
      }
    },
    [blocks.length],
  );

  /**
   * 把每块的节点登记下来（↑ / ↓ 要 `scrollIntoView`）。
   *
   * 用 `useCallback` 固化引用：内联箭头每次渲染都换身份，React 会把**所有**块的
   * ref 走一遍「先 null 再赋值」，滚动时正好撞上那一刻就会拿到 null 而静默不滚。
   */
  const registerBlock = useCallback((index: number, node: HTMLDivElement | null): void => {
    blockNodes.current[index] = node;
  }, []);

  /* --------------------------- 文件级动作 --------------------------- */

  const markResolved = useCallback(async (): Promise<void> => {
    const path = pathRef.current;
    if (repo === null || path === null || busy) {
      return;
    }
    setBusy(true);
    try {
      await flush();
      const state = await ipc.markResolved(repo.path, path);
      useAppStore.setState({ opState: state });
      setMarkedPaths((prev) => new Set(prev).add(path));
      const nextOne = state.files.find((f) => !f.resolved);
      if (nextOne !== undefined) {
        await openFile(nextOne.path);
      }
    } catch (e: unknown) {
      pushToast('error', '标记失败', errorText(e as never));
    } finally {
      setBusy(false);
    }
  }, [busy, flush, openFile, pushToast, repo]);

  const unmark = useCallback(async (): Promise<void> => {
    const path = pathRef.current;
    if (repo === null || path === null || busy) {
      return;
    }
    setBusy(true);
    try {
      const state = await ipc.markUnresolved(repo.path, path);
      useAppStore.setState({ opState: state });
      setMarkedPaths((prev) => {
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
      await openFile(path);
    } catch (e: unknown) {
      pushToast('error', '取消标记失败', errorText(e as never));
    } finally {
      setBusy(false);
    }
  }, [busy, openFile, pushToast, repo]);

  const runOp = useCallback(
    async (kind: 'continue' | 'skip'): Promise<void> => {
      if (repo === null || busy) {
        return;
      }
      setBusy(true);
      try {
        await flush();
        const state = kind === 'continue' ? await ipc.continueOp(repo.path) : await ipc.skipOp(repo.path);
        useAppStore.setState({ opState: state });
        if (state.kind === 'idle') {
          exitConflict();
          await refreshOpState();
          /* 合并提交已经进历史了：只刷中间态不够，log / refs / 状态栏都要跟上 */
          await refreshAfterConflict();
        }
      } catch (e: unknown) {
        pushToast('error', '操作失败', errorText(e as never));
      } finally {
        setBusy(false);
      }
    },
    [busy, exitConflict, flush, pushToast, refreshOpState, repo],
  );

  /* --------------------------- 键盘 --------------------------- */

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      /*
       * 输入态不抢键：结果编辑 / 手动编辑用的是 textarea，里面的 Ctrl+Z 该撤自己敲的字
       * （原生撤销栈），Esc 也不该把整个冲突视图关掉。这里的撤销栈是「一次写盘 = 一格」，
       * 与编辑器的撤销粒度不是一回事，混用会让用户按一下 Ctrl+Z 就丢一整段已保存的内容。
       */
      if (isEditableTarget(event.target)) {
        return;
      }
      if ((event.ctrlKey || event.metaKey) && (event.key === 'z' || event.key === 'Z')) {
        event.preventDefault();
        if (event.shiftKey) {
          redo();
        } else {
          undo();
        }
        return;
      }
      if (event.key === 'Escape') {
        void flush().then(() => {
          exitConflict();
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [exitConflict, flush, redo, undo]);

  /*
   * 换了一次操作（新的合并 / 变基）就把「已标记」记录清空。
   *
   * 不能按 `op` 对象清：每次保存都会换一个新的 OpState，那样记录会被立刻抹掉，
   * 按钮又会变回「标记为已解决」。这里只认「操作身份」—— kind + 两端的名字。
   */
  const opKey = op === null ? '' : `${op.kind}|${op.from}|${op.onto}`;
  useEffect(() => {
    setMarkedPaths(new Set());
  }, [opKey]);

  if (repo === null || op === null) {
    return <div className="cf-view" />;
  }

  /*
   * `kind === 'idle'`：这一屏还开着，但后端说「没有冲突了」。
   *
   * 只有 `unmerged`（索引里有未合并项，典型是贮藏恢复撞车）会真的走到这里 ——
   * 它没有中间态文件，**最后一个文件 `git add` 完这一态就消失了**（`mark_resolved` /
   * `save_resolution` 回的就是 idle）。合并 / 变基不会：`MERGE_HEAD` 一直留到
   * 「完成合并」那一下。
   *
   * 所以这里不能继续渲染「正在操作 / 继续操作 / 放弃操作」那套收尾动作 —— 那三颗
   * 按钮在这里点下去只会得到「当前没有进行中的合并或变基」。给一个明确的出口，
   * 顺手把「变更」页读数刷一遍（那几个文件刚刚才被 `git add`，清单还是旧的）。
   */
  if (op.kind === 'idle') {
    return (
      <div className="cf-view">
        <div className="cf-bar">
          <span className="cf-bar-title">
            冲突都处理完了
            <span className="cf-step">· 没有未解决的冲突文件</span>
          </span>
          <span className="cf-actions">
            <button
              className="btn primary"
              type="button"
              onClick={() => {
                exitConflict();
                // 退出冲突视图不等于「磁盘上的结果丢了」：文件与已经做过的 git add 都在
                void refreshStatus();
              }}
            >
              返回变更
            </button>
          </span>
        </div>
        <div className="cf-main">
          <section className="cf-doc">
            <div className="cf-doc-empty">
              这次冲突没有留下未解决的项，回「变更」继续暂存 / 提交 / 推送即可。
            </div>
          </section>
        </div>
      </div>
    );
  }

  const unresolved = op.files.filter((f) => !f.resolved);
  const resolved = op.files.filter((f) => f.resolved);
  /*
   * 已标记、但后端清单里已经没有的路径。
   *
   * 后端只报 `git ls-files -u` 的未解决项，所以「已解决」分组正常情况下永远是空的、
   * 标记完的文件会直接从列表里凭空消失。用本地记录把它们补回来：用户才看得到
   * 「这个文件处理完了」，而不是以为自己点错了。
   */
  const markedOnly = [...markedPaths].filter(
    (path) => !op.files.some((f) => f.path === path),
  );
  const resolvedFiles: ConflictFile[] = [
    ...resolved,
    ...markedOnly.map((path) => ({
      path,
      code: 'UU' as const,
      baseExists: true,
      oursExists: true,
      theirsExists: true,
      binary: false,
      resolved: true,
    })),
  ];
  const totalFiles = op.files.length + markedOnly.length;
  const verb = opVerb(op.kind);
  const canContinue = op.unresolved === 0;
  /*
   * 按钮文案按中间态分开：只有**合并**是「一次就结束」的收尾动作，点完这次合并就完了，
   * 所以叫「完成合并」，不叫「继续合并」——「继续」暗示后面还有一截，而合并并没有。
   *
   * 变基 / 拣选 / 反转必须保留「继续」：那三种是逐条重放，解决完这一条还会有下一条，
   * 说「完成变基」是在撒谎（尤其 `op.step` 显示 2/5 的时候）。
   */
  const continueLabel = op.kind === 'merging' ? '完成合并' : `继续${verb}`;
  const continueTitle = op.kind === 'merging' ? '生成合并提交，结束这次合并' : `继续${verb}`;

  /*
   * 合并态下 ours / theirs 才有「哪条分支」可言：`onto` 是当前分支（ours 那一侧），
   * `from` 是被合并进来的分支（theirs 那一侧）。
   *
   * **只有 `merging` 才套用分支名**。变基 / 拣选 / 反转时 ours/theirs 的语义是反的：
   * 变基的 stage2 是「目标分支」、stage3 是「被重放的那条提交」，把 `onto` / `from`
   * 贴到「当前 / 传入」上会把两边关系说反 —— 那比不显示名字更糟（用户会照着反的
   * 提示做决定）。这是本段最容易被顺手做错的地方，判据必须写死 `merging`。
   *
   * `op.from` 为空是**合法**情况：用户在终端里用 `-m` 自定义过 MERGE_MSG，后端的
   * `op_from` 解析不到引号里的分支名。
   *
   * **两个名字必须同时有值才算「有名字」**（`namedSides`）：只藏一半会得到
   * 「使用 main 版本」+「使用 版本」这种半截文案 —— 那比干脆不显示名字糟得多。
   * 所以判据是**成对**的，而不是各管各的一侧。
   */
  const namedSides = op.kind === 'merging' && op.onto !== '' && op.from !== '';
  const oursName = namedSides ? op.onto : '';
  const theirsName = namedSides ? op.from : '';

  /*
   * 来源行的作者/时间/hash 只对**合并**成立：后端只在 `merging` 时给 `oursTip` /
   * `theirsTip`（变基/拣选的 ours/theirs 是重放过程中的临时两方，没有「一条提交」
   * 可指）。拿不到就只写「当前更改 / 传入的更改」，不编造作者和时间。
   */
  const oursTip: MergeSide | null = op.kind === 'merging' ? (op.oursTip ?? null) : null;
  const theirsTip: MergeSide | null = op.kind === 'merging' ? (op.theirsTip ?? null) : null;

  const docPath = file?.path ?? activePath ?? '';
  const blockCount = blocks.length;
  /** 没有块（全决定完 / 二进制 / 还没载入）就别让整份动作可点 —— 点了也没东西可改 */
  const noBlocks = blockCount === 0;

  return (
    <div className="cf-view">
      <div className="cf-bar">
        <span className="cf-bar-title">
          {/*
            `unmerged`（索引里有未合并项，典型是「贮藏并更新」恢复改动撞车）不是一次
            「正在进行的操作」，套「正在合并 main ← feat」那套句式会撒谎：没有源分支，
            也没有可以「继续 / 放弃」的收尾动作。所以它只说事实 + 说清怎么收尾。
            ours / theirs 在这里的含义是「当前分支」与「贮藏里的那一份」。
          */}
          {op.kind === 'unmerged' ? (
            <>
              索引里有未解决的冲突
              <span className="cf-step">
                · 「传入的更改」是贮藏里那一份；逐块选好并标记为已解决即可，不需要提交
              </span>
            </>
          ) : (
            <>
              正在{verb} <b>{op.onto}</b>
              {op.from === '' ? null : (
                <>
                  {' '}
                  ← <b>{op.from}</b>
                </>
              )}
              {op.step === null ? null : (
                <span className="cf-step">
                  · 第 {op.step.index}/{op.step.total} 个提交
                </span>
              )}
            </>
          )}
        </span>
        <span className="cf-count">
          {op.unresolved} 个文件未解决 / 共 {totalFiles} 个
        </span>
        <span className="cf-actions">
          {op.supports.skipOp ? (
            <button className="btn" type="button" disabled={busy} onClick={() => void runOp('skip')}>
              跳过这个提交
            </button>
          ) : null}
          {/*
            三颗收尾按钮全部按 `supports` 渲染：`unmerged` 三项全 false，它们一个都不该出现
            —— 点了只会得到「当前没有进行中的合并或变基」。其余四种中间态三项/两项为
            true，渲染结果与改动前逐字一致。
          */}
          {/*
            先确认再放弃：`--abort` 会把工作区退回操作开始之前 —— 已经逐块解决过的
            那几个文件一起作废，且无法撤销。确认弹窗是 `overlay.kind === 'confirmAbortOp'`，
            收尾动作在 store 的 `abortOp()`（弹窗与这里共用同一段收尾逻辑）。

            动词**随 overlay 传进去**（而不是让弹窗自己读 `opState`）：放弃成功后
            `opState` 立刻变 idle，而弹窗还要淡出 200ms，那段动画里重读状态会让
            标题从「放弃这次合并？」闪成「放弃这次操作？」。
          */}
          {op.supports.abortOp ? (
            <button
              className="btn is-danger"
              type="button"
              disabled={busy}
              onClick={() => {
                setOverlay({ kind: 'confirmAbortOp', verb });
              }}
            >
              放弃{verb}…
            </button>
          ) : null}
          {op.supports.continueOp ? (
            <button
              className={`btn ${canContinue ? 'primary' : ''}`}
              type="button"
              disabled={busy || !canContinue}
              {...tip(
                canContinue
                  ? continueTitle
                  : {
                      title: continueLabel,
                      desc: `还有 ${op.unresolved} 个文件未解决，解决完才能继续`,
                    },
              )}
              onClick={() => void runOp('continue')}
            >
              {continueLabel}
            </button>
          ) : null}
        </span>
      </div>

      <div className="cf-main">
        <aside className="cf-list" aria-label="冲突文件">
          <div className="cf-list-head">
            <span>冲突文件</span>
            <span className="cf-list-count" {...tip('未解决 / 总数')}>
              {unresolved.length} / {totalFiles}
            </span>
          </div>
          <Group title="未解决" files={unresolved} active={activePath} onPick={openFile} />
          {resolvedFiles.length === 0 ? null : (
            <Group title="已解决" files={resolvedFiles} active={activePath} onPick={openFile} />
          )}
        </aside>

        <section className="cf-doc">
          {/* 第一行：这份文件是谁 + 整份动作（原型 `.cf-file-bar`） */}
          <div className="cf-file-bar">
            <span className="cf-warn" aria-hidden="true">
              ▲
            </span>
            <span className="cf-path" {...tip(docPath)}>
              {docPath}
            </span>
            {saveError !== '' ? (
              <span className="cf-save-fail">
                ⚠ 保存失败：{saveError}
                <button className="cf-retry" type="button" onClick={() => void write(textRef.current)}>
                  重试
                </button>
              </span>
            ) : saving ? (
              <span className="cf-save">保存中…</span>
            ) : savedAt > 0 ? (
              <span className="cf-save">已保存 {clock(savedAt)}</span>
            ) : null}
            <span className="cf-bar-acts">
              <button
                className="btn cf-use"
                type="button"
                disabled={busy || noBlocks}
                {...tip(
                  oursName === ''
                    ? {
                        title: '使用本地版本',
                        desc: '把整份文件（含还带标记的冲突块）全部取本地这一侧',
                      }
                    : {
                        title: `使用 ${oursName} 版本`,
                        desc: '把整份文件（含还带标记的冲突块）全部取这一侧',
                      },
                )}
                onClick={() => applySide('ours')}
              >
                {oursName === '' ? '使用本地版本' : `使用 ${oursName} 版本`}
              </button>
              <button
                className="btn cf-use"
                type="button"
                disabled={busy || noBlocks}
                {...tip(
                  theirsName === ''
                    ? {
                        title: '使用传入版本',
                        desc: '把整份文件（含还带标记的冲突块）全部取传入这一侧',
                      }
                    : {
                        title: `使用 ${theirsName} 版本`,
                        desc: '把整份文件（含还带标记的冲突块）全部取这一侧',
                      },
                )}
                onClick={() => applySide('theirs')}
              >
                {theirsName === '' ? '使用传入版本' : `使用 ${theirsName} 版本`}
              </button>
              {resolvedHere ? (
                <button className="btn" type="button" disabled={busy} onClick={() => void unmark()}>
                  取消标记
                </button>
              ) : (
                <button
                  className="btn primary"
                  type="button"
                  disabled={busy}
                  onClick={() => void markResolved()}
                >
                  标记为已解决（git add）
                </button>
              )}
              <button
                className="btn icon-only"
                type="button"
                disabled={noBlocks}
                /* v0.3.18（QA 复审 D1）：`stepTo` 只在**当前文件内**的冲突块之间移动，
                   原来说「按文件顺序走，已解决的文件跳过」与代码相反 */
                {...tip({ title: '下一个冲突块', desc: '移到当前文件的下一个冲突块' })}
                onClick={() => stepTo(1)}
              >
                →
              </button>
            </span>
          </div>

          {/* 第二行：怎么看 + 跳到哪 + 撤销栈（原型 `.cf-nav-bar`） */}
          <div className="cf-nav-bar">
            <span className="cf-seg">
              <button
                type="button"
                aria-pressed={!editing}
                onClick={() => {
                  /*
                   * 从全文退回块视图前先 flush：块视图是从 `text` 现算的，而写盘是
                   * 500ms 防抖的 —— 不 flush 就会出现「刚敲的内容在块视图里没有、
                   * 但已经进了 textarea」这种前后不一致的几秒钟。
                   */
                  if (editing) {
                    void flush().then(() => setEditing(false));
                  }
                }}
              >
                块视图
              </button>
              <button type="button" aria-pressed={editing} onClick={() => setEditing(true)}>
                编辑全文
              </button>
            </span>
            <span className="cf-nav-mid">
              <span className="cf-nav-count">
                待决定 {blockCount} / 共 {totalBlocks} 冲突
              </span>
              <button
                className="mini"
                type="button"
                disabled={noBlocks}
                {...tip('上一个待决定的冲突')}
                onClick={() => stepTo(-1)}
              >
                ↑
              </button>
              <button
                className="mini"
                type="button"
                disabled={noBlocks}
                {...tip('下一个待决定的冲突')}
                onClick={() => stepTo(1)}
              >
                ↓
              </button>
            </span>
            <span className="cf-nav-right">
              <button
                className="mini"
                type="button"
                disabled={undoStack.current.length === 0}
                /* v0.3.18（QA 复审 D2）：`undo()` 会 `write(prev, true)` → 后端真的落盘，
                   原来说「不碰文件」与代码相反、也和按钮名「撤销写盘」自相矛盾 */
                {...tip({ title: '撤销上一次写盘', desc: '把上一次写盘的内容再写回去（文件会被改回上一版）' })}
                onClick={undo}
              >
                撤销
              </button>
              <button
                className="mini"
                type="button"
                disabled={redoStack.current.length === 0}
                {...tip({ title: '重做上一次撤销', desc: '把刚撤销的那次写盘再做一遍' })}
                onClick={redo}
              >
                重做
              </button>
            </span>
          </div>

          <div className={`cf-doc-body${editing ? ' is-edit' : ''}`}>
            {versions === null ? (
              <div className="cf-doc-empty">正在读取冲突文件…</div>
            ) : versions.binary ? (
              <div className="cf-doc-empty">二进制文件不能按块合并，请在编辑器中处理</div>
            ) : editing ? (
              <textarea
                className="cf-ta"
                value={text}
                spellCheck={false}
                aria-label="解决结果"
                onChange={(event) => {
                  const next = event.target.value;
                  setText(next);
                  textRef.current = next;
                  schedule(next);
                }}
              />
            ) : (
              <DocBody
                text={text}
                blocks={blocks}
                onApply={applyBlock}
                oursName={oursName}
                theirsName={theirsName}
                oursTip={oursTip}
                theirsTip={theirsTip}
                registerBlock={registerBlock}
              />
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

/* ------------------------------ 子组件 ------------------------------ */

function Group({
  title,
  files,
  active,
  onPick,
}: {
  title: string;
  files: ConflictFile[];
  active: string | null;
  onPick: (path: string) => Promise<void>;
}): ReactElement {
  return (
    <div className="cf-group">
      <div className="cf-group-title">
        {title} {files.length}
      </div>
      {files.length === 0 ? (
        <div className="cf-group-empty">没有未解决的冲突</div>
      ) : (
        files.map((f) => {
          /*
           * 按**最后一个 `/`** 切，而不是靠长度相减。
           *
           * 旧写法是 `path.slice(0, path.length - name.length - 1)`：根目录文件
           * （`a.txt`）的 `name.length === path.length`，于是 `slice(0, -1)` 得到
           * `a.tx` —— 以前 dir 混在名字旁边不显眼，把它挪到第二段首位后，
           * 看起来就是「标签写错了」。没有 `/` 时目录就是空串（第二段只剩徽标，
           * 不留占位，避免把间距撑开）。
           */
          const slash = f.path.lastIndexOf('/');
          const name = slash < 0 ? f.path : f.path.slice(slash + 1);
          const dir = slash < 0 ? '' : f.path.slice(0, slash);
          return (
            /*
             * 两段式（文件名一行 / 目录+类型+状态一行）：挤在一行里时
             * `feat/user-profile.tsx` 这种长名字会把目录与两个徽标全部顶掉
             * （`text-overflow` 只对**自己**生效），用户看不出「这是哪条路径下的、
             * 双方修改还是双方新增」。
             */
            <button
              key={f.path}
              className={`cf-file ${active === f.path ? 'is-sel' : ''}`}
              type="button"
              {...tip(f.path)}
              onClick={() => void onPick(f.path)}
            >
              <span className="cf-file-name">{name}</span>
              <span className="cf-file-meta">
                {/* 根目录文件没有目录段：不渲染空 span，否则第二段会多出一块空白间距 */}
                {dir === '' ? null : <span className="cf-file-dir">{dir}</span>}
                <span className={`cf-kind ${f.code === 'UU' ? '' : 'is-special'}`}>
                  {codeLabel(f.code)}
                </span>
                <span className={`cf-state ${f.resolved ? 'is-done' : ''}`}>
                  {f.resolved ? '已解决' : '未解决'}
                </span>
              </span>
            </button>
          );
        })
      )}
    </div>
  );
}

/** 文档流：上下文行 + 冲突块（竖排：标记 → 动作 → 当前侧 → 中缝 → 传入侧 → 尾标记）。 */
function DocBody({
  text,
  blocks,
  onApply,
  oursName,
  theirsName,
  oursTip,
  theirsTip,
  registerBlock,
}: {
  text: string;
  blocks: ConflictBlock[];
  onApply: (block: ConflictBlock, choice: 'ours' | 'theirs' | 'bothOF' | 'bothTF') => void;
  /** 合并态下 ours / theirs 两侧的分支名；空串 = 不显示名字（变基 / 拣选 / 反转 / 解析不到） */
  oursName: string;
  theirsName: string;
  /** 合并态下两侧尖端的提交信息；null = 拿不到，来源行只写「当前更改 / 传入的更改」 */
  oursTip: MergeSide | null;
  theirsTip: MergeSide | null;
  /** 把每块的节点登记给父组件，供 ↑ / ↓ 滚动定位 */
  registerBlock: (index: number, node: HTMLDivElement | null) => void;
}): ReactElement {
  const rows: ReactElement[] = [];
  let cursor = 0;
  let lineNo = 1;

  const pushContext = (from: number, to: number): void => {
    if (to <= from) {
      return;
    }
    const chunk = text.slice(from, to).split('\n');
    if (chunk.length > 0 && chunk[chunk.length - 1] === '') {
      chunk.pop();
    }
    chunk.forEach((line, i) => {
      rows.push(
        <div className="cf-ctx" key={`c-${from}-${i}`}>
          <span className="ln">{lineNo + i}</span>
          <span className="code">{line}</span>
        </div>,
      );
    });
    lineNo += chunk.length;
  };

  blocks.forEach((block, index) => {
    pushContext(cursor, block.start);
    const payload = text.slice(block.start, block.end);
    const markers = markersOf(payload);
    rows.push(
      <div
        className="cf-blk"
        key={`b-${index}`}
        ref={(node) => {
          registerBlock(index, node);
        }}
      >
        <div className="cf-mk">{markers.head}</div>
        <div className="cf-acts">
          <button className="cf-act is-ours" type="button" onClick={() => onApply(block, 'ours')}>
            采用当前更改
          </button>
          <span className="cf-sep" aria-hidden="true">
            |
          </span>
          <button className="cf-act is-theirs" type="button" onClick={() => onApply(block, 'theirs')}>
            采用传入的更改
          </button>
          <span className="cf-sep" aria-hidden="true">
            |
          </span>
          <button className="cf-act" type="button" onClick={() => onApply(block, 'bothOF')}>
            保留双方更改
          </button>
        </div>
        <div className="cf-side is-ours">
          <SourceLine name={oursName} label="当前更改" tip={oursTip} arrow="→" />
          <BlockLines lines={block.ours} start={block.oursStart} />
        </div>
        <div className="cf-mk is-mid">{markers.mid}</div>
        <div className="cf-side is-theirs">
          <SourceLine name={theirsName} label="传入的更改" tip={theirsTip} arrow="↔" />
          <BlockLines lines={block.theirs} start={block.theirsStart} />
        </div>
        <div className="cf-mk">{markers.tail}</div>
      </div>,
    );
    lineNo += payload.split('\n').length - 1;
    cursor = block.end;
  });

  pushContext(cursor, text.length);

  return <div className="cf-rows">{rows}</div>;
}

/**
 * 每侧上方的「来源行」：`<分支>（当前更改）` + 作者 + 时间 + `→/↔ <hash>`。
 *
 * 没有分支名时只写「当前更改 / 传入的更改」；没有 tip 时一个字段都不补 ——
 * 作者和时间是**取不到就空着**的东西，编一个比空着更误导（用户会拿它判断该取谁）。
 */
function SourceLine({
  name,
  label,
  tip,
  arrow,
}: {
  name: string;
  label: string;
  tip: MergeSide | null;
  /** 当前侧 `→`、传入侧 `↔`：一眼看出这行来自哪条线 */
  arrow: string;
}): ReactElement {
  return (
    <div className="cf-chip">
      <b>{name === '' ? label : `${name}（${label}）`}</b>
      {tip === null ? null : (
        <>
          <span className="who">{tip.author}</span>
          <span className="when">{stamp(tip.date)}</span>
          <span className="hash">{`${arrow} ${tip.hash}`}</span>
        </>
      )}
    </div>
  );
}

/** 一侧的内容行（带真实行号；空段给一句提示，不留一段空白让人以为渲染挂了）。 */
function BlockLines({ lines, start }: { lines: string[]; start: number }): ReactElement {
  if (lines.length === 0) {
    return <div className="cf-side-empty">（这一段是空的）</div>;
  }
  return (
    <>
      {lines.map((line, i) => (
        <div className="cf-ln" key={`l-${start}-${i}`}>
          <span className="n">{start + i}</span>
          <span className="c">{line}</span>
        </div>
      ))}
    </>
  );
}
