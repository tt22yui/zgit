// @vitest-environment jsdom
/**
 * 比对渲染（P0-6 / AC-10）+ 应用内浮层降级测试。
 *
 * 覆盖：
 * 1. 修改文件：`.sbs-head` 两栏文案、hunk 行横跨、同一逻辑行左右配对、行号正确；
 * 2. 新文件（`A`）：左栏「（新文件 · 旧版本为空）」且左侧格子全部 `is-blank`；
 * 3. 删除文件（`D`）：右栏「（已删除 · 新版本为空）」；
 * 4. `binary` → 「二进制文件，不展示内容」；
 * 5. `diffText === null`（过大 / 超限）→ 「文件过大（… / … 行）」+「在所在目录打开」可点；
 * 6. 降级链路：`open_diff_window` 返回 `windowOpened=false` → store 填 `diffFloat` → 渲染浮层，
 *    `Esc` 关闭；`windowOpened=true` 时不填（交给独立窗口）；
 * 7. v0.3.10 差异段（连续改动段）：段号 / 锚点 / 高亮口径，外加只有 `del`、只有 `add`、
 *    跨 hunk 相邻、全文件+忽略空白同时开、二进制（0 段）这些边界形状。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { DiffColumns, formatByteSize } from '../DiffColumns';
import { FloatDiff } from '../FloatDiff';
import { useAppStore } from '../../store';
import type { DiffPayload } from '../../lib/types';

/**
 * 一份带文件级元信息的真实形状 diff（元信息必须被 `parseDiffRows` 丢掉）。
 *
 * v0.3.17（计划第 15 条）：最后那条新增行从 `+added line` 改成了明显不同源的文本。
 * 原因是块内配对换了「bigram Dice + 保序 DP」之后，`old line` ↔ `added line`
 * （共用 `d line`，Dice 0.625）比 `old line` ↔ `new line`（0.571）**更像**，
 * DP 会把 del 配给第二行 —— 那是本文件不该依赖的对齐细节（这里只验渲染槽位）。
 * 换成与两侧都够不像的文本后，三条未配对 → 触发「整块重写」兜底 → 回到原本的
 * 「1 mod + 1 add」结构。配对行为本身钉在 `lib/align.test.ts`。
 */
const SAMPLE = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' line one',
  '-old line',
  '+new line',
  '+another unrelated inserted line',
  ' line three',
].join('\n');

function payload(over: Partial<DiffPayload> = {}): DiffPayload {
  return {
    label: 'diff',
    tabId: 'tab-1',
    path: 'src/a.ts',
    status: 'M',
    source: 'worktreeUnstaged',
    contextLabel: '工作区 · 未暂存',
    diffText: SAMPLE,
    binary: false,
    byteSize: 180,
    lineCount: 6,
    truncated: false,
    oldLabel: 'a/src/a.ts',
    newLabel: 'b/src/a.ts',
    ignoreWs: false,
    fullContext: true,
    ...over,
  };
}

/** 让 `invoke('open_diff_window')` 返回指定结果（其余命令返回 undefined）。 */
async function primeInvoke(result: {
  windowOpened: boolean;
  label: string;
  tabId: string;
  payload: DiffPayload;
}): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === 'open_diff_window') {
      return result;
    }
    return undefined;
  });
}

function resetStore(): void {
  useAppStore.setState({
    repo: null,
    diffFloat: null,
    toasts: [],
  });
}

beforeEach(() => {
  resetStore();
});

