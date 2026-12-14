/**
 * `lib/refs.ts` 单测：ref chip 摊平、祖先闭包、按 ref 筛选、侧栏角标。
 */
import { describe, expect, it } from 'vitest';

import {
  branchFlag,
  buildRefChips,
  capChips,
  REF_CHIP_LIMIT,
  type RefChip,
  filterByRef,
  filterLabel,
  reachableFrom,
  remoteShortName,
  splitPrimaryBranch,
} from './refs';
import type { Branch, BranchSet, Commit, Tag } from './types';

function commit(hash: string, parents: string[], msg = `fix: ${hash}`): Commit {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    msg,
    author: '李四',
    authorEmail: 'lisi@example.com',
    ts: '2026-10-28T15:30:00+08:00',
    parents,
    isMerge: parents.length > 1,
    unpushed: false,
  };
}

function branch(overrides: Partial<Branch> & Pick<Branch, 'name' | 'commitHash'>): Branch {
  return {
    isRemote: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    isCurrent: false,
    ...overrides,
  };
}

/** 线性三次提交。 */
const commits: Commit[] = [
  commit('ccc3333', ['bbb2222'], 'feat: 第三次'),
  commit('bbb2222', ['aaa1111'], 'feat: 第二次'),
  commit('aaa1111', [], 'chore: 初始提交'),
];

const branches: BranchSet = {
  local: [
    branch({ name: 'main', commitHash: 'ccc3333', isCurrent: true, upstream: 'origin/main' }),
    branch({ name: 'feature/中文', commitHash: 'bbb2222', behind: 2 }),
  ],
  remote: [
    branch({ name: 'origin/main', commitHash: 'ccc3333', isRemote: true }),
    branch({ name: 'origin/feature/中文', commitHash: 'bbb2222', isRemote: true }),
  ],
  tags: [{ name: 'v0.1.0', commitHash: 'aaa1111' } as Tag],
};

describe('remoteShortName', () => {
  it('去掉 remote 前缀', () => {
    expect(remoteShortName('origin/main')).toBe('main');
    expect(remoteShortName('origin/feature/中文')).toBe('feature/中文');
  });

  it('没有斜杠时原样返回', () => {
    expect(remoteShortName('main')).toBe('main');
    expect(remoteShortName('origin/')).toBe('origin/');
  });
});

describe('buildRefChips', () => {
  it('当前分支挂 head chip，非当前分支挂 local chip', () => {
    const chips = buildRefChips(branches);
    expect(chips.get('ccc3333')?.[0]).toEqual({ kind: 'head', name: 'main', label: 'main' });
    expect(chips.get('bbb2222')?.[0]).toEqual({ kind: 'local', name: 'feature/中文', label: 'feature/中文' });
  });

  it('远程分支挂 remote chip，label 用完整名（与原型 refsFor 一致）', () => {
    const chips = buildRefChips(branches);
    const remoteChip = chips.get('ccc3333')?.find((chip) => chip.kind === 'remote');
    expect(remoteChip).toEqual({ kind: 'remote', name: 'origin/main', label: 'origin/main' });
  });

  it('chip 只挂在 commitHash 相等的提交上（不会串到相邻提交）', () => {
    const chips = buildRefChips(branches);
    // 只有 ccc3333 同时持有 main 与 origin/main；相邻的 bbb2222 不得出现 main 系 chip
    expect(chips.get('bbb2222')?.some((chip) => chip.kind === 'head' || chip.name === 'main')).toBe(false);
    expect(chips.get('ccc3333')?.filter((chip) => chip.name === 'main')).toHaveLength(1);
    // 每个 key 都必须能在 BranchSet 里找到同名的 ref 且 hash 一致
    for (const [hash, list] of chips) {
      for (const chip of list) {
        const source = [
          ...branches.local,
          ...branches.remote,
          ...branches.tags.map((tag) => ({ name: tag.name, commitHash: tag.commitHash })),
        ].find((item) => item.name === chip.name);
        expect(source?.commitHash).toBe(hash);
      }
    }
  });

  it('标签挂 tag chip', () => {
    const chips = buildRefChips(branches);
    expect(chips.get('aaa1111')).toEqual([{ kind: 'tag', name: 'v0.1.0', label: 'v0.1.0' }]);
  });

  it('同一提交多个 ref 时本地分支在前、远程紧跟其后', () => {
    const chips = buildRefChips(branches);
    expect(chips.get('ccc3333')?.map((chip) => chip.kind)).toEqual(['head', 'remote']);
    expect(chips.get('bbb2222')?.map((chip) => chip.kind)).toEqual(['local', 'remote']);
  });
});

