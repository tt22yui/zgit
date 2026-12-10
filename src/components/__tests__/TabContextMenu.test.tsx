// @vitest-environment jsdom
/**
 * v0.9 · 标签右键菜单（PRD 4.1 / CTX-01~04）+ 两个输入弹窗（ALS-01 / GRP-01）。
 *
 * 覆盖：
 * 1. 八项两组的**顺序与分割线数量**（截图逐项对齐；v0.3.18 删掉了关闭族四项）；
 * 2. 禁用态与 title 文案（无分组 / 无 remote / 未加载）；
 * 3. 每项点了之后真的调到对应动作；
 * 4. 复制仓库地址（origin 直连 / 多 remote 子菜单 / 无 remote 禁用）与复制本地路径；
 * 5. 别名弹窗与新建分组弹窗（预填全选、maxLength、Enter 保存、Esc 取消、空名提示、同名复用）；
 * 6. 键盘可达：↓↑ 移动、→ 进子菜单、Esc 逐级返回。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit } from '../../test/gitMock';
import { TabContextMenu } from '../TabContextMenu';
import { TabAliasModal, TabGroupModal } from '../Modal';
import { TabGroupRenameModal } from '../modals/tabModals';
import { DeleteGroupConfirmModal, MergeGroupConfirmModal } from '../modals/confirmRoutes';
import { PLATFORM } from '../../lib/platform';
import { useAppStore } from '../../store';
import type { TabMeta } from '../../lib/tabs';
import type { RepoSnapshot } from '../../lib/types';

const writeText = vi.fn(async (_text: string) => undefined);

function repoOf(path: string, name: string, remoteUrls: Record<string, string>): RepoSnapshot {
  const remotes = Object.keys(remoteUrls);
  return {
    path,
    name,
    gitVersion: 'git version test',
    currentBranch: 'main',
    detached: false,
    headHash: '9b43b16',
    ahead: 0,
    behind: 0,
    hasRemote: remotes.length > 0,
    remotes,
    remoteUrls,
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: true,
    changeCount: 0,
  };
}

function meta(name: string, extra: Partial<TabMeta> = {}): TabMeta {
  return {
    name,
    dirty: false,
    changeCount: 0,
    loaded: true,
    loading: false,
    alias: null,
    group: null,
    pin: null,
    ...extra,
  };
}

const A = 'D:/a';
const B = 'D:/b';
const C = 'D:/c';

/** 顶层菜单项（含分割线）的文本序列，用来做顺序快照。组头不是菜单项，跳过。 */
function topLevelRows(): string[] {
  const menu = document.querySelector('.menu-tabctx') as HTMLElement;
  return Array.from(menu.children)
    .filter((el) => !el.classList.contains('menu-grp'))
    .map((el) => {
      if (el.classList.contains('menu-sep')) {
        return '---';
      }
      return el.querySelector('.mi-main')?.textContent ?? '';
    });
}

/** 按文本取顶层菜单里的按钮（分割线 / 可展开行不是 button 时返回 null）。 */
function rowButton(label: string): HTMLButtonElement | null {
  const menu = document.querySelector('.menu-tabctx') as HTMLElement;
  return (
    (Array.from(menu.querySelectorAll<HTMLButtonElement>(':scope > button.menu-item')).find(
      (node) => node.querySelector('.mi-main')?.textContent === label,
    ) ?? null)
  );
}

function openMenu(path: string = A): ReturnType<typeof render> {
  return render(<TabContextMenu x={20} y={30} path={path} onClose={() => undefined} />);
}

beforeEach(() => {
  // 菜单里的动作会走 IPC（移除 → forget_recent_repo、激活 → open_repo），
  // 没有这个 mock 的话 `invoke` 返回 undefined，`addTab` 会炸在 `snapshot.path` 上。
  installMockGit({});
  writeText.mockClear();
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
  useAppStore.setState({
    openTabs: [A, B, C],
    activeTab: A,
    perRepo: {},
    tabMeta: { [A]: meta('repo-a'), [B]: meta('repo-b'), [C]: meta('repo-c') },
    groups: [],
    repo: repoOf(A, 'repo-a', { origin: 'git@example.com:team/a.git' }),
    busy: null,
    overlay: null,
    toasts: [],
  });
});

/* ==================== 1. 八项两组（v0.3.18 定：只剩「放哪」与「是谁」） ==================== */

