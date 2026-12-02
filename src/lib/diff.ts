/**
 * ZGit · 统一 diff 解析（纯函数）
 *
 * 移植自 `prototype/app.js`：
 * - `normalizeDiff`（205~228 行）：按实际内容重算 hunk 头行数，避免手写夹具对不上；
 * - `parseDiffRows`（653~697 行）：把统一 diff 解析成「左旧 / 右新」成对行。
 *
 * 与原型的两处必要增强（真实 git 输出需要）：
 * 1. 跳过文件级元信息（`diff --git` / `index` / `---` / `+++` / `new file mode` / `rename from` …），
 *    否则 `+++ b/x` 会被当成一条「新增行」；
 * 2. 跳过 `\ No newline at end of file` 与结尾空行。
 *
 * v0.3.17（计划第 15 条）：块内配对搬进 `lib/align.ts`（相似度打分 + 保序最优对齐），
 * 这里只负责「按 `-` / `+` / 上下文行切块」与行号游标。`DiffRow` 契约一个字没动。
 */
import { alignLines, type AlignLine } from './align';

/** 左旧右新比对的单行。 */
export type DiffRow =
  /** hunk 头（`@@ -18,6 +18,19 @@`） */
  | { type: 'hunk'; text: string }
  /** 未变化行（左右同文） */
  | { type: 'same'; o: number; n: number; left: string; right: string }
  /** 修改行（一对 `-` / `+`） */
  | { type: 'mod'; o: number; n: number; left: string; right: string }
  /** 纯删除行（右侧留空） */
  | { type: 'del'; o: number; left: string }
  /** 纯新增行（左侧留空） */
  | { type: 'add'; n: number; right: string };

/** hunk 头正则（与原型一致）。 */
const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

/** 文件级元信息前缀：只出现在第一个 hunk 之前，解析时必须丢弃。 */
const META_PREFIXES: readonly string[] = [
  'diff --git ',
  'diff --cc ',
  'index ',
  'old mode ',
  'new mode ',
  'deleted file mode ',
  'new file mode ',
  'similarity index ',
  'dissimilarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
  '--- ',
  '+++ ',
  'Binary files ',
  'GIT binary patch',
];

/** 是否是文件级元信息行。 */
function isMetaLine(line: string): boolean {
  return META_PREFIXES.some((prefix) => line.startsWith(prefix));
}

/**
 * 按实际内容重算 hunk 头的 `-o,o +n,n`。
 *
 * 输入输出都是完整 diff 文本；不含 hunk 时原样返回。
 */
export function normalizeDiff(text: string): string {
  const lines = String(text).split('\n');
  const out: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const head = HUNK_RE.exec(line);
    if (head === null) {
      out.push(line);
      continue;
    }

    let oldCount = 0;
    let newCount = 0;
    for (let j = i + 1; j < lines.length; j += 1) {
      const body = lines[j] ?? '';
      if (body.startsWith('@@')) {
        break;
      }
      if (body.startsWith('+')) {
        newCount += 1;
      } else if (body.startsWith('-')) {
        oldCount += 1;
      } else if (body.startsWith(' ')) {
        oldCount += 1;
        newCount += 1;
      }
      // 空串只来自文本结尾换行；`\ No newline at end of file` 也不计入行数，
      // 真实的「空上下文行」在统一 diff 里是一个空格（" "），不会走到这里。
    }
    out.push(`@@ -${head[1] ?? '0'},${oldCount} +${head[2] ?? '0'},${newCount} @@${head[3] ?? ''}`);
  }

  return out.join('\n');
}

/**
 * 统一 diff → 左旧右新成对行。
 *
 * 连续的 `-` 块与 `+` 块交给 `lib/align.ts` 对齐（v0.3.17 · 计划第 15 条：
 * 块内不再按下标 zip，改成相似度打分 + 保序最优匹配；对齐策略的取舍都在那个文件里）。
 */
export function parseDiffRows(text: string): DiffRow[] {
  const source = normalizeDiff(text).split('\n');
  const rows: DiffRow[] = [];

  let oldLine = 0;
  let newLine = 0;
  let deletions: AlignLine[] = [];
  let additions: AlignLine[] = [];
  let sawHunk = false;

  const flush = (): void => {
    for (const pair of alignLines(deletions, additions)) {
      if (pair.type === 'mod') {
        rows.push({ type: 'mod', o: pair.left.line, n: pair.right.line, left: pair.left.text, right: pair.right.text });
      } else if (pair.type === 'del') {
        rows.push({ type: 'del', o: pair.left.line, left: pair.left.text });
      } else {
        rows.push({ type: 'add', n: pair.right.line, right: pair.right.text });
      }
    }
    deletions = [];
    additions = [];
  };

  for (const line of source) {
    // 结尾换行产生的空串；diff 正文里的空行一定带前导空格（" "）
    if (line === '') {
      continue;
    }
    // 反向补丁尾注，不参与展示
    if (line.startsWith('\\')) {
      continue;
    }

    const head = HUNK_RE.exec(line);
    if (head !== null) {
      flush();
      sawHunk = true;
      oldLine = Number(head[1] ?? 0);
      newLine = Number(head[2] ?? 0);
      rows.push({ type: 'hunk', text: line });
      continue;
    }

    // 第一个 hunk 之前的文件级元信息：丢弃
    if (!sawHunk && isMetaLine(line)) {
      continue;
    }

    if (line.startsWith('+')) {
      additions.push({ line: newLine, text: line.slice(1) });
      newLine += 1;
      continue;
    }
    if (line.startsWith('-')) {
      deletions.push({ line: oldLine, text: line.slice(1) });
      oldLine += 1;
      continue;
    }

    flush();
    const same = line.startsWith(' ') ? line.slice(1) : line;
    rows.push({ type: 'same', o: oldLine, n: newLine, left: same, right: same });
    oldLine += 1;
    newLine += 1;
  }

  flush();
  return rows;
}

/** 从 diff 文本里取文件头（`diff --git a/x b/x`）的路径；取不到返回 null。 */
export function diffFilePath(text: string): string | null {
  const match = /^diff --git a\/(.+?) b\/(.+)$/m.exec(String(text));
  if (match === null) {
    return null;
  }
  return match[2] ?? match[1] ?? null;
}

/** 统计 diff 的新增 / 删除行数（用于「+N -M」二次校验）。 */
export function diffLineStats(rows: readonly DiffRow[]): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const row of rows) {
    if (row.type === 'add') {
      add += 1;
    } else if (row.type === 'del') {
      del += 1;
    } else if (row.type === 'mod') {
      add += 1;
      del += 1;
    }
  }
  return { add, del };
}
