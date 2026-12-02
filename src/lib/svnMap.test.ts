/**
 * `lib/svnMap.ts` 的用例（docs/14 §4 M0 的前端验收）。
 *
 * 这里只测**纯函数**：形状转换一旦错了，`ChangeList` / `HistoryList` / `StatusBar`
 * 就会静默渲染错东西（它们是零改动的复用方，没有自己的 svn 用例）。
 */
import { describe, expect, it } from 'vitest';

import {
  svnChangeToFile,
  svnLetter,
  svnRepoPathToWcPath,
  svnRevisionToCommit,
  svnShortName,
  svnToCommits,
  svnToRepo,
  svnToStatus,
} from './svnMap';
import type { SvnChange, SvnLogPage, SvnStatusSnapshot, WcInfo } from './types';

function change(over: Partial<SvnChange> = {}): SvnChange {
  return {
    path: 'a.txt',
    item: 'modified',
    props: 'none',
    revision: 3,
    status: 'M',
    staged: false,
    size: 12,
    mtimeMs: 1,
    isDir: false,
    treeConflicted: false,
    outOfDate: false,
    lock: null,
    conflictCopies: [],
    add: null,
    del: null,
    binary: false,
    ...over,
  };
}

function wc(over: Partial<WcInfo> = {}): WcInfo {
  return {
    path: 'D:/wc/sub',
    wcRoot: 'D:/wc',
    url: 'file:///repo/trunk',
    relativeUrl: '^/trunk',
    repoRoot: 'file:///repo',
    repoUuid: 'uuid',
    revision: 7,
    lastChangedRev: 7,
    lastChangedAuthor: 'JaneDoe',
    lastChangedAt: '2026-11-30T01:18:52.629870Z',
    versionRaw: '7M',
    mixed: false,
    hasLocalMods: true,
    svnVersion: '1.14.5',
    branchDir: 'trunk',
    externalsDirs: [],
    ...over,
  };
}

describe('svnLetter', () => {
  it('maps the four svn-only letters onto the five git letters', () => {
    expect(svnLetter('M')).toBe('M');
    expect(svnLetter('A')).toBe('A');
    expect(svnLetter('D')).toBe('D');
    // 冲突用 U：ChangeList 已经把 U 当冲突，StatusBadge 的 U 文案就是「冲突」
    expect(svnLetter('C')).toBe('U');
    // 未版本化用 A：与 Git 的未跟踪文件同一档
    expect(svnLetter('?')).toBe('A');
    // missing 用 D：行还在、文件没了
    expect(svnLetter('!')).toBe('D');
  });

  it('falls back to M for unknown letters instead of dropping the row', () => {
    expect(svnLetter('X')).toBe('M');
    expect(svnLetter('')).toBe('M');
  });
});

describe('svnShortName', () => {
  it('keeps already-short names and strips leading slashes', () => {
    expect(svnShortName('trunk')).toBe('trunk');
    expect(svnShortName('/art-v2')).toBe('art-v2');
    expect(svnShortName('art/v2')).toBe('art/v2');
  });

  it('turns empty / null into null so callers can fall back to the WC dir name', () => {
    expect(svnShortName(null)).toBeNull();
    expect(svnShortName('')).toBeNull();
    expect(svnShortName('   ')).toBeNull();
  });
});

describe('svnRepoPathToWcPath', () => {
  it('strips the current branch dir (log 的 path 是仓库绝对路径)', () => {
    expect(svnRepoPathToWcPath('/trunk/docs/readme.md', 'trunk')).toBe('docs/readme.md');
    expect(svnRepoPathToWcPath('/branches/art-v2/src/a.ts', 'branches/art-v2')).toBe('src/a.ts');
    expect(svnRepoPathToWcPath('/tags/v1.0/a.txt', 'tags/v1.0')).toBe('a.txt');
  });

  it('only drops the leading slash when the prefix does not match', () => {
    // 跨分支改的文件：剥不掉就保留全路径（宁可多一层，也不要拼出错的路径去打开 diff）
    expect(svnRepoPathToWcPath('/branches/other/a.ts', 'branches/art-v2')).toBe('branches/other/a.ts');
    expect(svnRepoPathToWcPath('/a.txt', null)).toBe('a.txt');
  });

  it('handles backslashes and a trunk-less repo root', () => {
    expect(svnRepoPathToWcPath('\\trunk\\a.txt', 'trunk')).toBe('a.txt');
    expect(svnRepoPathToWcPath('/a.txt', '')).toBe('a.txt');
  });
});