describe('TabContextMenu · 顺序与分割线', () => {
  it('八项两组：分组与移动 → 身份（关闭族四项已删）', () => {
    openMenu();
    expect(topLevelRows()).toEqual([
      '移动到分组',
      '从分组中移除',
      '向左移动',
      '向右移动',
      '固定',
      '---',
      '设置别名…',
      '复制仓库地址',
      '复制本地路径',
    ]);
    // 只剩一条分隔线（两组）；多画一条就说明有人把空组又塞回了 `withGroups`
    const menu = document.querySelector('.menu-tabctx') as HTMLElement;
    expect(menu.querySelectorAll('.menu-sep')).toHaveLength(1);
  });

  it('关闭族四项彻底消失（本应用不是浏览器，关闭走标签上的 ×）', () => {
    openMenu();
    for (const label of ['关闭', '关闭其他标签页', '关闭右侧标签页', '移除']) {
      expect(rowButton(label), label).toBeNull();
    }
    // 顶层再没有危险项（原「移除」是唯一一条 danger）
    const menu = document.querySelector('.menu-tabctx') as HTMLElement;
    const topDanger = [...menu.querySelectorAll<HTMLElement>('[data-danger="1"]')].filter(
      (node) => node.parentElement === menu,
    );
    expect(topDanger).toHaveLength(0);
  });

  it('已固定时第 5 项变成「取消固定」', () => {
    useAppStore.setState({ tabMeta: { [A]: meta('repo-a', { pin: 1 }), [B]: meta('repo-b') } });
    openMenu();
    expect(topLevelRows()).toContain('取消固定');
    expect(topLevelRows()).not.toContain('固定');
  });

  it('「移动到分组」子菜单列出已有分组，当前分组带 ✓，末尾是「新建分组…」', () => {
    useAppStore.setState({
      tabMeta: { [A]: meta('repo-a', { group: '前端' }), [B]: meta('repo-b') },
      groups: ['前端', '后端'],
    });
    openMenu();
    const sub = document.querySelector('.menu-tabctx .has-sub .sub') as HTMLElement;
    const labels = Array.from(sub.querySelectorAll('.menu-item')).map((el) => ({
      label: el.querySelector('.mi-main')?.textContent,
      checked: el.classList.contains('is-checked'),
    }));
    expect(labels).toEqual([
      { label: '前端', checked: true },
      { label: '后端', checked: false },
      { label: '新建分组…', checked: false },
    ]);
  });

  it('分组项带行首色标，色号与标签连块同一套（groups 下标 % 6）', () => {
    // 7 个分组：前 6 个各一色，第 7 个必须循环回 g0 —— 与 `zoneOf().color` 完全一致。
    // 两处各算一次迟早会不一致，菜单里「my」是蓝的、标签条上是绿的，比不给颜色更糟。
    useAppStore.setState({
      tabMeta: { [A]: meta('repo-a') },
      groups: ['前端', '后端', '文档', '实验', '工具', '杂项', '第七组'],
    });
    openMenu();
    const items = Array.from(
      document.querySelectorAll<HTMLElement>('.menu-tabctx .has-sub .sub .menu-item'),
    );
    const styles = items.map(
      (el) => el.querySelector<HTMLElement>('.mi-swatch')?.getAttribute('style') ?? null,
    );
    expect(styles.slice(0, 7)).toEqual([
      expect.stringContaining('var(--tag-g0)'),
      expect.stringContaining('var(--tag-g1)'),
      expect.stringContaining('var(--tag-g2)'),
      expect.stringContaining('var(--tag-g3)'),
      expect.stringContaining('var(--tag-g4)'),
      expect.stringContaining('var(--tag-g5)'),
      expect.stringContaining('var(--tag-g0)'),
    ]);
    // 「新建分组…」没有色号：它不对应任何一组
    expect(styles[7]).toBeNull();
  });

  it('没有任何分组时子菜单只有「新建分组…」', () => {
    openMenu();
    const sub = document.querySelector('.menu-tabctx .has-sub .sub') as HTMLElement;
    expect(Array.from(sub.querySelectorAll('.menu-item')).map((el) => el.textContent)).toEqual([
      '新建分组…',
    ]);
  });
});

/* ==================== 1.5 组头（2026-11-30，方案 B） ==================== */

