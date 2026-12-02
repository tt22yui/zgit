/**
 * 冲突文本的解析与替换（纯函数，独立成模块是为了能单测）。
 *
 * 判据与 Rust 侧 `conflict::parse_blocks` **一致**：只认行首的
 * `<<<<<<<` / `|||||||` / `=======` / `>>>>>>>`，不做宽松匹配
 * （宽松会把"文档里讲冲突标记"的段落也当成冲突块）。
 */
import type { ConflictBlock } from './types';


interface ParsedLine {
  text: string;
  /** 在整份文本里的起始偏移 */
  start: number;
  /** 原文件里的行号（1 起） */
  no: number;
}

/** 把文本切成「行 + 偏移 + 行号」。`split('\n')` 会丢偏移，这里自己走一遍。 */
export function splitLines(text: string): ParsedLine[] {
  const out: ParsedLine[] = [];
  let offset = 0;
  let no = 1;
  const parts = text.split('\n');
  for (const part of parts) {
    out.push({ text: part, start: offset, no });
    offset += part.length + 1;
    no += 1;
  }
  return out;
}

/**
 * 从文本里切出冲突块。与 Rust 侧 `conflict::parse_blocks` **同一套判据**：
 * 只认行首的 `<<<<<<<` / `|||||||` / `=======` / `>>>>>>>`。
 */
export function parseBlocks(text: string): ConflictBlock[] {
  const rows = splitLines(text);
  const blocks: ConflictBlock[] = [];
  type Phase = 'none' | 'ours' | 'base' | 'theirs';
  let phase: Phase = 'none';
  let current: ConflictBlock | null = null;
  let base: string[] | null = null;

  for (const row of rows) {
    /*
     * 比较时去掉行尾的 `\r`（CRLF 文件），但**偏移必须用原始长度** ——
     * 以前这里直接拿 `row.text` 比较，`'=======\r' !== '======='` 会让状态机
     * 永远进不了「远端」那一段：标记明明在，块却一个也切不出来，正文退化成
     * 整篇带标记的文本，块级动作全部消失（Rust 侧 `parse_blocks` 有 trim，
     * 所以后端一直是对的，只有前端这份会挂）。
     */
    const raw = row.text;
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('<<<<<<<')) {
      current = {
        start: row.start,
        end: row.start,
        ours: [],
        theirs: [],
        base: null,
        oursStart: row.no + 1,
        theirsStart: 0,
      };
      base = null;
      phase = 'ours';
      continue;
    }
    if (current === null) {
      continue;
    }
    if (line.startsWith('|||||||') && phase === 'ours') {
      base = [];
      phase = 'base';
      continue;
    }
    if (line === '=======' && (phase === 'ours' || phase === 'base')) {
      current.theirsStart = row.no + 1;
      phase = 'theirs';
      continue;
    }
    if (line.startsWith('>>>>>>>') && phase === 'theirs') {
      // 区间要盖住原始的 `\r`，否则 CRLF 文件的替换会留下一个孤零零的回车
      current.end = row.start + raw.length;
      current.base = base;
      blocks.push(current);
      current = null;
      base = null;
      phase = 'none';
      continue;
    }
    if (phase === 'ours') {
      current.ours.push(line);
    } else if (phase === 'theirs') {
      current.theirs.push(line);
    } else if (phase === 'base') {
      base?.push(line);
    }
  }
  return blocks;
}

/** 只在块区间内替换文本 —— 这是所有块动作的唯一实现。 */
export function replaceRange(text: string, start: number, end: number, payload: string): string {
  return text.slice(0, start) + payload + text.slice(end);
}

