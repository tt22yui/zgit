/**
 * `lib/recent.ts` 单测（v0.3.17 · 计划第 2 条）。
 *
 * 这一页的三条规则都在纯函数里（条数 / 顺序 / 失效不过滤），渲染层只管画。
 * 断言按「能直接对应用户看到的结果」写：第几条在前、显示几条、失效项还在不在。
 */
import { describe, expect, it } from 'vitest';

import {
  clampRecentLimit,
  recentVisible,
  RECENT_LIMIT_DEFAULT,
  RECENT_LIMIT_MAX,
  repoLabel,
} from './recent';
import { sanitizePrefs } from './prefs';
import type { RecentRepo } from './types';

/** 造一条最近记录。 */
function repo(
  name: string,
  openedAt: string,
  over: Partial<RecentRepo> = {},
): RecentRepo {
  return {
    path: `D:/repo/${name}`,
    name,
    exists: true,
    dirty: null,
    openedAt,
    ...over,
  };
}

/** 12 条，时间从新到旧：r11 最新。 */
const TWELVE: RecentRepo[] = Array.from({ length: 12 }, (_, index) =>
  repo(`r${index}`, `2026-11-${String(index + 1).padStart(2, '0')}T09:00:00Z`),
);

describe('clampRecentLimit · 默认 5 / 上限 10', () => {
  it('默认 5，上限 10，下限 1', () => {
    expect(RECENT_LIMIT_DEFAULT).toBe(5);
    expect(RECENT_LIMIT_MAX).toBe(10);
    expect(clampRecentLimit(8)).toBe(8);
    expect(clampRecentLimit(10)).toBe(10);
    expect(clampRecentLimit(12)).toBe(10);
    expect(clampRecentLimit(0)).toBe(1);
    expect(clampRecentLimit(-3)).toBe(1);
  });

  it('坏值一律回默认（不抛错、不返回 NaN）', () => {
    expect(clampRecentLimit(undefined)).toBe(RECENT_LIMIT_DEFAULT);
    expect(clampRecentLimit(null)).toBe(RECENT_LIMIT_DEFAULT);
    expect(clampRecentLimit('')).toBe(RECENT_LIMIT_DEFAULT);
    expect(clampRecentLimit('abc')).toBe(RECENT_LIMIT_DEFAULT);
    expect(clampRecentLimit(Number.NaN)).toBe(RECENT_LIMIT_DEFAULT);
    expect(clampRecentLimit(Number.POSITIVE_INFINITY)).toBe(RECENT_LIMIT_DEFAULT);
    expect(clampRecentLimit(7.6)).toBe(8);
  });

  it('prefs 里存了越界值时，`sanitizePrefs` 走同一条规则（读取与写入口径一致）', () => {
    const base = { v: 1 } as Record<string, unknown>;
    expect(sanitizePrefs({ ...base, recentLimit: 99 }).recentLimit).toBe(RECENT_LIMIT_MAX);
    expect(sanitizePrefs({ ...base, recentLimit: 0 }).recentLimit).toBe(1);
    expect(sanitizePrefs(base).recentLimit).toBe(RECENT_LIMIT_DEFAULT);
  });
});

describe('recentVisible · 倒序 + 截断', () => {
  it('默认只显示 5 条', () => {
    const shown = recentVisible(TWELVE, RECENT_LIMIT_DEFAULT);
    expect(shown).toHaveLength(5);
  });

  it('按最近打开时间**倒序**：最新的在最前', () => {
    const shown = recentVisible(TWELVE, 3);
    expect(shown.map((item) => item.name)).toEqual(['r11', 'r10', 'r9']);
  });

  it('输入本身就是乱序也会排好（不依赖后端的写入顺序）', () => {
    const shuffled = [TWELVE[3] as RecentRepo, TWELVE[11] as RecentRepo, TWELVE[0] as RecentRepo];
    expect(recentVisible(shuffled, 5).map((item) => item.name)).toEqual(['r11', 'r3', 'r0']);
  });

  it('条数按设置走：8 / 10 各自生效，12 条最多 10 条', () => {
    expect(recentVisible(TWELVE, 8)).toHaveLength(8);
    expect(recentVisible(TWELVE, 10)).toHaveLength(10);
    expect(recentVisible(TWELVE, 12)).toHaveLength(10);
  });

  it('不足设置条数时全显示；空数组仍是空数组（空态由调用方判定）', () => {
    expect(recentVisible(TWELVE.slice(0, 2), 5)).toHaveLength(2);
    expect(recentVisible([], 5)).toEqual([]);
  });

  it('失效项**不过滤**：仍然在列表里，交给渲染层标失效', () => {
    const withDead = [
      repo('alive', '2026-11-10T09:00:00Z'),
      repo('dead', '2026-11-11T09:00:00Z', { exists: false }),
    ];
    const shown = recentVisible(withDead, 5);
    expect(shown.map((item) => item.name)).toEqual(['dead', 'alive']);
    expect(shown[0]?.exists).toBe(false);
  });

  it('时间戳非法的那条排到最后，不影响其它条的顺序', () => {
    const mixed = [
      repo('broken', 'not-a-time'),
      repo('newer', '2026-11-11T09:00:00Z'),
      repo('older', '2026-11-01T09:00:00Z'),
    ];
    expect(recentVisible(mixed, 5).map((item) => item.name)).toEqual(['newer', 'older', 'broken']);
  });

  it('不改动传入的数组（`sort` 的是副本）', () => {
    const input = [TWELVE[2] as RecentRepo, TWELVE[0] as RecentRepo];
    const before = input.map((item) => item.name);
    recentVisible(input, 5);
    expect(input.map((item) => item.name)).toEqual(before);
  });
});

describe('repoLabel · 仓库名', () => {
  it('优先后端给的 name', () => {
    expect(repoLabel(repo('alpha', '2026-11-10T09:00:00Z'))).toBe('alpha');
  });

  it('name 为空时退到路径末段（兼容 `\\` 与结尾分隔符）', () => {
    expect(repoLabel(repo('', '2026-11-10T09:00:00Z', { path: 'D:/work/beta' }))).toBe('beta');
    expect(repoLabel(repo('', '2026-11-10T09:00:00Z', { path: 'D:\\work\\gamma\\' }))).toBe('gamma');
    expect(repoLabel(repo('', '2026-11-10T09:00:00Z', { path: '/home/me/delta/' }))).toBe('delta');
  });
});