describe('TabContextMenu · 组头', () => {
  it('组内标签 → 菜单顶部是组头：色标 / 组名 / 标签数 / ✎ + 🗑，不是菜单项', async () => {
    useAppStore.setState({
      openTabs: [A, B, C],
      tabMeta: {
        [A]: meta('repo-a', { group: '前端' }),
        [B]: meta('repo-b', { group: '前端' }),
        [C]: meta('repo-c'),
      },
      groups: ['前端', '后端'],
    });
    openMenu();

    const menu = document.querySelector('.menu-tabctx') as HTMLElement;
    const head = menu.querySelector('.menu-grp') as HTMLElement;
    // 组头是第一个子节点，且在第一条菜单项之前（菜单项本身仍是 9 项，组头不参与）
    expect(menu.firstElementChild).toBe(head);
    expect(head.querySelector('.mg-name')?.textContent).toBe('前端');
    expect(head.querySelector('.mg-count')?.textContent).toBe('2 个标签');
    expect(head.querySelectorAll('button.mg-btn')).toHaveLength(2);
    // 色号与标签连块同源：groups 下标 0 → --tag-g0
    expect(head.querySelector<HTMLElement>('.mg-sw')?.getAttribute('style')).toContain(
      'var(--tag-g0)',
    );
    expect(topLevelRows()).toHaveLength(9);

    /*
     * 键盘：初始焦点仍落在第一条菜单项（组头的按钮不抢焦点），
     * 但 ✎ / 🗑 要参与 ↑↓ 导航 —— 从第一项按一下 ↑ 就回到组头的垃圾桶。
     */
    await waitFor(() => {
      expect(
        document.activeElement?.querySelector('.mi-main')?.textContent ??
          document.activeElement?.textContent,
      ).toBe('移动到分组');
    });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement?.getAttribute('title')).toBe('删除分组');
  });

  it('组头的计数含固定区里同组的标签（删组 / 改名会一起作用到它们）', () => {
    useAppStore.setState({
      openTabs: [A, B, C],
      tabMeta: {
        // A 固定在「前端」：视觉上脱离连块，归属还在这一组
        [A]: meta('repo-a', { group: '前端', pin: 1 }),
        [B]: meta('repo-b', { group: '前端' }),
        [C]: meta('repo-c'),
      },
      groups: ['前端'],
    });
    // 右键 B（连块里的那张）——组头数的是整组，不只是连块里看得见的
    openMenu(B);
    expect(document.querySelector('.menu-grp .mg-count')?.textContent).toBe('2 个标签');
  });

  it('未分组 / 孤儿组名 → 没有组头', () => {
    const first = openMenu();
    expect(document.querySelector('.menu-tabctx .menu-grp')).toBeNull();
    first.unmount();

    // `tabMeta.group` 指向一个没登记的名字（改过会话文件的脏数据）：
    // 标签按未分组渲染，菜单不能凭空造出一个组头
    useAppStore.setState({ tabMeta: { [A]: meta('repo-a', { group: '幽灵组' }) } });
    openMenu();
    expect(document.querySelector('.menu-tabctx .menu-grp')).toBeNull();
  });

  it('组头的 ✎ / 🗑 打开对应弹窗（改名 / 删除确认），并先关菜单', async () => {
    useAppStore.setState({
      tabMeta: { [A]: meta('repo-a', { group: '前端' }) },
      groups: ['前端'],
      overlay: null,
    });
    const first = openMenu();

    await userEvent.click(screen.getByTitle('重命名分组'));
    expect(useAppStore.getState().overlay).toEqual({ kind: 'tabGroupRename', name: '前端' });
    first.unmount();

    useAppStore.setState({ overlay: null });
    openMenu();
    await userEvent.click(screen.getByTitle('删除分组'));
    expect(useAppStore.getState().overlay).toEqual({ kind: 'confirmDeleteGroup', name: '前端' });
  });
});

/* ==================== 2. 禁用态与原因 ==================== */

