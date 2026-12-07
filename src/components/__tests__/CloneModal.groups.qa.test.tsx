// @vitest-environment jsdom
/**
 * QA 独立复核（v0.3.20「克隆弹窗支持选择标签分组」）：对抗用例。
 *
 * 与工程师的 `CloneModal.groups.test.tsx` 不重叠 —— 那边覆盖的正向流程这里不重写，
 * 只挑「看着挺好、实际会漏」的六类：
 *
 * 1. **上限 24**：入口必须 disabled 且带原因（title）；而且就算用户硬走 store，
 *    第 25 个组名也不许把自己撑成 25 组、不许给标签一个不存在的归属。
 * 2. **分组落点**：认证失败带走的分组要能原样落进 `overlay.prefill.group`，
 *    再开框时（新建分组那条路）下拉的当前值要对得上。
 * 3. **Esc 的真实传播**：工程师那条 Esc 用例只渲染了 `CloneModal`，没有挂
 *    `useShortcuts` 的 window 监听，所以「Esc 被那一行拦住」其实没被证明。
 *    这里自己挂一个与 `useShortcuts` 同形的 window keydown 监听，并配一条
 *    **正对照**（在弹窗空白处按 Esc 必须关掉弹窗），确认这个监听真的生效。
 * 4. **toast 只有一条**：克隆成功后不许出现「已移动到…」（那说明走了 `createGroupAndMove`）。
 * 5. **三条校验的文案与顺序**：用「两个都错」的组合确认先报哪一条。
 * 6. **可访问性**：建组输入行的可访问名字、下拉的 aria-label。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { CloneModal } from '../CloneModal';
import { installMockGit } from '../../test/gitMock';
import { useAppStore, type ClonePrefill } from '../../store';
import { MAX_GROUPS } from '../../lib/tabs';

/** 下拉按钮的读屏名字（`Select` 的 `ariaLabel`） */
const SEL_LABEL = '克隆后放进哪个分组';
/** 0 组时的建组入口文案 */
const NEW_ONLY_EMPTY = '＋ 新建分组并放进去';
/** 有组时的建组入口文案（全角加号，与原型一致） */
const NEW_ONLY_FULL = '＋ 新建分组…';

const URL = 'https://h/a/hello-zgit.git';
const PARENT = 'D:/repo/qa';
const PATH = `${PARENT}/hello-zgit`;

function reset(groups: string[] = []): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    groups,
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    overlay: { kind: 'clone' },
    busy: null,
    toasts: [],
    recentRepos: [],
  });
}

/**
 * 与 `useShortcuts` 同形的 window 监听：Esc 时若还有 overlay 就关掉它。
 *
 * 复刻那一段（`src/hooks/useShortcuts.ts` 的「浮层菜单 → 弹窗 → 输入框失焦」）
 * 而不是 `render` 整个 App：只需要「window 上有没有收到 keydown」这一个信号。
 */
function installEscapeCloser(): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') {
      return;
    }
    const state = useAppStore.getState();
    if (state.overlay !== null) {
      state.setOverlay(null);
    }
  };
  window.addEventListener('keydown', onKeyDown);
  return () => {
    window.removeEventListener('keydown', onKeyDown);
  };
}

let offEscape: () => void = () => undefined;

beforeEach(() => {
  reset();
  offEscape = installEscapeCloser();
});

afterEach(() => {
  offEscape();
});

async function fillUrlAndDir(): Promise<void> {
  await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, URL);
  await userEvent.type(document.getElementById('cloneDir') as HTMLElement, PARENT);
}

/**
 * 通过界面新建一个分组。
 *
 * v1.2.x 起这是「有值、但还没登记进 store.groups」的**唯一真实来源**（认证失败后不再
 * 回填克隆框，`prefill` 那趟回程票已经取消），所以原来靠 `prefill.group` 造状态的用例
 * 都改走这里。
 */
async function createGroup(name: string): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: /新建分组/ }));
  await userEvent.type(screen.getByLabelText('新分组名'), name);
  await userEvent.click(screen.getByRole('button', { name: '确定' }));
}

/**
 * 取回程票。不是错误弹窗时**直接抛**而不是返回 `undefined`：
 * 否则「`prefill.group` 应该是 undefined」那条用例会变成恒真的空断言。
 */
function errorPrefill(): ClonePrefill | undefined {
  const overlay = useAppStore.getState().overlay;
  if (overlay === null || typeof overlay === 'string' || overlay.kind !== 'error') {
    throw new Error(`overlay 不是错误弹窗：${JSON.stringify(overlay)}`);
  }
  return overlay.prefill;
}