describe('reachableFrom', () => {
  it('线性历史包含全部祖先', () => {
    const set = reachableFrom(['ccc3333'], commits);
    expect([...set].sort()).toEqual(['aaa1111', 'bbb2222', 'ccc3333']);
  });

  it('分叉历史只沿父提交走，不包含兄弟分支', () => {
    const forked: Commit[] = [
      commit('mmm0000', ['aaa1111', 'bbb2222'], 'merge'),
      commit('aaa1111', ['base000']),
      commit('bbb2222', ['base000']),
      commit('base000', []),
    ];
    expect([...reachableFrom(['aaa1111'], forked)].sort()).toEqual(['aaa1111', 'base000']);
    expect([...reachableFrom(['mmm0000'], forked)].sort()).toEqual([
      'aaa1111',
      'base000',
      'bbb2222',
      'mmm0000',
    ]);
  });

  it('未知 hash 不报错（只进集合，不影响按提交过滤）', () => {
    expect(reachableFrom(['不存在'], commits).size).toBe(1);
  });
});

describe('filterByRef / filterLabel', () => {
  it('按分支筛选后只剩可达提交（含分叉点）', () => {
    const visible = filterByRef(commits, { kind: 'local', name: 'feature/中文', hash: 'bbb2222' });
    expect(visible.map((item) => item.hash)).toEqual(['bbb2222', 'aaa1111']);
  });

  it('tag 指向初始提交时只剩 1 条', () => {
    const visible = filterByRef(commits, { kind: 'tag', name: 'v0.1.0', hash: 'aaa1111' });
    expect(visible.map((item) => item.hash)).toEqual(['aaa1111']);
  });

  it('filter 为 null 时返回全部', () => {
    expect(filterByRef(commits, null)).toHaveLength(3);
    expect(filterLabel(null)).toBe('');
    expect(filterLabel({ kind: 'local', name: 'main', hash: 'ccc3333' })).toBe('只看 main');
  });
});

describe('branchFlag', () => {
  it('当前分支不显示角标（B 区已有 ↑↓）', () => {
    expect(branchFlag({ isCurrent: true, isRemote: false, ahead: 3, behind: 3 })).toBe('');
  });

  it('远程分支不显示角标', () => {
    expect(branchFlag({ isCurrent: false, isRemote: true, ahead: 3, behind: 3 })).toBe('');
  });

  it('落后优先于领先显示', () => {
    expect(branchFlag({ isCurrent: false, isRemote: false, ahead: 1, behind: 2 })).toBe('↓2');
    expect(branchFlag({ isCurrent: false, isRemote: false, ahead: 4, behind: 0 })).toBe('↑4');
    expect(branchFlag({ isCurrent: false, isRemote: false, ahead: 0, behind: 0 })).toBe('');
  });
});

/* ==================== v0.3：chip 收敛与排序 ==================== */

