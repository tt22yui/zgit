/**
 * `lib/diff.ts` 单测：hunk 头归一化 + 左右成对行解析。
 *
 * 夹具全部取自真实 `git diff` 输出形态（含中文路径、新文件、删除、rename 头、二进制）。
 */
import { describe, expect, it } from 'vitest';

import { diffFilePath, diffLineStats, normalizeDiff, parseDiffRows } from './diff';

/** 修改文件（1 行改 1 行 + 2 行上下文）。 */
const MODIFY_DIFF = [
  'diff --git a/src/旧名字.txt b/src/旧名字.txt',
  'index 1111111..2222222 100644',
  '--- a/src/旧名字.txt',
  '+++ b/src/旧名字.txt',
  '@@ -18,6 +18,19 @@ export function 计算() {',
  ' 上下文第一行',
  '-旧的一行',
  '+新的一行',
  ' 上下文第二行',
  '',
].join('\n');

/** 新文件（`--- /dev/null`）。 */
const ADD_DIFF = [
  'diff --git a/文档/新 文件.md b/文档/新 文件.md',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/文档/新 文件.md',
  '@@ -0,0 +1,2 @@',
  '+甲',
  '+乙',
  '',
].join('\n');

describe('normalizeDiff', () => {
  it('按实际内容重算 hunk 头（6,19 → 3,3）', () => {
    const normalized = normalizeDiff(MODIFY_DIFF);
    expect(normalized).toContain('@@ -18,3 +18,3 @@ export function 计算() {');
  });

  it('多个 hunk 各自重算，互不串扰', () => {
    const text = [
      '@@ -1,99 +1,99 @@',
      ' same',
      '-old',
      '+new',
      '@@ -10,99 +10,99 @@',
      '+added-a',
      '+added-b',
    ].join('\n');
    const normalized = normalizeDiff(text);
    expect(normalized).toContain('@@ -1,2 +1,2 @@');
    expect(normalized).toContain('@@ -10,0 +10,2 @@');
  });

  it('没有 hunk 的文本原样返回', () => {
    expect(normalizeDiff('Binary files a/logo.bin and b/logo.bin differ')).toBe(
      'Binary files a/logo.bin and b/logo.bin differ',
    );
  });
});

describe('parseDiffRows · 修改', () => {
  it('丢弃文件级元信息，不把 `+++ b/x` 当成新增行', () => {
    const rows = parseDiffRows(MODIFY_DIFF);
    expect(rows.map((row) => row.type)).toEqual(['hunk', 'same', 'mod', 'same']);
  });

  it('成对的行是 mod，左右文本各去掉一个前缀字符', () => {
    const rows = parseDiffRows(MODIFY_DIFF);
    const mod = rows[2];
    expect(mod).toEqual({ type: 'mod', o: 19, n: 19, left: '旧的一行', right: '新的一行' });
  });

  it('上下文行同时推进旧/新行号', () => {
    const rows = parseDiffRows(MODIFY_DIFF);
    expect(rows[1]).toEqual({ type: 'same', o: 18, n: 18, left: '上下文第一行', right: '上下文第一行' });
  });
});

describe('parseDiffRows · 新增 / 删除 / 不均衡块', () => {
  it('新文件的每一行都是 add，行号从 1 开始', () => {
    const rows = parseDiffRows(ADD_DIFF);
    expect(rows.map((row) => row.type)).toEqual(['hunk', 'add', 'add']);
    expect(rows[1]).toEqual({ type: 'add', n: 1, right: '甲' });
    expect(rows[2]).toEqual({ type: 'add', n: 2, right: '乙' });
  });

  it('纯删除行留空右侧', () => {
    const rows = parseDiffRows(['@@ -1,2 +1,1 @@', ' 保留', '-删掉这行'].join('\n'));
    expect(rows[2]).toEqual({ type: 'del', o: 2, left: '删掉这行' });
  });

  it('删除多于新增时，多出来的一侧是 del（保持行号顺序）', () => {
    const rows = parseDiffRows(['@@ -1,2 +1,1 @@', '-旧一', '-旧二', '+新一'].join('\n'));
    expect(rows).toHaveLength(3);
    expect(rows[1]).toEqual({ type: 'mod', o: 1, n: 1, left: '旧一', right: '新一' });
    expect(rows[2]).toEqual({ type: 'del', o: 2, left: '旧二' });
  });

  it('新增多于删除时，多出来的一侧是 add', () => {
    const rows = parseDiffRows(['@@ -1,1 +1,2 @@', '-旧一', '+新一', '+新二'].join('\n'));
    expect(rows).toHaveLength(3);
    expect(rows[1]).toEqual({ type: 'mod', o: 1, n: 1, left: '旧一', right: '新一' });
    expect(rows[2]).toEqual({ type: 'add', n: 2, right: '新二' });
  });
});

