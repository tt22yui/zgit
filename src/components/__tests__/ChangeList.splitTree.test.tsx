// @vitest-environment jsdom
/**
 * 散条完整版三件事（v0.3.17）：
 *
 * ① **两个区域固定各占一半** —— jsdom 没有布局，量不出高度，只能钉 CSS 契约
 *    （两块都是 `flex: 1 1 0`，且不再有「按内容分配 / 空态让位」的特例）；
 * ② **全部展开 / 全部收起** —— 只在树视图出现、**幂等**、两区各自独立；
 * ③ **详情文件清单的树状切换** —— 单文件不显示、标记（`is-scope` / `is-emph`）不丢、
 *    偏好记得住。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ChangeList } from '../ChangeList';
import { DetailPanel } from '../DetailPanel';
import { change, installMockGit } from '../../test/gitMock';
import { cloneDefaults, sanitizePrefs } from '../../lib/prefs';
import { useAppStore } from '../../store';

/*
 * jsdom 环境里 `import.meta.url` 不是 file: 协议，所以用 `process.cwd()` 拼路径
 * （`theme.tokens.test.ts` 也是这么读的）。
 */
const css = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器的全部声明。 */
function decls(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\}|,)\\s*${escaped}\\s*\\{([^{}]*)\\}`, 'g');
  const parts: string[] = [];
  for (let m = re.exec(css); m !== null; m = re.exec(css)) {
    parts.push(m[1] ?? '');
  }
  return parts.join('\n');
}

function resetStore(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    env: 'ready',
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    commitDetail: null,
    view: 'changes',
    filter: null,
    sel: [],
    fold: {},
    chgCollapsed: { unstaged: [], staged: [] },
    busy: null,
    toasts: [],
    detailLoading: false,
    activeFile: null,
    fileScope: null,
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('changes');
  });
}

beforeEach(() => {
  resetStore();
});

/* ------------------------------- ① 50/50 ------------------------------- */
describe('① 两个区域固定各占一半', () => {
  it('两块都是 `flex: 1 1 0`：与内容多少无关，按 grow 均分可用高度', () => {
    expect(decls('.chg-pane')).toMatch(/flex:\s*1 1 0/);
  });

  it('不再有「空态让位 / 某一侧拿大头 / 最小高度」的特例（那三个就是「变来变去」的来源）', () => {
    // `.is-empty` 那条 `flex: 0 0 auto` 已删；`.is-unstaged` / `.is-staged` 的 min-height 也删了
    expect(decls('.chg-pane.is-empty')).not.toMatch(/flex:/);
    expect(decls('.chg-pane.is-unstaged')).not.toMatch(/min-height/);
    expect(decls('.chg-pane.is-staged')).not.toMatch(/min-height/);
  });

  it('分隔线算在各自那一块里（`border-box`），不会把总高算超', () => {
    // 分隔线是 `.chg-pane + .chg-pane` 的 border-top，而 `.chg-pane` 的 flex-basis 是 0
    expect(decls('.chg-pane + .chg-pane')).toContain('border-top');
    expect(decls('.chg-pane')).toMatch(/flex:\s*1 1 0/);
  });
});

/* ---------------------- ② 全部展开 / 全部收起 ---------------------- */
describe('② 全部展开 / 全部收起', () => {
  it('只在树视图出现：列表模式没有这两个按钮', async () => {
    installMockGit({ files: [change('src/app/a.ts', false), change('src/app/b.ts', false)] });
    await openRepo();

    render(<ChangeList />);
    expect(document.querySelector('[data-act="expand-all"]')).toBeNull();

    // 切成树状（第一颗按钮就是「切换为树视图」）
    const treeBtn = document.querySelector<HTMLElement>('.chg-pane.is-unstaged .chg-view-btn');
    expect(treeBtn).not.toBeNull();
    fireEvent.click(treeBtn as HTMLElement);
    await waitFor(() => {
      expect(document.querySelector('[data-act="expand-all"]')).not.toBeNull();
      expect(document.querySelector('[data-act="collapse-all"]')).not.toBeNull();
    });
  });

  it('全部收起 / 全部展开：幂等（重复点不改变状态、不抖）', async () => {
    installMockGit({ files: [change('src/app/a.ts', false), change('src/app/b.ts', false)] });
    await openRepo();
    render(<ChangeList />);
    fireEvent.click(document.querySelector<HTMLElement>('.chg-pane.is-unstaged .chg-view-btn') as HTMLElement);

    const collapse = await waitFor(() => {
      const btn = document.querySelector<HTMLElement>('[data-act="collapse-all"]');
      expect(btn).not.toBeNull();
      return btn as HTMLElement;
    });
    fireEvent.click(collapse);
    await waitFor(() => {
      expect(useAppStore.getState().chgCollapsed.unstaged.length).toBeGreaterThan(0);
    });
    const afterFirst = [...useAppStore.getState().chgCollapsed.unstaged].sort();

    // 再点一次「收起」：状态不变（幂等）
    fireEvent.click(collapse);
    await act(async () => {
      await Promise.resolve();
    });
    expect([...useAppStore.getState().chgCollapsed.unstaged].sort()).toEqual(afterFirst);

    // 展开两次：第一次清空，第二次保持空
    const expand = document.querySelector<HTMLElement>('[data-act="expand-all"]') as HTMLElement;
    fireEvent.click(expand);
    await waitFor(() => {
      expect(useAppStore.getState().chgCollapsed.unstaged).toEqual([]);
    });
    fireEvent.click(expand);
    await act(async () => {
      await Promise.resolve();
    });
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual([]);
  });

  it('两区各自独立：收起「未暂存」不影响「已暂存」', async () => {
    installMockGit({
      files: [change('src/app/a.ts', false), change('lib/b.ts', true)],
    });
    await openRepo();
    render(<ChangeList />);
    // 两区都切成树状
    for (const pane of ['is-unstaged', 'is-staged']) {
      const btn = document.querySelector<HTMLElement>(`.chg-pane.${pane} .chg-view-btn`);
      if (btn !== null) {
        fireEvent.click(btn);
      }
    }
    await waitFor(() => {
      expect(document.querySelectorAll('[data-act="collapse-all"]')).toHaveLength(2);
    });
    fireEvent.click(
      document.querySelector<HTMLElement>('.chg-pane.is-unstaged [data-act="collapse-all"]') as HTMLElement,
    );
    await waitFor(() => {
      expect(useAppStore.getState().chgCollapsed.unstaged.length).toBeGreaterThan(0);
    });
    expect(useAppStore.getState().chgCollapsed.staged).toEqual([]);
  });
});

/* ------------------- ③ 详情文件清单的树状切换 ------------------- */
describe('③ 详情面板 · 树状文件清单', () => {
  /** 造一个提交详情（两个文件，同一目录）。 */
  function seedDetail(paths: string[]): void {
    const hash = 'abc1234';
    useAppStore.setState({
      view: 'history',
      /* 详情要 `commit`（当前选中）与 `commitDetail` 对得上才会渲染正文与文件清单 */
      commit: hash,
      commitDetail: {
        commit: {
          hash,
          shortHash: 'abc1234',
          msg: 'feat: 两个文件',
          author: 'tester',
          authorEmail: 't@example.com',
          ts: '2026-11-20T09:00:00+08:00',
          parents: [],
          isMerge: false,
          unpushed: false,
        },
        body: '',
        files: paths.map((path) => ({
          path,
          origPath: null,
          status: 'M' as const,
          add: 3,
          del: 1,
          binary: false,
          staged: false,
        })),
      },
      fileScope: paths[0] ?? null,
      activeFile: null,
    });
  }

  it('平铺模式没有切换按钮以外的结构；单文件时**不显示**切换按钮', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts']);
    render(<DetailPanel />);
    expect(screen.queryByRole('button', { name: /切换为树视图/ })).toBeNull();
  });

  it('多文件：点「树状」按目录分组；`is-scope` / `is-emph` 标记仍在', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    render(<DetailPanel />);

    const toggle = await screen.findByRole('button', { name: '切换为树视图' });
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(document.querySelector('.d-dir-row')).not.toBeNull();
    });
    // 目录行有一个，文件行两个（目录默认展开）
    expect(document.querySelectorAll('.d-dir-row')).toHaveLength(1);
    expect(document.querySelectorAll('.d-file')).toHaveLength(2);
    // 标记不丢：文件范围那一行仍是 is-scope，且多文件时加重
    const scoped = document.querySelector('.d-file.is-scope');
    expect(scoped).not.toBeNull();
    expect(scoped?.className).toContain('is-emph');
  });

  it('偏好记得住：点一次写进 prefs.detailTree，重启后仍生效', async () => {
    installMockGit({});
    await openRepo();
    seedDetail(['src/app/a.ts', 'src/app/b.ts']);
    render(<DetailPanel />);
    fireEvent.click(await screen.findByRole('button', { name: '切换为树视图' }));
    await waitFor(() => {
      expect(useAppStore.getState().prefs.detailTree).toBe(true);
    });
    // 落盘 → 再读回来还是 true（与两个 changeTree* 同一条链路）
    expect(JSON.parse(localStorage.getItem('zgit.prefs.v1') ?? '{}').detailTree).toBe(true);
    expect(sanitizePrefs(JSON.parse(localStorage.getItem('zgit.prefs.v1') ?? '{}')).detailTree).toBe(
      true,
    );
  });
});