describe('capChips / chip 权重（D-07）', () => {
  const chip = (kind: RefChip['kind'], name: string): RefChip => ({ kind, name, label: name });

  /*
   * v0.3.17：`capChips` 不再收 `limit` 参数 —— 上限固定 `REF_CHIP_LIMIT = 3`
   * （原来那个设置项已删）。这几条断言的作用也随之从「按入参折叠」变成
   * 「上限就是 3，且折掉的名单与顺序都对」。
   */
  it('5 个 chip → 3 个 + `+2`（上限固定 3）', () => {
    const chips = [chip('head', 'main'), chip('local', 'a'), chip('tag', 'v1'), chip('remote', 'origin/main'), chip('local', 'b')];
    const capped = capChips(chips);
    expect(REF_CHIP_LIMIT).toBe(3);
    expect(capped.shown).toHaveLength(3);
    expect(capped.shown.map((item) => item.name)).toEqual(['main', 'a', 'v1']);
    expect(capped.hidden).toBe(2);
    expect(capped.hiddenNames).toEqual(['origin/main', 'b']);
  });

  it('不超过上限时不折叠', () => {
    const capped = capChips([chip('head', 'main')]);
    expect(capped.shown).toHaveLength(1);
    expect(capped.hidden).toBe(0);
    expect(capped.hiddenNames).toEqual([]);
  });

  it('正好 4 个 → 显示前 3 个（把 4 个整行铺开的旧行为不能再回来）', () => {
    const chips = [chip('head', 'a'), chip('local', 'b'), chip('tag', 'c'), chip('remote', 'd')];
    expect(capChips(chips).shown.map((item) => item.name)).toEqual(['a', 'b', 'c']);
    expect(capChips(chips).hiddenNames).toEqual(['d']);
  });

  it('排序权重：本地分支组（含当前分支）→ 远程分支组 → 标签', () => {
    const branches: BranchSet = {
      local: [
        { name: 'main', isRemote: false, commitHash: 'h1', upstream: null, ahead: 0, behind: 0, isCurrent: true },
        { name: 'feature', isRemote: false, commitHash: 'h1', upstream: null, ahead: 0, behind: 0, isCurrent: false },
      ],
      remote: [
        { name: 'origin/main', isRemote: true, commitHash: 'h1', upstream: null, ahead: 0, behind: 0, isCurrent: false },
      ],
      tags: [{ name: 'v1.0.0', commitHash: 'h1', creatorDate: '2026-01-01T00:00:00+08:00' }],
    };
    const chips = buildRefChips(branches).get('h1') ?? [];
    expect(chips.map((item) => item.kind)).toEqual(['head', 'local', 'remote', 'tag']);
  });

  it('组内排序：当前分支 → main → 其他分支按名称', () => {
    const at = (name: string, isCurrent = false): Branch => ({
      name,
      isRemote: false,
      commitHash: 'h1',
      upstream: null,
      ahead: 0,
      behind: 0,
      isCurrent,
    });
    const branches: BranchSet = {
      // 故意乱序喂入，验证的是排序器而不是后端输出顺序
      local: [at('feature/z'), at('main'), at('develop', true), at('feature/a')],
      remote: [
        { ...at('origin/feature/b'), isRemote: true },
        { ...at('origin/main'), isRemote: true },
        { ...at('origin/feature/a'), isRemote: true },
      ],
      tags: [{ name: 'v1.0.0', commitHash: 'h1', creatorDate: '2026-01-01T00:00:00+08:00' }],
    };
    const chips = buildRefChips(branches).get('h1') ?? [];
    expect(chips.map((item) => item.name)).toEqual([
      // 本地组：当前分支固定第一（泳道名条摘它），再 main，再按名称
      'develop',
      'main',
      'feature/a',
      'feature/z',
      // 远程组：origin/main 优先，再按名称
      'origin/main',
      'origin/feature/a',
      'origin/feature/b',
      // 标签组殿后
      'v1.0.0',
    ]);
  });

  it('当前分支是 main 时它既是 head 又在最前（不重复出现）', () => {
    const chips = buildRefChips(branches).get('ccc3333') ?? [];
    expect(chips.map((item) => item.name)).toEqual(['main', 'origin/main']);
  });
});

/* ============ v0.3.17：泳道名条摘 primary（计划第 21 条） ============ */

describe('splitPrimaryBranch · 名条摘走哪一个', () => {
  const chip = (kind: RefChip['kind'], name: string): RefChip => ({ kind, name, label: name });

  it('取第一个非 tag：head > local > remote（tag 永远不出名条）', () => {
    const branches = [chip('tag', 'v1.0.0'), chip('head', 'main'), chip('local', 'dev')];
    // 入参已由 `buildRefChips` 按权重排好；tag 排在前面也不影响结果
    expect(splitPrimaryBranch(branches).primary?.name).toBe('main');
    const local = [chip('tag', 'v1.0.0'), chip('local', 'dev'), chip('remote', 'origin/dev')];
    expect(splitPrimaryBranch(local).primary?.name).toBe('dev');
    const remoteOnly = [chip('tag', 'v1.0.0'), chip('remote', 'origin/main')];
    expect(splitPrimaryBranch(remoteOnly).primary?.name).toBe('origin/main');
  });

  it('没有分支（只有标签 / 空）→ primary 为 null，rest 原样', () => {
    const tags = [chip('tag', 'v1.0.0'), chip('tag', 'v2.0.0')];
    const split = splitPrimaryBranch(tags);
    expect(split.primary).toBeNull();
    expect(split.rest).toEqual(tags);
    expect(splitPrimaryBranch([]).primary).toBeNull();
  });

  it('摘掉的是第几条就少第几条，其余顺序不变；不改入参', () => {
    const chips = [chip('head', 'main'), chip('local', 'a'), chip('tag', 'v1'), chip('remote', 'origin/a')];
    const split = splitPrimaryBranch(chips);
    expect(split.primary?.name).toBe('main');
    expect(split.rest.map((item) => item.name)).toEqual(['a', 'v1', 'origin/a']);
    // 纯函数：入参一个都不能少
    expect(chips).toHaveLength(4);
  });
});
