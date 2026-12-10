// @vitest-environment jsdom
/**
 * v0.3 偏好层（`zgit.prefs.v1` 是唯一权威）。
 *
 * 覆盖架构文档 §5.2 / T07 验收的四条 + 一条写后读一致：
 * ① 空 localStorage → 全默认；② 非法 JSON → 默认且不抛；③ 已删字段（v0.3.17 的
 * `density` / `refLimit`）被静默忽略；④ `cols.desc: 100` → 丢弃（自动）；⑤ 写后读一致。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PLATFORM } from './platform';
import {
  COL_DEFAULT,
  DEFAULT_PREFS,
  META_COL_W,
  PANE_MAX,
  PANE_MIN,
  PREF_KEY,
  THEME_MIRROR_KEY,
  clampPaneWidth,
  applyPrefsToDom,
  cloneDefaults,
  loadUiPrefs,
  resolveTheme,
  sanitizePrefs,
  saveUiPrefs,
  subscribeCrossWindowPrefs,
  subscribeSystemTheme,
} from './prefs';

beforeEach(() => {
  localStorage.clear();
  document.body.className = '';
  document.documentElement.removeAttribute('data-theme');
});

describe('loadUiPrefs / sanitizePrefs', () => {
  it('① 空 localStorage → 全默认', () => {
    expect(loadUiPrefs()).toEqual(DEFAULT_PREFS);
  });

  it('② 非法 JSON → 默认且不抛', () => {
    localStorage.setItem(PREF_KEY, '{ this is not json');
    expect(() => loadUiPrefs()).not.toThrow();
    expect(loadUiPrefs()).toEqual(DEFAULT_PREFS);
  });

  it('②`v` 不是 1 → 整体回默认', () => {
    localStorage.setItem(PREF_KEY, JSON.stringify({ v: 2, theme: 'light' }));
    // v0.3.9（计划第 11 条）：默认主题从 'dark' 改成 'auto'（跟随系统）
    expect(loadUiPrefs().theme).toBe('auto');
  });

  it('③ gitPath 只认字符串，其它类型回落空串（= 走 PATH）', () => {
    // v0.3.9（计划第 9 条）：手改坏的 prefs 不能让整份回默认，只丢这一个字段
    expect(sanitizePrefs({ v: 1, gitPath: 'D:/Git/cmd/git.exe' }).gitPath).toBe('D:/Git/cmd/git.exe');
    expect(sanitizePrefs({ v: 1, gitPath: 123 }).gitPath).toBe('');
    expect(sanitizePrefs({ v: 1, gitPath: null }).gitPath).toBe('');
    expect(sanitizePrefs({ v: 1 }).gitPath).toBe('');
  });

  it('③ 已删的两个设置项（density / refLimit）出现在老 JSON 里时被静默忽略', () => {
    /*
     * v0.3.17：这两项连同设置页那两行一起去掉了。判别标准只有一条 ——
     * **老 prefs.json / localStorage 不能让应用炸、也不能把它们写回来**：
     * `sanitizePrefs` 只读白名单里的键，多出来的键既不报错也不进返回值。
     */
    const prefs = sanitizePrefs({ v: 1, density: 'compact', refLimit: 9 });
    expect('density' in prefs).toBe(false);
    expect('refLimit' in prefs).toBe(false);
    // 关键：不能被「顺手写成默认值」—— 写回来就等于又有了一个隐形字段
    expect(Object.keys(prefs)).not.toContain('density');
    expect(Object.keys(prefs)).not.toContain('refLimit');
    // 同一次调用里其它字段照旧生效
    expect(sanitizePrefs({ v: 1, density: 'compact', theme: 'warm' }).theme).toBe('warm');
  });

  it('③-2 一份 v0.3.16 现场形状的老 prefs.json 整份过一遍：不炸、旧键消失、其余原样', () => {
    /*
     * 与上一条的区别：这条用的是**用户机器上真实的那种整份 JSON**（工具路径、列宽、
     * 树视图开关、排序全都有），走 `loadUiPrefs` 的完整读取链路。
     * 期望：不抛、`density` / `refLimit` 不出现，用户改过的每一项都还在。
     */
    const legacy = {
      v: 1,
      theme: 'light',
      density: 'compact',
      time: 'absolute',
      refLimit: 3,
      pushAfter: true,
      editor: 'vscode',
      editorPath: 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd',
      filesMgr: 'explorer',
      filesMgrPath: 'C:\\Windows\\explorer.exe',
      shell: 'cmd',
      shellPath: 'C:\\Windows\\System32\\cmd.exe',
      sshKey: 'C:\\Users\\me\\.ssh\\id_ed25519',
      gitPath: '',
      changeTreeUnstaged: true,
      changeTreeStaged: false,
      sort: { tags: 'name-asc', stash: 'time-desc' },
      cols: { hash: 120, author: 130, desc: 420 },
    };
    localStorage.setItem(PREF_KEY, JSON.stringify(legacy));
    expect(() => loadUiPrefs()).not.toThrow();

    const prefs = loadUiPrefs();
    expect('density' in prefs).toBe(false);
    expect('refLimit' in prefs).toBe(false);
    // 用户自己的每一项都在（主题 / 时间 / 推送 / 密钥 / 树视图 / 排序 / 列宽 desc）
    expect(prefs.theme).toBe('light');
    expect(prefs.time).toBe('absolute');
    expect(prefs.pushAfter).toBe(true);
    expect(prefs.sshKey).toBe('C:\\Users\\me\\.ssh\\id_ed25519');
    expect(prefs.changeTreeUnstaged).toBe(true);
    expect(prefs.sort).toEqual({ tags: 'name-asc', stash: 'time-desc' });
    expect(prefs.cols).toEqual({ hash: 120, author: 130, time: META_COL_W, desc: 420 });
  });

  /*
   * v0.3.9（计划第 10 条 · QA 补）：`pushAfter` 的出厂默认从 true 改成 false。
   *
   * 改默认值最容易伤到存量用户：他们 `localStorage` 里那条**明确写过**的 `true`
   * 不能被新默认值覆盖（那等于替用户关掉他自己开的功能）。判据是 `typeof === boolean`
   * 优先，只有在**缺字段**时才落新默认值 —— 这条用例把两侧都钉住。
   */
  it('④ pushAfter：存量 true 不被新默认值覆盖，缺字段才用新默认 false', () => {
    expect(sanitizePrefs({ v: 1, pushAfter: true }).pushAfter).toBe(true);
    expect(sanitizePrefs({ v: 1, pushAfter: false }).pushAfter).toBe(false);
    expect(sanitizePrefs({ v: 1 }).pushAfter).toBe(false);
    // 类型坏了同样落默认值（不能让 'true' 字符串混进去）
    expect(sanitizePrefs({ v: 1, pushAfter: 'true' }).pushAfter).toBe(false);

    // 走一遍完整的存取：老用户那份带 pushAfter:true 的偏好回读后仍是 true
    localStorage.setItem(PREF_KEY, JSON.stringify({ v: 1, pushAfter: true }));
    expect(loadUiPrefs().pushAfter).toBe(true);
    localStorage.removeItem(PREF_KEY);
    expect(loadUiPrefs().pushAfter).toBe(false);
  });

  it('④ cols.desc 过小（100）→ 丢弃（视为自动）', () => {
    const prefs = sanitizePrefs({ v: 1, cols: { desc: 100, hash: 120, author: 130 } });
    expect(prefs.cols.desc).toBeUndefined();
    expect(prefs.cols.hash).toBe(120);
    expect(prefs.cols.author).toBe(130);
  });

  it('cols 小于最小值 → 回默认', () => {
    const prefs = sanitizePrefs({ v: 1, cols: { hash: 10, author: 20 } });
    expect(prefs.cols.hash).toBe(COL_DEFAULT.hash);
    expect(prefs.cols.author).toBe(COL_DEFAULT.author);
  });

  it('旧出厂列宽（92 / 110）→ 跟新默认走（用户没拖过，不该被旧值钉住）', () => {
    const prefs = sanitizePrefs({ v: 1, cols: { hash: 92, author: 110 } });
    expect(prefs.cols.hash).toBe(COL_DEFAULT.hash);
    expect(prefs.cols.author).toBe(COL_DEFAULT.author);
    // 只迁移到旧出厂值；拖出来的其它值必须原样保留
    const custom = sanitizePrefs({ v: 1, cols: { hash: 93, author: 111 } }).cols;
    expect(custom.hash).toBe(93);
    expect(custom.author).toBe(111);
  });

  it('三列元数据的出厂宽度是同一个数（哈希 / 作者 / 时间）', () => {
    expect(COL_DEFAULT.hash).toBe(META_COL_W);
    expect(COL_DEFAULT.author).toBe(META_COL_W);
    expect(sanitizePrefs({ v: 1 }).cols.hash).toBe(sanitizePrefs({ v: 1 }).cols.author);
  });

  it('cols.graph：合法值保留，过小丢弃（回 CSS 兜底），过大钳到 320', () => {
    expect(sanitizePrefs({ v: 1, cols: { graph: 90 } }).cols.graph).toBe(90);
    expect(sanitizePrefs({ v: 1, cols: { graph: 20 } }).cols.graph).toBeUndefined();
    expect(sanitizePrefs({ v: 1, cols: { graph: 9999 } }).cols.graph).toBe(320);
    // 老 prefs 没有 graph 字段 → 不写（走 CSS 66px）
    expect(sanitizePrefs({ v: 1, cols: { hash: 120, author: 130 } }).cols.graph).toBeUndefined();
  });

  it('未知工具 key → 回默认程序与默认路径', () => {
    // 显式传 windows：这条断言依赖 Windows 的默认表（`code.cmd`），
    // 不能让它在 mac 的 CI 机器上因为 jsdom UA 变化而失效
    const prefs = sanitizePrefs({ v: 1, editor: 'nowhere', shell: 'nope', filesMgr: 'x' }, 'windows');
    expect(prefs.editor).toBe('vscode');
    expect(prefs.editorPath).toContain('code.cmd');
    expect(prefs.shell).toBe('cmd');
    expect(prefs.filesMgr).toBe('explorer');
  });

  it('⑤ 写后读一致', () => {
    // v0.3.17：用仍在的几个字段做「往返」（density / refLimit 已删，别再拿它们当样本）
    const next = { ...cloneDefaults(), theme: 'light' as const, time: 'absolute' as const };
    saveUiPrefs(next);
    expect(loadUiPrefs()).toEqual(next);
  });

  it('saveUiPrefs 在不可写时不抛（隐私模式）', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(() => saveUiPrefs(DEFAULT_PREFS)).not.toThrow();
    spy.mockRestore();
  });
});