describe('TabContextMenu · 禁用态与 title', () => {
  it('未分组 → 「从分组中移除」禁用 + 原因', () => {
    openMenu();
    const row = rowButton('从分组中移除') as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.dataset['tip']).toBe('这个标签还没有分组');
  });

  it('无 remote → 「复制仓库地址」禁用 + 原因', () => {
    useAppStore.setState({ repo: repoOf(A, 'repo-a', {}) });
    openMenu();
    const row = rowButton('复制仓库地址') as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.dataset['tip']).toBe('这个仓库没有配置远程地址');
  });

  it('未加载的标签 → 「复制仓库地址」禁用 + 原因（且提到先点一下标签）', () => {
    useAppStore.setState({
      openTabs: [A, B],
      tabMeta: { [A]: meta('repo-a'), [B]: meta('repo-b', { loaded: false }) },
    });
    openMenu(B);
    const row = rowButton('复制仓库地址') as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.dataset['tip'] ?? '').toContain('这个标签还没加载，先点一下标签');
  });

  it('写操作期间不再置灰任何条目（关闭族已删，剩下的都是可逆的元数据改动）', () => {
    useAppStore.setState({ busy: { kind: 'pull', label: '拉取中', path: A } });
    openMenu(A);
    // 组二两项都还能点，也没有「正在拉取，完成后再关闭」这类已经不适用的原因
    for (const label of ['设置别名…', '复制仓库地址', '复制本地路径', '固定']) {
      const row = rowButton(label) as HTMLButtonElement;
      expect(row.disabled, label).toBe(false);
      expect(row.title, label).not.toContain('完成后再关闭');
    }
  });
});

/* ==================== 3. 动作分发 ==================== */

describe('TabContextMenu · 点菜单项真的调动作', () => {
  it('固定 → tabMeta.pin 有值；再点取消固定 → null', async () => {
    const onClose = vi.fn();
    render(<TabContextMenu x={0} y={0} path={A} onClose={onClose} />);
    await userEvent.click(rowButton('固定') as HTMLButtonElement);
    expect(useAppStore.getState().tabMeta[A]?.pin).toBe(1);
    expect(onClose).toHaveBeenCalled();
  });

  it('关闭其他 / 关闭右侧 / 移除三条路径已随菜单项一起移除（store 动作仍在，但没有 UI 入口）', () => {
    openMenu(A);
    for (const label of ['关闭其他标签页', '关闭右侧标签页', '移除']) {
      expect(rowButton(label), label).toBeNull();
    }
  });

  it('从分组中移除：只清归属，空分组保留（GRP-02②）', async () => {
    useAppStore.setState({
      tabMeta: { [A]: meta('repo-a', { group: '前端' }), [B]: meta('repo-b') },
      groups: ['前端'],
    });
    render(<TabContextMenu x={0} y={0} path={A} onClose={() => undefined} />);
    await userEvent.click(rowButton('从分组中移除') as HTMLButtonElement);
    expect(useAppStore.getState().tabMeta[A]?.group).toBeNull();
    expect(useAppStore.getState().groups).toEqual(['前端']);
  });

  it('点某个分组 → 移进去（moveToGroup）', async () => {
    useAppStore.setState({ groups: ['前端'], tabMeta: { [A]: meta('repo-a') } });
    render(<TabContextMenu x={0} y={0} path={A} onClose={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: '前端' }));
    expect(useAppStore.getState().tabMeta[A]?.group).toBe('前端');
  });

  it('「设置别名…」/「新建分组…」只打开弹窗，不改任何元数据', async () => {
    render(<TabContextMenu x={0} y={0} path={A} onClose={() => undefined} />);
    await userEvent.click(rowButton('设置别名…') as HTMLButtonElement);
    expect(useAppStore.getState().overlay).toEqual({ kind: 'tabAlias', path: A });
    expect(useAppStore.getState().tabMeta[A]?.alias).toBeNull();
  });
});

/* ==================== 4. 复制仓库地址 ==================== */