describe('DiffColumns · v0.3.10 差异段（连续改动段）编号', () => {
  /** 三段改动（各在一个 hunk 里，中间夹 same 行），用来验段号与高亮。 */
  const THREE = [
    '@@ -1,2 +1,2 @@',
    ' a',
    '-old-1',
    '+new-1',
    '@@ -20,2 +20,2 @@',
    ' b',
    '-old-2',
    '+new-2',
    '@@ -40,2 +40,2 @@',
    ' c',
    '-old-3',
    '+new-3',
  ].join('\n');

  /**
   * 全文件模式的真实形态（`git diff -U999999`）：**一个** hunk 里 3 段改动，
   * 中间用 1~2 行 `same` 隔开 —— 这正是「计数恒为 1 / 1」那个 bug 的现场。
   */
  const ONE_HUNK_THREE_RUNS = [
    '@@ -1,11 +1,11 @@',
    ' a',
    '-old-1',
    '+new-1',
    ' b',
    ' c',
    '-old-2',
    '+new-2',
    ' d',
    ' e',
    '-old-3',
    '+new-3',
    ' f',
  ].join('\n');

  it('data-run 只挂在每段第一行，编号从 0 起递增；hunk 头不再是落点', () => {
    const { container } = render(<DiffColumns payload={payload({ diffText: THREE })} />);
    const heads = [...container.querySelectorAll('.sbs-row.is-hunk')];
    expect(heads).toHaveLength(3);
    // hunk 头不再占编号、也不再是跳转锚点
    expect(heads.map((node) => node.getAttribute('data-run'))).toEqual([null, null, null]);

    const anchors = [...container.querySelectorAll('.sbs-row[data-run]')];
    expect(anchors.map((node) => node.getAttribute('data-run'))).toEqual(['0', '1', '2']);
    // 每段第一行 = 那段改动的 mod 行（不是 hunk 头）
    for (const anchor of anchors) {
      expect(anchor.classList.contains('is-mod')).toBe(true);
    }
  });

  it('activeRun 只点亮指定那一段（含它前面的 hunk 头，不含中间的 same 行）', () => {
    const { container } = render(
      <DiffColumns payload={payload({ diffText: THREE })} activeRun={2} />,
    );
    const hit = [...container.querySelectorAll('.sbs-row.is-hit')];
    // 第 3 段 = hunk 头 + mod 一行；` c` 那行 same 不属于任何一段
    expect(hit).toHaveLength(2);
    expect(hit[0]?.classList.contains('is-hunk')).toBe(true);
    expect(hit[1]?.getAttribute('data-run')).toBe('2');
    // 别的段一个都不许亮
    expect(hit.some((node) => node.getAttribute('data-run') === '0')).toBe(false);
  });

  it('全文件模式：一个 hunk 里的 3 段改动各占一段（段数 3，不是 1）', () => {
    const counts: number[] = [];
    const { container } = render(
      <DiffColumns
        payload={payload({ diffText: ONE_HUNK_THREE_RUNS })}
        onRunCount={(count) => {
          counts.push(count);
        }}
      />,
    );
    expect(container.querySelectorAll('.sbs-row.is-hunk')).toHaveLength(1);
    expect(counts.at(-1)).toBe(3);
    const anchors = [...container.querySelectorAll('.sbs-row[data-run]')];
    expect(anchors.map((node) => node.getAttribute('data-run'))).toEqual(['0', '1', '2']);
  });

  it('onRunCount 回报段数；没有 diff 文本、或整份文件没有改动行时都是 0', () => {
    const counts: number[] = [];
    const { unmount } = render(
      <DiffColumns
        payload={payload({ diffText: THREE })}
        onRunCount={(count) => {
          counts.push(count);
        }}
      />,
    );
    expect(counts.at(-1)).toBe(3);
    unmount();

    const empty: number[] = [];
    const noDiff = render(
      <DiffColumns
        payload={payload({ diffText: null, truncated: true })}
        onRunCount={(count) => {
          empty.push(count);
        }}
      />,
    );
    expect(empty.at(-1)).toBe(0);
    noDiff.unmount();

    // 纯 same（理论上 git 不会给，但边界上不许越界）：0 段、没有任何锚点
    const pureSame: number[] = [];
    const { container } = render(
      <DiffColumns
        payload={payload({ diffText: ['@@ -1,2 +1,2 @@', ' a', ' b'].join('\n') })}
        activeRun={0}
        onRunCount={(count) => {
          pureSame.push(count);
        }}
      />,
    );
    expect(pureSame.at(-1)).toBe(0);
    expect(container.querySelectorAll('.sbs-row[data-run]')).toHaveLength(0);
    // activeRun 传了也不许点亮任何行（段号 0 不存在）
    expect(container.querySelectorAll('.sbs-row.is-hit')).toHaveLength(0);
  });
});

/**
 * v0.3.10 差异段的边界口径。
 *
 * 上面那组验的是「一个 hunk 里有 3 段」这条主路径；这里专挑**容易把编号算歪**的形状：
 * 只有 `-` 的段、只有 `+` 的段、跨 hunk 相邻、两种模式与开关组合。
 * 这些都是「段号算错 → 跳转滚动到错的行」的前置条件，比计数本身更值得锁。
 */
