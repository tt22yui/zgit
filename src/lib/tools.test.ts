/**
 * 工具表（Windows / macOS 两套程序表 + 平台参数化取值）。
 *
 * 三条主线：
 * ① Windows 三张表与改造前**逐字相同**（不能因为支持 mac 就把 Windows 改坏）；
 * ② mac 三张表里没有任何 `C:\` / `.exe`，且 Finder / 终端走空串（系统默认）；
 * ③ `platformOf` / `isForeignPath` 是纯函数，跨平台判定不依赖运行环境。
 */
import { describe, expect, it } from 'vitest';

import { platformOf, PLATFORM } from './platform';
import {
  CUSTOM_KEY,
  EDITORS,
  FILESMGR,
  MAC_EDITORS,
  MAC_FILESMGR,
  MAC_SHELLS,
  SHELLS,
  candidatesOf,
  defaultKeyOf,
  defaultPathOf,
  isCustomKey,
  isForeignPath,
  isSamePath,
  isStandardPath,
  normalizePath,
  probeKey,
  probeRequest,
  probedPath,
  progOf,
  toolInstalled,
  toolKeys,
  toolList,
} from './tools';

describe('tools · Windows 表（回归）', () => {
  it('三张表的默认项', () => {
    expect(progOf(EDITORS, 'vscode').p).toContain('code.cmd');
    expect(progOf(FILESMGR, 'explorer').p).toBe('C:\\Windows\\explorer.exe');
    expect(progOf(SHELLS, 'cmd').p).toBe('C:\\Windows\\System32\\cmd.exe');
  });

  it('「系统默认程序」没有固定路径', () => {
    expect(progOf(EDITORS, 'system').p).toBe('');
    expect(defaultPathOf('editor', 'system')).toBe('');
  });

  it('未知 key 兜底到第一个程序', () => {
    expect(progOf(EDITORS, 'not-exist').k).toBe('vscode');
    expect(progOf(SHELLS, 'not-exist').k).toBe('cmd');
  });

  it('toolList / toolKeys 与 kind 对应', () => {
    expect(toolList('shell')).toBe(SHELLS);
    expect(toolKeys('filesMgr')).toContain('totalcmd');
    expect(defaultPathOf('shell', 'pwsh')).toContain('pwsh.exe');
  });

  it('含 %USER% 的路径保留占位（由后端替换）', () => {
    expect(progOf(EDITORS, 'cursor').p).toContain('%USER%');
  });

  it('显式传 windows 与默认值拿到同一批表（逐字相同）', () => {
    expect(toolList('editor', 'windows')).toBe(EDITORS);
    expect(toolList('filesMgr', 'windows')).toBe(FILESMGR);
    expect(toolList('shell', 'windows')).toBe(SHELLS);
    expect(toolKeys('shell', 'windows')).toEqual(['cmd', 'powershell', 'pwsh', 'gitbash', 'wt']);
    expect(defaultKeyOf('filesMgr', 'windows')).toBe('explorer');
    expect(defaultKeyOf('shell', 'windows')).toBe('cmd');
  });
});

describe('tools · macOS 表', () => {
  it('默认项是 Finder / 终端（都走系统默认，路径是空串）', () => {
    expect(toolList('filesMgr', 'mac')).toBe(MAC_FILESMGR);
    expect(toolList('shell', 'mac')).toBe(MAC_SHELLS);
    expect(toolList('editor', 'mac')).toBe(MAC_EDITORS);
    expect(toolList('filesMgr', 'mac')[0]?.k).toBe('finder');
    expect(toolList('filesMgr', 'mac')[0]?.p).toBe('');
    expect(MAC_SHELLS[0]?.k).toBe('terminal');
    expect(MAC_SHELLS[0]?.p).toBe('');
  });

  it('mac 的默认 key 是 finder / terminal（与 Windows 的 explorer / cmd 不同）', () => {
    expect(defaultKeyOf('filesMgr', 'mac')).toBe('finder');
    expect(defaultKeyOf('shell', 'mac')).toBe('terminal');
    expect(defaultKeyOf('editor', 'mac')).toBe('vscode');
  });

  it('mac 的编辑器指向 .app 应用包', () => {
    expect(defaultPathOf('editor', 'vscode', 'mac')).toBe('/Applications/Visual Studio Code.app');
    expect(defaultPathOf('editor', 'cursor', 'mac')).toBe('/Applications/Cursor.app');
    expect(defaultPathOf('shell', 'iterm', 'mac')).toBe('/Applications/iTerm.app');
  });

  it('mac 表里没有 Windows 专有项，也没有 .exe', () => {
    expect(toolKeys('shell', 'mac')).not.toContain('cmd');
    expect(toolKeys('filesMgr', 'mac')).not.toContain('explorer');
    for (const kind of ['editor', 'filesMgr', 'shell'] as const) {
      for (const item of toolList(kind, 'mac')) {
        expect(item.p.toLowerCase()).not.toContain('.exe');
        expect(item.p.startsWith('C:\\')).toBe(false);
      }
    }
  });
});

