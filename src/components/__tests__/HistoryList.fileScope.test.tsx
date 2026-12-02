// @vitest-environment jsdom
/**
 * 单文件提交历史（v0.3.17，计划第 5 条；原型 `prototype/file-history.html`）。
 *
 * 这一份守「前端接线」与两种 UI 形态：
 * 1. 入口 → `get_log` 真的带上 `filePath`（后端用 `git log --follow` 收窄，
 *    Rust 侧的分页 / 改名跟随另有单测）；
 * 2. 范围条：32px、路径（目录淡一档）、计数、清除；
 * 3. 清除 → 回到整条历史（再拉一次，`filePath` 变回 null）；
 * 4. 空态：这个文件没有历史时给一句话，不白屏、范围条仍在；
 * 5. 详情多文件时「本文件」行有左条 + 淡底 + 角标，单文件时不加重。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { HistoryList } from '../HistoryList';
import { DetailPanel } from '../DetailPanel';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { Commit } from '../../lib/types';

const REPO = 'D:/tmp/fake-repo';

const commit = (hash: string, msg = `提交 ${hash}`): Commit => ({
  hash,
  shortHash: hash.slice(0, 7),
  parents: [],
  msg,
  author: 'tester',
  authorEmail: 'tester@example.com',
  ts: '2026-11-01T10:00:00+08:00',
  unpushed: false,
  isMerge: false,
});

function reset(): void {
  const prefs = cloneDefaults();
  useAppStore.setState({
    prefs,
    cols: { ...prefs.cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    view: 'history',
    commit: null,
    stash: null,
    sel: [],
    anchor: null,
    activeFile: null,
    busy: null,
    bgSync: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    menu: null,
    overlay: null,
    toasts: [],
    commitDetail: null,
    stashDetail: null,
    detailLoading: false,
    filter: null,
    q: '',
    fileScope: null,
    logLoading: false,
    moreLoading: false,
    hasMore: false,
    switching: false,
    switchEpoch: 0,
    switchSeen: 0,
  });
}

let mock: MockGit;

/** 打开假仓库（顺带把 `lastRefreshAt` 等基线状态跑出来）。 */
async function openRepo(): Promise<void> {
  mock = installMockGit({});
  await act(async () => {
    await useAppStore.getState().openRepo(REPO);
    useAppStore.getState().setView('history');
  });
}

beforeEach(() => {
  reset();
  document.body.innerHTML = '';
});

describe('单文件历史 · 入口与后端参数', () => {
  it('viewFileHistory → 切到历史视图、记住范围，并把 filePath 传给 get_log', async () => {
    await openRepo();
    await act(async () => {
      await useAppStore.getState().viewFileHistory('src/App.tsx');
    });

    const state = useAppStore.getState();
    expect(state.view).toBe('history');
    expect(state.fileScope).toBe('src/App.tsx');
    expect(mock.lastArgs('get_log')?.['filePath']).toBe('src/App.tsx');
    // 没动别的过滤条件（ref / 关键词各管各的）
    expect(mock.lastArgs('get_log')?.['q']).toBeNull();
  });

  it('已经在看同一个文件时再点一次不重复请求（连点不该白发一次 IPC）', async () => {
    await openRepo();
    await act(async () => {
      await useAppStore.getState().viewFileHistory('src/App.tsx');
    });
    const before = mock.count('get_log');

    await act(async () => {
      await useAppStore.getState().viewFileHistory('src/App.tsx');
    });
    expect(mock.count('get_log')).toBe(before);
  });

  it('clearFileScope → 范围归零，并用 filePath=null 重新拉一次', async () => {
    await openRepo();
    await act(async () => {
      await useAppStore.getState().viewFileHistory('src/App.tsx');
    });
    await act(async () => {
      await useAppStore.getState().clearFileScope();
    });

    expect(useAppStore.getState().fileScope).toBeNull();
    expect(mock.lastArgs('get_log')?.['filePath']).toBeNull();
  });
});