describe('跨平台偏好迁移（v0.8）', () => {
  /** 一份典型的 Windows 老偏好：用户在 Windows 上用过一段时间后写的 localStorage。 */
  const WIN_PREFS = {
    v: 1,
    theme: 'light',
    density: 'compact',
    editor: 'vscode',
    editorPath: 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd',
    filesMgr: 'explorer',
    filesMgrPath: 'C:\\Windows\\explorer.exe',
    shell: 'cmd',
    shellPath: 'C:\\Windows\\System32\\cmd.exe',
  };

  it('Windows 老 prefs 在 mac 上打开 → key 换成 mac 默认项，路径不再含 C:\\', () => {
    const prefs = sanitizePrefs(WIN_PREFS, 'mac');
    expect(prefs.shell).toBe('terminal');
    expect(prefs.filesMgr).toBe('finder');
    expect(prefs.shellPath).toBe('');
    expect(prefs.filesMgrPath).toBe('');
    expect(prefs.editor).toBe('vscode');
    expect(prefs.editorPath).toBe('/Applications/Visual Studio Code.app');
    for (const path of [prefs.editorPath, prefs.filesMgrPath, prefs.shellPath]) {
      expect(path).not.toContain('C:\\');
    }
    // 迁移只碰工具三项：主题这些用户资产不能被牵连
    expect(prefs.theme).toBe('light');
    // v0.3.17：老 JSON 里的 density 已经不再有对应字段（被忽略，不会回写默认值）
    expect('density' in prefs).toBe(false);
  });

  it('mac 老 prefs 在 Windows 上打开 → 回到 cmd / explorer', () => {
    const macPrefs = {
      v: 1,
      editor: 'vscode',
      editorPath: '/Applications/Visual Studio Code.app',
      filesMgr: 'finder',
      filesMgrPath: '',
      shell: 'terminal',
      shellPath: '',
    };
    const prefs = sanitizePrefs(macPrefs, 'windows');
    expect(prefs.shell).toBe('cmd');
    expect(prefs.shellPath).toContain('cmd.exe');
    expect(prefs.filesMgr).toBe('explorer');
    expect(prefs.filesMgrPath).toContain('explorer.exe');
    expect(prefs.editorPath).toContain('code.cmd');
  });

  it('key 合法但路径是别平台形态 → 只重置路径，保留用户的程序选择', () => {
    const prefs = sanitizePrefs(
      { v: 1, editor: 'sublime', editorPath: 'C:\\Program Files\\Sublime Text\\sublime_text.exe' },
      'mac',
    );
    expect(prefs.editor).toBe('sublime');
    expect(prefs.editorPath).toBe('/Applications/Sublime Text.app');
  });

  it('同平台手填的非默认路径 → 路径原样保留，但改判「自定义」（v1.3）', () => {
    /*
     * v1.3 之前这里断言 `editor` 仍是 `vscode`。新规则下「预设」的语义变成
     * 「用它装在该在的地方」—— 设置页里预设态**不许改路径**，所以
     * 「preset + 非标准路径」这个组合必须落到 `custom`：
     * 用户的行为一点不变（还是那个 `/opt/homebrew/bin/code`），
     * 只是下拉里从「Visual Studio Code」变成「自定义」。
     */
    const prefs = sanitizePrefs({ v: 1, editor: 'vscode', editorPath: '/opt/homebrew/bin/code' }, 'mac');
    expect(prefs.editor).toBe('custom');
    expect(prefs.editorPath).toBe('/opt/homebrew/bin/code');
  });

  it('预设 + 标准候选路径（含 alt 里的备选位置）→ 保留预设，不改判自定义', () => {
    // ALT：mac 的 `%HOME%/Applications/...` 是候选表里的第二条，也算「装在该在的地方」
    const prefs = sanitizePrefs(
      { v: 1, editor: 'vscode', editorPath: '/Users/zhang/Applications/Visual Studio Code.app' },
      'mac',
    );
    expect(prefs.editor).toBe('vscode');
    expect(prefs.editorPath).toBe('/Users/zhang/Applications/Visual Studio Code.app');
  });

  it('空串路径（= 系统默认程序）不算外来路径，不会被改写', () => {
    const prefs = sanitizePrefs({ v: 1, filesMgr: 'finder', filesMgrPath: '' }, 'mac');
    expect(prefs.filesMgr).toBe('finder');
    expect(prefs.filesMgrPath).toBe('');
  });

  it('自定义档缺少路径字段 → 留空，**不**回填表里第一项（v1.3.1）', () => {
    /*
     * 这条断言在 v1.3.1 之前是「回填默认路径」—— 那是**在钉一个 Bug**：
     * `defaultPathOf(kind, 'custom')` = `progOf(list, 'custom').p`，找不到 key 就兜底到
     * 表里第一项，于是 `{editor:'custom'}`（老版本没存过路径 / 手改坏）在 mac 上会变成
     * `/Applications/Visual Studio Code.app` —— 一个用户从没选过的路径，还带着 VS Code 的名字
     * 冒进提示气泡 / toast。
     *
     * 现在留空：自定义档本来就没有「默认路径」可回填（同「别平台形态」那条的口径），
     * 留空则前端提示重选，用户不会再被一个假路径骗。key 仍是 `custom`，用户的选择不丢。
     */
    const onMac = sanitizePrefs({ v: 1, editor: 'custom' }, 'mac');
    expect(onMac.editor).toBe('custom');
    expect(onMac.editorPath).toBe('');

    const onWin = sanitizePrefs({ v: 1, editor: 'custom' }, 'windows');
    expect(onWin.editor).toBe('custom');
    expect(onWin.editorPath).toBe('');

    // 三类工具一致（filesMgr / shell 也有 custom 档）
    expect(sanitizePrefs({ v: 1, filesMgr: 'custom' }, 'mac').filesMgrPath).toBe('');
    expect(sanitizePrefs({ v: 1, shell: 'custom' }, 'windows').shellPath).toBe('');
  });

  it('自定义档带着合法路径 → 原样保留（改缺路径那条不能顺手改过头）', () => {
    const win = 'D:\\App\\CodeBuddy\\CodeBuddy.exe';
    const onWin = sanitizePrefs({ v: 1, editor: 'custom', editorPath: win }, 'windows');
    expect(onWin.editor).toBe('custom');
    expect(onWin.editorPath).toBe(win);

    const mac = '/opt/homebrew/bin/code';
    const onMac = sanitizePrefs({ v: 1, editor: 'custom', editorPath: mac }, 'mac');
    expect(onMac.editor).toBe('custom');
    expect(onMac.editorPath).toBe(mac);
  });

  it('cloneDefaults 与 DEFAULT_PREFS 都按当前平台生成', () => {
    expect(cloneDefaults('mac').shell).toBe('terminal');
    expect(cloneDefaults('mac').filesMgr).toBe('finder');
    expect(cloneDefaults('windows').shell).toBe('cmd');
    expect(DEFAULT_PREFS).toEqual(cloneDefaults(PLATFORM));
  });

  it('cloneDefaults 的 cols 是独立对象（两个平台都一样）', () => {
    const left = cloneDefaults('mac');
    const right = cloneDefaults('mac');
    left.cols.hash = 1;
    expect(right.cols.hash).toBe(COL_DEFAULT.hash);
  });
});

