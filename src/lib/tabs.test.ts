/**
 * v0.3 多仓库会话的纯函数（T07 验收）+ v0.9 标签排序 / 关闭规则（T02 验收）。
 *
 * `neighborAfterClose` 三种情形：关中间 → 右邻居；关最后 → 左邻居；只 1 张 → null。
 * v0.9 追加：`visualOrder` / `zoneOf` / `closableToRight` / `closableOthers` /
 * `showsCloseButton` 与三个元数据归一化函数。
 */
import { describe, expect, it } from 'vitest';

import {
  busyVerb,
  closableOthers,
  closableToRight,
  defaultUi,
  EMPTY_BRANCHES,
  limitChars,
  MAX_ALIAS_CHARS,
  MAX_GROUPS,
  MAX_GROUP_CHARS,
  MAX_PIN,
  neighborAfterClose,
  normalizeAlias,
  normalizeGroups,
  normalizePin,
  normalizeTabGroup,
  pendingTabMeta,
  renumberPins,
  restorePatch,
  segmentsOf,
  showsCloseButton,
  snapshotUi,
  tabTitleMeta,
  visualOrder,
  zoneOf,
  type TabMetaLike,
  type UiSnapshot,
} from './tabs';

const TABS = ['D:/a', 'D:/b', 'D:/c'];

describe('defaultUi', () => {
  it('取 prefs.pushAfter 作默认值，其余全空', () => {
    const off = defaultUi({ pushAfter: false });
    expect(off).toEqual<UiSnapshot>({
      view: 'history',
      filter: null,
      q: '',
      sideQ: '',
      fileScope: null,
      commit: null,
      stash: null,
      file: null,
      msg: '',
      pushAfter: false,
    });
    expect(defaultUi({ pushAfter: true }).pushAfter).toBe(true);
  });
});

describe('snapshotUi / restorePatch', () => {
  it('把 activeFile 拍成 file，再还原成 activeFile（字段名不同但不丢信息）', () => {
    const snap = snapshotUi({
      view: 'changes',
      filter: { kind: 'local', name: 'main', hash: 'abc' },
      q: 'fix',
      sideQ: 'ota',
      fileScope: null,
      commit: 'c1',
      stash: 2,
      activeFile: 'src/a.ts',
      msg: 'feat: 草稿一字不差',
      pushAfter: false,
    });
    expect(snap.file).toBe('src/a.ts');
    expect(snap.msg).toBe('feat: 草稿一字不差');

    const patch = restorePatch(snap, true);
    expect(patch.activeFile).toBe('src/a.ts');
    expect(patch.view).toBe('changes');
    expect(patch.msg).toBe('feat: 草稿一字不差');
    // 偏好是唯一真相：快照里是 false，但恢复时以传入的最新偏好为准
    expect(patch.pushAfter).toBe(true);
    expect(restorePatch(snap, false).pushAfter).toBe(false);
    expect(patch.sideQ).toBe('ota');
  });
});

describe('neighborAfterClose', () => {
  it('关中间 → 激活右邻居', () => {
    expect(neighborAfterClose(TABS, 'D:/b', 'D:/b')).toBe('D:/c');
  });

  it('关最后一张 → 激活左邻居', () => {
    expect(neighborAfterClose(TABS, 'D:/c', 'D:/c')).toBe('D:/b');
  });

  it('只剩 1 张 → null（不关）', () => {
    expect(neighborAfterClose(['D:/a'], 'D:/a', 'D:/a')).toBeNull();
  });

  it('关的不是当前标签 → 当前标签不变', () => {
    expect(neighborAfterClose(TABS, 'D:/a', 'D:/c')).toBe('D:/c');
  });

  it('标签不存在 → null', () => {
    expect(neighborAfterClose(TABS, 'D:/zzz', 'D:/a')).toBeNull();
  });

  it('参数是**视觉顺序**：固定区在最前，关固定标签 → 右邻居不是 openTabs 里的下一个', () => {
    // openTabs = a,b,c；b 固定 → 视觉顺序 b,a,c
    const meta = { 'D:/b': { group: null, pin: 1 } } satisfies Record<string, TabMetaLike>;
    const visual = visualOrder(TABS, meta, []);
    expect(visual).toEqual(['D:/b', 'D:/a', 'D:/c']);
    expect(neighborAfterClose(visual, 'D:/b', 'D:/b')).toBe('D:/a');
  });
});