describe('QA · 分组上限 24', () => {
  it('满 24 组时入口 disabled，并带一句「为什么」', () => {
    reset(Array.from({ length: MAX_GROUPS }, (_, index) => `g${index}`));
    render(<CloneModal />);

    const entry = screen.getByRole('button', { name: NEW_ONLY_FULL });
    expect(entry).toBeDisabled();
    // 禁用原因：`title` 在按钮上（读屏支持参差，见回报里的可访问性结论）
    expect(entry).toHaveAttribute('title', expect.stringContaining(String(MAX_GROUPS)));
  });

  it('满 24 组时点入口不会展开输入行（禁用是真禁用）', async () => {
    reset(Array.from({ length: MAX_GROUPS }, (_, index) => `g${index}`));
    render(<CloneModal />);

    await userEvent.click(screen.getByRole('button', { name: NEW_ONLY_FULL }));

    expect(screen.queryByLabelText('新分组名')).toBeNull();
  });

  it('满 24 组时下拉本身仍可用（只堵「新建」，不堵「选已有的」）', async () => {
    reset(Array.from({ length: MAX_GROUPS }, (_, index) => `g${index}`));
    render(<CloneModal />);

    const sel = screen.getByRole('button', { name: SEL_LABEL });
    expect(sel).toBeEnabled();
    expect(sel).toHaveTextContent('不分组');
  });
});

describe('QA · 认证失败时把分组带走', () => {
  it('AUTH_REQUIRED 时把选中的分组带进 overlay.prefill.group', async () => {
    const mock = installMockGit({});
    reset(['工作']);
    mock.failOnce('clone_repo', 'AUTH_REQUIRED');
    render(<CloneModal />);

    await userEvent.click(screen.getByRole('button', { name: SEL_LABEL }));
    await userEvent.click(screen.getByRole('button', { name: '工作' }));
    await fillUrlAndDir();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    await waitFor(() => {
      expect(useAppStore.getState().overlay).toMatchObject({ kind: 'error' });
    });
    const prefill = errorPrefill();
    expect(prefill?.group).toBe('工作');
    expect(prefill?.url).toBe(URL);
    expect(prefill?.dir).toBe(PARENT);
    // 失败（哪怕只是要认证）也不许登记分组
    expect(useAppStore.getState().groups).toEqual(['工作']);
  });

  it('新建一个还没登记的分组 → 下拉的当前值立刻就是它（不用再去菜单里找）', async () => {
    reset(['工作', '存档']);
    render(<CloneModal />);
    await createGroup('归档');

    expect(screen.getByRole('button', { name: SEL_LABEL })).toHaveTextContent('归档');
  });

  it('没选分组时 prefill.group 是 undefined（别把「不分组」写成空串带回去）', async () => {
    const mock = installMockGit({});
    reset(['工作']);
    mock.failOnce('clone_repo', 'AUTH_REQUIRED');
    render(<CloneModal />);

    await fillUrlAndDir();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    await waitFor(() => {
      expect(useAppStore.getState().overlay).toMatchObject({ kind: 'error' });
    });
    expect(errorPrefill()?.group).toBeUndefined();
  });

  it('0 个分组时新建一个 → 也要画下拉，当前值显示那个组（否则用户以为在「不分组」）', async () => {
    const mock = installMockGit({});
    reset([]);
    render(<CloneModal />);
    await createGroup('工作');

    /*
     * P1 修复后的契约：**「有值」本身就是画下拉的理由**。
     *
     * 用户刚建的名字是「还没登记进 `groups`」的合法值（登记只发生在克隆成功之后），
     * 所以这里 `groups` 是空的、却真有一个生效中的分组。只看 `groups.length` 的话，
     * 界面上「工作」三个字一处都不出现，用户以为自己在「不分组」，点下去却进了「工作」。
     */
    expect(screen.getByRole('button', { name: SEL_LABEL })).toHaveTextContent('工作');
    // 名字还没登记，所以入口文案仍是「并放进去」那一版（而不是「＋ 新建分组…」）
    expect(screen.getByRole('button', { name: NEW_ONLY_EMPTY })).toBeInTheDocument();

    // 显示对了，生效也得照旧：提交后真进「工作」，且此刻才登记
    await fillUrlAndDir();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));
    await waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe(PATH);
    });
    expect(useAppStore.getState().groups).toEqual(['工作']);
    expect(useAppStore.getState().tabMeta[PATH]?.group).toBe('工作');
    expect(mock.count('clone_repo')).toBe(1);
  });
});

