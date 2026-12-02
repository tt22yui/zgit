/**
 * `lib/pushUi.ts` 的判定表测试（v0.3.18）。
 *
 * 这张表是「推送按钮写什么、点下去干什么」的唯一真相，与
 * `src-tauri/src/git/push_ctx.rs` 文件头的 state 判定表逐行对应。
 * 九个 state 各一条 + `ctx === null` 的旧逻辑一条 + 每条变异。
 */
import { describe, expect, it } from 'vitest';

import type { Branch, BranchSet, PushContext, PushStateKind } from '../lib/types';
import { derivePushUi } from './pushUi';

const branch = (over: Partial<Branch> = {}): Branch => ({
  name: 'main',
  isRemote: false,
  commitHash: '9b43b16aa0',
  upstream: 'origin/main',
  ahead: 0,
  behind: 0,
  isCurrent: true,
  ...over,
});

const branchSet = (local: Branch[]): BranchSet => ({ local, remote: [], tags: [] });

const ctxOf = (over: Partial<PushContext> = {}): PushContext => ({
  branch: 'main',
  remote: 'origin',
  hasRemote: true,
  detached: false,
  state: 'ahead',
  localHead: '9b43b16aa0',
  remoteHead: '21f0e08aa0',
  upstreamConfigured: true,
  upstream: 'origin/main',
  targetBranch: 'main',
  ahead: 0,
  behind: 0,
  lastFetchAt: null,
  rewrite: null,
  ...over,
});

describe('derivePushUi · 九个 state 的判定表', () => {
  /** 每一行的期望（cap / main / count / tone / disabled / onClick）。 */
  const rows: {
    state: PushStateKind;
    over: Partial<PushContext>;
    cap: string;
    main: string;
    count: number | null;
    tone: 'none' | 'link';
    disabled: boolean;
    onClick: 'push' | 'link';
  }[] = [
    {
      state: 'noRemote',
      over: { hasRemote: false, remote: '', upstream: '', upstreamConfigured: false },
      cap: '无上游',
      main: '推送',
      count: null,
      tone: 'none',
      disabled: true,
      onClick: 'push',
    },
    {
      state: 'detached',
      over: { detached: true, branch: '', upstream: '', upstreamConfigured: false },
      cap: 'HEAD（游离）',
      main: '推送',
      count: null,
      tone: 'none',
      disabled: true,
      onClick: 'push',
    },
    {
      state: 'newBranch',
      over: { upstream: '', upstreamConfigured: false, ahead: 3 },
      cap: 'main',
      main: '发布分支',
      count: null,
      tone: 'none',
      disabled: false,
      onClick: 'push',
    },
    {
      state: 'upstreamDeleted',
      over: { upstream: '', upstreamConfigured: true, ahead: 2 },
      cap: 'main',
      main: '发布分支',
      count: null,
      tone: 'none',
      disabled: false,
      onClick: 'push',
    },
    {
      state: 'needsLink',
      over: { upstreamConfigured: false },
      cap: 'origin/main',
      main: '关联远端',
      count: null,
      tone: 'link',
      disabled: false,
      onClick: 'link',
    },
    {
      state: 'synced',
      over: {},
      cap: 'origin/main',
      main: '推送',
      count: null,
      tone: 'none',
      disabled: false,
      onClick: 'push',
    },
    {
      state: 'ahead',
      over: { ahead: 2 },
      cap: 'origin/main',
      main: '推送',
      count: 2,
      tone: 'none',
      disabled: false,
      onClick: 'push',
    },
    {
      state: 'behind',
      over: { behind: 3 },
      cap: 'origin/main',
      main: '推送',
      count: null,
      tone: 'none',
      disabled: false,
      onClick: 'push',
    },
    {
      state: 'diverged',
      over: { ahead: 1, behind: 1 },
      cap: 'origin/main',
      main: '推送',
      count: 1,
      tone: 'none',
      disabled: false,
      onClick: 'push',
    },
  ];

  it.each(rows)(
    '$state → cap=$cap main=$main count=$count tone=$tone disabled=$disabled onClick=$onClick',
    (row) => {
      const ui = derivePushUi(ctxOf({ state: row.state, ...row.over }), branchSet([branch()]));
      expect(ui.cap).toBe(row.cap);
      expect(ui.main).toBe(row.main);
      expect(ui.count).toBe(row.count);
      expect(ui.tone).toBe(row.tone);
      expect(ui.disabled).toBe(row.disabled);
      expect(ui.onClick).toBe(row.onClick);
    },
  );

  it('ctx === null 时退回旧逻辑（有上游 + 领先）', () => {
    const ui = derivePushUi(null, branchSet([branch({ upstream: 'origin/main', ahead: 2 })]));
    expect(ui.cap).toBe('origin/main');
    expect(ui.main).toBe('推送');
    expect(ui.count).toBe(2);
    expect(ui.tone).toBe('none');
    expect(ui.onClick).toBe('push');
  });

  it('ctx === null 且无上游时是「发布分支」', () => {
    const ui = derivePushUi(null, branchSet([branch({ upstream: null, ahead: 2 })]));
    expect(ui.cap).toBe('main');
    expect(ui.main).toBe('发布分支');
    // 发布分支不显示数字：还没推到远端，「领先几个」在这个局面里没有意义
    expect(ui.count).toBeNull();
  });

  it('`upstream` 为空串时 cap 退回 remote/branch（不是空字符串）', () => {
    const ui = derivePushUi(ctxOf({ state: 'ahead', upstream: '', ahead: 1 }), branchSet([branch()]));
    expect(ui.cap).toBe('origin/main');
  });
});