describe('tabTitleMeta / pendingTabMeta', () => {
  it('有改动 → dirty + 数量；无 status → 干净；元数据默认全 null', () => {
    expect(tabTitleMeta({ name: 'a', status: null })).toEqual({
      name: 'a',
      dirty: false,
      changeCount: 0,
      loaded: true,
      loading: false,
      stale: false,
      alias: null,
      group: null,
      pin: null,
    });
    const meta = tabTitleMeta({
      name: 'b',
      status: { changes: [], stagedCount: 0, unstagedCount: 0 },
    });
    expect(meta.dirty).toBe(false);
  });

  it('pendingTabMeta：未加载 + 元数据全 null', () => {
    expect(pendingTabMeta('x')).toEqual({
      name: 'x',
      dirty: false,
      changeCount: 0,
      loaded: false,
      loading: false,
      stale: false,
      alias: null,
      group: null,
      pin: null,
    });
  });

  it('EMPTY_BRANCHES 是共享常量（引用稳定）', () => {
    expect(EMPTY_BRANCHES.local).toEqual([]);
  });
});

/* ==================== v0.9 · 视觉顺序（PRD 4.3 五条用例逐条） ==================== */

/** 便捷构造 meta：`m({b: {pin: 1}})`。 */
function m(entries: Record<string, TabMetaLike>): Record<string, TabMetaLike> {
  return entries;
}

describe('visualOrder · PRD 4.3 五条用例', () => {
  it('用例 1：打开 a,b,c（都无分组未固定）→ a, b, c', () => {
    expect(visualOrder(TABS, m({}), [])).toEqual(['D:/a', 'D:/b', 'D:/c']);
  });

  it('用例 2：把 b 固定 → b, a, c', () => {
    expect(visualOrder(TABS, m({ 'D:/b': { group: null, pin: 1 } }), [])).toEqual([
      'D:/b',
      'D:/a',
      'D:/c',
    ]);
  });

  it('用例 3：再把 c 固定 → b, c, a（固定按固定先后；a 仍在未分组区）', () => {
    const meta = m({
      'D:/b': { group: null, pin: 1 },
      'D:/c': { group: null, pin: 2 },
    });
    expect(visualOrder(TABS, meta, [])).toEqual(['D:/b', 'D:/c', 'D:/a']);
  });

  it('用例 4：把 a 移入「前端」组，再打开 d 并移入「前端」→ b, c, a, d', () => {
    const openTabs = ['D:/a', 'D:/b', 'D:/c', 'D:/d'];
    const meta = m({
      'D:/a': { group: '前端', pin: null },
      'D:/b': { group: null, pin: 1 },
      'D:/c': { group: null, pin: 2 },
      'D:/d': { group: '前端', pin: null },
    });
    expect(visualOrder(openTabs, meta, ['前端'])).toEqual(['D:/b', 'D:/c', 'D:/a', 'D:/d']);
  });

  it('用例 5：取消固定 b → b 回到未分组区末尾：c, b, a, d', () => {
    const openTabs = ['D:/a', 'D:/b', 'D:/c', 'D:/d'];
    const meta = m({
      'D:/a': { group: '前端', pin: null },
      'D:/b': { group: null, pin: null },
      'D:/c': { group: null, pin: 1 },
      'D:/d': { group: '前端', pin: null },
    });
    expect(visualOrder(openTabs, meta, ['前端'])).toEqual(['D:/c', 'D:/b', 'D:/a', 'D:/d']);
  });
});

