/**
 * QA 独立验收 · 平台判定与「外来路径」判定（v0.8 跨平台改造）
 *
 * 本文件由 QA 侧独立编写，**不复用**实现者的用例：UA 串取真实浏览器原样，
 * 断言按 PRD 的验收口径写（而不是复述实现）。
 */
import { describe, expect, it } from 'vitest';

import { platformOf, PLATFORM } from './platform';
import { isForeignPath } from './tools';

describe('QA · platformOf（真实 UA）', () => {
  it('macOS Safari / WKWebView 的 UA → mac', () => {
    expect(
      platformOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)'),
    ).toBe('mac');
  });

  it('macOS Chrome / WKWebView(Chrome 内核) 的 UA → mac', () => {
    expect(
      platformOf(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      ),
    ).toBe('mac');
  });

  it('Windows WebView2 的 UA → windows', () => {
    expect(platformOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36')).toBe(
      'windows',
    );
  });

  it('未知 / 空 UA 兜底成 windows（保持改造前的行为）', () => {
    expect(platformOf('')).toBe('windows');
    expect(platformOf('curl/8.4.0')).toBe('windows');
  });

  it('PLATFORM 是同步模块级常量（不需要 await）', () => {
    // 与 DEFAULT_PREFS 的同步假设绑定：这里刻意不在 await 之后读
    expect(['windows', 'mac']).toContain(PLATFORM);
    expect(PLATFORM).toBe(platformOf());
  });
});

describe('QA · isForeignPath（偏好迁移的判据）', () => {
  it('mac 视角下 Windows 三件套都算外来', () => {
    expect(isForeignPath('C:\\Windows\\System32\\cmd.exe', 'mac')).toBe(true);
    expect(isForeignPath('C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd', 'mac')).toBe(true);
    expect(isForeignPath('C:\\Program Files\\Git\\bin\\bash.bat', 'mac')).toBe(true);
  });

  it('mac 视角下自己的路径（含手填）不算外来', () => {
    expect(isForeignPath('/Applications/Visual Studio Code.app', 'mac')).toBe(false);
    expect(isForeignPath('/opt/homebrew/bin/code', 'mac')).toBe(false);
    expect(isForeignPath('/usr/local/bin/subl', 'mac')).toBe(false);
  });

  it('空串是合法值（= 系统默认程序），永远不算外来', () => {
    expect(isForeignPath('', 'mac')).toBe(false);
    expect(isForeignPath('', 'windows')).toBe(false);
  });

  it('Windows 默认表里的 %USER% 路径不能被误判为外来（否则会冲掉默认值）', () => {
    expect(isForeignPath('C:\\Users\\%USER%\\AppData\\Local\\Programs\\cursor\\Cursor.exe', 'windows')).toBe(
      false,
    );
    expect(isForeignPath('C:\\Windows\\explorer.exe', 'windows')).toBe(false);
  });

  it('任意盘符都算外来路径（Q-02 修复后：不再只认 c:）', () => {
    // 盘符判定覆盖 A~Z（工具装在 D 盘 / E 盘很常见），分隔符两种都认
    expect(isForeignPath('d:\\tools\\fm.exe', 'mac')).toBe(true); // 以前靠 .exe 后缀兜住
    expect(isForeignPath('D:\\Tools\\fm', 'mac')).toBe(true); // ← 无后缀也判出来了（Q-02）
    expect(isForeignPath('d:/tools/fm', 'mac')).toBe(true);
    // 同一条判据不能把 Windows 自己的盘符路径误判成外来
    expect(isForeignPath('D:\\Tools\\fm', 'windows')).toBe(false);
  });
});
