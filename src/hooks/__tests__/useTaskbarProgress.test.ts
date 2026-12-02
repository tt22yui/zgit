/**
 * `useTaskbarProgress` 的纯计算部分（任务栏 / Dock 进度条的取值口径）。
 *
 * 只测 `taskbarStateOf`：`useTaskbarProgress` 的另外两件事（挂 effect、卸载清空）
 * 是「调用 IPC 的时机」，由 jsdom 里没有 Tauri 时 `setTaskbarProgress` 只 warn 兜底，
 * 单测里断言不到更多东西（真要测就得 mock `lib/window`，收益不抵成本）。
 */
import { describe, expect, it } from 'vitest';

import { taskbarStateOf } from '../useTaskbarProgress';

const A = 'D:/a';
const B = 'D:/b';

describe('taskbarStateOf', () => {
  it('没有写操作 → 收起（null）', () => {
    expect(taskbarStateOf(null, null, [A])).toBeNull();
    // 即使还残留着上一条 progress，没有 busy 也不画
    expect(taskbarStateOf(null, { kind: 'pull', path: A, overall: 40 }, [A])).toBeNull();
  });

  it('有 busy、还没有 tick → indeterminate', () => {
    expect(taskbarStateOf({ kind: 'push', path: A }, null, [A])).toEqual({
      status: 'indeterminate',
    });
  });

  it('busy 的仓库已经没有标签 → 收起（关掉标签后不留残影）', () => {
    // 只剩 B 打开，busy 属于 A
    expect(taskbarStateOf({ kind: 'push', path: A }, null, [B])).toBeNull();
    expect(
      taskbarStateOf({ kind: 'push', path: A }, { kind: 'push', path: A, overall: 70 }, [B]),
    ).toBeNull();
    expect(taskbarStateOf({ kind: 'push', path: A }, null, [])).toBeNull();
  });

  it('同仓库 + 同 kind 的 tick → normal，进度取 overall 并夹到 0~100', () => {
    expect(
      taskbarStateOf({ kind: 'pull', path: A }, { kind: 'pull', path: A, overall: 42 }, [A]),
    ).toEqual({ status: 'normal', progress: 42 });
    // 脏数据（后端算错 / NaN）不能把进度条顶爆
    expect(
      taskbarStateOf({ kind: 'pull', path: A }, { kind: 'pull', path: A, overall: 180 }, [A]),
    ).toEqual({ status: 'normal', progress: 100 });
    expect(
      taskbarStateOf({ kind: 'pull', path: A }, { kind: 'pull', path: A, overall: -5 }, [A]),
    ).toEqual({ status: 'normal', progress: 0 });
    expect(
      taskbarStateOf(
        { kind: 'pull', path: A },
        { kind: 'pull', path: A, overall: Number.NaN },
        [A],
      ),
    ).toEqual({ status: 'normal', progress: 0 });
  });

  it('kind 不一致（上一件事的残 tick）→ indeterminate，不把旧进度画到新动作上', () => {
    expect(
      taskbarStateOf({ kind: 'commit', path: A }, { kind: 'pull', path: A, overall: 90 }, [A]),
    ).toEqual({ status: 'indeterminate' });
  });

  it('path 不一致（别的仓库的 tick）→ indeterminate', () => {
    expect(
      taskbarStateOf({ kind: 'push', path: A }, { kind: 'push', path: B, overall: 90 }, [A, B]),
    ).toEqual({ status: 'indeterminate' });
  });

  it('路径比较走 sameRepo：大小写 / 尾斜杠 / 分隔符不同仍算同一仓库', () => {
    expect(
      taskbarStateOf(
        { kind: 'push', path: 'D:/work/repo' },
        { kind: 'push', path: 'd:\\work\\repo\\', overall: 30 },
        ['D:/work/repo/'],
      ),
    ).toEqual({ status: 'normal', progress: 30 });
  });
});

/* ------------------------------------------------------------------
 * 新增项目（打开 / 初始化 / 克隆）：没有 `busy` 或 `busy.path` 不属于任何标签，
 * 但用户确实在等 —— 任务栏也要有「在动」的反馈。
 * ------------------------------------------------------------------ */
describe('taskbarStateOf · 新增项目（onboard）', () => {
  it('打开仓库：没有 busy、还没有标签，靠 onboard 显示在动', () => {
    expect(taskbarStateOf(null, null, [], { kind: 'open' })).toEqual({
      status: 'indeterminate',
    });
  });

  it('初始化仓库：同样没有 busy，靠 onboard 显示在动', () => {
    expect(taskbarStateOf(null, null, [], { kind: 'init' })).toEqual({
      status: 'indeterminate',
    });
  });

  it('克隆：busy.path 是空串（不属于任何标签），由 onboard 接住', () => {
    // 若只看 busy，这条会因为「标签已经关了」被误判成「不该显示」
    expect(
      taskbarStateOf({ kind: 'clone', path: '' }, null, [], { kind: 'clone' }),
    ).toEqual({ status: 'indeterminate' });
  });

  it('onboard 收掉就收起：任务结束不能把进度条留在任务栏上', () => {
    expect(taskbarStateOf(null, null, [], null)).toBeNull();
  });

  it('有真实 tick 的写操作优先：不被同时存在的 onboard 抢掉百分比', () => {
    expect(
      taskbarStateOf(
        { kind: 'push', path: A },
        { kind: 'push', path: A, overall: 55 },
        [A],
        { kind: 'init' },
      ),
    ).toEqual({ status: 'normal', progress: 55 });
  });

  it('写操作所属标签已关、又没有 onboard → 仍然收起（旧契约不回归）', () => {
    expect(taskbarStateOf({ kind: 'push', path: A }, null, [B], null)).toBeNull();
  });
});