describe('visualOrder · 边界', () => {
  it('固定顺序按 pin 升序，不是 openTabs 序（先固定 c 再固定 a → c, a）', () => {
    const meta = m({
      'D:/a': { group: null, pin: 2 },
      'D:/c': { group: null, pin: 1 },
    });
    expect(visualOrder(TABS, meta, [])).toEqual(['D:/c', 'D:/a', 'D:/b']);
  });

  it('多个分组按 groups 创建顺序排，组内保持 openTabs 序', () => {
    const openTabs = ['D:/a', 'D:/b', 'D:/c', 'D:/d'];
    const meta = m({
      'D:/a': { group: '后端', pin: null },
      'D:/b': { group: '前端', pin: null },
      'D:/c': { group: '后端', pin: null },
      'D:/d': { group: null, pin: null },
    });
    // groups 里「前端」在前（先创建）→ 前端组先于后端组
    expect(visualOrder(openTabs, meta, ['前端', '后端'])).toEqual([
      'D:/d',
      'D:/b',
      'D:/a',
      'D:/c',
    ]);
  });

  it('固定标签脱离分组区（仍保留归属）', () => {
    const openTabs = ['D:/a', 'D:/b'];
    const meta = m({
      'D:/a': { group: '前端', pin: 1 },
      'D:/b': { group: '前端', pin: null },
    });
    expect(visualOrder(openTabs, meta, ['前端'])).toEqual(['D:/a', 'D:/b']);
  });

  it('分组名不在 groups 里（脏数据）→ 当未分组，标签不会消失', () => {
    const meta = m({ 'D:/a': { group: '幽灵组', pin: null } });
    expect(visualOrder(TABS, meta, [])).toEqual(['D:/a', 'D:/b', 'D:/c']);
  });

  it('meta 缺失的标签按未分组处理', () => {
    expect(visualOrder(['D:/x'], {}, [])).toEqual(['D:/x']);
  });
});

describe('zoneOf', () => {
  const groups = ['前端', '后端', '文档'];

  it('固定 → fixed（优先于分组）', () => {
    const meta = m({ 'D:/a': { group: '前端', pin: 1 } });
    expect(zoneOf('D:/a', meta, groups)).toEqual({ kind: 'fixed' });
  });

  it('无分组 / 分组不在列表 → ungrouped', () => {
    expect(zoneOf('D:/a', m({}), groups)).toEqual({ kind: 'ungrouped' });
    expect(zoneOf('D:/a', m({ 'D:/a': { group: '幽灵组', pin: null } }), groups)).toEqual({
      kind: 'ungrouped',
    });
  });

  it('分组 → color = groups.indexOf(name) % 6', () => {
    expect(zoneOf('D:/a', m({ 'D:/a': { group: '后端', pin: null } }), groups)).toEqual({
      kind: 'group',
      name: '后端',
      color: 1,
    });
    // 第 7 个分组循环复用第 1 个颜色（GRP-03③）
    const many = ['g0', 'g1', 'g2', 'g3', 'g4', 'g5', 'g6'];
    expect(zoneOf('D:/a', m({ 'D:/a': { group: 'g6', pin: null } }), many)).toEqual({
      kind: 'group',
      name: 'g6',
      color: 0,
    });
  });
});

/* ==================== v0.1.0 · 渲染分段（GRP-03 连块） ==================== */

describe('segmentsOf', () => {
  const groups = ['前端', '后端'];

  it('同组连续合成一段，散标签各自成段', () => {
    const meta = m({
      'D:/a': { group: '前端', pin: null },
      'D:/b': { group: '前端', pin: null },
      'D:/c': { group: null, pin: null },
      'D:/d': { group: '后端', pin: null },
    });
    expect(segmentsOf(['D:/a', 'D:/b', 'D:/c', 'D:/d'], meta, groups)).toEqual([
      { kind: 'group', name: '前端', color: 0, paths: ['D:/a', 'D:/b'] },
      { kind: 'solo', path: 'D:/c' },
      { kind: 'group', name: '后端', color: 1, paths: ['D:/d'] },
    ]);
  });

  it('单标签的分组也是一段（连块能画成圆角胶囊）', () => {
    const meta = m({ 'D:/a': { group: '前端', pin: null } });
    expect(segmentsOf(['D:/a'], meta, groups)).toEqual([
      { kind: 'group', name: '前端', color: 0, paths: ['D:/a'] },
    ]);
  });

  it('同名组被隔开时各自成段 —— 只合并**相邻**同名，不跨段聚合', () => {
    // 真实顺序里不会出现（同组天然连续），这里守的是「函数不偷偷重排」
    const meta = m({
      'D:/a': { group: '前端', pin: null },
      'D:/b': { group: null, pin: null },
      'D:/c': { group: '前端', pin: null },
    });
    expect(segmentsOf(['D:/a', 'D:/b', 'D:/c'], meta, groups)).toEqual([
      { kind: 'group', name: '前端', color: 0, paths: ['D:/a'] },
      { kind: 'solo', path: 'D:/b' },
      { kind: 'group', name: '前端', color: 0, paths: ['D:/c'] },
    ]);
  });

  it('分组名不在 groups（脏数据）→ 散标签，不从标签条上消失', () => {
    const meta = m({ 'D:/a': { group: '幽灵组', pin: null } });
    expect(segmentsOf(['D:/a'], meta, groups)).toEqual([{ kind: 'solo', path: 'D:/a' }]);
  });

  it('空输入 → 空分段', () => {
    expect(segmentsOf([], {}, groups)).toEqual([]);
  });
});