describe('DiffColumns · v0.3.10 差异段边界', () => {
  /**
   * 一段只有删除、一段只有新增（中间用 `same` 隔开）。
   *
   * `flush` 只在遇到 `same` / hunk 头时才把 `-` 与 `+` 配成 `mod`，所以这里
   * 两段都拿不到配对：第 1 段是两行 `del`，第 2 段是两行 `add`。
   * 口径里段 = 连续的非 `same` 行，**不要求**有 `mod` 配对。
   */
  const DEL_THEN_ADD = [
    '@@ -1,6 +1,5 @@',
    ' head',
    '-gone-1',
    '-gone-2',
    ' tail',
    '+fresh-1',
    '+fresh-2',
    ' end',
  ].join('\n');

  /**
   * 两个 hunk 之间**没有**任何 `same` 行（上一 hunk 的改动行紧接下一 hunk 的改动行）。
   *
   * 真实 git 很少这么切（相邻改动会被并进同一个 hunk），但一旦发生，
   * 「段在 hunk 头处一定断开」这条就必须生效 —— 否则两处改动会被并成一段，
   * 用户点「下一个差异」会少跳一次。
   */
  const ADJACENT_HUNKS = [
    '@@ -1,1 +1,1 @@',
    '-alpha',
    '+ALPHA',
    '@@ -2,1 +2,1 @@',
    '-beta',
    '+BETA',
  ].join('\n');

  /** 全文件模式的常见形态：一个 hunk 里两段改动。 */
  const ONE_HUNK_TWO_RUNS = [
    '@@ -1,7 +1,7 @@',
    ' a',
    '-old-1',
    '+new-1',
    ' b',
    ' c',
    '-old-2',
    '+new-2',
    ' d',
  ].join('\n');

  it('只有 del 的段 / 只有 add 的段：各算一段，锚点落在各自第一行', () => {
    const counted: number[] = [];
    const first = render(
      <DiffColumns
        payload={payload({ diffText: DEL_THEN_ADD })}
        activeRun={0}
        onRunCount={(count) => {
          counted.push(count);
        }}
      />,
    );
    const { container } = first;
    expect(counted.at(-1)).toBe(2);

    const anchors = [...container.querySelectorAll('.sbs-row[data-run]')];
    expect(anchors.map((node) => node.getAttribute('data-run'))).toEqual(['0', '1']);
    // 第 1 段首行是 del、第 2 段首行是 add —— 没有 mod 配对也一样成立
    expect(anchors[0]?.classList.contains('is-del')).toBe(true);
    expect(anchors[1]?.classList.contains('is-add')).toBe(true);
    // 段内绝不重复挂锚点（重复挂会让 querySelector 命中段中间，跳转就滚歪）
    expect(container.querySelectorAll('[data-run="0"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-run="1"]')).toHaveLength(1);

    // 高亮第 1 段：hunk 头 + 两行 del；第 2 段（add）与中间/后面的 same 都不许亮
    const hit = [...container.querySelectorAll('.sbs-row.is-hit')];
    expect(hit).toHaveLength(3);
    expect(hit[0]?.classList.contains('is-hunk')).toBe(true);
    expect(hit.filter((node) => node.classList.contains('is-del'))).toHaveLength(2);
    expect(hit.some((node) => node.classList.contains('is-add'))).toBe(false);
    expect(hit.some((node) => node.classList.contains('is-same'))).toBe(false);
    first.unmount();

    // 高亮第 2 段：hunk 头已经归属第 1 段，不能跟着亮（否则「一处改动」亮成两处）
    const second = render(<DiffColumns payload={payload({ diffText: DEL_THEN_ADD })} activeRun={1} />);
    const hit2 = [...second.container.querySelectorAll('.sbs-row.is-hit')];
    expect(hit2).toHaveLength(2);
    expect(hit2.every((node) => node.classList.contains('is-add'))).toBe(true);
    expect(hit2[0]?.getAttribute('data-run')).toBe('1');
    second.unmount();
  });

  it('跨 hunk 相邻（中间没有 same 行）→ 按 hunk 边界断开成两段，不并成一段', () => {
    const counted: number[] = [];
    const { container } = render(
      <DiffColumns
        payload={payload({ diffText: ADJACENT_HUNKS })}
        activeRun={1}
        onRunCount={(count) => {
          counted.push(count);
        }}
      />,
    );
    expect(counted.at(-1)).toBe(2);
    const anchors = [...container.querySelectorAll('.sbs-row[data-run]')];
    expect(anchors.map((node) => node.getAttribute('data-run'))).toEqual(['0', '1']);
    expect(anchors.every((node) => node.classList.contains('is-mod'))).toBe(true);

    // 只有第 2 个 hunk 头跟着第 2 段亮；第 1 个 hunk 头不亮
    const heads = [...container.querySelectorAll('.sbs-row.is-hunk')];
    expect(heads).toHaveLength(2);
    expect(heads[0]?.classList.contains('is-hit')).toBe(false);
    expect(heads[1]?.classList.contains('is-hit')).toBe(true);
    expect(heads[1]).toHaveTextContent('@@ -2,1 +2,1 @@');
  });

  it('全文件 + 忽略空白同时开：段数仍按返回的 diff 文本算（开关不参与分段）', () => {
    const counted: number[] = [];
    const { container } = render(
      <DiffColumns
        payload={payload({ diffText: ONE_HUNK_TWO_RUNS, fullContext: true, ignoreWs: true })}
        onRunCount={(count) => {
          counted.push(count);
        }}
      />,
    );
    expect(counted.at(-1)).toBe(2);
    const anchors = [...container.querySelectorAll('.sbs-row[data-run]')];
    expect(anchors.map((node) => node.getAttribute('data-run'))).toEqual(['0', '1']);
    // 前端不做「忽略空白」藏行：`-w` 已由 Rust 重算过文本，两段改动都得照常渲染
    expect(container).toHaveTextContent('new-1');
    expect(container).toHaveTextContent('new-2');
  });

  it('hunk 模式（fullContext=false）同一份文本仍是两段，口径没有变差', () => {
    const counted: number[] = [];
    render(
      <DiffColumns
        payload={payload({ diffText: ONE_HUNK_TWO_RUNS, fullContext: false })}
        onRunCount={(count) => {
          counted.push(count);
        }}
      />,
    );
    expect(counted.at(-1)).toBe(2);
  });

  it('锚点数 = 段数，且 0..n-1 各出现一次（跳转落点唯一且连续）', () => {
    // 混合形状：del 段 / add 段 / 跨 hunk / 段内多行，一次把编号规则压满
    const text = [
      '@@ -1,3 +1,3 @@',
      ' a',
      '-x1',
      '-x2',
      '+y1',
      ' b',
      '@@ -10,2 +10,3 @@',
      ' c',
      '+z1',
      '+z2',
      ' d',
      '-w1',
      ' e',
    ].join('\n');
    const counted: number[] = [];
    const { container } = render(
      <DiffColumns
        payload={payload({ diffText: text })}
        onRunCount={(count) => {
          counted.push(count);
        }}
      />,
    );
    const count = counted.at(-1);
    expect(count).toBe(3);
    const values = [...container.querySelectorAll('.sbs-row[data-run]')].map((node) =>
      Number(node.getAttribute('data-run')),
    );
    expect(values).toEqual([0, 1, 2]);
    // 每个段号在 DOM 里只出现一次
    expect(new Set(values).size).toBe(values.length);
    for (let run = 0; run < (count ?? 0); run += 1) {
      expect(container.querySelectorAll(`[data-run="${run}"]`)).toHaveLength(1);
    }
    // hunk 头一个锚点都不许挂
    expect(container.querySelectorAll('.sbs-row.is-hunk[data-run]')).toHaveLength(0);
  });

  it('activeRun 不传 / 传 null 时不点亮任何行（浮层与无游标场景的默认态）', () => {
    const { container } = render(<DiffColumns payload={payload({ diffText: ONE_HUNK_TWO_RUNS })} />);
    expect(container.querySelectorAll('.sbs-row.is-hit')).toHaveLength(0);
    // 但锚点照旧挂着，说明「不高亮」不是「没算出来」
    expect(container.querySelectorAll('.sbs-row[data-run]')).toHaveLength(2);
  });

  it('二进制 payload 一个段都不报（工具条据此显示 0 / 0）', () => {
    const counted: number[] = [];
    render(
      <DiffColumns
        payload={payload({ diffText: null, binary: true })}
        activeRun={0}
        onRunCount={(count) => {
          counted.push(count);
        }}
      />,
    );
    expect(counted.at(-1)).toBe(0);
  });
});

