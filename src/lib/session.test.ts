// @vitest-environment jsdom
/**
 * 标签页会话持久化（v0.7：`prefs.json`；v0.9：标签元数据；v0.3.5：删掉 localStorage 迁移）。
 *
 * 覆盖：
 * - 唯一来源是后端（`get_tabs_session`）：有会话就用，没有就是空会话；
 * - **localStorage 里的旧键一律忽略**（连读都不读）—— 删数据目录必须等于重置；
 * - 两端都空 → `emptySession()`；
 * - 容错：`v` 不匹配 / `tabs` 不是数组 / 坏 JSON / 脏条目 / 超过 12 条 / `active` 不在列；
 * - v0.9：别名 / 分组 / 固定序号的归一化（跑**与 Rust 同一份** fixture，见 `sharedFixture`）；
 * - `buildSession → sanitizeSession` 往返不变形（幂等，`assign_session` 靠它判「没变」）；
 * - 写失败静默（不影响界面）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** v0.5 的旧键（模块里已经删掉了这个常量，测试自己写死一个来证明「它被彻底无视」）。 */
const LEGACY_KEY = 'zgit.tabs.v1';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import {
  MAX_SESSION_TABS,
  baseName,
  buildSession,
  clearSession,
  emptySession,
  loadSession,
  sanitizeSession,
  saveSession,
  trimTabs,
  type SessionTab,
  type TabsSession,
} from './session';
import sharedFixture from './__fixtures__/session-cases.json';
import { installMockGit, type MockGit } from '../test/gitMock';

let mock: MockGit;

/** 一条「无元数据」的标签（老格式的等价物）。 */
const tab = (path: string, name?: string): SessionTab => ({
  path,
  name: name ?? baseName(path),
  alias: null,
  group: null,
  pin: null,
});

/** 造一份会话（`v` 固定为 1，active 默认第一条）。 */
const session = (tabs: SessionTab[], active: string | null = null): TabsSession => ({
  v: 1,
  tabs,
  active,
  groups: [],
});

/** `buildSession` 要的 meta（名字 + 三个元数据字段）。 */
const meta = (
  name: string,
  extra: { alias?: string | null; group?: string | null; pin?: number | null } = {},
): { name: string; alias: string | null; group: string | null; pin: number | null } => ({
  name,
  alias: extra.alias ?? null,
  group: extra.group ?? null,
  pin: extra.pin ?? null,
});

beforeEach(() => {
  localStorage.clear();
  mock = installMockGit({});
});

describe('loadSession · 后端（prefs.json）优先', () => {
  it('后端有会话 → 路径、名字、active 原样回来', async () => {
    const saved = session([tab('D:/a'), tab('D:/b', '仓库 B')], 'D:/b');
    mock = installMockGit({ tabsSession: saved });

    expect(await loadSession()).toEqual(saved);
  });

  it('后端有会话时 localStorage 里放什么都不影响结果（它已经不参与读取）', async () => {
    const backend = session([tab('D:/backend')], 'D:/backend');
    mock = installMockGit({ tabsSession: backend });
    // 旧键里放一份不同的会话：如果被读到了，结果会变成 legacy
    localStorage.setItem(LEGACY_KEY, JSON.stringify(session([tab('D:/legacy')], 'D:/legacy')));

    const loaded = await loadSession();

    expect(loaded.tabs.map((item) => item.path)).toEqual(['D:/backend']);
    expect(mock.count('set_tabs_session')).toBe(0);
  });

  it('后端没有会话（null）→ 不抛，回空会话', async () => {
    mock = installMockGit({ tabsSession: null });
    expect(await loadSession()).toEqual(emptySession());
  });

  it('后端会话是空 tabs（等价于没有）→ 回空会话', async () => {
    mock = installMockGit({ tabsSession: session([]) });
    expect(await loadSession()).toEqual(emptySession());
  });

  it('`v` 不匹配 → 空会话（老版本数据直接丢弃）', async () => {
    mock = installMockGit({ tabsSession: { v: 2, tabs: [tab('D:/a')], active: 'D:/a' } as unknown as TabsSession });
    expect(await loadSession()).toEqual(emptySession());
  });

  it('`tabs` 不是数组 → 空会话', async () => {
    mock = installMockGit({
      tabsSession: { v: 1, tabs: 'oops', active: null } as unknown as TabsSession,
    });
    expect((await loadSession()).tabs).toEqual([]);
  });

  it(`超过 ${MAX_SESSION_TABS} 条 → 只保留最近的 ${MAX_SESSION_TABS} 条`, async () => {
    const total = MAX_SESSION_TABS + 3;
    const tabs = Array.from({ length: total }, (_, index) => tab(`D:/repo-${index}`));
    mock = installMockGit({ tabsSession: session(tabs, tabs[total - 1]?.path ?? null) });

    const loaded = await loadSession();
    expect(loaded.tabs).toHaveLength(MAX_SESSION_TABS);
    // 尾部（最近打开的）被保留
    expect(loaded.tabs[loaded.tabs.length - 1]?.path).toBe(`D:/repo-${total - 1}`);
    expect(loaded.tabs.some((item) => item.path === 'D:/repo-0')).toBe(false);
  });

  it('active 不在 tabs 里 → 归一化成 null', async () => {
    mock = installMockGit({ tabsSession: session([tab('D:/a')], 'D:/ghost') });
    const loaded = await loadSession();
    expect(loaded.tabs).toHaveLength(1);
    expect(loaded.active).toBeNull();
  });

  it('active 大小写/分隔符不同 → 认成同一个并回填原样 path', async () => {
    mock = installMockGit({ tabsSession: session([tab('D:/Repo/A')], 'd:\\repo\\a') });
    expect((await loadSession()).active).toBe('D:/Repo/A');
  });

  it('脏条目被丢弃（没有 path / 重复仓库），name 缺失用路径末段', () => {
    const loaded = sanitizeSession({
      v: 1,
      tabs: [{ path: '' }, { name: '只有名字' }, { path: 'D:/x' }, { path: 'd:\\X' }],
      active: null,
    });
    expect(loaded.tabs).toEqual([
      { path: 'D:/x', name: 'x', alias: null, group: null, pin: null },
    ]);
    expect(loaded.groups).toEqual([]);
  });
});

