/**
 * `lib/paths.ts` 单测：路径截断、`+N -M` 文案（null → `+?`）、状态标签、
 * 以及 v0.3.18 的 `nativePath`（复制本地路径用）。
 */
import { describe, expect, it } from 'vitest';

import {
  baseName,
  changeDisplayPath,
  countsLabel,
  dirName,
  formatFileStat,
  formatStat,
  isClean,
  nativePath,
  normalizeRepoPath,
  pathSegments,
  repoKey,
  sameRepo,
  shortenPath,
  statParts,
  statusClassName,
  statusLabel,
  truncateMiddle,
} from './paths';
import type { FileChange, StatusSnapshot } from './types';

function change(overrides: Partial<FileChange> & Pick<FileChange, 'path'>): FileChange {
  return {
    origPath: null,
    status: 'M',
    add: 1,
    del: 0,
    binary: false,
    staged: false,
    ...overrides,
  };
}

describe('路径拆分', () => {
  it('切段去掉空段与结尾斜杠', () => {
    expect(pathSegments('src/lib/graph.ts')).toEqual(['src', 'lib', 'graph.ts']);
    expect(pathSegments('src//lib/')).toEqual(['src', 'lib']);
    expect(pathSegments('')).toEqual([]);
  });

  it('文件名 / 目录名', () => {
    expect(baseName('src/lib/graph.ts')).toBe('graph.ts');
    expect(baseName('README.md')).toBe('README.md');
    expect(dirName('src/lib/graph.ts')).toBe('src/lib');
    expect(dirName('README.md')).toBe('');
  });

  it('中文与空格路径原样保留', () => {
    expect(baseName('子 目录/新 文件.txt')).toBe('新 文件.txt');
    expect(dirName('子 目录/新 文件.txt')).toBe('子 目录');
  });
});

/* ------------- 原生路径（v0.3.18：右键「复制本地路径」） ------------- */

describe('nativePath', () => {
  it('Windows：正斜杠 → 反斜杠（粘进资源管理器 / cmd 才能用）', () => {
    expect(nativePath('D:/work/zgit', 'windows')).toBe('D:\\work\\zgit');
    // 仓库内部统一是正斜杠，所以正常输入里不会出现反斜杠；
    // 真有混写（外部粘进来的）时也一并归一成反斜杠
    expect(nativePath('D:/a\\b', 'windows')).toBe('D:\\a\\b');
  });

  it('Windows：UNC `//server/share` → `\\\\server\\share`', () => {
    expect(nativePath('//server/share/repo', 'windows')).toBe('\\\\server\\share\\repo');
  });

  it('macOS：POSIX 路径原样输出（反斜杠是合法文件名字符，不能动）', () => {
    expect(nativePath('/Users/me/repo', 'mac')).toBe('/Users/me/repo');
    expect(nativePath('/Users/me/a\\b', 'mac')).toBe('/Users/me/a\\b');
  });

  it('空串与根路径不炸（不做任何补全）', () => {
    expect(nativePath('', 'windows')).toBe('');
    expect(nativePath('', 'mac')).toBe('');
    expect(nativePath('D:/', 'windows')).toBe('D:\\');
  });
});

/* ------------- 仓库路径归一化 / 相等判定（v0.3.17，三份实现合一） ------------- */

describe('normalizeRepoPath', () => {
  it('反斜杠 → 正斜杠，折掉重复斜杠', () => {
    expect(normalizeRepoPath('D:\\a\\b')).toBe('D:/a/b');
    expect(normalizeRepoPath('D:/a//b')).toBe('D:/a/b');
    expect(normalizeRepoPath('D://a///b')).toBe('D:/a/b');
  });

  it('盘符统一大写（其余部分大小写原样保留）', () => {
    expect(normalizeRepoPath('d:/a/b')).toBe('D:/a/b');
    expect(normalizeRepoPath('d:/Work/Repo')).toBe('D:/Work/Repo');
  });

  it('去尾斜杠，但根路径要保住', () => {
    // 本轮修的 bug：旧 `store.ts::sameRepo` 不去尾斜杠
    expect(normalizeRepoPath('D:/a/b/')).toBe('D:/a/b');
    // 盘符根不能被削成 `C:`（`C:` 是「当前盘的工作目录」，语义完全不同）
    expect(normalizeRepoPath('C:/')).toBe('C:/');
    expect(normalizeRepoPath('C:///')).toBe('C:/');
    // POSIX 根不能被削成空串
    expect(normalizeRepoPath('/')).toBe('/');
  });

  it('只有盘符 `C:` 补成盘符根 `C:/`（两者视为同一个盘）', () => {
    expect(normalizeRepoPath('C:')).toBe('C:/');
    expect(normalizeRepoPath('c:')).toBe('C:/');
  });

  it('POSIX 大小写不折叠（归一化阶段绝不 lowercase）', () => {
    expect(normalizeRepoPath('/a/B')).toBe('/a/B');
  });

  it('空串 / 纯斜杠 / 带空格与中文都不炸', () => {
    expect(normalizeRepoPath('')).toBe('');
    expect(normalizeRepoPath('/')).toBe('/');
    expect(normalizeRepoPath('///')).toBe('/');
    expect(normalizeRepoPath('D:/我的 仓库/子 目录/')).toBe('D:/我的 仓库/子 目录');
  });
});

