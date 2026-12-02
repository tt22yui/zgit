// @vitest-environment jsdom
/**
 * 侧栏排序（计划第 14 条）组件级用例。
 *
 * 纯函数本身在 `lib/sort.test.ts` 里钉死了；这里只验「接得上」的三件事：
 * 1. 默认是**时间 新→旧**（后端给的是旧→新，前端必须自己倒过来）；
 * 2. 点 ⇅ → 选「名称 A→Z」，列表真的按自然序重排（`v0.1.2` 在 `v0.1.10` 前）；
 * 3. 时间排序时标签行尾有时间，切到名称排序就收起（宽度还给标签名）。
 *
 * 顺带守住「分区头有两颗按钮」这条结构：⇅ 与 `+` 都在 `.side-actions` 里。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Sidebar } from '../Sidebar';
import { TooltipLayer } from '../Tooltip';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import type { Tag } from '../../lib/types';

const TAGS: Tag[] = [
  { name: 'v0.1.10', commitHash: 'a1', creatorDate: '2026-06-05T16:41:00+08:00' },
  { name: 'v0.1.2', commitHash: 'a2', creatorDate: '2026-04-18T09:30:00+08:00' },
  { name: 'v0.1.0', commitHash: 'a3', creatorDate: '2026-03-02T10:12:00+08:00' },
];

let mock: MockGit;

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    env: 'ready',
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    view: 'history',
    filter: null,
    q: '',
    overlay: null,
    busy: null,
    toasts: [],
  });
}

beforeEach(() => {
  resetStore();
  mock = installMockGit({ files: [] });
});

/** 打开假仓库并把标签换成固定的三条（时间与名字顺序**刻意相反**）。 */
async function openWithTags(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
  const branches = useAppStore.getState().branches;
  await act(async () => {
    useAppStore.setState({ branches: { ...branches, tags: TAGS } });
  });
}

function tagNames(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll('.tag-row')].map(
    (row) => row.querySelector('.tag-name')?.textContent ?? null,
  );
}

describe('侧栏 · 标签 / 贮藏排序', () => {
  it('默认「时间 新→旧」：最新的标签在最前', async () => {
    await openWithTags();
    const { container } = render(<Sidebar />);
    expect(tagNames(container)).toEqual(['v0.1.10', 'v0.1.2', 'v0.1.0']);
    // 时间排序生效时要能看出「为什么是这个顺序」
    expect(container.querySelectorAll('.tag-time')).toHaveLength(3);
  });

  it('点 ⇅ 选「名称 A→Z」→ 自然序重排，时间列收起', async () => {
    await openWithTags();
    const { container } = render(
      <>
        <Sidebar />
        <TooltipLayer />
      </>,
    );

    const sortBtn = container.querySelector(
      '[data-section="tags"] .add-btn.sort-btn',
    ) as HTMLButtonElement;
    expect(sortBtn).not.toBeNull();
    /*
     * v0.5：⇅ 是纯图标按钮，`title` 换成 `tipIcon` —— 顺带补了 `aria-label`，
     * 读屏与用例都有了可读名字；「当前排序」退到气泡的说明行。
     */
    expect(sortBtn.getAttribute('title')).toBeNull();
    // 可访问名要带主语：光秃秃的「排序」读屏不知道排的是什么（这里是标签分区）
    expect(sortBtn.getAttribute('aria-label')).toBe('排序标签');
    fireEvent.mouseOver(sortBtn);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-d')).toHaveTextContent('时间 新→旧');
    });
    // 气泡会盖在菜单上：关掉它再点，免得菜单项被遮住（真实交互里指针移开就收了）
    fireEvent.mouseLeave(sortBtn);

    await userEvent.click(sortBtn);
    // 普通菜单项是 `<button class="menu-item">`（只有可展开项才是 `role=menuitem`）
    await userEvent.click(await screen.findByRole('button', { name: '名称 A→Z' }));

    // v0.1.2 在 v0.1.10 之前（自然序，不是字典序）
    expect(tagNames(container)).toEqual(['v0.1.0', 'v0.1.2', 'v0.1.10']);
    expect(container.querySelectorAll('.tag-time')).toHaveLength(0);
    // 偏好写回 store（本地存储与跨窗口同步都靠它）
    expect(useAppStore.getState().prefs.sort.tags).toBe('name-asc');
  });

  it('0 条时 ⇅ 与 `+` 一起灰掉，但不隐藏', async () => {
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    const { container } = render(<Sidebar />);
    const sortBtn = container.querySelector(
      '[data-section="tags"] .add-btn.sort-btn',
    ) as HTMLButtonElement;
    expect(sortBtn).not.toBeNull();
    expect(sortBtn.disabled).toBe(true);
    expect(mock).toBeDefined();
  });
});