describe('TabContextMenu · 复制仓库地址', () => {
  it('只有一个 remote → 直接复制，toast 说明已复制', async () => {
    render(<TabContextMenu x={0} y={0} path={A} onClose={() => undefined} />);
    await userEvent.click(rowButton('复制仓库地址') as HTMLButtonElement);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('git@example.com:team/a.git');
    });
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.title).toBe('已复制仓库地址');
  });

  it('多个 remote → 变成子菜单，列出（origin 优先）', async () => {
    useAppStore.setState({
      repo: repoOf(A, 'repo-a', {
        origin: 'git@example.com:team/a.git',
        upstream: 'https://example.com/up/a.git',
      }),
    });
    render(<TabContextMenu x={0} y={0} path={A} onClose={() => undefined} />);
    const sub = document.querySelector('.menu-tabctx .has-sub .sub') as HTMLElement;
    const labels = Array.from(sub.querySelectorAll('.menu-item')).map(
      (el) => el.querySelector('.mi-main')?.textContent,
    );
    // 第一个 has-sub 是「移动到分组」，第二个才是「复制仓库地址」
    const copySub = document.querySelectorAll('.menu-tabctx .has-sub')[1] as HTMLElement;
    const copyLabels = Array.from(copySub.querySelectorAll('.sub .menu-item')).map(
      (el) => el.querySelector('.mi-main')?.textContent,
    );
    expect(labels.length).toBeGreaterThan(0);
    expect(copyLabels).toEqual(['origin', 'upstream']);

    await userEvent.click(screen.getByRole('button', { name: 'upstream' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('https://example.com/up/a.git');
    });
  });

  it('非激活标签读它自己的数据片（perRepo）拿地址', async () => {
    useAppStore.setState({
      perRepo: {
        [B]: {
          ui: {
            view: 'history',
            filter: null,
            q: '',
            sideQ: '',
            fileScope: null,
            commit: null,
            stash: null,
            file: null,
            msg: '',
            pushAfter: true,
          },
          meta: meta('repo-b'),
          data: {
            repo: repoOf(B, 'repo-b', { origin: 'git@example.com:team/b.git' }),
            branches: { local: [], remote: [], tags: [] },
            log: [],
            hasMore: false,
            status: null,
            stashList: [],
            remoteTags: null,
            commitDetail: null,
            stashDetail: null,
            lastRefreshAt: 0,
            remoteTagsAt: 0,
          },
        },
      },
    });
    render(<TabContextMenu x={0} y={0} path={B} onClose={() => undefined} />);
    await userEvent.click(rowButton('复制仓库地址') as HTMLButtonElement);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('git@example.com:team/b.git');
    });
  });
});

/* ==================== 4b. 复制本地路径（v0.3.18） ==================== */

describe('TabContextMenu · 复制本地路径', () => {
  it('按本机平台给原生写法，toast 说明已复制并给出那段文本', async () => {
    render(<TabContextMenu x={0} y={0} path={A} onClose={() => undefined} />);
    await userEvent.click(rowButton('复制本地路径') as HTMLButtonElement);

    /*
     * jsdom 的 UA 由宿主决定（Windows → `win32`、macOS → `Macintosh`），
     * 所以这里按 `PLATFORM` 取期望值；`nativePath` 的两条分支本身在
     * `lib/paths.test.ts` 里显式传参钉过，不靠这条用例守。
     */
    const expected = PLATFORM === 'windows' ? 'D:\\a' : 'D:/a';
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expected);
    });
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.title).toBe('已复制本地路径');
    expect(toast?.sub).toBe(expected);
  });

  it('未加载的标签也能复制（本机路径不需要先 open_repo）', async () => {
    useAppStore.setState({
      openTabs: [A, B],
      tabMeta: { [A]: meta('repo-a'), [B]: meta('repo-b', { loaded: false }) },
    });
    render(<TabContextMenu x={0} y={0} path={B} onClose={() => undefined} />);
    const row = rowButton('复制本地路径') as HTMLButtonElement;
    expect(row.disabled).toBe(false);
    await userEvent.click(row);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
  });

  it('复制失败 → 走既有「复制失败，请手动复制」，副标题给内部路径（正斜杠，便于手抄）', async () => {
    // jsdom 没有 `document.execCommand`：写剪贴板失败后兜底也失败 → copyText 返回 false
    writeText.mockRejectedValueOnce(new Error('nope'));
    render(<TabContextMenu x={0} y={0} path={A} onClose={() => undefined} />);
    await userEvent.click(rowButton('复制本地路径') as HTMLButtonElement);

    await waitFor(() => {
      expect(useAppStore.getState().toasts.at(-1)?.title).toBe('复制失败，请手动复制');
    });
    expect(useAppStore.getState().toasts.at(-1)?.sub).toBe(A);
  });
});

/* ==================== 5. 两个弹窗 ==================== */