/* ==================== v0.9 · 关闭族（CLS-02/03/04、PIN-03） ==================== */

describe('closableToRight', () => {
  const meta = m({
    'D:/b': { group: null, pin: 1 },
    'D:/d': { group: null, pin: 2 },
  });
  const openTabs = ['D:/a', 'D:/b', 'D:/c', 'D:/d', 'D:/e'];
  // 视觉顺序：固定区 b,d → 未分组 a,c,e
  const visual = visualOrder(openTabs, meta, []);

  it('按视觉顺序取右侧，且排除固定标签', () => {
    expect(visual).toEqual(['D:/b', 'D:/d', 'D:/a', 'D:/c', 'D:/e']);
    expect(closableToRight(visual, 'D:/a', meta)).toEqual(['D:/c', 'D:/e']);
    // 在固定的 b 上：右侧是 d(固定)、a、c、e → 只剩 a、c、e
    expect(closableToRight(visual, 'D:/b', meta)).toEqual(['D:/a', 'D:/c', 'D:/e']);
  });

  it('右键最右一张 → 空数组（UI 据此禁用）', () => {
    expect(closableToRight(visual, 'D:/e', meta)).toEqual([]);
  });

  it('右侧只有固定标签 → 空数组', () => {
    expect(closableToRight(['D:/a', 'D:/b'], 'D:/a', m({ 'D:/b': { group: null, pin: 1 } }))).toEqual(
      [],
    );
  });

  it('标签不存在 → 空数组', () => {
    expect(closableToRight(visual, 'D:/zzz', meta)).toEqual([]);
  });
});

describe('closableOthers', () => {
  const meta = m({
    'D:/b': { group: null, pin: 1 },
    'D:/e': { group: null, pin: 2 },
  });
  const openTabs = ['D:/a', 'D:/b', 'D:/c', 'D:/d', 'D:/e'];

  it('排除目标与所有固定标签', () => {
    expect(closableOthers(openTabs, 'D:/a', meta)).toEqual(['D:/c', 'D:/d']);
  });

  it('目标本身是固定标签 → 固定标签仍全部保留', () => {
    expect(closableOthers(openTabs, 'D:/b', meta)).toEqual(['D:/a', 'D:/c', 'D:/d']);
  });

  it('只有一张标签 → 空数组（不会把自己关掉）', () => {
    expect(closableOthers(['D:/a'], 'D:/a', m({}))).toEqual([]);
  });
});

describe('showsCloseButton（v0.3.18 新契约：非固定即渲染）', () => {
  it('未固定 → 恒渲染，与标签数量无关（只剩 1 张也要能关掉它）', () => {
    expect(showsCloseButton(1, null)).toBe(true);
    expect(showsCloseButton(2, null)).toBe(true);
    expect(showsCloseButton(12, null)).toBe(true);
  });

  it('固定标签永不渲染（无论几张）', () => {
    expect(showsCloseButton(1, 1)).toBe(false);
    expect(showsCloseButton(2, 1)).toBe(false);
    expect(showsCloseButton(5, 3)).toBe(false);
  });

  it('四象限里只有「固定 → 无 ×」这一条为 false', () => {
    const quadrants: [number, number | null, boolean][] = [
      [1, null, true],
      [2, null, true],
      [1, 1, false],
      [2, 1, false],
    ];
    for (const [count, pin, expected] of quadrants) {
      expect(showsCloseButton(count, pin), `length=${count} pin=${String(pin)}`).toBe(expected);
    }
  });
});

