/**
 * QA 独立验收 · 跨平台偏好迁移矩阵（v0.8）
 *
 * 三个分支必须**同时**成立（PRD 验收第 4 条）：
 *   ① key 在目标平台非法      → key + path 一起换成目标平台默认；
 *   ② key 合法但 path 属外来平台 → **只**换 path，保留 key；
 *   ③ 用户手填的自定义路径      → 原样保留（不能被冲掉）。
 * 另外：迁移**只碰工具三项**，theme / time / pushAfter / cols / sshKey 必须是原值
 * （`density` / `refLimit` 在 v0.3.17 已随设置项一起删掉，老 JSON 里带着它们只是一串
 * 被忽略的多余键 —— 见下面第一条 describe 的最后一条断言）。
 */
import { describe, expect, it } from 'vitest';

import { cloneDefaults, COL_DEFAULT, defaultsFor, DEFAULT_PREFS, sanitizePrefs } from './prefs';
import { PLATFORM } from './platform';

/** PRD 里点名的那份「Windows 老 prefs 落到 mac」的样本。 */
const WIN_PREFS = {
  v: 1,
  theme: 'light',
  density: 'compact',
  time: 'absolute',
  refLimit: 3,
  pushAfter: false,
  editor: 'vscode',
  editorPath: 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd',
  filesMgr: 'explorer',
  filesMgrPath: 'C:\\Windows\\explorer.exe',
  shell: 'cmd',
  shellPath: 'C:\\Windows\\System32\\cmd.exe',
  sshKey: '/home/me/.ssh/id_ed25519',
  cols: { hash: 100, author: 120 },
};

describe('QA · 分支① + ②：Windows 老 prefs 在 mac 上打开', () => {
  const prefs = sanitizePrefs(WIN_PREFS, 'mac');

  it('三个 key 全部落到 mac 的默认项', () => {
    expect(prefs.editor).toBe('vscode'); // vscode 在 mac 表里也存在 → 保留
    expect(prefs.filesMgr).toBe('finder'); // explorer 是 Windows-only → 换默认
    expect(prefs.shell).toBe('terminal'); // cmd 是 Windows-only → 换默认
  });

  it('三条 path 都不含 C:\\ 且都是 mac 形态', () => {
    for (const path of [prefs.editorPath, prefs.filesMgrPath, prefs.shellPath]) {
      expect(path).not.toContain('C:\\');
      expect(path).not.toMatch(/\.(exe|cmd|bat)$/i);
    }
    expect(prefs.editorPath).toBe('/Applications/Visual Studio Code.app');
    expect(prefs.filesMgrPath).toBe('');
    expect(prefs.shellPath).toBe('');
  });

  it('主题 / 时间 / pushAfter / sshKey / cols 原样保留；已删的 density / refLimit 被忽略', () => {
    expect(prefs.theme).toBe('light');
    expect(prefs.time).toBe('absolute');
    expect(prefs.pushAfter).toBe(false);
    expect(prefs.sshKey).toBe('/home/me/.ssh/id_ed25519');
    /*
     * v0.3.17：`WIN_PREFS` 里还带着 `density: 'compact'` / `refLimit: 3`（真实的
     * 老 prefs 就是这种形状）。这两项已不是偏好字段 —— 必须被**忽略**，而不是
     * 被当成「迁移漏了」写回默认值，更不能因此把别的字段清掉。
     */
    expect('density' in prefs).toBe(false);
    expect('refLimit' in prefs).toBe(false);
    // time 是后加的字段，老 prefs 里没有 → 补出厂值；hash / author 原样保留
    expect(prefs.cols).toEqual({ hash: 100, author: 120, time: COL_DEFAULT.time });
  });
});