describe('TabAliasModal', () => {
  it('预填当前别名并全选；Enter 保存', async () => {
    useAppStore.setState({ tabMeta: { [A]: meta('repo-a', { alias: 'payment-api' }) } });
    render(<TabAliasModal path={A} />);

    const input = document.querySelector('.modal-b input') as HTMLInputElement;
    expect(input.value).toBe('payment-api');
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('payment-api'.length);
    // 硬限制 20 —— 但**按码点**算（ALS-02③），所以不再用 `maxlength`
    // （HTML 的 maxlength 按 UTF-16 码元计，emoji 占 2 → 只能输 10 个）
    expect(input.hasAttribute('maxlength')).toBe(false);

    await userEvent.clear(input);
    await userEvent.type(input, 'web-console{Enter}');
    await waitFor(() => {
      expect(useAppStore.getState().tabMeta[A]?.alias).toBe('web-console');
    });
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('没设过别名 → 预填仓库名（不是空框），全选着等用户覆盖', () => {
    useAppStore.setState({ tabMeta: { [A]: meta('repo-a') } });
    render(<TabAliasModal path={A} />);
    const input = document.querySelector('.modal-b input') as HTMLInputElement;
    expect(input.value).toBe('repo-a');
    expect(input.placeholder).toBe('repo-a');
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('repo-a'.length);
  });

  it('直接保存（值等于默认名）→ 不写别名（等于没起别名，不占一条 prefs 记录）', async () => {
    useAppStore.setState({ tabMeta: { [A]: meta('repo-a') } });
    render(<TabAliasModal path={A} />);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
    expect(useAppStore.getState().tabMeta[A]?.alias).toBeNull();
  });

  it('把默认名改掉几个字 → 存的是新名字（预填只是起点）', async () => {
    useAppStore.setState({ tabMeta: { [A]: meta('repo-a') } });
    render(<TabAliasModal path={A} />);
    // 输入框已全选：直接打字就是覆盖，不用先清空
    await userEvent.keyboard('a1{Enter}');
    await waitFor(() => {
      expect(useAppStore.getState().tabMeta[A]?.alias).toBe('a1');
    });
  });

  it('emoji 按码点计数：20 个 emoji 能全部输进去，第 21 个被裁掉', async () => {
    useAppStore.setState({ tabMeta: { [A]: meta('repo-a') } });
    render(<TabAliasModal path={A} />);
    const input = document.querySelector('.modal-b input') as HTMLInputElement;

    fireEvent.change(input, { target: { value: '😀'.repeat(20) } });
    expect(Array.from(input.value)).toHaveLength(20);

    fireEvent.change(input, { target: { value: '😀'.repeat(21) } });
    expect(Array.from(input.value)).toHaveLength(20);
  });

  it('清空并保存 = 删除别名（回落目录名）', async () => {
    useAppStore.setState({ tabMeta: { [A]: meta('repo-a', { alias: 'payment-api' }) } });
    render(<TabAliasModal path={A} />);
    const input = document.querySelector('.modal-b input') as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => {
      expect(useAppStore.getState().tabMeta[A]?.alias).toBeNull();
    });
  });

  it('Esc 取消：不改别名、关掉弹窗', async () => {
    useAppStore.setState({ tabMeta: { [A]: meta('repo-a', { alias: 'payment-api' }) } });
    render(<TabAliasModal path={A} />);
    const input = document.querySelector('.modal-b input') as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, 'oops{Escape}');
    expect(useAppStore.getState().tabMeta[A]?.alias).toBe('payment-api');
    expect(useAppStore.getState().overlay).toBeNull();
  });
});

describe('TabGroupModal', () => {
  it('空名 → 提示「请填写分组名」，不关闭、不建分组', async () => {
    useAppStore.setState({ groups: [], overlay: { kind: 'tabGroup', path: A } });
    render(<TabGroupModal path={A} />);
    await userEvent.click(screen.getByRole('button', { name: '创建并移入' }));
    expect(screen.getByText('请填写分组名')).not.toBeNull();
    expect(useAppStore.getState().groups).toEqual([]);
    expect(useAppStore.getState().overlay).not.toBeNull();
  });

  it('同名（忽略大小写）不新建第二个，直接移入并 toast', async () => {
    useAppStore.setState({ groups: ['FrontEnd'] });
    render(<TabGroupModal path={A} />);
    const input = document.querySelector('.modal-b input') as HTMLInputElement;
    // 16 也按码点算
    expect(input.hasAttribute('maxlength')).toBe(false);
    await userEvent.type(input, ' frontend {Enter}');
    await waitFor(() => {
      expect(useAppStore.getState().tabMeta[A]?.group).toBe('FrontEnd');
    });
    expect(useAppStore.getState().groups).toEqual(['FrontEnd']);
    expect(useAppStore.getState().toasts.at(-1)?.title).toBe('已移动到「FrontEnd」');
  });
});