/*
 * v0.3.17（计划第 15 条）：块内配对从「按下标 zip」换成「相似度 + 保序最优对齐」。
 *
 * 上面那 4 条按 zip 写的断言**结论没变**，但成立的理由变了，逐条记在这里
 * （`lib/align.test.ts` 里对每一条都有对应的纯函数级用例）：
 * - 「删除多于新增」`-旧一 -旧二 +新一`：字典 Dice(`旧一`,`新一`) = 0.5 正好达阈值
 *   （方案文档写「均 = 0」是笔误：两行都含「一」），DP 配成 mod + del，与 zip 同解；
 * - 「新增多于删除」`-旧一 +新一 +新二`：同上，`新二` 与谁都不像 → add；
 * - 「跳过 \\ No newline」「重命名头」两条是 1×1 的单行块，`旧` vs `新` 相似度为 0，
 *   但 2/2 行未配对 > 60% → 触发「整块重写」兜底 → 回到 zip → 仍是 mod。
 *   这两条现在同时是**护栏二**的端到端证据：没有它，一整行替换会变成 del + add 两行。
 */
describe('parseDiffRows · 块内相似度对齐（v0.3.17）', () => {
  it('插入型改动不再整体错位：新增行落在真正的插入位置，其余照旧配对', () => {
    const rows = parseDiffRows(
      [
        '@@ -1,3 +1,4 @@',
        '-const a = compute(1);',
        '-const b = compute(2);',
        '-const c = compute(3);',
        '+// 新增的一行说明',
        '+const a = compute(10);',
        '+const b = compute(20);',
        '+const c = compute(30);',
      ].join('\n'),
    );
    // 旧语义（zip）在这里给的是 mod, mod, mod, add —— 右栏整体下移一格
    expect(rows.map((row) => row.type)).toEqual(['hunk', 'add', 'mod', 'mod', 'mod']);
    expect(rows[1]).toEqual({ type: 'add', n: 1, right: '// 新增的一行说明' });
    // 行号各走各的游标：旧 1 → 新 2
    expect(rows[2]).toEqual({ type: 'mod', o: 1, n: 2, left: 'const a = compute(1);', right: 'const a = compute(10);' });
    expect(rows[4]).toEqual({ type: 'mod', o: 3, n: 4, left: 'const c = compute(3);', right: 'const c = compute(30);' });
  });

  it('不变量：配对方式变了，`+N −M` 仍等于原始文本的行首计数', () => {
    const text = [
      '@@ -1,3 +1,4 @@',
      '-const a = compute(1);',
      '-const b = compute(2);',
      '-const c = compute(3);',
      '+// 新增的一行说明',
      '+const a = compute(10);',
      '+const b = compute(20);',
      '+const c = compute(30);',
    ].join('\n');
    const rows = parseDiffRows(text);
    // 直接从原始 diff 数「去掉 hunk 头之后的行首 + / -」，与 numstat 同口径
    const rawAdd = text.split('\n').filter((line) => line.startsWith('+')).length;
    const rawDel = text.split('\n').filter((line) => line.startsWith('-')).length;
    expect(diffLineStats(rows)).toEqual({ add: rawAdd, del: rawDel });
  });
});

describe('parseDiffRows · 边界', () => {
  it('二进制 diff（无 hunk）返回空数组', () => {
    expect(parseDiffRows('diff --git a/logo.bin b/logo.bin\nBinary files a/logo.bin and b/logo.bin differ')).toEqual(
      [],
    );
  });

  it('跳过 `\\ No newline at end of file` 与结尾空行', () => {
    const rows = parseDiffRows(
      ['@@ -1,1 +1,1 @@', '-旧', '+新', '\\ No newline at end of file', ''].join('\n'),
    );
    expect(rows).toHaveLength(2);
    expect(rows[1]?.type).toBe('mod');
  });

  it('重命名头不影响行解析', () => {
    const rows = parseDiffRows(
      [
        'diff --git a/旧.md b/新.md',
        'similarity index 100%',
        'rename from 旧.md',
        'rename to 新.md',
        '@@ -1,1 +1,1 @@',
        '-甲',
        '+乙',
      ].join('\n'),
    );
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({ type: 'mod', o: 1, n: 1, left: '甲', right: '乙' });
  });

  it('空输入返回空数组', () => {
    expect(parseDiffRows('')).toEqual([]);
  });
});

describe('diffFilePath / diffLineStats', () => {
  it('从 diff --git 头里取新路径（保留中文）', () => {
    expect(diffFilePath(ADD_DIFF)).toBe('文档/新 文件.md');
    expect(diffFilePath('@@ -1 +1 @@')).toBeNull();
  });

  it('统计新增与删除行数（mod 各计一次）', () => {
    const rows = parseDiffRows(['@@ -1,2 +1,1 @@', '-旧一', '-旧二', '+新一'].join('\n'));
    expect(diffLineStats(rows)).toEqual({ add: 1, del: 2 });
  });
});
