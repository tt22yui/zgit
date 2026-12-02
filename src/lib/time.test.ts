/**
 * `lib/time.ts` 单测：短时间 / 完整时间 / 上次获取文案。
 *
 * 全部用工学构造的**本地时间**再转 ISO，避免测试结果随运行机器时区变化。
 */
import { describe, expect, it } from 'vitest';

import { fetchHint, fullTime, pad2, parseTime, shortTime, fetchRelative, fmtListTime } from './time';

/** 本地时间 → ISO 字符串（后端实际传的就是带时区的 ISO）。 */
function at(year: number, month: number, day: number, hour: number, minute: number): string {
  return new Date(year, month - 1, day, hour, minute).toISOString();
}

/** 参考「现在」：2026-10-28 15:30（本地）。 */
const NOW = new Date(2026, 9, 28, 15, 30);

describe('pad2 / parseTime', () => {
  it('补零', () => {
    expect(pad2(0)).toBe('00');
    expect(pad2(9)).toBe('09');
    expect(pad2(23)).toBe('23');
  });

  it('非法时间返回 null', () => {
    expect(parseTime('')).toBeNull();
    expect(parseTime('   ')).toBeNull();
    expect(parseTime('不是时间')).toBeNull();
    expect(parseTime('2026-10-28T07:30:00.000Z')).toBeInstanceOf(Date);
  });
});

describe('shortTime', () => {
  it('今天显示 HH:mm', () => {
    expect(shortTime(at(2026, 10, 28, 9, 5), NOW)).toBe('09:05');
  });

  it('按自然日判断「昨天」，不受小时差影响', () => {
    // 昨天 23:59 → 今天 00:01 只差 2 分钟，但仍是「昨天」
    expect(shortTime(at(2026, 10, 27, 23, 59), new Date(2026, 9, 28, 0, 1))).toBe('昨天');
  });

  it('7 天内显示 N 天前', () => {
    expect(shortTime(at(2026, 10, 25, 10, 0), NOW)).toBe('3 天前');
    expect(shortTime(at(2026, 10, 22, 10, 0), NOW)).toBe('6 天前');
  });

  it('超过 7 天显示 MM-DD', () => {
    expect(shortTime(at(2026, 10, 21, 10, 0), NOW)).toBe('10-21');
    expect(shortTime(at(2026, 9, 1, 10, 0), NOW)).toBe('09-01');
  });

  it('非法输入返回空串（不显示 Invalid Date）', () => {
    expect(shortTime('', NOW)).toBe('');
    expect(shortTime('oops', NOW)).toBe('');
  });
});

describe('fullTime', () => {
  it('输出 YYYY-MM-DD HH:mm', () => {
    expect(fullTime(at(2026, 10, 28, 9, 5), NOW)).toBe('2026-10-28 09:05');
  });

  it('非法输入返回空串', () => {
    expect(fullTime('oops', NOW)).toBe('');
  });
});

describe('fetchHint', () => {
  it('null / 空串 → 从未获取', () => {
    expect(fetchHint(null, NOW)).toBe('从未获取');
    expect(fetchHint('', NOW)).toBe('从未获取');
  });

  it('有值时带相对时间', () => {
    expect(fetchHint(at(2026, 10, 28, 14, 30), NOW)).toBe('上次获取 14:30');
  });
});

/* ==================== v0.3：工具行副标题 + 列表时间 ==================== */

describe('fetchRelative（R-1：不带「上次获取」前缀）', () => {
  const now = new Date('2026-10-29T12:00:00+08:00');

  it('4 分钟前 → 「4 分钟前」，且不含「上次获取」', () => {
    const text = fetchRelative('2026-10-29T11:56:00+08:00', now);
    expect(text).toBe('4 分钟前');
    expect(text).not.toContain('上次获取');
  });

  it('半分钟内 → 「刚刚」', () => {
    expect(fetchRelative('2026-10-29T11:59:50+08:00', now)).toBe('刚刚');
  });

  it('null / 空串 / 非法 → 「从未获取」', () => {
    expect(fetchRelative(null, now)).toBe('从未获取');
    expect(fetchRelative('  ', now)).toBe('从未获取');
    expect(fetchRelative('not-a-date', now)).toBe('从未获取');
  });

  it('几小时前 / 几天前', () => {
    expect(fetchRelative('2026-10-29T09:00:00+08:00', now)).toBe('3 小时前');
    expect(fetchRelative('2026-10-26T12:00:00+08:00', now)).toBe('3 天前');
  });
});

describe('fmtListTime（列表时间列）', () => {
  // 本文件统一约定：`now` 与待测时间都先用本地时间构造，再交给被测函数。
  // `fmtListTime` 的 absolute 分支读的是 `date.getHours()` / `getFullYear()`（**本地**时区），
  // 若这里用固定偏移字面量 `+08:00`，在 TZ=UTC 的机器上就会被显示成 07:42。
  const now = new Date(2026, 9, 29, 12, 0);

  it('absolute → `MM-DD HH:mm`', () => {
    expect(fmtListTime(at(2026, 10, 28, 15, 42), 'absolute', now)).toBe('10-28 15:42');
  });

  it('跨年时 absolute 带年份', () => {
    expect(fmtListTime(at(2025, 10, 28, 15, 42), 'absolute', now)).toBe('2025-10-28 15:42');
  });

  it('relative 走 shortTime', () => {
    expect(fmtListTime(at(2026, 10, 29, 9, 5), 'relative', now)).toBe('09:05');
  });

  it('非法时间 → 空串', () => {
    expect(fmtListTime('', 'absolute', now)).toBe('');
  });
});