/* ==================== 6. 键盘可达（CTX-04） ==================== */

describe('TabContextMenu · 键盘', () => {
  it('打开后焦点在第一项；↓ 移动、→ 进子菜单、Esc 逐级返回', async () => {
    const onClose = vi.fn();
    render(<TabContextMenu x={0} y={0} path={A} onClose={onClose} />);

    const first = document.querySelector('.menu-tabctx [data-row="1"]') as HTMLElement;
    await waitFor(() => {
      expect(document.activeElement).toBe(first);
    });

    /*
     * ↓ 逐项走，禁用项会被跳过（不可聚焦）：未分组时「从分组中移除」是禁用的；
     * 夹具里 A 是未分组区的第一张，所以「向左移动」也是禁用的 —— 第一下 ↓ 直接落在
     * 「向右移动」上。
     *
     * v0.3.17（计划第 8 条）：「固定」从组二挪进组一末尾，所以再一下 ↓ 落在它身上，
     * 第三下才跨过分隔线进「设置别名…」。
     */
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('向右移动');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('固定');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('设置别名…');

    /*
     * ↑ 回到第一项，→ 进子菜单（焦点落到子菜单第一项）。
     * 这里按 textContent 判而不是 `toBe(first)`：`[data-row="1"]` 命中的是外层行容器，
     * 真正吃焦点的是里面那个 `.menu-item` —— 加了两项之后行容器的嵌套关系变了，
     * 钉住元素引用只会让这条测试随 DOM 结构一起碎。
     */
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement?.textContent).toBe('固定');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement?.textContent).toBe('向右移动');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement?.textContent).toContain('移动到分组');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(document.activeElement?.closest('.sub')).not.toBeNull();
    });

    // 子菜单里按 Esc → 先收子菜单（不关整个菜单）
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement?.textContent).toContain('移动到分组');

    // 再按一次 Esc 才关整个菜单
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('Enter 在子菜单项上执行动作', async () => {
    useAppStore.setState({ groups: ['前端'], tabMeta: { [A]: meta('repo-a') } });
    render(<TabContextMenu x={0} y={0} path={A} onClose={() => undefined} />);

    const first = document.querySelector('.menu-tabctx [data-row="1"]') as HTMLElement;
    await waitFor(() => {
      expect(document.activeElement).toBe(first);
    });
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe('前端');
    });
    fireEvent.click(document.activeElement as HTMLElement);
    expect(useAppStore.getState().tabMeta[A]?.group).toBe('前端');
  });
});

/* ==================== 7. 分组改名 / 删除弹窗（2026-11-30） ==================== */