describe('DiffColumns · 双栏渲染（AC-10）', () => {
  it('表头只有「旧版本 / 新版本」两个标签，不再重复写两遍文件地址', () => {
    const { container } = render(<DiffColumns payload={payload()} />);

    const heads = container.querySelectorAll('.sbs-head .sh');
    expect(heads).toHaveLength(2);
    // 普通改动（M）：两边除 `a/` `b/` 前缀完全一样，那点前缀没有信息量 -> 不展示
    expect(heads[0]).toHaveTextContent(/^旧版本$/);
    expect(heads[1]).toHaveTextContent(/^新版本$/);
    expect(heads[0]).not.toHaveTextContent('a/src/a.ts');
    expect(heads[1]).not.toHaveTextContent('b/src/a.ts');
    // `.sh` 上原本挂的完整路径 `title` 也一并去掉（路径不再需要重复两遍）
    expect(heads[0]?.getAttribute('title')).toBeNull();
    expect(heads[1]?.getAttribute('title')).toBeNull();

    const hunk = container.querySelector('.sbs-row.is-hunk');
    expect(hunk).not.toBeNull();
    expect(hunk?.children).toHaveLength(1);
    expect(hunk).toHaveTextContent('@@ -1,3 +1,4 @@');
  });

  it('同一逻辑行左右在同一行：每行固定 4 个格子（行号/代码 ×2）', () => {
    const { container } = render(<DiffColumns payload={payload()} />);
    const rows = container.querySelectorAll('.sbs-row:not(.is-hunk)');
    // same / mod / add / same → 4 行
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.children).toHaveLength(4);
      expect(row.children[0]?.className).toContain('ln');
      expect(row.children[1]?.className).toContain('code');
      expect(row.children[2]?.className).toContain('ln');
      expect(row.children[3]?.className).toContain('code');
    }
  });

  it('修改行左右成对、行号各自正确；纯新增行左侧留空（is-blank）', () => {
    const { container } = render(<DiffColumns payload={payload()} />);

    const mod = container.querySelector('.sbs-row.is-mod');
    expect(mod?.children[0]).toHaveTextContent('2');
    expect(mod?.children[1]).toHaveTextContent('old line');
    expect(mod?.children[2]).toHaveTextContent('2');
    expect(mod?.children[3]).toHaveTextContent('new line');

    const add = container.querySelector('.sbs-row.is-add');
    expect(add?.children[1]?.className).toContain('is-blank');
    expect(add?.children[3]).toHaveTextContent('another unrelated inserted line');
    // 新增行左栏没有行号
    expect(add?.children[0]?.textContent).toBe('');
  });

  it('新文件（A）：左栏标「（新文件 · 旧版本为空）」', () => {
    const text = ['@@ -0,0 +1,2 @@', '+first', '+second'].join('\n');
    const { container } = render(<DiffColumns payload={payload({ status: 'A', diffText: text })} />);
    expect(container.querySelectorAll('.sbs-head .sh')[0]).toHaveTextContent('（新文件 · 旧版本为空）');
    // 两行都是 add，左侧格子必须全部留空
    const blanks = container.querySelectorAll('.sbs-row .code.is-blank');
    expect(blanks.length).toBe(2);
  });

  it('删除文件（D）：右栏标「（已删除 · 新版本为空）」', () => {
    const text = ['@@ -1,2 +0,0 @@', '-gone one', '-gone two'].join('\n');
    const { container } = render(<DiffColumns payload={payload({ status: 'D', diffText: text })} />);
    expect(container.querySelectorAll('.sbs-head .sh')[1]).toHaveTextContent('（已删除 · 新版本为空）');
    expect(container.querySelectorAll('.sbs-row .code.is-blank').length).toBe(2);
  });

  it('没有行级差异时给整块说明，而不是空白区域', () => {
    const { container } = render(<DiffColumns payload={payload({ diffText: '', lineCount: 0 })} />);
    // 具体措辞可能微调，这里只锁「有 .diff-trunc 主文案 + 带文件路径」这个行为契约
    const title = container.querySelector('.diff-trunc .dt-t');
    expect(title).not.toBeNull();
    expect(title?.textContent ?? '').not.toBe('');
    expect(container.querySelector('.sbs')).toBeNull();
    expect(container.querySelector('.diff-trunc .dt-m')).toHaveTextContent('src/a.ts');
  });
});

