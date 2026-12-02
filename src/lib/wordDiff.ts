/**
 * ZGit · `mod` 行的**词级高亮切分**（纯函数，v0.3.17 · 计划第 16 条）。
 *
 * 问题：`mod` 行原来只有整行染色（`.sbs-row.is-mod > .code` 吃 `--del-bg` / `--add-bg`），
 * 一行里改 1 个字符和整行重写长得一模一样 —— 用户得自己逐字比对才能看出改了什么。
 *
 * 做法（方案 v1，`docs/12-diff-align-plan.md` §3.1）：算两行的**公共前缀 / 公共后缀**，
 * 中间那段就是「变化段」，渲染时包一层 `<span class="dw">` 只染背景。
 * `O(len)`、零依赖、一行只扫一遍。
 *
 * **v2（行内 token 级 LCS）明确不做**（维护者口径 C5）：它只解决「一行改两处时中间
 * 那截公共部分会被一起高亮」这一个短板，收益小、要多养一份 DP；等 v1 上线看过实际
 * 观感再议。这条已知代价写在 `ai/03-decisions.md` 里。
 *
 * 边界：
 * - **只对 `mod` 行切分**；`del` / `add` 本来就是整行色，切了反而多一层噪声；
 * - 前端只做视觉增强，**不改字色**（字色已被整行规则占用，再改会掉对比度）；
 * - 两行完全相同（理论上不会出现：相同行会被解析成 `same`）时原样返回单段。
 */

/** 一个渲染片段：`changed` 为真时渲染成 `<span class="dw">`。 */
export interface WordSegment {
  /** 原文片段（拼起来必须等于该侧整行） */
  text: string;
  /** 是否是「变化段」 */
  changed: boolean;
}

/** 一对 `mod` 行左右两侧的切分结果。 */
export interface WordDiff {
  left: WordSegment[];
  right: WordSegment[];
}

/**
 * 超长行阈值：任一侧超过它就不切分。
 *
 * 2000 字符以上的行基本都是压缩后的 JS / base64 / 生成的 JSON —— 那里既没有「词」的
 * 概念，也看不出高亮边界；而切分本身虽然还是 O(len)，渲染上去只是一整片色块。
 * 直接放弃，退回原来的整行染色。
 */
export const MAX_LINE = 2000;

/**
 * 英文标识符字符（`\w` 加 `$`）。
 *
 * **只有 ASCII 走「标识符」语义**：`getUserName` 改 `getUserId` 时不能从 `getUser|Name`
 * 中间切一刀（用户会以为只改了后缀的一小截）。中文没有标识符概念，一字一 token ——
 * 逐字高亮才是想要的粒度（`旧的一行` → `新的一行` 应该只亮「旧的」/「新的」）。
 */
const TOKEN_CHAR = /[A-Za-z0-9_$]/;

/** 该字符算不算「标识符里的一分子」。 */
function isTokenChar(char: string | undefined): boolean {
  return char !== undefined && TOKEN_CHAR.test(char);
}

/** 公共前缀长度。 */
function commonPrefix(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) {
    index += 1;
  }
  return index;
}

/** 公共后缀长度（不越过前缀已占用的部分）。 */
function commonSuffix(left: string, right: string, prefix: number): number {
  const limit = Math.min(left.length, right.length) - prefix;
  let index = 0;
  while (
    index < limit &&
    left.charCodeAt(left.length - 1 - index) === right.charCodeAt(right.length - 1 - index)
  ) {
    index += 1;
  }
  return index;
}

/** 在这个下标处切一刀，会不会切在标识符中间。 */
function cutsInsideToken(text: string, index: number): boolean {
  return index > 0 && index < text.length && isTokenChar(text[index - 1]) && isTokenChar(text[index]);
}

/**
 * 切点回退到**标识符起点**：只有「切在标识符中间」时才回退。
 *
 * 已经切在边界上（前一个是空白 / 标点）时原样返回 —— 否则 `abc(1)` 改成 `abc[1]`
 * 会把整个 `abc` 也吞进变化段。中文永远不算标识符字符，所以这里对中文是空操作。
 */
