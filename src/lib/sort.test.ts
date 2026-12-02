/**
 * 侧栏排序（计划第 14 条）。
 *
 * 重点钉三件事：
 * 1. **名称是自然序**：`v0.1.2` 必须排在 `v0.1.10` 前面 —— 这是当初后端改按时间排的原因，
 *    用裸 `localeCompare` 会把它原封不动地引回来；
 * 2. **未知时间永远最后**：「时间 旧→新」不能把没有时间的条目顶到最显眼的位置；
 * 3. **不改入参**：入参是 store 里的原数组，就地 `sort()` 会让别处的引用跟着变。
 */
import { describe, expect, it } from 'vitest';

import { DEFAULT_SORT, isTimeSort, sortRefs } from './sort';
import type { Tag } from './types';

const tag = (name: string, creatorDate: string): Tag => ({
  name,
  commitHash: `h-${name}`,
  creatorDate,
});

const KEYS = {
  name: (item: Tag) => item.name,
  time: (item: Tag) => item.creatorDate,
};

const NAMES = (list: readonly Tag[]): string[] => list.map((item) => item.name);

const TAGS = [
  tag('v0.1.10', '2026-06-05T16:41:00+08:00'),
  tag('v0.1.2', '2026-04-18T09:30:00+08:00'),
  tag('v0.1.0', '2026-03-02T10:12:00+08:00'),
  tag('release-2026-09', '2026-10-22T20:15:00+08:00'),
];

describe('sortRefs', () => {
  it('名称 A→Z 走自然序（v0.1.2 在 v0.1.10 之前）', () => {
    expect(NAMES(sortRefs(TAGS, 'name-asc', KEYS))).toEqual([
      'release-2026-09',
      'v0.1.0',
      'v0.1.2',
      'v0.1.10',
    ]);
  });

  it('名称 Z→A 是升序的严格反转', () => {
    expect(NAMES(sortRefs(TAGS, 'name-desc', KEYS))).toEqual([
      'v0.1.10',
      'v0.1.2',
      'v0.1.0',
      'release-2026-09',
    ]);
  });

  it('时间 新→旧（出厂默认）', () => {
    expect(DEFAULT_SORT).toBe('time-desc');
    expect(NAMES(sortRefs(TAGS, 'time-desc', KEYS))).toEqual([
      'release-2026-09',
      'v0.1.10',
      'v0.1.2',
      'v0.1.0',
    ]);
  });

  it('时间 旧→新', () => {
    expect(NAMES(sortRefs(TAGS, 'time-asc', KEYS))).toEqual([
      'v0.1.0',
      'v0.1.2',
      'v0.1.10',
      'release-2026-09',
    ]);
  });

  it('同一秒的两条：用名称自然序做 tiebreak，方向不翻转', () => {
    const same = [
      tag('v0.1.10', '2026-06-05T16:41:00+08:00'),
      tag('v0.1.2', '2026-06-05T16:41:00+08:00'),
    ];
    expect(NAMES(sortRefs(same, 'time-desc', KEYS))).toEqual(['v0.1.2', 'v0.1.10']);
    expect(NAMES(sortRefs(same, 'time-asc', KEYS))).toEqual(['v0.1.2', 'v0.1.10']);
  });

  it('未知时间（空串 / 非法）两个方向都排最后', () => {
    const mixed = [
      tag('no-date', ''),
      tag('old', '2026-01-01T00:00:00+08:00'),
      tag('broken', 'not-a-date'),
      tag('new', '2026-11-01T00:00:00+08:00'),
    ];
    expect(NAMES(sortRefs(mixed, 'time-desc', KEYS))).toEqual(['new', 'old', 'broken', 'no-date']);
    expect(NAMES(sortRefs(mixed, 'time-asc', KEYS))).toEqual(['old', 'new', 'broken', 'no-date']);
  });

  it('不修改入参的顺序（store 里的原数组不能被就地排序）', () => {
    const input = TAGS.slice();
    sortRefs(input, 'name-asc', KEYS);
    expect(NAMES(input)).toEqual(NAMES(TAGS));
  });

  it('0 / 1 条原样返回，且返回的是新数组', () => {
    expect(sortRefs([], 'name-asc', KEYS)).toEqual([]);
    const one = [tag('v1', '')];
    const result = sortRefs(one, 'time-desc', KEYS);
    expect(result).toEqual(one);
    expect(result).not.toBe(one);
  });

  it('isTimeSort 只认两档时间模式', () => {
    expect(isTimeSort('time-desc')).toBe(true);
    expect(isTimeSort('time-asc')).toBe(true);
    expect(isTimeSort('name-asc')).toBe(false);
    expect(isTimeSort('name-desc')).toBe(false);
  });
});