describe('sameRepo', () => {
  it('尾斜杠不同 → 同一个仓库（本轮修复的核心用例）', () => {
    // 旧实现：`D:/a/b/` 与 `D:/a/b` 的字符串不相等 → 同一仓库被当成「切了标签」
    expect(sameRepo('D:/a/b/', 'D:/a/b')).toBe(true);
    expect(sameRepo('D:/a/b', 'D:/a/b/')).toBe(true);
  });

  it('盘符大小写 / 分隔符 / 重复斜杠都算同一个（Windows 形态）', () => {
    expect(sameRepo('d:/a/b', 'D:/a/b')).toBe(true);
    expect(sameRepo('D:\\a\\b', 'D:/a/b')).toBe(true);
    expect(sameRepo('D:/a//b', 'D:/a/b')).toBe(true);
    expect(sameRepo('D:\\Work\\Repo\\', 'd:/work/repo')).toBe(true);
  });

  it('盘符根：`C:/` 与 `C:` 视为同一个', () => {
    expect(sameRepo('C:', 'C:/')).toBe(true);
    expect(sameRepo('c:/', 'C:')).toBe(true);
  });

  it('POSIX 路径在 Linux 上区分大小写（ext4：/a/B 与 /a/b 是两个目录）', () => {
    // 显式传 'linux' —— 不传参数会跟「当前运行平台」走（jsdom 默认 UA → windows）。
    expect(sameRepo('/a/B', '/a/b', 'linux')).toBe(false);
    expect(sameRepo('/a/b/', '/a/b', 'linux')).toBe(true);
    expect(normalizeRepoPath('/')).toBe('/');
  });

  /*
   * QA P1：mac 的 APFS 默认不区分大小写，`/Users/x/Repo` 与 `/Users/x/repo`
   * 在磁盘上是同一个目录。v0.3.17 第一版只折「盘符形态」，等于把 mac 的宽松性
   * 收掉了 —— 那会让同一个仓库在 mac 上裂成两个标签、两套滚动位置、两套忙碌隔离。
   * 这里按平台把三条口径全部钉死。
   */
  it('macOS：POSIX 路径忽略大小写（APFS 默认不区分）', () => {
    expect(sameRepo('/Users/x/Repo', '/Users/x/repo', 'mac')).toBe(true);
    expect(sameRepo('/Users/x/Repo/', '/Users/x/repo', 'mac')).toBe(true);
    // 盘符形态在任何平台都按 Windows 口径折
    expect(sameRepo('D:/Work/Repo', 'd:/work/repo', 'mac')).toBe(true);
  });

  it('Linux：同一条 POSIX 路径区分大小写（ext4 区分）', () => {
    expect(sameRepo('/Users/x/Repo', '/Users/x/repo', 'linux')).toBe(false);
  });

  it('Windows：同样忽略大小写（NTFS 不区分），且盘符形态恒折', () => {
    expect(sameRepo('/Users/x/Repo', '/Users/x/repo', 'windows')).toBe(true);
    expect(sameRepo('D:/Work/Repo', 'd:/work/repo', 'windows')).toBe(true);
  });

  it('null 语义：null == null，null 与任何字符串不等', () => {
    expect(sameRepo(null, null)).toBe(true);
    expect(sameRepo(null, 'D:/a')).toBe(false);
    expect(sameRepo('D:/a', null)).toBe(false);
  });

  it('空串 / 只有斜杠 / 中文路径都不炸', () => {
    expect(sameRepo('', '')).toBe(true);
    expect(sameRepo('', 'D:/a')).toBe(false);
    expect(sameRepo('/', '/')).toBe(true);
    expect(sameRepo('D:/我的 仓库', 'd:/我的 仓库/')).toBe(true);
  });
});