describe('loadSession · 只认 prefs.json（v0.3.5 起不再迁移 localStorage）', () => {
  it('后端为空 → 空会话，且一个字都不写盘', async () => {
    mock = installMockGit({ tabsSession: null });

    expect(await loadSession()).toEqual(emptySession());
    expect(mock.count('set_tabs_session')).toBe(0);
  });

  it('localStorage 里还留着 v0.5 的会话键 → 一律忽略（不读、不搬、不删）', async () => {
    mock = installMockGit({ tabsSession: null });
    const legacy = session([tab('D:/old-a'), tab('D:/old-b')], 'D:/old-b');
    localStorage.setItem(LEGACY_KEY, JSON.stringify(legacy));

    expect(await loadSession()).toEqual(emptySession());
    expect(mock.count('set_tabs_session')).toBe(0);
    // 旧键留着也不管：那是上一代留下的垃圾，搬回来就等于「删 data 不是重置」
    expect(localStorage.getItem(LEGACY_KEY)).not.toBeNull();
  });

  it('IPC 本身不可用 → 空会话，不抛', async () => {
    mock = installMockGit({ tabsSession: null });
    mock.failTimes('get_tabs_session', 1, 'GIT_FAILED');

    expect(await loadSession()).toEqual(emptySession());
  });
});

describe('saveSession / clearSession', () => {
  it('saveSession 走 IPC 落盘，之后 loadSession 读得到同一份', async () => {
    const next = session([tab('D:/a'), tab('D:/b')], 'D:/a');

    await saveSession(next);

    expect(mock.lastArgs('set_tabs_session')).toEqual({ session: next });
    expect(await loadSession()).toEqual(next);
  });

  it('写失败（只读目录 / 配额）不抛', async () => {
    mock.failOnce('set_tabs_session', 'GIT_FAILED', '磁盘只读');
    await expect(saveSession(emptySession())).resolves.toBeUndefined();
  });

  it('clearSession 把后端会话置空', async () => {
    mock = installMockGit({ tabsSession: session([tab('D:/a')], 'D:/a') });

    await clearSession();

    expect(mock.lastArgs('set_tabs_session')).toEqual({ session: null });
    expect(mock.tabsSession()).toBeNull();
  });

  it('clearSession 时后端失败也不抛（更不该去动 localStorage）', async () => {
    mock.failOnce('set_tabs_session', 'GIT_FAILED');
    localStorage.setItem(LEGACY_KEY, 'whatever');

    await expect(clearSession()).resolves.toBeUndefined();

    // 旧键已经不归我们管了：清会话不再顺手删它
    expect(localStorage.getItem(LEGACY_KEY)).toBe('whatever');
  });
});