describe('platformOf', () => {
  it('mac 的两种 UA 写法都识别', () => {
    expect(
      platformOf(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
      ),
    ).toBe('mac');
    expect(
      platformOf(
        'Mozilla/5.0 (Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      ),
    ).toBe('mac');
  });

  it('Windows 与空串 / 未知 UA 一律 windows（保持改造前的行为）', () => {
    expect(
      platformOf(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      ),
    ).toBe('windows');
    expect(platformOf('')).toBe('windows');
    expect(platformOf('something-unknown')).toBe('windows');
  });

  it('模块级常量与 UA 判定结果一致', () => {
    expect(PLATFORM).toBe(platformOf());
  });
});

describe('isForeignPath', () => {
  it('mac 视角：Windows 盘符 / .exe / .cmd / .bat 都算外来', () => {
    expect(isForeignPath('C:\\Windows\\explorer.exe', 'mac')).toBe(true);
    expect(isForeignPath('c:\\Windows\\explorer.exe', 'mac')).toBe(true);
    expect(isForeignPath('C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd', 'mac')).toBe(true);
    expect(isForeignPath('D:/tools/run.bat', 'mac')).toBe(true);
    // 任意盘符、无 Windows 后缀的路径也要判出来（Q-02：工具装在 D 盘很常见）
    expect(isForeignPath('D:\\Tools\\code', 'mac')).toBe(true);
    expect(isForeignPath('e:/tools/fm', 'mac')).toBe(true);
  });

  it('mac 视角：mac 自己的路径（含手填的 homebrew 路径）不算外来', () => {
    expect(isForeignPath('/Applications/Cursor.app', 'mac')).toBe(false);
    expect(isForeignPath('/opt/homebrew/bin/code', 'mac')).toBe(false);
    expect(isForeignPath('', 'mac')).toBe(false);
  });

  it('Windows 视角：以 / 开头的 POSIX 路径算外来，空串不算', () => {
    expect(isForeignPath('/Applications/Cursor.app', 'windows')).toBe(true);
    expect(isForeignPath('C:\\Windows\\explorer.exe', 'windows')).toBe(false);
    expect(isForeignPath('', 'windows')).toBe(false);
  });
});

describe('tools · 候选路径表（v1.3 安装探测）', () => {
  it('candidatesOf = 默认路径 + alt，丢掉空串', () => {
    expect(candidatesOf({ k: 'x', n: 'X', p: '/a/x.exe' })).toEqual(['/a/x.exe']);
    expect(candidatesOf({ k: 'x', n: 'X', p: '/a/x.exe', alt: ['/b/x.exe', '/c/x.exe'] })).toEqual([
      '/a/x.exe',
      '/b/x.exe',
      '/c/x.exe',
    ]);
    // 「系统默认程序」：没有可探的位置，候选表必须是空数组（调用方据此判断「永远在」）
    expect(candidatesOf({ k: 'system', n: '系统默认程序', p: '' })).toEqual([]);
  });

  it('probeRequest 覆盖三类工具、跳过没有路径的项、保持占位符原样', () => {
    const items = probeRequest('windows');
    const keys = items.map((item) => `${item.kind}:${item.key}`);
    // 三组都在
    expect(items.some((item) => item.kind === 'editor')).toBe(true);
    expect(items.some((item) => item.kind === 'filesMgr')).toBe(true);
    expect(items.some((item) => item.kind === 'shell')).toBe(true);
    // 「系统默认程序」没有默认路径 → 不进请求（否则它会被判「没装」而从下拉里消失）
    expect(keys).not.toContain('editor:system');
    // alt 里的常见位置也进候选表
    const sublime = items.find((item) => item.kind === 'editor' && item.key === 'sublime');
    expect(sublime?.candidates).toContain('C:\\Program Files\\Sublime Text 3\\sublime_text.exe');
    // `%USER%` 由后端替换，前端不能自己展开
    const vscode = items.find((item) => item.kind === 'editor' && item.key === 'vscode');
    expect(vscode?.candidates.join('|')).toContain('%USER%');
  });

  it('probeKey 带 kind：同一个 key 在两组里互不干扰', () => {
    expect(probeKey('editor', 'custom')).toBe('editor:custom');
    expect(probeKey('shell', 'custom')).toBe('shell:custom');
    expect(probeKey('editor', 'custom')).not.toBe(probeKey('shell', 'custom'));
  });

  it('toolInstalled：还没探完一律当真、探到才真、没有候选的永远真', () => {
    const sublime = progOf(EDITORS, 'sublime');
    const system = progOf(EDITORS, 'system');
    // `null` = 还不知道：此时一律当「装了」，避免打开设置页时下拉先塌一下再长回来
    expect(toolInstalled(null, 'editor', sublime)).toBe(true);
    expect(toolInstalled({}, 'editor', sublime)).toBe(false);
    expect(toolInstalled({ 'editor:sublime': 'C:\\x\\sublime_text.exe' }, 'editor', sublime)).toBe(true);
    // 后端用 `''` / `null` 表示「没找到」，两种都要认
    expect(toolInstalled({ 'editor:sublime': '' }, 'editor', sublime)).toBe(false);
    expect(toolInstalled({ 'editor:sublime': null }, 'editor', sublime)).toBe(false);
    // 系统默认程序不靠路径工作，任何情况下都必须在
    expect(toolInstalled({}, 'editor', system)).toBe(true);
  });

  it('probedPath：探到用探到的，没探到退回表里的默认值', () => {
    const sublime = progOf(EDITORS, 'sublime');
    expect(probedPath(null, 'editor', sublime)).toBe(sublime.p);
    expect(probedPath({}, 'editor', sublime)).toBe(sublime.p);
    expect(probedPath({ 'editor:sublime': 'D:\\App\\sublime_text.exe' }, 'editor', sublime)).toBe(
      'D:\\App\\sublime_text.exe',
    );
  });
});

describe('tools · 路径比较（v1.3 迁移判据）', () => {
  it('normalizePath 统一分隔符 / 尾部斜杠 / 大小写', () => {
    expect(normalizePath('C:\\Program Files\\X\\')).toBe('c:/program files/x');
    expect(normalizePath('  D:/Tools  ')).toBe('d:/tools');
  });

  it('isSamePath 大小写与分隔符都不敏感', () => {
    expect(isSamePath('C:\\Windows\\cmd.exe', 'c:/windows/CMD.EXE')).toBe(true);
    expect(isSamePath('C:\\Windows\\cmd.exe', 'C:\\Windows\\pwsh.exe')).toBe(false);
  });

  it('isStandardPath：默认路径与 alt 里的位置都算「装在该在的地方」', () => {
    expect(isStandardPath('editor', 'vscode', 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd', 'windows')).toBe(
      true,
    );
    expect(
      isStandardPath(
        'editor',
        'vscode',
        'C:\\Users\\%USER%\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd',
        'windows',
      ),
    ).toBe(true);
    // 便携版 / 装在别处 → 不算标准位置（迁移时改判 custom 的依据）
    expect(isStandardPath('editor', 'vscode', 'D:\\App\\CodeBuddy\\CodeBuddy.exe', 'windows')).toBe(false);
    // 空串 = 「系统默认程序」，不是标准位置（也不能当成「路径跑到别处」）
    expect(isStandardPath('editor', 'system', '', 'windows')).toBe(false);
    // 表里没有这个 key
    expect(isStandardPath('editor', 'nope', 'C:\\x\\y.exe', 'windows')).toBe(false);
  });
});

describe('tools · 「自定义」这一档', () => {
  it('CUSTOM_KEY 不在任何一张预设表里', () => {
    expect(isCustomKey(CUSTOM_KEY)).toBe(true);
    for (const kind of ['editor', 'filesMgr', 'shell'] as const) {
      for (const platform of ['windows', 'mac'] as const) {
        expect(toolKeys(kind, platform)).not.toContain(CUSTOM_KEY);
      }
    }
  });

  it('isCustomKey 只认自己', () => {
    expect(isCustomKey('vscode')).toBe(false);
    expect(isCustomKey('')).toBe(false);
  });
});