describe('QA · 键盘：Esc 不能把克隆框一起关掉', () => {
  it('正对照：在弹窗空白处按 Esc，overlay 被关掉（证明监听真的生效）', () => {
    render(<CloneModal />);
    expect(useAppStore.getState().overlay).toEqual({ kind: 'clone' });

    fireEvent.keyDown(document.body, { key: 'Escape' });

    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('输入行里按 Esc：只取消建组，overlay 仍是克隆框', async () => {
    render(<CloneModal />);
    await userEvent.click(screen.getByRole('button', { name: NEW_ONLY_EMPTY }));
    await userEvent.type(screen.getByLabelText('新分组名'), '工作{Escape}');

    expect(screen.queryByLabelText('新分组名')).toBeNull();
    expect(screen.getByRole('button', { name: NEW_ONLY_EMPTY })).toBeInTheDocument();
    expect(useAppStore.getState().overlay).toEqual({ kind: 'clone' });
  });

  it('输入行里按 Enter：下拉的当前值变成刚输入的名字', async () => {
    reset(['工作']);
    render(<CloneModal />);

    await userEvent.click(screen.getByRole('button', { name: NEW_ONLY_FULL }));
    await userEvent.type(screen.getByLabelText('新分组名'), '实验{Enter}');

    expect(screen.queryByLabelText('新分组名')).toBeNull();
    expect(screen.getByRole('button', { name: SEL_LABEL })).toHaveTextContent('实验');
    // 还没落库：登记只发生在克隆成功之后
    expect(useAppStore.getState().groups).toEqual(['工作']);
  });
});

describe('QA · 成功后的状态与 toast', () => {
  it('新建分组 + 克隆成功：只多一条「已克隆 …」，没有「已移动到…」', async () => {
    const mock = installMockGit({});
    reset(['工作']);
    render(<CloneModal />);

    await userEvent.click(screen.getByRole('button', { name: NEW_ONLY_FULL }));
    await userEvent.type(screen.getByLabelText('新分组名'), '实验{Enter}');
    await fillUrlAndDir();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    await waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe(PATH);
    });
    const titles = useAppStore.getState().toasts.map((toast) => toast.title);
    expect(titles).toEqual(['已克隆 hello-zgit']);
    expect(titles.some((title) => title.includes('已移动到'))).toBe(false);
    expect(useAppStore.getState().groups).toEqual(['工作', '实验']);
    expect(useAppStore.getState().tabMeta[PATH]?.group).toBe('实验');
    expect(mock.count('clone_repo')).toBe(1);
  });

  it('默认「不分组」直接克隆：groups 不新增，标签不分组', async () => {
    installMockGit({});
    reset(['工作']);
    render(<CloneModal />);

    await fillUrlAndDir();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    await waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe(PATH);
    });
    expect(useAppStore.getState().groups).toEqual(['工作']);
    expect(useAppStore.getState().tabMeta[PATH]?.group).toBeNull();
    expect(useAppStore.getState().toasts.map((toast) => toast.title)).toEqual([
      '已克隆 hello-zgit',
    ]);
  });

  it('克隆失败（目标非空）：画面留在弹窗里，分组一个都不登记', async () => {
    const mock = installMockGit({});
    reset([]);
    mock.failOnce('clone_repo', 'TARGET_NOT_EMPTY');
    render(<CloneModal />);

    await userEvent.click(screen.getByRole('button', { name: NEW_ONLY_EMPTY }));
    await userEvent.type(screen.getByLabelText('新分组名'), '没建成的组{Enter}');
    await fillUrlAndDir();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    // 不是终态：换成「换个位置 / 仍然克隆」那一屏，弹窗不关
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '仍然克隆' })).toBeInTheDocument();
    });
    expect(useAppStore.getState().overlay).toEqual({ kind: 'clone' });
    expect(useAppStore.getState().groups).toEqual([]);
    expect(useAppStore.getState().openTabs).toEqual([]);
    expect(useAppStore.getState().tabMeta).toEqual({});
    expect(useAppStore.getState().toasts).toEqual([]);
  });
});