/* ==================== v0.9 · 元数据归一化（与 Rust 同表） ==================== */

describe('normalizeAlias', () => {
  it('trim + 空串归 null + 非字符串归 null', () => {
    expect(normalizeAlias('  payment-api  ')).toBe('payment-api');
    expect(normalizeAlias('   ')).toBeNull();
    expect(normalizeAlias(null)).toBeNull();
    expect(normalizeAlias(42)).toBeNull();
    expect(normalizeAlias(undefined)).toBeNull();
  });

  it('去 U+FEFF 但保留 U+0085（与 Rust trim_label 逐字符对齐）', () => {
    // JS 的 trim() 会去 BOM、保留 NEL；Rust 的 is_whitespace() 正好相反。
    // 两侧统一成「去空白 + FEFF，不去 NEL」，否则同一份文案两端算出不同结果。
    expect(normalizeAlias('\uFEFF  payment-api \uFEFF')).toBe('payment-api');
    expect(normalizeAlias('\u0085alias')).toBe('\u0085alias');
  });

  it('按字符截 20（中文不会被砍半个）', () => {
    expect(normalizeAlias('a'.repeat(MAX_ALIAS_CHARS + 1))).toBe('a'.repeat(MAX_ALIAS_CHARS));
    const han = '别'.repeat(MAX_ALIAS_CHARS + 1);
    expect(normalizeAlias(han)).toBe('别'.repeat(MAX_ALIAS_CHARS));
    expect(normalizeAlias('别名' + 'a'.repeat(MAX_ALIAS_CHARS + 3))).toBe(
      '别名' + 'a'.repeat(MAX_ALIAS_CHARS - 2),
    );
  });
});

describe('busyVerb（关闭族文案的唯一实现）', () => {
  it('去掉「中…」后缀，拼得进「这个仓库正在 X，完成后再关闭」', () => {
    expect(busyVerb('拉取中…')).toBe('拉取');
    expect(busyVerb('推送中…')).toBe('推送');
    expect(busyVerb('处理中…')).toBe('处理');
    // 全部被剥光时原样返回，不能变成空串（否则文案读不通）
    expect(busyVerb('…')).toBe('…');
  });

  it('v0.3.1 之后的无省略号写法同样剥得掉（`busy.label` 已改成「拉取中」）', () => {
    // 上面那组是向后兼容：历史会话 / 旧快照里可能残留带 `…` 的值，不能被读成「拉取中」
    expect(busyVerb('拉取中')).toBe('拉取');
    expect(busyVerb('推送中')).toBe('推送');
    // `Toolbar` 的拉取主按钮现在直接显示 `busy.label`；`获取更新` 那条也会走到这里
    expect(busyVerb('更新中')).toBe('更新');
  });
});

describe('limitChars（输入框按码点裁剪）', () => {
  it('emoji 算 1 个码点（HTML maxlength 会算 2）', () => {
    const emoji = '😀'.repeat(21);
    expect(Array.from(limitChars(emoji, MAX_ALIAS_CHARS))).toHaveLength(MAX_ALIAS_CHARS);
    // 20 个 emoji 原样保留
    expect(limitChars('😀'.repeat(20), MAX_ALIAS_CHARS)).toBe('😀'.repeat(20));
    expect(limitChars('short', MAX_ALIAS_CHARS)).toBe('short');
  });
});