describe('resolveTheme / applyPrefsToDom / subscribeSystemTheme', () => {
  it('auto 跟随系统，dark/light 直接返回', () => {
    expect(resolveTheme('auto', true)).toBe('dark');
    expect(resolveTheme('auto', false)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
  });

  it('applyPrefsToDom 只写 data-theme + 主题镜像（v0.3.17 起不再碰 body 的类）', () => {
    applyPrefsToDom(DEFAULT_PREFS, 'light');
    expect(document.documentElement.dataset['theme']).toBe('light');
    expect(localStorage.getItem(THEME_MIRROR_KEY)).toBe('light');
    /*
     * 密度设置删掉后，`body.is-compact` 这一档不能再回来 —— 它现在既不该被加上，
     * 也不该被清掉别人写的类（这里先手写一个探针类：同一次调用里不能被动到）。
     */
    expect(document.body.classList.contains('is-compact')).toBe(false);
    document.body.classList.add('probe-keep');
    applyPrefsToDom(DEFAULT_PREFS, 'dark');
    expect(document.body.classList.contains('probe-keep')).toBe(true);
    document.body.classList.remove('probe-keep');
  });

  it('subscribeSystemTheme 返回可用的取消订阅函数', () => {
    const unsubscribe = subscribeSystemTheme(() => undefined);
    expect(typeof unsubscribe).toBe('function');
    expect(() => unsubscribe()).not.toThrow();
  });
});

describe('sshKey（v0.6）', () => {
  it('默认是空串 = 用系统 ~/.ssh 的默认查找', () => {
    expect(DEFAULT_PREFS.sshKey).toBe('');
    expect(loadUiPrefs().sshKey).toBe('');
  });

  it('字符串原样保留（反斜杠路径不在这里改写，后端归一化）', () => {
    const prefs = sanitizePrefs({ ...cloneDefaults(), sshKey: 'C:\\Users\\me\\.ssh\\id_ed25519' });
    expect(prefs.sshKey).toBe('C:\\Users\\me\\.ssh\\id_ed25519');
  });

  it('非字符串 → 回默认（空串），不影响其它字段', () => {
    const prefs = sanitizePrefs({ ...cloneDefaults(), sshKey: 42, theme: 'warm' });
    expect(prefs.sshKey).toBe('');
    expect(prefs.theme).toBe('warm');
  });
});

describe('主题四态（2026-11-10 新增「暖沙」）', () => {
  it('warm 是合法值，不能被归一化回 dark', () => {
    const prefs = sanitizePrefs({ ...cloneDefaults(), theme: 'warm' });
    expect(prefs.theme).toBe('warm');
  });

  it('resolveTheme 对 warm 原样返回（不是只有 auto 才走系统）', () => {
    expect(resolveTheme('warm', false)).toBe('warm');
    expect(resolveTheme('warm', true)).toBe('warm');
    // auto 仍然只落成 dark / light —— 系统没有「暖色模式」这一说
    expect(resolveTheme('auto', false)).toBe('light');
    expect(resolveTheme('auto', true)).toBe('dark');
  });

  it('非法主题值回默认，不会把界面卡在无 `data-theme` 的状态', () => {
    expect(sanitizePrefs({ ...cloneDefaults(), theme: 'sepia' }).theme).toBe(DEFAULT_PREFS.theme);
  });

  it('applyPrefsToDom 把 warm 写进 data-theme（CSS 靠它选中暖沙那一段）', () => {
    applyPrefsToDom(cloneDefaults(), 'warm');
    expect(document.documentElement.dataset['theme']).toBe('warm');
    expect(localStorage.getItem(THEME_MIRROR_KEY)).toBe('warm');
  });
});

describe('变更区树视图两个开关（v0.3.1）', () => {
  it('默认都是 false（平铺），且 v 仍是 1', () => {
    expect(DEFAULT_PREFS.changeTreeUnstaged).toBe(false);
    expect(DEFAULT_PREFS.changeTreeStaged).toBe(false);
    expect(DEFAULT_PREFS.v).toBe(1);
  });

  it('老 JSON 缺这两个字段 → false（不升 schema 版本，也就不会清掉主题 / 列宽）', () => {
    const legacy = {
      v: 1,
      theme: 'light',
      density: 'compact',
      time: 'absolute',
      refLimit: 3,
      pushAfter: false,
      editor: 'code',
      editorPath: '/usr/bin/code',
      filesMgr: 'explorer',
      filesMgrPath: 'C:\\Windows\\explorer.exe',
      shell: 'cmd',
      shellPath: 'C:\\Windows\\system32\\cmd.exe',
      sshKey: '',
      cols: { hash: 80, author: 80, time: 80 },
    };
    const prefs = sanitizePrefs(legacy, PLATFORM);
    expect(prefs.changeTreeUnstaged).toBe(false);
    expect(prefs.changeTreeStaged).toBe(false);
    // 其它字段一个都不能丢
    expect(prefs.theme).toBe('light');
    expect(prefs.time).toBe('absolute');
    /*
     * v0.3.17：这份老 JSON 里还带着已删的 density / refLimit —— 它们必须被**忽略**
     * （既不报错、也不出现在返回值里），其余字段照旧迁移。这正是「老 prefs.json
     * 不需要手工清」的证据。
     */
    expect('density' in prefs).toBe(false);
    expect('refLimit' in prefs).toBe(false);
  });

  it('非布尔 → false，且两个键各自独立（上树下平铺是合法组合）', () => {
    const prefs = sanitizePrefs({
      ...cloneDefaults(),
      changeTreeUnstaged: 'yes',
      changeTreeStaged: true,
    });
    expect(prefs.changeTreeUnstaged).toBe(false);
    expect(prefs.changeTreeStaged).toBe(true);
  });

  it('写盘后能读回来（两个开关一起持久化）', () => {
    saveUiPrefs({ ...cloneDefaults(), changeTreeUnstaged: true, changeTreeStaged: true });
    const loaded = loadUiPrefs();
    expect(loaded.changeTreeUnstaged).toBe(true);
    expect(loaded.changeTreeStaged).toBe(true);
  });
});

describe('subscribeCrossWindowPrefs（v0.7 跨窗口）', () => {
  /** 模拟「别的 WebView 写完了 localStorage」——`storage` 事件只会打到别的文档。 */
  function fireStorage(key: string | null): void {
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: localStorage.getItem(PREF_KEY) }));
  }

  it('权威键被改 → 回调拿到校验后的偏好 + 解析后的主题', () => {
    const seen: Array<[string, string]> = [];
    const unsubscribe = subscribeCrossWindowPrefs((prefs, resolved) => {
      seen.push([prefs.theme, resolved]);
    });
    saveUiPrefs({ ...DEFAULT_PREFS, theme: 'light' });
    fireStorage(PREF_KEY);
    unsubscribe();
    expect(seen).toEqual([['light', 'light']]);
  });

  it('主题镜像键也会触发（首帧防闪那条路径）', () => {
    let calls = 0;
    const unsubscribe = subscribeCrossWindowPrefs(() => {
      calls += 1;
    });
    fireStorage(THEME_MIRROR_KEY);
    unsubscribe();
    expect(calls).toBe(1);
  });

  it('非法 JSON → 回默认且不抛（别的窗口写坏了不至于把本窗口带崩）', () => {
    const seen: string[] = [];
    const unsubscribe = subscribeCrossWindowPrefs((prefs) => {
      seen.push(prefs.theme);
    });
    localStorage.setItem(PREF_KEY, '{oops');
    fireStorage(PREF_KEY);
    unsubscribe();
    expect(seen).toEqual([DEFAULT_PREFS.theme]);
  });

  it('无关的 key 不触发；取消订阅后也不再触发', () => {
    const seen: string[] = [];
    const unsubscribe = subscribeCrossWindowPrefs((prefs) => {
      seen.push(prefs.theme);
    });
    fireStorage('zgit.session.v1');
    expect(seen).toHaveLength(0);
    unsubscribe();
    fireStorage(PREF_KEY);
    expect(seen).toHaveLength(0);
  });

  it('key === null（别的窗口 clear）按全部重读处理', () => {
    let calls = 0;
    const unsubscribe = subscribeCrossWindowPrefs(() => {
      calls += 1;
    });
    fireStorage(null);
    unsubscribe();
    expect(calls).toBe(1);
  });
});