describe('repoKey', () => {
  it('Map/Set 直接用：盘符形态恒折大小写，POSIX 形态按平台折', () => {
    expect(repoKey('d:\\a\\b\\')).toBe(repoKey('D:/a/b'));
    expect(repoKey('/Users/x/Repo', 'mac')).toBe(repoKey('/Users/x/repo', 'mac'));
    expect(repoKey('/a/B', 'linux')).not.toBe(repoKey('/a/b', 'linux'));
  });

  it('默认口径跟运行平台走（jsdom 的 UA 是 Windows）', () => {
    // 不传 platform 时用 `./platform.ts` 的 PLATFORM，与所有调用点一致
    expect(repoKey('/a/B')).toBe(repoKey('/a/b'));
  });
});

describe('shortenPath', () => {
  it('段数不超过上限时原样返回', () => {
    expect(shortenPath('src/lib/graph.ts')).toBe('src/lib/graph.ts');
  });

  it('过长时省略中间，只留末尾 N 段', () => {
    expect(shortenPath('app/src/components/panel/HistoryList.tsx')).toBe('…/components/panel/HistoryList.tsx');
    expect(shortenPath('a/b/c/d/e.txt', 2)).toBe('…/d/e.txt');
  });

  it('maxSegments <= 0 时原样返回', () => {
    expect(shortenPath('a/b/c', 0)).toBe('a/b/c');
  });
});

describe('truncateMiddle', () => {
  it('短文本不变，长文本中段省略', () => {
    expect(truncateMiddle('abc', 10)).toBe('abc');
    expect(truncateMiddle('abcdefghij', 5)).toBe('ab…ij');
  });

  it('max <= 1 时原样返回', () => {
    expect(truncateMiddle('abcdefghij', 1)).toBe('abcdefghij');
  });
});

describe('statParts / formatStat', () => {
  it('null 渲染 +? / -?（绝不渲染 +0）', () => {
    expect(statParts(null, null)).toEqual({ add: '+?', del: '-?' });
    expect(formatStat(null, null)).toBe('+? -?');
  });

  it('二进制文件的 add/del 都是 null', () => {
    expect(formatFileStat(change({ path: 'logo.bin', binary: true, add: null, del: null }))).toBe('+? -?');
  });

  it('0 不显示（避免 +0 -0）', () => {
    expect(statParts(0, 0)).toEqual({ add: '', del: '' });
    expect(formatStat(3, 0)).toBe('+3');
    expect(formatStat(0, 2)).toBe('-2');
    expect(formatStat(12, 5)).toBe('+12 -5');
  });

  it('一侧为 null 另一侧有值时只显示取到的一侧', () => {
    expect(formatStat(null, 4)).toBe('+? -4');
  });
});

describe('statusLabel / statusClassName', () => {
  it('状态字母 → 中文', () => {
    expect(statusLabel('A')).toBe('新增');
    expect(statusLabel('D')).toBe('删除');
    expect(statusLabel('M')).toBe('修改');
    expect(statusLabel('R')).toBe('重命名');
    expect(statusLabel('U')).toBe('未合并');
  });

  it('状态字母 → CSS 类名（小写）', () => {
    expect(statusClassName('R')).toBe('r');
  });
});

describe('changeDisplayPath', () => {
  it('重命名显示旧名 → 新名，其它只显示路径', () => {
    expect(changeDisplayPath({ path: '新.md', origPath: '旧.md', status: 'R' })).toBe('旧.md → 新.md');
    expect(changeDisplayPath({ path: 'a.txt', origPath: null, status: 'M' })).toBe('a.txt');
    // 状态是 R 但缺 origPath 时退化
    expect(changeDisplayPath({ path: 'a.txt', origPath: null, status: 'R' })).toBe('a.txt');
  });
});

describe('countsLabel / isClean', () => {
  it('null 快照按 0 展示', () => {
    expect(countsLabel(null)).toBe('已暂存 0 · 未暂存 0');
    expect(isClean(null)).toBe(true);
  });

  it('有变更时计数来自快照', () => {
    const snapshot: StatusSnapshot = {
      changes: [change({ path: 'a.txt' })],
      stagedCount: 1,
      unstagedCount: 2,
    };
    expect(countsLabel(snapshot)).toBe('已暂存 1 · 未暂存 2');
    expect(isClean(snapshot)).toBe(false);
  });
});
