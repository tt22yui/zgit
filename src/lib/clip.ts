/**
 * 提交信息「展示用」裁剪（2026-12-14，用户口径）。
 *
 * 背景：详情标题封 2 行、悬停气泡给全文。但有人把整段日志塞进 `git commit -m`，
 * 首行可以是几千字 —— 封 2 行解决了「标题吃掉整个面板」，气泡与展开态却还是会被
 * 撑成一整屏。用户的口径很干脆：
 *
 * > 超过 500 个字符的部分**一律不展示**（展开态也一样），也不再提供别的入口；
 * > 想看全就「复制提交日志」到编辑器里慢慢看。悬停气泡同样只到 500 字。
 *
 * 所以这里只有一条上限、一个出口，不做「再点一次看更多」——那等于把上面那句
 * 「不能再查看」作废。
 *
 * 按**码点**切（`Array.from`）而不是 `slice`：`slice` 会按 UTF-16 码元切，
 * 正好切在 emoji / 生僻字的代理对中间时，半截代理对渲染成「�」。
 */

/** 展示上限（字符数，按码点算）。用户口径里的「500 个字符」。 */
export const MSG_CLIP_CHARS = 500;

export interface ClippedText {
  /** 实际要渲染的文本（最多 `MSG_CLIP_CHARS` 个字符）。 */
  text: string;
  /** 是否发生了裁剪。 */
  clipped: boolean;
  /** 原文总字符数（按码点）。 */
  total: number;
  /** 被裁掉的字符数（未裁剪时为 0）。 */
  omitted: number;
}

/**
 * 把提交信息裁到展示上限。
 *
 * @param text 原始文本（通常是提交首行 `%s`）
 * @param limit 上限，默认 `MSG_CLIP_CHARS`（测试里会传小值）
 */
export function clipMsg(text: string, limit: number = MSG_CLIP_CHARS): ClippedText {
  const chars = Array.from(text);
  if (chars.length <= limit) {
    return { text, clipped: false, total: chars.length, omitted: 0 };
  }
  return {
    text: chars.slice(0, limit).join(''),
    clipped: true,
    total: chars.length,
    omitted: chars.length - limit,
  };
}

/** `clipTip` 的返回：`tip()` 接受的对象形式（始终 `wide` —— 提交信息本来就该给宽气泡）。 */
export interface ClipTipSpec {
  title: string;
  desc?: string;
  wide: true;
}

/**
 * 悬停气泡用的主行：**同样只到 500 字**（用户口径：气泡不能比面板给得多）。
 *
 * 提交信息出现在五处气泡里 —— 历史行、详情标题、贮藏行、重置 / 撤销提交 / 合并分支的
 * 弹窗。它们的主行都是「一句提交信息」，一律走这个函数，别各自写一遍：
 * 有人把整段日志写进 `-m` 时，460px 宽的气泡会折成几十行，比不弹更糟。
 *
 * `wide` 始终带上：短文本看不出宽度差别，长文本（60 来字那种）默认 300px 会折成
 * 四行竖条 —— 这是历史行那边早就定下的口径。
 *
 * @param text 原始文本
 * @param opts.desc      没裁剪时气泡上的说明行（比如贮藏行的「右键有恢复 / 删除 / 重命名」）
 * @param opts.clipHint  裁剪时追加的说明；缺省沿用 `opts.desc`，都没有就只有字数交代
 */
export function clipTip(
  text: string,
  opts?: { desc?: string; clipHint?: string },
): ClipTipSpec {
  const clip = clipMsg(text);
  if (!clip.clipped) {
    return opts?.desc === undefined
      ? { title: text, wide: true }
      : { title: text, desc: opts.desc, wide: true };
  }
  const extra = `共 ${clip.total} 字，这里只显示前 ${MSG_CLIP_CHARS} 字`;
  const hint = opts?.clipHint ?? opts?.desc;
  return {
    title: `${clip.text}…`,
    desc: hint === undefined ? extra : `${extra}；${hint}`,
    wide: true,
  };
}