/**
 * 侧栏 / 详情面板宽度（v0.4.0 拖动改宽）。
 *
 * 两条口径写死在这里，因为它们是**跨模块**的约定：
 * 1. 越界 / 非法值一律不落 `undefined` 以外的值 —— 读到坏数据应当看到默认界面，
 *    而不是「窄成一条缝的侧栏」（`pickPaneWidth`）；
 * 2. 拖动时的钳制是纯函数 `clampPaneWidth`：面板上限、视口预算、最小值三重取最紧，
 *    这里直接验算，不依赖 DOM。
 */
describe('面板宽度（v0.4.0）', () => {
  it('缺字段 → undefined（走 CSS 出厂值，含窄屏断点）', () => {
    const prefs = sanitizePrefs({ v: 1 });
    expect(prefs.sidebarW).toBeUndefined();
    expect(prefs.detailW).toBeUndefined();
  });

  it('合法值原样保留（四舍五入到整数）', () => {
    const prefs = sanitizePrefs({ v: 1, sidebarW: 260.4, detailW: 512 });
    expect(prefs.sidebarW).toBe(260);
    expect(prefs.detailW).toBe(512);
  });

  it('越界 / 负数 / 非数字 / 字符串垃圾 → 丢掉这条偏好，不当成 0', () => {
    for (const bad of [120, 999, -5, 0, 'abc', null, {}]) {
      const prefs = sanitizePrefs({ v: 1, sidebarW: bad, detailW: bad });
      expect(prefs.sidebarW, `sidebarW=${String(bad)}`).toBeUndefined();
      expect(prefs.detailW, `detailW=${String(bad)}`).toBeUndefined();
    }
  });

  it('clampPaneWidth：不小于最小值、不大于面板上限', () => {
    expect(clampPaneWidth('sidebar', 10, 1600, 400)).toBe(PANE_MIN.sidebar);
    expect(clampPaneWidth('sidebar', 9999, 1600, 400)).toBe(PANE_MAX.sidebar);
    expect(clampPaneWidth('sidebar', 240, 1600, 400)).toBe(240);
  });

  it('clampPaneWidth：窗口窄时按**视口预算**收窄（另一块面板要算进去）', () => {
    // 1000 - 300(详情) - 240(D 区) - 16 = 444 → 仍大于 sidebar 上限 360
    expect(clampPaneWidth('sidebar', 9999, 1000, 300)).toBe(PANE_MAX.sidebar);
    // 700 - 260(详情) - 240 - 16 = 184 → 预算压过上限
    expect(clampPaneWidth('sidebar', 9999, 700, 260)).toBe(184);
    // 极端：预算为负 → 退回最小值，绝不返回负数
    expect(clampPaneWidth('detail', 9999, 500, 300)).toBe(PANE_MIN.detail);
  });

  it('clampPaneWidth 的浮点位移落到整数（拖动手感里不能有半像素宽度）', () => {
    expect(clampPaneWidth('detail', 401.6, 1600, 220)).toBe(402);
  });
});
