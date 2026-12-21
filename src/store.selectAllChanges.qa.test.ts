// @vitest-environment jsdom
/**
 * `selectAllChanges()` 的契约（store 层 · 独立回归）。
 *
 * 与 `src/hooks/__tests__/useShortcuts.selectAll.test.tsx`（那边锁的是**按键形状 + 接线**）
 * 分工：这里只锁**写进 store 的那几个字段**——
 *
 * 1. `sel` 用的是 `visibleOrder` 的顺序（冲突置顶的未暂存在前、已暂存在后），
 *    不是 `status.changes` 的原始顺序 —— `Shift` 连选（`range`）按 `order.indexOf` 切片，
 *    顺序错了会切出错的一段；
 * 2. 同一个路径只出现一次（`MM` 在后端就是**一条** `staged=true`，见
 *    `src-tauri/src/git/parse/porcelain_v2.rs` 的 `map_xy`），否则详情面板的
 *    「已选中 N 个文件」会重复计数；
 * 3. `anchor` / `activeFile` 落在第一行，`previewTarget` / `stash` 清空
 *    （全选是「批量意图」，右栏该回多选摘要，不该停在某个文件的 diff 上）；
 * 4. 空列表（含 `status === null`）**连 `set` 都不发**：残留选中 / 预览目标一字不改；
 * 5. 全选是纯本地状态动作，不发任何 IPC。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { invokeMock } from './test/gitMock';
import { useAppStore } from './store';
import type { FileChange, StatusSnapshot } from './lib/types';

/** 一个 `FileChange`（字段口径与后端 DTO 一致）。 */
function file(path: string, staged: boolean, status: FileChange['status'] = 'M'): FileChange {
  return { path, origPath: null, status, add: 3, del: 1, binary: false, staged };
}

/**
 * 混合工作区：冲突（`U`）+ 未暂存（`M` / 新增）+ 已暂存（`M` / `A` / `MM`）。
 *
 * 故意把 `changes` 写成**非可见顺序**（已暂存排在前面、冲突夹在中间），
 * 这样「拿原始顺序凑答案」的实现会立刻被测出来。
 */
const MIXED: StatusSnapshot = {
  changes: [
    file('src/s1.ts', true, 'M'),
    file('src/b.ts', false, 'M'),
    file('conflict.ts', false, 'U'),
    file('src/new.ts', false, 'A'),
    // MM（add 之后又改）：后端只有这一条，`staged` 为 true
    file('src/mm.ts', true, 'M'),
    file('src/s2.ts', true, 'A'),
  ],
  stagedCount: 3,
  unstagedCount: 3,
};

/** `MIXED` 的可见顺序 = ChangeList 两个框从上到下拍平后的顺序。 */
const MIXED_ORDER = ['conflict.ts', 'src/b.ts', 'src/new.ts', 'src/s1.ts', 'src/mm.ts', 'src/s2.ts'];

function reset(): void {
  useAppStore.setState({
    status: null,
    sel: [],
    anchor: null,
    stash: null,
    activeFile: null,
    previewTarget: null,
    view: 'changes',
  });
}

beforeEach(() => {
  reset();
  invokeMock.mockClear();
});