describe('DiffColumns · 降级（R-10）', () => {
  it('二进制文件 → 「二进制文件，不展示内容」，不渲染双栏', () => {
    const { container } = render(<DiffColumns payload={payload({ binary: true })} />);
    expect(screen.getByText('二进制文件，不展示内容')).toBeInTheDocument();
    expect(container.querySelector('.sbs-head')).toBeNull();
    expect(container.querySelector('.sbs')).toBeNull();
  });

  it('truncated=true（过大 / 超限）→ 「文件过大（X MB / Y 行），已省略展示」+ 目录按钮可点', async () => {
    const onOpenFolder = vi.fn();
    render(
      <DiffColumns
        payload={payload({ diffText: null, truncated: true, byteSize: 6.3 * 1024 * 1024, lineCount: 20480 })}
        onOpenFolder={onOpenFolder}
      />,
    );
    expect(screen.getByText(/文件过大（6\.3 MB \/ 20480 行），已省略展示/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '在所在目录打开' }));
    expect(onOpenFolder).toHaveBeenCalledTimes(1);
  });

  it('formatByteSize 在 B / KB / MB 三档都给合理文案', () => {
    expect(formatByteSize(512)).toBe('512 B');
    expect(formatByteSize(2048)).toBe('2 KB');
    expect(formatByteSize(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});

describe('FloatDiff · 应用内浮层降级（P0-6）', () => {
  it('open_diff_window 返回 windowOpened=false → 浮层渲染，Esc 关闭', async () => {
    await primeInvoke({ windowOpened: false, label: 'diff', tabId: 'tab-1', payload: payload() });

    // 直接注入 repo，避免与 open_repo 的返回结构纠缠
    useAppStore.setState({
      repo: {
        path: 'D:/tmp/fake-repo',
        name: 'fake-repo',
        gitVersion: 'git version 2.55.0',
        currentBranch: 'main',
        detached: false,
        headHash: 'abc1234',
        ahead: 0,
        behind: 0,
        hasRemote: true,
        remotes: ['origin'],
        remoteUrls: { origin: 'https://example.com/x.git' },
        lastFetchAt: null,
        userConfigured: true,
        worktreeClean: false,
        changeCount: 1,
      },
    });

    await act(async () => {
      await useAppStore.getState().openFileDiff({
        path: 'src/a.ts',
        status: 'M',
        source: 'worktreeUnstaged',
        object: null,
        contextLabel: '工作区 · 未暂存',
      });
    });

    const { container } = render(<FloatDiff />);
    expect(container.querySelector('.float-win')).not.toBeNull();
    // v0.4.4：`a/src/a.ts` 原来只出现在 `.sbs-head`（表头不再写路径），
    // 路径唯一的落点是浮层自己的标题栏 `.fw-bar`（那里写的是 payload.path）
    expect(container.querySelector('.fw-bar .p')).toHaveTextContent('src/a.ts');
    expect(container.querySelector('.sbs-head')).not.toHaveTextContent('a/src/a.ts');
    expect(container.querySelector('.sbs-row.is-mod')).not.toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => {});
    expect(useAppStore.getState().diffFloat).toBeNull();
  });

  it('windowOpened=true 时不渲染浮层（交给独立窗口）', async () => {
    await primeInvoke({ windowOpened: true, label: 'diff', tabId: 'tab-1', payload: payload() });
    useAppStore.setState({
      repo: {
        path: 'D:/tmp/fake-repo',
        name: 'fake-repo',
        gitVersion: 'git version 2.55.0',
        currentBranch: 'main',
        detached: false,
        headHash: 'abc1234',
        ahead: 0,
        behind: 0,
        hasRemote: true,
        remotes: ['origin'],
        remoteUrls: {},
        lastFetchAt: null,
        userConfigured: true,
        worktreeClean: false,
        changeCount: 1,
      },
    });

    await act(async () => {
      await useAppStore.getState().openFileDiff({
        path: 'src/a.ts',
        status: 'M',
        source: 'worktreeStaged',
        object: null,
        contextLabel: '工作区 · 已暂存',
      });
    });

    const { container } = render(<FloatDiff />);
    expect(container.querySelector('.float-win')).toBeNull();
    expect(useAppStore.getState().diffFloat).toBeNull();
  });
});