describe('svnToRepo', () => {
  it('builds a snapshot whose path is the WC root, not the picked dir', () => {
    const repo = svnToRepo(wc(), 0);
    expect(repo.path).toBe('D:/wc');
    expect(repo.name).toBe('wc');
    expect(repo.vcs).toBe('svn');
    expect(repo.wc?.wcRoot).toBe('D:/wc');
    expect(repo.currentBranch).toBe('trunk');
    expect(repo.headHash).toBe('r7');
    expect(repo.gitVersion).toBe('1.14.5');
  });

  it('never fabricates ahead/behind or a remote table (F 区不画 ↑↓)', () => {
    const repo = svnToRepo(wc(), 3);
    expect(repo.ahead).toBeNull();
    expect(repo.behind).toBeNull();
    expect(repo.hasRemote).toBe(false);
    expect(repo.remotes).toEqual([]);
    expect(repo.remoteUrls).toEqual({});
    expect(repo.worktreeClean).toBe(false);
    expect(repo.changeCount).toBe(3);
  });

  it('falls back to the WC dir name when branchDir is missing (不问仓库要分支列表)', () => {
    // svn 下不再有 refs 数据源：拿不到 branchDir 就退到目录名，绝不空着
    expect(svnToRepo(wc({ branchDir: null }), 0).currentBranch).toBe('wc');
  });
});

describe('svnToStatus', () => {
  it('puts everything in the unstaged box when the shadow list is empty', () => {
    const raw: SvnStatusSnapshot = {
      changes: [change({ path: 'a.txt' }), change({ path: 'b.txt', status: 'A' })],
      wcVersion: '7M',
      serverRevision: null,
      pendingCount: 0,
      unversionedCount: 0,
      externalsBlocked: false,
    };
    const status = svnToStatus(raw);
    expect(status.changes).toHaveLength(2);
    expect(status.stagedCount).toBe(0);
    expect(status.unstagedCount).toBe(2);
    expect(status.changes.every((c) => c.staged === false)).toBe(true);
    expect(status.countsPending).toBe(false);
  });

  it('splits by the shadow list and normalises backslashes', () => {
    const raw: SvnStatusSnapshot = {
      changes: [change({ path: 'docs/a.txt' }), change({ path: 'docs/b.txt' })],
      wcVersion: '7M',
      serverRevision: 9,
      pendingCount: 1,
      unversionedCount: 0,
      externalsBlocked: false,
    };
    const status = svnToStatus(raw, ['docs\\a.txt']);
    expect(status.stagedCount).toBe(1);
    expect(status.unstagedCount).toBe(1);
    expect(status.changes.find((c) => c.path === 'docs/a.txt')?.staged).toBe(true);
  });

  it('drops directory entries (ChangeList only renders files)', () => {
    const raw: SvnStatusSnapshot = {
      changes: [change({ path: 'newdir', isDir: true, status: '?' }), change({ path: 'a.txt' })],
      wcVersion: '7M',
      serverRevision: null,
      pendingCount: 0,
      unversionedCount: 1,
      externalsBlocked: false,
    };
    const status = svnToStatus(raw);
    expect(status.changes.map((c) => c.path)).toEqual(['a.txt']);
  });

  it('keeps add/del null so the list renders +? instead of +0', () => {
    const file = svnChangeToFile(change());
    expect(file.add).toBeNull();
    expect(file.del).toBeNull();
    expect(file.origPath).toBeNull();
  });
});

describe('svnToCommits', () => {
  const page: SvnLogPage = {
    revisions: [
      { revision: 7, author: 'JaneDoe', ts: '2026-11-30T01:18:52.629870Z', msg: '第一条\n正文第二行', files: [] },
      { revision: 6, author: 'lisi', ts: '2026-11-29T10:00:00.000000Z', msg: '第二条', files: [] },
    ],
    totalLoaded: 2,
    hasMore: true,
    oldestLoaded: 6,
  };

  it('uses rN as hash so HistoryList can slice(0, 7) unchanged', () => {
    const log = svnToCommits(page);
    expect(log.commits[0]?.hash).toBe('r7');
    expect(log.commits[0]?.hash.slice(0, 7)).toBe('r7');
    expect(log.commits[1]?.shortHash).toBe('r6');
    expect(log.totalLoaded).toBe(2);
    expect(log.hasMore).toBe(true);
  });

  it('keeps only the first line as the list message but never invents parents', () => {
    const commit = svnRevisionToCommit(page.revisions[0]!);
    expect(commit.msg).toBe('第一条');
    // 假 parents 会让 computeGraph 画出不存在的合并点（docs/14 §7-1）
    expect(commit.parents).toEqual([]);
    expect(commit.isMerge).toBe(false);
    expect(commit.unpushed).toBe(false);
    expect(commit.authorEmail).toBe('');
  });
});