describe('selectAllChanges · 写入的选中集合', () => {
  it('按可见顺序全选：冲突置顶的未暂存在前、已暂存在后，且同一路径不重复', () => {
    useAppStore.setState({ status: MIXED });

    useAppStore.getState().selectAllChanges();

    const state = useAppStore.getState();
    expect(state.sel).toEqual(MIXED_ORDER);
    // 不是 `status.changes` 的原始顺序（写错实现时这条会红）
    expect(state.sel).not.toEqual(MIXED.changes.map((item) => item.path));
    // 6 条变更 → 6 个路径，没有重复（`MM` 不能算两个文件）
    expect(state.sel).toHaveLength(MIXED.changes.length);
    expect(new Set(state.sel).size).toBe(state.sel.length);
  });

  it('anchor / activeFile 落在第一行，previewTarget 与 stash 清空', () => {
    useAppStore.setState({
      status: MIXED,
      // 上一轮残留：单选留下的预览目标 + 历史视图的贮藏选中
      sel: ['src/s2.ts'],
      anchor: 'src/s2.ts',
      stash: 2,
      activeFile: 'src/s2.ts',
      previewTarget: { path: 'src/s2.ts', staged: true },
    });

    useAppStore.getState().selectAllChanges();

    const state = useAppStore.getState();
    expect(state.anchor).toBe(MIXED_ORDER[0]);
    expect(state.activeFile).toBe(MIXED_ORDER[0]);
    // 全选是批量意图：右栏要回「已选中 N 个文件」概览
    expect(state.previewTarget).toBeNull();
    expect(state.stash).toBeNull();
  });

  it('先全选再全选：结果逐字段一致（幂等）', () => {
    useAppStore.setState({ status: MIXED });
    useAppStore.getState().selectAllChanges();
    const first = useAppStore.getState().sel;

    useAppStore.getState().selectAllChanges();

    const state = useAppStore.getState();
    expect(state.sel).toEqual(first);
    expect(state.sel).toEqual(MIXED_ORDER);
    expect(state.anchor).toBe(MIXED_ORDER[0]);
  });

  it('只覆盖 sel 这几格，不动视图 / 状态快照 / 选中之外的字段', () => {
    useAppStore.setState({ status: MIXED, view: 'changes' });

    useAppStore.getState().selectAllChanges();

    const state = useAppStore.getState();
    expect(state.view).toBe('changes');
    expect(state.status).toBe(MIXED);
  });

  it('不发任何 IPC（纯本地状态动作）', () => {
    useAppStore.setState({ status: MIXED });

    useAppStore.getState().selectAllChanges();

    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe('selectAllChanges · 空列表 / 未加载', () => {
  it('status === null（还没读回来）：什么都不改', () => {
    useAppStore.setState({
      status: null,
      sel: ['keep.ts'],
      anchor: 'keep.ts',
      activeFile: 'keep.ts',
      previewTarget: { path: 'keep.ts', staged: false },
      stash: 1,
    });

    useAppStore.getState().selectAllChanges();

    const state = useAppStore.getState();
    expect(state.sel).toEqual(['keep.ts']);
    expect(state.anchor).toBe('keep.ts');
    expect(state.activeFile).toBe('keep.ts');
    expect(state.previewTarget).toEqual({ path: 'keep.ts', staged: false });
    expect(state.stash).toBe(1);
  });

  it('工作区干净（changes 为空）：不报错、不误改残留选中', () => {
    useAppStore.setState({
      status: { changes: [], stagedCount: 0, unstagedCount: 0 },
      sel: ['keep.ts'],
      anchor: 'keep.ts',
      activeFile: 'keep.ts',
      previewTarget: { path: 'keep.ts', staged: false },
      stash: 2,
    });

    expect(() => {
      useAppStore.getState().selectAllChanges();
    }).not.toThrow();

    const state = useAppStore.getState();
    expect(state.sel).toEqual(['keep.ts']);
    expect(state.anchor).toBe('keep.ts');
    expect(state.previewTarget).toEqual({ path: 'keep.ts', staged: false });
    expect(state.stash).toBe(2);
  });

  it('空列表下连按两次也不报错，选中保持为空', () => {
    useAppStore.setState({ status: { changes: [], stagedCount: 0, unstagedCount: 0 }, sel: [] });

    expect(() => {
      useAppStore.getState().selectAllChanges();
      useAppStore.getState().selectAllChanges();
    }).not.toThrow();

    expect(useAppStore.getState().sel).toEqual([]);
    expect(useAppStore.getState().anchor).toBeNull();
  });
});

describe('selectAllChanges · 与 Shift 连选共用同一套锚点口径', () => {
  it('全选后 Shift 点到中间行 → 得到前缀切片（顺序与全选一致）', () => {
    useAppStore.setState({ status: MIXED });
    useAppStore.getState().selectAllChanges();

    // `src/new.ts` 在可见顺序里是第 3 行（下标 2）
    useAppStore.getState().selectChange('src/new.ts', 'range');

    expect(useAppStore.getState().sel).toEqual(MIXED_ORDER.slice(0, 3));
  });

  it('全选后 Shift 点到末行 → 仍是全集（`sel` 与全选结果一致）', () => {
    useAppStore.setState({ status: MIXED });
    useAppStore.getState().selectAllChanges();

    useAppStore.getState().selectChange(MIXED_ORDER[MIXED_ORDER.length - 1] ?? '', 'range');

    expect(useAppStore.getState().sel).toEqual(MIXED_ORDER);
  });

  it('全选之后 Ctrl 单击取消一行，其余保持可见顺序', () => {
    useAppStore.setState({ status: MIXED });
    useAppStore.getState().selectAllChanges();

    useAppStore.getState().selectChange('conflict.ts', 'toggle');

    expect(useAppStore.getState().sel).toEqual(MIXED_ORDER.filter((path) => path !== 'conflict.ts'));
  });
});