describe('单文件历史 · 范围条', () => {
  const seedScoped = (log: Commit[]): void => {
    useAppStore.setState({
      repo: {
        path: REPO,
        name: 'fake-repo',
        headHash: 'aaaaaaa',
        branch: 'main',
        detached: false,
      } as never,
      activeTab: REPO,
      view: 'history',
      fileScope: 'src/ui/App.tsx',
      log,
      hasMore: false,
      logLoading: false,
    });
  };

  it('出现 32px 范围条：目录淡一档 + 文件名 + 计数 + 清除按钮', () => {
    seedScoped([commit('aaaaaaa'), commit('bbbbbbb')]);
    const { container } = render(<HistoryList />);

    const bar = container.querySelector('.scope-bar');
    expect(bar).not.toBeNull();
    expect(bar?.querySelector('.scope-path .dir')?.textContent).toBe('src/ui/');
    expect(bar?.querySelector('.scope-path')?.textContent).toBe('src/ui/App.tsx');
    expect(bar?.querySelector('.scope-cnt')?.textContent).toBe('2');
    expect(bar?.querySelector('.scope-clear')?.textContent).toContain('清除');
    // 贴列表：范围条在 `.hist-scroll` 之前（不在滚动容器里，不跟着滚走）
    const scroll = container.querySelector('.hist-scroll');
    expect(bar?.compareDocumentPosition(scroll as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('没有范围时不渲染范围条（整条历史的常态一个像素都不变）', () => {
    seedScoped([commit('aaaaaaa')]);
    useAppStore.setState({ fileScope: null });
    const { container } = render(<HistoryList />);
    expect(container.querySelector('.scope-bar')).toBeNull();
  });

  it('该文件没有历史 → 一句话空态，范围条仍在（可以直接清除）', () => {
    seedScoped([]);
    const { container } = render(<HistoryList />);

    expect(screen.getByText('这个文件还没有提交历史')).toBeInTheDocument();
    expect(container.querySelector('.scope-bar')).not.toBeNull();
    // 不是「这个仓库还没有提交」那条（会误导成仓库是空的）
    expect(screen.queryByText('这个仓库还没有提交')).toBeNull();
  });

  it('点「清除」→ 回到整条历史', async () => {
    await openRepo();
    await act(async () => {
      await useAppStore.getState().viewFileHistory('src/App.tsx');
    });
    const { container } = render(<HistoryList />);

    await userEvent.click(container.querySelector('.scope-clear') as Element);
    expect(useAppStore.getState().fileScope).toBeNull();
  });
});

describe('详情面板 · 本文件那一行', () => {
  /** 打开历史并选中 HEAD，然后把详情换成给定的文件清单。 */
  async function openDetailWith(files: string[]): Promise<void> {
    mock = installMockGit({});
    await act(async () => {
      await useAppStore.getState().openRepo(REPO);
      useAppStore.getState().setView('history');
      await useAppStore.getState().selectCommit('9b43b16aa');
    });
    const detail = useAppStore.getState().commitDetail;
    if (detail === null) {
      throw new Error('详情没有加载出来');
    }
    useAppStore.setState({
      commitDetail: { ...detail, files: files.map((path) => change(path, false)) },
    });
  }

  it('多文件时：本文件那行有左条 + 淡底 + 加粗 + 「本文件」角标', async () => {
    await openDetailWith(['src/App.tsx', 'docs/a.md']);
    useAppStore.setState({ fileScope: 'src/App.tsx' });

    const { container } = render(<DetailPanel />);
    const row = container.querySelector('.d-file.is-scope');
    expect(row).not.toBeNull();
    expect(row?.classList.contains('is-emph')).toBe(true);
    expect(row?.querySelector('.tag-scope')?.textContent).toBe('本文件');
  });

  it('只改一个文件时不加重（那时高亮是噪音）', async () => {
    await openDetailWith(['src/App.tsx']);
    useAppStore.setState({ fileScope: 'src/App.tsx' });

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('.d-file.is-emph')).toBeNull();
    expect(container.querySelector('.tag-scope')).toBeNull();
  });

  it('范围是别的文件时，这里一行都不标', async () => {
    await openDetailWith(['src/App.tsx', 'docs/a.md']);
    useAppStore.setState({ fileScope: 'docs/other.md' });

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('.d-file.is-scope')).toBeNull();
  });
});

/* ============ 范围条的 CSS 契约（v0.3.17） ============ */

describe('范围条 · CSS 契约', () => {
  /** 读样式表（jsdom 里也能读文件；与 `nametag.css.test.ts` 同一做法）。 */
  const css = readFileSync(join(process.cwd(), 'src', 'styles.css'), 'utf8').replace(/\r\n/g, '\n');

  const ruleOf = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
    return match?.[1] ?? '';
  };

  it('高度 32px、左侧 2px accent 斜条 —— 与原型一致', () => {
    const bar = ruleOf('.scope-bar');
    expect(bar).toContain('height: 32px');
    const lead = ruleOf('.scope-bar::before');
    expect(lead).toContain('width: 2px');
    expect(lead).toContain('background: var(--accent)');
  });

  it('颜色全走令牌，没有 color-mix（旧 WebView2 不认）', () => {
    for (const selector of ['.scope-bar', '.scope-path', '.scope-cnt', '.scope-clear', '.d-file.is-scope.is-emph']) {
      const body = ruleOf(selector);
      expect(body, `${selector} 里不许出现 color-mix`).not.toContain('color-mix');
    }
  });
});