describe('QA · 分支②：key 合法、path 属外来平台 → 只换 path', () => {
  it('vscode + Windows 路径 → 保留 key，path 换成 mac 默认', () => {
    const prefs = sanitizePrefs(
      { v: 1, editor: 'vscode', editorPath: 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd' },
      'mac',
    );
    expect(prefs.editor).toBe('vscode');
    expect(prefs.editorPath).toBe('/Applications/Visual Studio Code.app');
  });

  it('cursor + Windows 路径（含 %USER%）→ 保留 key，path 换成 mac 默认', () => {
    const prefs = sanitizePrefs(
      {
        v: 1,
        editor: 'cursor',
        editorPath: 'C:\\Users\\%USER%\\AppData\\Local\\Programs\\cursor\\Cursor.exe',
      },
      'mac',
    );
    expect(prefs.editor).toBe('cursor');
    expect(prefs.editorPath).toBe('/Applications/Cursor.app');
  });
});

describe('QA · 分支③：用户手填的自定义路径必须原样保留', () => {
  it('mac 上手填 homebrew 的 code → 路径原样保留，key 改判「自定义」', () => {
    /*
     * v1.3 起「预设」= 「用它装在该在的地方」（设置页里预设态不许改路径），
     * 所以「vscode + /opt/homebrew/bin/code」这个组合落到 `custom`：
     * 拉起的还是同一个程序，用户行为零变化，只是下拉里显示「自定义」。
     */
    const prefs = sanitizePrefs({ v: 1, editor: 'vscode', editorPath: '/opt/homebrew/bin/code' }, 'mac');
    expect(prefs.editor).toBe('custom');
    expect(prefs.editorPath).toBe('/opt/homebrew/bin/code');
  });

  it('mac 上手填带空格的 .app 路径 → 原样保留（不能被 trim 或改写）', () => {
    const path = '/Users/me/Applications/My Editor.app';
    const prefs = sanitizePrefs({ v: 1, editor: 'vscode', editorPath: path }, 'mac');
    expect(prefs.editorPath).toBe(path);
  });

  it('Windows 上手填的非默认路径 → 原样保留', () => {
    const path = 'D:\\Tools\\Sublime\\sublime_text.exe';
    const prefs = sanitizePrefs({ v: 1, editor: 'sublime', editorPath: path }, 'windows');
    expect(prefs.editor).toBe('sublime');
    expect(prefs.editorPath).toBe(path);
  });

  it('Windows 上默认表里的 %USER% 路径不会被当成外来路径冲掉', () => {
    const path = 'C:\\Users\\%USER%\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe';
    const prefs = sanitizePrefs({ v: 1, shell: 'wt', shellPath: path }, 'windows');
    expect(prefs.shell).toBe('wt');
    expect(prefs.shellPath).toBe(path);
  });
});

describe('QA · 自定义档缺路径不能回填成表里第一项', () => {
  /*
   * `{editor:'custom'}` 但 `editorPath` 字段缺失（老版本没存过 / 手改坏）。
   *
   * v1.3.1 之前这里走 `defaultPathOf(kind,'custom')`，而那是
   * `progOf(list,'custom').p` —— `custom` 不在表里，兜底到第一项，于是 mac 上得到
   * `/Applications/Visual Studio Code.app`。用户从没选过它，提示气泡 / toast 却会写
   * 「用 Visual Studio Code 打开项目」，实际启动的又是空路径（= 系统默认）。
   * 与 `toolName` 修的是同一类「说的和做的不一致」，只是藏在迁移层。
   *
   * 现在留空：自定义档没有默认路径可回填，留空 = 前端提示重选。
   */
  it('mac 上 {editor:"custom"} 无 editorPath → key 保留、路径为空', () => {
    const prefs = sanitizePrefs({ v: 1, editor: 'custom' }, 'mac');
    expect(prefs.editor).toBe('custom');
    expect(prefs.editorPath).toBe('');
  });

  it('Windows 上同样留空（两个平台口径一致）', () => {
    const prefs = sanitizePrefs({ v: 1, editor: 'custom' }, 'windows');
    expect(prefs.editor).toBe('custom');
    expect(prefs.editorPath).toBe('');
  });

  it('filesMgr / shell 的 custom 档同样留空', () => {
    expect(sanitizePrefs({ v: 1, filesMgr: 'custom' }, 'mac').filesMgrPath).toBe('');
    expect(sanitizePrefs({ v: 1, shell: 'custom' }, 'windows').shellPath).toBe('');
  });

  it('custom + 合法路径仍原样保留（不能改过头）', () => {
    const path = 'D:\\App\\CodeBuddy\\CodeBuddy.exe';
    const prefs = sanitizePrefs({ v: 1, editor: 'custom', editorPath: path }, 'windows');
    expect(prefs.editor).toBe('custom');
    expect(prefs.editorPath).toBe(path);
    // 显式空串也是合法值（= 用户清空 = 交给系统默认），不能被回填
    const cleared = sanitizePrefs({ v: 1, editor: 'custom', editorPath: '' }, 'windows');
    expect(cleared.editorPath).toBe('');
  });
});

describe('QA · 其它平台方向的迁移', () => {
  it('mac 老 prefs 在 Windows 上打开 → 回到 cmd / explorer / code.cmd', () => {
    const prefs = sanitizePrefs(
      {
        v: 1,
        editor: 'vscode',
        editorPath: '/Applications/Visual Studio Code.app',
        filesMgr: 'finder',
        filesMgrPath: '',
        shell: 'terminal',
        shellPath: '',
      },
      'windows',
    );
    expect(prefs.filesMgr).toBe('explorer');
    expect(prefs.shell).toBe('cmd');
    expect(prefs.editor).toBe('vscode');
    expect(prefs.editorPath).toContain('code.cmd');
    expect(prefs.editorPath).not.toContain('/Applications');
  });
});

describe('QA · 默认值来源', () => {
  it('DEFAULT_PREFS 与当前平台一致，且仍是同步常量（不是 Promise）', () => {
    expect(DEFAULT_PREFS).toEqual(cloneDefaults(PLATFORM));
    expect(DEFAULT_PREFS).not.toBeInstanceOf(Promise);
    expect(DEFAULT_PREFS.editorPath).toBe(defaultsFor(PLATFORM).editorPath);
  });

  it('cloneDefaults 两个平台互不污染', () => {
    const mac = cloneDefaults('mac');
    const win = cloneDefaults('windows');
    expect(mac.shell).toBe('terminal');
    expect(win.shell).toBe('cmd');
    mac.cols.hash = 1;
    expect(cloneDefaults('mac').cols.hash).toBe(COL_DEFAULT.hash);
    expect(win.cols.hash).toBe(COL_DEFAULT.hash);
  });

  it('非法 / 缺 v 的输入整体回本平台默认（不会串到 Windows 表）', () => {
    expect(sanitizePrefs(null, 'mac')).toEqual(cloneDefaults('mac'));
    expect(sanitizePrefs({ theme: 'light' }, 'mac')).toEqual(cloneDefaults('mac'));
    expect(sanitizePrefs('not-json', 'windows')).toEqual(cloneDefaults('windows'));
  });
});