describe('trimTabs / buildSession', () => {
  // 比上限多 3 条：刚好能验证「挤掉最老的几条，保留最近的」
  const TOTAL = MAX_SESSION_TABS + 3;
  /** 最近一条（在保留窗口内） */
  const LAST = `D:/r${TOTAL - 1}`;
  /** 保留窗口的第一条（被挤掉的那条是它前一个） */
  const FIRST_KEPT = `D:/r${TOTAL - MAX_SESSION_TABS}`;
  const many = Array.from({ length: TOTAL }, (_, index) => tab(`D:/r${index}`));

  it('不超过上限时原样返回', () => {
    const few = many.slice(0, 3);
    expect(trimTabs(few, 'D:/r1')).toEqual(few);
  });

  it(`超过上限：保留最近 ${MAX_SESSION_TABS} 个`, () => {
    const trimmed = trimTabs(many, LAST);
    expect(trimmed).toHaveLength(MAX_SESSION_TABS);
    expect(trimmed[0]?.path).toBe(FIRST_KEPT);
  });

  it('active 落在被丢弃的老标签里 → 仍然保住它（放最前）', () => {
    const trimmed = trimTabs(many, 'D:/r0');
    expect(trimmed).toHaveLength(MAX_SESSION_TABS);
    expect(trimmed[0]?.path).toBe('D:/r0');
    // 只挤掉窗口里最老的一条，其余仍是最新的那批
    expect(trimmed.some((item) => item.path === LAST)).toBe(true);
    expect(trimmed.some((item) => item.path === FIRST_KEPT)).toBe(false);
  });

  it('buildSession 从 openTabs + tabMeta 生成，缺 meta 时用路径末段当名字', () => {
    const built = buildSession(['D:/a', 'D:/b'], { 'D:/a': meta('仓库 A') }, 'D:/a');
    expect(built).toEqual({
      v: 1,
      tabs: [
        { path: 'D:/a', name: '仓库 A', alias: null, group: null, pin: null },
        { path: 'D:/b', name: 'b', alias: null, group: null, pin: null },
      ],
      active: 'D:/a',
      groups: [],
    });
  });

  it('baseName 兼容反斜杠与尾斜杠', () => {
    expect(baseName('D:\\a\\b')).toBe('b');
    expect(baseName('D:/a/b/')).toBe('b');
  });
});

/* ==================== v0.9：标签元数据（别名 / 分组 / 固定） ==================== */