function tokenStart(text: string, index: number): number {
  if (!cutsInsideToken(text, index)) {
    return index;
  }
  let at = index;
  while (at > 0 && isTokenChar(text[at - 1])) {
    at -= 1;
  }
  return at;
}

/** 切点回退到**标识符终点**（exclusive）；同样只在切在标识符中间时才动。 */
function tokenEnd(text: string, index: number): number {
  if (!cutsInsideToken(text, index)) {
    return index;
  }
  let at = index;
  while (at < text.length && isTokenChar(text[at])) {
    at += 1;
  }
  return at;
}

/** 不切分时的原样结果（整行一段、非变化段；空行返回空数组）。 */
function unsplit(left: string, right: string): WordDiff {
  return {
    left: left === '' ? [] : [{ text: left, changed: false }],
    right: right === '' ? [] : [{ text: right, changed: false }],
  };
}

/** 把一侧按「前缀 / 变化段 / 后缀」切成 1~3 段（空段不产出，同类相邻段合并）。 */
function segmentsOf(text: string, prefix: number, suffix: number, changed: boolean): WordSegment[] {
  const raw: WordSegment[] = [
    { text: text.slice(0, prefix), changed: false },
    { text: text.slice(prefix, text.length - suffix), changed },
    { text: text.slice(text.length - suffix), changed: false },
  ];
  const segments: WordSegment[] = [];
  for (const segment of raw) {
    if (segment.text === '') {
      continue;
    }
    const last = segments[segments.length - 1];
    // 纯插入 / 纯删除时，某一侧的「变化段」是空串，前后两段会贴在一起 —— 合并回一段，
    // 免得渲染出一堆没必要的 `<span>`
    if (last !== undefined && last.changed === segment.changed) {
      last.text += segment.text;
      continue;
    }
    segments.push({ ...segment });
  }
  return segments;
}

/**
 * 切分一对 `mod` 行，返回左右各自的高亮片段。
 *
 * 四步：
 * 1. 任一侧超过 `MAX_LINE`、或两行完全相同 → 不切分；
 * 2. 求极大公共前后缀（前后缀不重叠，前缀优先）；
 * 3. **边界回退到标识符边界**：切点若落在 `[A-Za-z0-9_$]` 连续段中间，就把变化段
 *    向外扩到整个标识符（`foo(bar)` → 亮 `bar`，不是 `r)`）。左右两侧各算一次，取
 *    扩得最远的那个（同一个下标在两侧的 token 归属可能不同）；
 * 4. 扩完前后缀加起来是 0（整行都是变化段）→ 不切分：这时再包一层只是重复行底色，
 *    而「高亮铺满整行」和「整行染色」在观感上没有区别，徒增 DOM。
 *
 * 返回值拼起来恒等于原行，所以「文本内容」不会因为高亮而变 —— 复制、选中、读屏都还是原文。
 */
export function splitChanged(left: string, right: string): WordDiff {
  if (left === right || left.length > MAX_LINE || right.length > MAX_LINE) {
    return unsplit(left, right);
  }

  let start = commonPrefix(left, right);
  let tail = commonSuffix(left, right, start);

  // 3. 标识符边界回退：两侧都算，取最靠外的那一个
  start = Math.min(start, tokenStart(left, start), tokenStart(right, start));
  const limit = Math.min(left.length, right.length) - start;
  tail = Math.min(
    tail,
    limit,
    left.length - tokenEnd(left, left.length - tail),
    right.length - tokenEnd(right, right.length - tail),
  );

  // 4. 一点上下文都不剩 → 整行都在变，不切
  if (start + tail <= 0) {
    return unsplit(left, right);
  }

  return {
    left: segmentsOf(left, start, tail, true),
    right: segmentsOf(right, start, tail, true),
  };
}

/** 把切分结果拍平成纯文本（渲染层与用例都用它核对「拼接等于原文」）。 */
export function segmentsText(segments: readonly WordSegment[]): string {
  let text = '';
  for (const segment of segments) {
    text += segment.text;
  }
  return text;
}