describe('TabGroupRenameModal · 重命名分组', () => {
  it('预填组名并全选；Enter 保存 → 分组改名、弹窗关闭', async () => {
    useAppStore.setState({
      openTabs: [A, B],
      tabMeta: { [A]: meta('repo-a', { group: '前端' }), [B]: meta('repo-b', { group: '前端' }) },
      groups: ['前端'],
      overlay: { kind: 'tabGroupRename', name: '前端' },
    });
    render(<TabGroupRenameModal name="前端" />);

    const input = screen.getByLabelText('新分组名') as HTMLInputElement;
    await waitFor(() => {
      expect(document.activeElement).toBe(input);
    });
    expect(input.value).toBe('前端');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(2);

    await userEvent.clear(input);
    await userEvent.type(input, '前端组{Enter}');

    expect(useAppStore.getState().groups).toEqual(['前端组']);
    expect(useAppStore.getState().tabMeta[B]?.group).toBe('前端组');
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('带 draft 打开（从合并确认返回）→ 输入框里是刚才打的名字', () => {
    useAppStore.setState({ groups: ['前端', '后端'], tabMeta: {} });
    render(<TabGroupRenameModal name="前端" draft="后端" />);
    const input = screen.getByLabelText('新分组名') as HTMLInputElement;
    expect(input.value).toBe('后端');
  });

  it('填已有分组名 → 先开合并确认，此时分组还没变', async () => {
    useAppStore.setState({
      openTabs: [A, B],
      tabMeta: { [A]: meta('repo-a', { group: '前端' }), [B]: meta('repo-b', { group: '后端' }) },
      groups: ['前端', '后端'],
      overlay: { kind: 'tabGroupRename', name: '前端' },
    });
    render(<TabGroupRenameModal name="前端" />);

    const input = screen.getByLabelText('新分组名') as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, '后端{Enter}');

    expect(useAppStore.getState().overlay).toEqual({
      kind: 'confirmMergeGroup',
      from: '前端',
      to: '后端',
      draft: '后端',
    });
    // 二次确认之前一个字都不改
    expect(useAppStore.getState().groups).toEqual(['前端', '后端']);
  });

  it('从合并确认点「取消」→ 回到改名框，且带回刚输入的名字', async () => {
    useAppStore.setState({
      openTabs: [A, B],
      tabMeta: { [A]: meta('repo-a', { group: '前端' }), [B]: meta('repo-b', { group: '后端' }) },
      groups: ['前端', '后端'],
      overlay: { kind: 'confirmMergeGroup', from: '前端', to: '后端', draft: '后端' },
    });
    render(<MergeGroupConfirmModal from="前端" to="后端" draft="后端" />);

    await userEvent.click(screen.getByText('取消'));

    expect(useAppStore.getState().overlay).toEqual({
      kind: 'tabGroupRename',
      name: '前端',
      draft: '后端',
    });
    expect(useAppStore.getState().groups).toEqual(['前端', '后端']);
  });

  it('空名：只提示、不关窗、不改分组；Esc 取消关窗', async () => {
    useAppStore.setState({
      openTabs: [A],
      tabMeta: { [A]: meta('repo-a', { group: '前端' }) },
      groups: ['前端'],
      overlay: { kind: 'tabGroupRename', name: '前端' },
    });
    render(<TabGroupRenameModal name="前端" />);

    const input = screen.getByLabelText('新分组名') as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, '   {Enter}');

    expect(screen.getByText('请填写分组名')).toBeTruthy();
    expect(useAppStore.getState().groups).toEqual(['前端']);
    expect(useAppStore.getState().overlay).toEqual({ kind: 'tabGroupRename', name: '前端' });

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(useAppStore.getState().overlay).toBeNull();
  });
});

describe('MergeGroupConfirmModal · 合并确认', () => {
  it('确认后两个组合并成目标组，标签一张都不少', async () => {
    useAppStore.setState({
      openTabs: [A, B],
      tabMeta: { [A]: meta('repo-a', { group: '前端' }), [B]: meta('repo-b', { group: '后端' }) },
      groups: ['前端', '后端'],
      overlay: { kind: 'confirmMergeGroup', from: '前端', to: '后端', draft: '后端' },
    });
    render(<MergeGroupConfirmModal from="前端" to="后端" draft="后端" />);

    expect(screen.getByText('合并到「后端」？')).toBeTruthy();
    expect(
      screen.getByText('「前端」的 1 个标签会并入「后端」，「前端」随即消失。标签都不会被关闭。'),
    ).toBeTruthy();

    await userEvent.click(screen.getByText('合并'));

    await waitFor(() => {
      expect(useAppStore.getState().groups).toEqual(['后端']);
    });
    expect(useAppStore.getState().tabMeta[A]?.group).toBe('后端');
    expect(useAppStore.getState().openTabs).toEqual([A, B]);
  });
});

describe('DeleteGroupConfirmModal · 删除分组', () => {
  it('文案说清「标签不会被关闭」；确认后解散分组、不关标签', async () => {
    useAppStore.setState({
      openTabs: [A, B],
      tabMeta: { [A]: meta('repo-a', { group: '前端' }), [B]: meta('repo-b', { group: '前端' }) },
      groups: ['前端'],
      overlay: { kind: 'confirmDeleteGroup', name: '前端' },
    });
    render(<DeleteGroupConfirmModal name="前端" />);

    expect(screen.getByText('删除分组「前端」？')).toBeTruthy();
    expect(screen.getByText('2 个标签会回到未分组区，标签不会被关闭。')).toBeTruthy();

    await userEvent.click(screen.getByText('删除分组'));

    await waitFor(() => {
      expect(useAppStore.getState().groups).toEqual([]);
    });
    expect(useAppStore.getState().tabMeta[A]?.group).toBeNull();
    // 标签一张都没少 —— 这是「删组」与「关标签」的分界
    expect(useAppStore.getState().openTabs).toEqual([A, B]);
  });
});