describe('sanitizeSession · 标签元数据归一化', () => {
  it('老会话（只有 path/name）→ 三个字段全 null、groups 为空，不报错', () => {
    const session = sanitizeSession({
      v: 1,
      tabs: [{ path: 'D:/a', name: 'a' }],
      active: 'D:/a',
    });
    expect(session.tabs[0]).toEqual({ path: 'D:/a', name: 'a', alias: null, group: null, pin: null });
    expect(session.groups).toEqual([]);
  });

  it('别名 trim + 截 20 字符 + 空串归 null', () => {
    const session = sanitizeSession({
      v: 1,
      tabs: [
        { path: 'D:/a', name: 'a', alias: '  payment-api  ' },
        { path: 'D:/b', name: 'b', alias: 'abcdefghijklmnopqrstu' },
        { path: 'D:/c', name: 'c', alias: '   ' },
      ],
      active: null,
    });
    expect(session.tabs.map((item) => item.alias)).toEqual(['payment-api', 'abcdefghijklmnopqrst', null]);
  });

  it('孤儿分组补登记、已登记的分组保留拼写、空分组保留', () => {
    const session = sanitizeSession({
      v: 1,
      tabs: [
        { path: 'D:/a', name: 'a', group: 'frontend' },
        { path: 'D:/b', name: 'b', group: '后端' },
        { path: 'D:/c', name: 'c' },
      ],
      active: null,
      groups: ['FrontEnd', '一个没人用的空分组'],
    });
    expect(session.groups).toEqual(['FrontEnd', '一个没人用的空分组', '后端']);
    expect(session.tabs.map((item) => item.group)).toEqual(['FrontEnd', '后端', null]);
  });

  it('pin 重编号：按 (pin 升序, 原序)，未固定保持 null', () => {
    const session = sanitizeSession({
      v: 1,
      tabs: [
        { path: 'D:/a', name: 'a', pin: 7 },
        { path: 'D:/b', name: 'b', pin: 2 },
        { path: 'D:/c', name: 'c', pin: 7 },
        { path: 'D:/d', name: 'd' },
      ],
      active: null,
    });
    expect(session.tabs.map((item) => item.pin)).toEqual([2, 1, 3, null]);
  });

  it('path / active 的前后空格被 trim（与 Rust normalize_session 同口径）', () => {
    // 不 trim 会出现「标签在、active 却认不出来」，而且同一仓库被当成两个
    const loaded = sanitizeSession({
      v: 1,
      tabs: [
        { path: '  D:/work/api  ', name: '   ' },
        { path: 'D:/work/api', name: '重复但拼写不同' },
      ],
      active: '  d:/work/api  ',
    });
    expect(loaded.tabs).toHaveLength(1);
    expect(loaded.tabs[0]).toEqual({
      path: 'D:/work/api',
      name: 'api', // 空 name 回落路径末段
      alias: null,
      group: null,
      pin: null,
    });
    expect(loaded.active).toBe('D:/work/api');
  });

  it('path / name / active 与别名用同一套空白裁剪（去 BOM、留 NEL）', () => {
    // 与 Rust `trim_label` 逐字符对齐：JS 的 `trim()` 会去 U+FEFF，Rust 的 `str::trim()`
    // 不会 —— 不统一的话同一份手改 JSON 在两端会得到不同的标签名与不同的仓库身份。
    const loaded = sanitizeSession({
      v: 1,
      tabs: [
        { path: '\uFEFF D:/work/api \uFEFF', name: '\uFEFF 仓库名 \uFEFF' },
        { path: '\u0085D:/work/nel', name: '\u0085仓库名' },
      ],
      active: '\uFEFF D:/work/api \uFEFF',
    });
    expect(loaded.tabs[0]).toEqual({
      path: 'D:/work/api',
      name: '仓库名',
      alias: null,
      group: null,
      pin: null,
    });
    // NEL 保留（`\s` 不含 U+0085）
    expect(loaded.tabs[1]?.path).toBe('\u0085D:/work/nel');
    expect(loaded.tabs[1]?.name).toBe('\u0085仓库名');
    expect(loaded.active).toBe('D:/work/api');

    // 只有 BOM / 空白 → name 回落路径末段
    const blank = sanitizeSession({
      v: 1,
      tabs: [{ path: 'D:/work/docs', name: '\uFEFF   ' }],
      active: null,
    });
    expect(blank.tabs[0]?.name).toBe('docs');
  });

  it('大小写去重：Windows 形态的路径忽略大小写，同一仓库只留一条', () => {
    // 这条**不进共享 fixture**：Rust 侧去重只在 Windows 成立（`cfg!(windows)`，
    // Linux/macOS 上 `D:/Work/Repo` 与 `d:/work/repo` 确实是两个目录）。
    // v0.3.17 起 TS 侧也按形态判定（`lib/paths.ts::repoKey`）：盘符形态折叠大小写、
    // POSIX 形态保留 —— 与 Rust 的口径一致，所以这里仍然单独锁住 TS 的行为。
    const loaded = sanitizeSession({
      v: 1,
      tabs: [
        { path: 'D:/Work/Repo', name: 'Repo' },
        { path: 'd:/work/repo', name: 'repo' },
        { path: 'D:\\Work\\Repo\\', name: 'repo2' },
      ],
      active: 'd:/work/repo',
    });
    expect(loaded.tabs).toHaveLength(1);
    expect(loaded.tabs[0]?.path).toBe('D:/Work/Repo');
    expect(loaded.active).toBe('D:/Work/Repo');
  });

  it('幂等：sanitizeSession(sanitizeSession(x)) 与一次的结果完全相同', () => {
    const once = sanitizeSession({
      v: 1,
      tabs: [
        { path: 'D:/a', name: 'a', alias: 'abcdefghijklmnopqrstu', group: ' 前端 ', pin: 9 },
        { path: 'D:/A/', name: 'a2', pin: 9 },
        { path: 'D:/c', name: 'c' },
      ],
      active: 'd:/a',
      groups: [' 前端 ', 'frontend', ''],
    });
    expect(sanitizeSession(once)).toEqual(once);
  });

  it('buildSession → sanitizeSession 往返不变形', () => {
    const built = buildSession(
      ['D:/a', 'D:/b', 'D:/c'],
      {
        'D:/a': meta('a', { alias: 'payment-api', group: '前端', pin: 1 }),
        'D:/b': meta('b', { group: '前端' }),
      },
      'D:/b',
      ['前端'],
    );
    expect(sanitizeSession(built)).toEqual(built);
    // 固定序号是会话内单调递增的 1..n，不是时间戳
    expect(built.tabs[0]?.pin).toBe(1);
    expect(built.groups).toEqual(['前端']);
  });

  it('buildSession 传空 groups：标签的孤儿分组会被补登记（落盘不会丢归属）', () => {
    const built = buildSession(['D:/a'], { 'D:/a': meta('a', { group: '前端' }) }, 'D:/a');
    expect(built.groups).toEqual(['前端']);
    expect(built.tabs[0]?.group).toBe('前端');
  });
});

describe('共享 fixture（与 Rust prefs.rs 用同一份 JSON）', () => {
  interface FixtureCase {
    name: string;
    input: unknown;
    expect: TabsSession;
  }

  const cases = sharedFixture as FixtureCase[];

  it('用例数不少于 15（两侧都遍历全量）', () => {
    expect(cases.length).toBeGreaterThanOrEqual(15);
  });

  it.each(cases.map((item) => [item.name, item] as const))('%s', (_name, item) => {
    expect(sanitizeSession(item.input)).toEqual(item.expect);
  });
});