describe('normalizeGroups', () => {
  it('trim / 丢空 / 忽略大小写去重保留首次拼写 / 截 16 字符', () => {
    expect(
      normalizeGroups(['  前端  ', '', '   ', 'FrontEnd', 'frontend', 'verylonggroupname12345', 42]),
    ).toEqual(['前端', 'FrontEnd', 'verylonggroupnam']);
  });

  it('总上限 24', () => {
    const many = Array.from({ length: MAX_GROUPS + 5 }, (_, index) => `g${index}`);
    expect(normalizeGroups(many)).toHaveLength(MAX_GROUPS);
  });

  it('不是数组 → 空列表（结构坏了当空，不猜）', () => {
    expect(normalizeGroups('oops')).toEqual([]);
    expect(normalizeGroups(null)).toEqual([]);
    expect(normalizeGroups(undefined)).toEqual([]);
  });

  it('每项长度上限 16 字符', () => {
    expect(normalizeGroups(['x'.repeat(MAX_GROUP_CHARS + 5)])[0]).toHaveLength(MAX_GROUP_CHARS);
  });
});

describe('normalizeTabGroup', () => {
  it('孤儿分组补登记到末尾，并用登记的拼写', () => {
    const groups = ['FrontEnd'];
    expect(normalizeTabGroup('  frontend ', groups)).toBe('FrontEnd');
    expect(groups).toEqual(['FrontEnd']);

    const empty: string[] = [];
    expect(normalizeTabGroup('后端', empty)).toBe('后端');
    expect(empty).toEqual(['后端']);
  });

  it('空 / 非字符串 → null，不产生分组', () => {
    const groups: string[] = [];
    expect(normalizeTabGroup('   ', groups)).toBeNull();
    expect(normalizeTabGroup(null, groups)).toBeNull();
    expect(groups).toEqual([]);
  });

  it('分组已满 24 → 不登记，归属置 null', () => {
    const groups = Array.from({ length: MAX_GROUPS }, (_, index) => `g${index}`);
    expect(normalizeTabGroup('extra', groups)).toBeNull();
    expect(groups).toHaveLength(MAX_GROUPS);
  });
});

describe('renumberPins', () => {
  it('按 (pin 升序, 原序) 重编号 1..n，未固定保持 null', () => {
    expect(renumberPins([5, 5, null])).toEqual([1, 2, null]);
    expect(renumberPins([3, 1, 3, null])).toEqual([2, 1, 3, null]);
  });

  it('非法值（0 / 负数 / 小数 / NaN）落成 null', () => {
    expect(renumberPins([0, -2, 1.5, Number.NaN, 2])).toEqual([null, null, null, null, 1]);
  });

  it('全部未固定 → 全 null', () => {
    expect(renumberPins([null, null])).toEqual([null, null]);
  });

  it('幂等：再跑一遍结果不变', () => {
    const once = renumberPins([4, 9, null, 4]);
    expect(renumberPins(once)).toEqual(once);
  });

  it('超大 pin（1e21 / 1e10）clamp 到 u32 上限 → 相等时按原序（与 Rust 同口径）', () => {
    // 不 clamp 的话这两个值排序结果与 Rust 的 `u32::MAX` 不一致，
    // 同一份 prefs.json 在两端会排出两种标签顺序。
    expect(renumberPins([1e21, 1e10, 1.0, 1e2, 1.5])).toEqual([3, 4, 1, 2, null]);
  });
});

describe('normalizePin（与 Rust de_lenient_pin 同口径）', () => {
  it('只接受有限、整数值、≥1 的 number，并 clamp 到 u32 上限', () => {
    expect(normalizePin(1)).toBe(1);
    expect(normalizePin(1.0)).toBe(1); // JSON 里写 1.0 解析出来就是 1
    expect(normalizePin(1e2)).toBe(100);
    expect(normalizePin(1e21)).toBe(MAX_PIN);
    expect(normalizePin(Number.MAX_SAFE_INTEGER)).toBe(MAX_PIN);
  });

  it('0 / 负数 / 小数 / NaN / Infinity / 非数字 → null', () => {
    expect(normalizePin(0)).toBeNull();
    expect(normalizePin(-3)).toBeNull();
    expect(normalizePin(1.5)).toBeNull();
    expect(normalizePin(Number.NaN)).toBeNull();
    expect(normalizePin(Number.POSITIVE_INFINITY)).toBeNull();
    expect(normalizePin('1')).toBeNull();
    expect(normalizePin(null)).toBeNull();
  });
});