/**
 * 变异用例：判定必须看 `state`，不能看「有没有 upstream」。
 *
 * v0.3.18 之前那颗按钮就是用「`current.upstream === null`」判的，于是
 * 「远端被删了」被说成「还没推过」、「只缺关联」被说成「发布分支」。
 * 下面两条只要实现退回旧判据就会红：
 * - `needsLink` + 空 upstream：旧判据会判成「发布分支」；
 * - `ahead` + 空 upstream：旧判据同样判成「发布分支」。
 */
describe('derivePushUi · 变异守卫（不能按 upstream 是否存在判）', () => {
  it('needsLink 即使 upstream 为空也仍是「关联远端」', () => {
    const ui = derivePushUi(
      ctxOf({ state: 'needsLink', upstream: '', upstreamConfigured: false }),
      branchSet([branch({ upstream: null })]),
    );
    expect(ui.main).toBe('关联远端');
    expect(ui.onClick).toBe('link');
    expect(ui.tone).toBe('link');
    // 分支列表说「没有上游」，上下文说「只缺关联」—— 以 state 为准
    expect(ui.main).not.toBe('发布分支');
  });

  it('ahead 即使 upstream 为空也仍是「推送」而不是「发布分支」', () => {
    const ui = derivePushUi(
      ctxOf({ state: 'ahead', upstream: '', upstreamConfigured: false, ahead: 2 }),
      branchSet([branch({ upstream: null })]),
    );
    expect(ui.main).toBe('推送');
    expect(ui.onClick).toBe('push');
    expect(ui.count).toBe(2);
  });
});

describe('derivePushUi · 多段 tooltip 的说明行', () => {
  it('ahead / behind 的说明行带具体数字', () => {
    expect(derivePushUi(ctxOf({ state: 'ahead', ahead: 3 }), branchSet([branch()])).tip.desc).toBe(
      '3 个待推送提交',
    );
    expect(derivePushUi(ctxOf({ state: 'behind', behind: 4 }), branchSet([branch()])).tip.desc).toBe(
      '远端有 4 个新提交，先拉取',
    );
  });

  it('needsLink 的说明行点明「只缺关联」，命令是 set-upstream-to', () => {
    const tip = derivePushUi(ctxOf({ state: 'needsLink' }), branchSet([branch()])).tip;
    expect(tip.desc).toBe('本地与 origin/main 是同一个提交，只缺关联');
    expect(tip.cmd).toBe('git branch --set-upstream-to=origin/main main');
  });

  it('newBranch 的命令带 -u，且说明里写明远端还没有这条分支', () => {
    const tip = derivePushUi(
      ctxOf({ state: 'newBranch', upstream: '' }),
      branchSet([branch({ name: 'feat/x', isCurrent: true, upstream: null })]),
    ).tip;
    expect(tip.desc).toBe('远端还没有 origin/main，首次推送会自动建立关联');
    expect(tip.cmd).toBe('git push -u origin main');
  });
});