describe('QA · 目标非空 → 仍然克隆：分组不能在第 2 趟丢掉', () => {
  it('第一次 TARGET_NOT_EMPTY、第二次放行 → 仍落进刚新建的分组，且只登记一次', async () => {
    const mock = installMockGit({});
    reset(['工作']);
    mock.failOnce('clone_repo', 'TARGET_NOT_EMPTY');
    render(<CloneModal />);

    await userEvent.click(screen.getByRole('button', { name: NEW_ONLY_FULL }));
    await userEvent.type(screen.getByLabelText('新分组名'), '实验{Enter}');
    await fillUrlAndDir();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '仍然克隆' })).toBeInTheDocument();
    });
    // 失败这一趟什么都没登记
    expect(useAppStore.getState().groups).toEqual(['工作']);

    await userEvent.click(screen.getByRole('button', { name: '仍然克隆' }));

    await waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe(PATH);
    });
    const state = useAppStore.getState();
    // 第 2 趟必须带着分组（丢掉的话这里是 null / 只有『工作』）
    expect(state.tabMeta[PATH]?.group).toBe('实验');
    expect(state.groups).toEqual(['工作', '实验']);
    expect(mock.count('clone_repo')).toBe(2);
    expect(mock.lastArgs('clone_repo')?.['mergeNonEmpty']).toBe(true);
    expect(state.toasts.map((toast) => toast.title)).toEqual(['已克隆 hello-zgit']);
  });
});

describe('QA · 三条校验的文案与顺序', () => {
  it('地址与目录都空 → 先报「请填写仓库地址」', async () => {
    installMockGit({});
    render(<CloneModal />);

    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    expect(document.querySelector('.modal-clone .err')?.textContent).toBe('请填写仓库地址');
  });

  it('地址前缀不对 + 目录也空 → 先报地址前缀那条', async () => {
    installMockGit({});
    render(<CloneModal />);

    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, 'ftp://h/a.git');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    expect(document.querySelector('.modal-clone .err')?.textContent).toBe(
      '地址要以 http:// 、https:// 、ssh:// 或 git@ 开头（不支持 SVN 工作副本）',
    );
  });

  it('地址合法 + 目录是纯空格 → 报「请填写克隆到的目录」（先 trim 再判）', async () => {
    installMockGit({});
    render(<CloneModal />);

    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, URL);
    await userEvent.type(document.getElementById('cloneDir') as HTMLElement, '   ');
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    expect(document.querySelector('.modal-clone .err')?.textContent).toBe('请填写克隆到的目录');
  });
});

describe('QA · 可访问性与排版基准', () => {
  it('建组输入行有可访问名字，下拉有 aria-label', async () => {
    reset(['工作']);
    render(<CloneModal />);

    expect(screen.getByRole('button', { name: SEL_LABEL })).toHaveAttribute(
      'aria-label',
      SEL_LABEL,
    );

    await userEvent.click(screen.getByRole('button', { name: NEW_ONLY_FULL }));
    expect(screen.getByLabelText('新分组名')).toHaveAttribute('aria-label', '新分组名');
  });

  it('分组字段排在「克隆到」之后、错误行之前', () => {
    reset(['工作']);
    render(<CloneModal />);

    const keys = Array.from(
      document.querySelectorAll('.modal-clone .modal-b > .field > .field-k'),
    ).map((node) => node.textContent);
    expect(keys).toEqual(['仓库地址', '克隆到（父目录）', '分组（可选）']);
  });

  it('新建的名字与已登记组只差大小写 → 收敛成登记的拼写 `Work`，菜单只出现一行', async () => {
    reset(['Work']);
    /*
     * 真实链路里用户只能通过建组输入行产生这个名字；`normalizeTabGroup` 忽略大小写
     * 匹配已登记的分组（`sameGroupName`），下拉必须显示登记的拼写、菜单里也不能排出
     * `Work` 与 `work` 两行同义分组（P3 修复后的契约）。
     */
    render(<CloneModal />);
    await createGroup('work');

    // 当前值也要显示登记的拼写：否则 `value` 在选项里匹配不到，会退化成「请选择」
    expect(screen.getByRole('button', { name: SEL_LABEL })).toHaveTextContent('Work');

    await userEvent.click(screen.getByRole('button', { name: SEL_LABEL }));
    const labels = Array.from(
      screen.getByRole('listbox').querySelectorAll('.menu-item'),
    ).map((node) => node.querySelector('.mi-main')?.textContent);

    expect(labels).toEqual(['不分组', 'Work']);
  });

  it('一个分组都没有时不画空下拉（只有建组入口）', () => {
    reset([]);
    render(<CloneModal />);

    expect(screen.queryByRole('button', { name: SEL_LABEL })).toBeNull();
    expect(screen.getByRole('button', { name: NEW_ONLY_EMPTY })).toBeInTheDocument();
    // 0 组时其它字段照旧
    expect(document.getElementById('cloneUrl')).toBeInTheDocument();
    expect(document.getElementById('cloneDir')).toBeInTheDocument();
  });
});
