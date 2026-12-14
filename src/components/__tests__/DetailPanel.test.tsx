// @vitest-environment jsdom
/**
 * E 区详情面板：变更视图的三种状态（v0.3 E-01 / E-02；v0.3.1 改成文件内容预览）。
 *
 * 0 选 → 概览提示；1 选 → 头部（状态徽标 + 路径 + 已暂存/未暂存 chip + 在新窗口比对）+ 内容预览；
 * ≥2 选 → `已选中 N 个文件 · 合计 +x -y`。
 *
 * v0.9.1：详情面板的两处状态位不再是裸字母，改成与变更列表共用的 `StatusBadge`
 * （`st is-badge <状态>` + svg + `data-status` + `aria-label`），断言也从「文本是 M」
 * 换成「有 svg / data-status 对 / 块里没有字母」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { DetailPanel } from '../DetailPanel';
import { TooltipLayer, hideTip } from '../Tooltip';
import { change, installMockGit, invokeMock, textPreview } from '../../test/gitMock';
import { useAppStore } from '../../store';

function reset(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    view: 'changes',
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
    overlay: null,
  });
}

async function openChanges(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('changes');
  });
}

/** 打开历史并选中 mock 日志的第一条提交（`get_commit_detail` 默认带 1 个文件）。 */
async function openHistory(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('history');
    await useAppStore.getState().selectCommit('9b43b16aa');
  });
}

/** `MM` 场景：暂存版带 `worktreeDiffers`，工作区版不带。 */
const textPreviewMm = (filePath: string, staged: boolean): ReturnType<typeof textPreview> =>
  textPreview(filePath, staged, staged);

beforeEach(() => {
  reset();
});

describe('DetailPanel · 变更视图三态', () => {
  /**
   * v0.2.1：变更视图顶部原来是 `.d-head`（「工作区改动」+ 分支/未暂存/已暂存/合计 + 提示句），
   * 现在整块换成提交框（`#msgBox` 所在的那个 `.commit-box`）。
   *
   * 所以原来那两条断言（`工作区改动` 标题、`还没有暂存文件，提交时不会带上任何内容`）
   * 随节点一起消失 —— 它们断的是被删掉的 `.d-head`，不是被改坏的功能。
   * 这里改成钉新结构：顶部是提交框、没有 `.d-head`、预览空态还在。
   */
  it('0 选 → 顶部是提交框（#msgBox），没有 .d-head，空态提示仍在', async () => {
    installMockGit({ files: [change('src/a.ts', false)] });
    await openChanges();

    const { container } = render(<DetailPanel />);
    expect(
      screen.getByText('点左侧文件行预览内容，双击在新窗口比对'),
    ).toBeInTheDocument();
    // 提交框在 E 区（原来 `.d-head` 的位置），textarea 仍是同一个 id
    const box = container.querySelector('.detail > .commit-box');
    expect(box).not.toBeNull();
    expect(box?.querySelector('#msgBox')).not.toBeNull();
    // 概览块（标题 + meta + note）整块被提交框取代
    expect(container.querySelector('.d-head')).toBeNull();
    expect(screen.queryByText('工作区改动')).toBeNull();
  });

  it('1 选 → 直接进入内容预览，不再有选中文件条', async () => {
    installMockGit({ files: [change('src/a.ts', false)] });
    await openChanges();
    await act(async () => {
      useAppStore.getState().selectChange('src/a.ts', 'single');
    });

    const { container } = render(<DetailPanel />);
    // v0.9.3：那条「状态徽标 + 路径 + chip + 在新窗口比对」的选中文件条已移除
    expect(container.querySelector('.d-sel-file')).toBeNull();
    expect(screen.queryByRole('button', { name: '在新窗口比对' })).toBeNull();
    // 预览内容来自 read_file_preview（默认给「工作区版：<path>」）
    await waitFor(() => {
      expect(container.querySelector('.pv-text')?.textContent).toContain('工作区版：src/a.ts');
    });
  });

  /** 选中文件条随 v0.9.3 一起移除；多选时那一行摘要仍然在（`.d-sel-file` 没被删干净）。 */
  it('多选仍用「已选中 N 个文件」那一行摘要', async () => {
    installMockGit({ files: [change('src/a.ts', false), change('src/b.ts', false)] });
    await openChanges();
    await act(async () => {
      useAppStore.getState().selectChange('src/a.ts', 'single');
    });
    await act(async () => {
      useAppStore.getState().selectChange('src/b.ts', 'toggle');
    });

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('.d-sel-file')?.textContent).toContain('已选中 2 个文件');
  });

  /**
   * QA 的 P1：`MM`（已暂存 + 又改过）在 `status.changes` 里只有一条 `staged=true`，
   * 默认预览只能看到 index。右栏必须既**提示**（后端 `worktreeDiffers`）又**能切**。
   */
  it('已暂存但工作区又改过 → 提示 + 可切到工作区那份', async () => {
    installMockGit({ files: [change('src/a.ts', true)], preview: textPreviewMm });
    await openChanges();
    await act(async () => {
      useAppStore.getState().selectChange('src/a.ts', 'single');
    });

    const { container } = render(<DetailPanel />);
    await waitFor(() => {
      expect(container.querySelector('.pv-text')?.textContent).toContain('暂存版：src/a.ts');
    });
    expect(container.querySelector('.pv-hint')?.textContent).toContain('工作区还有更新的改动');

    await userEvent.click(screen.getByRole('button', { name: '工作区版本' }));
    await waitFor(() => {
      expect(container.querySelector('.pv-text')?.textContent).toContain('工作区版：src/a.ts');
    });
  });

  it('已暂存但工作区没再改 → 两份相同，整条版本工具条不出现', async () => {
    installMockGit({ files: [change('src/a.ts', true)] });
    await openChanges();
    await act(async () => {
      useAppStore.getState().selectChange('src/a.ts', 'single');
    });

    const { container } = render(<DetailPanel />);
    await waitFor(() => {
      expect(container.querySelector('.pv-text')).not.toBeNull();
    });
    // 没有差异就不占这一行（既无提示，也无开关）
    expect(container.querySelector('.pv-hint')).toBeNull();
  });

  it('≥2 选 → 「已选中 2 个文件 · 合计 +x -y」+ 批量右键提示', async () => {
    installMockGit({
      files: [change('src/a.ts', false), change('src/b.ts', false)],
    });
    await openChanges();
    await act(async () => {
      useAppStore.getState().selectChange('src/a.ts', 'single');
      useAppStore.getState().selectChange('src/b.ts', 'toggle');
    });

    render(<DetailPanel />);
    expect(screen.getByText(/已选中 2 个文件 · 合计/)).toBeInTheDocument();
    expect(
      screen.getByText('右键可放弃 / 贮藏 / 暂存 / 忽略这批文件'),
    ).toBeInTheDocument();
  });
});

/* ==================== v0.3.10：提交信息正文 ==================== */

describe('DetailPanel · 提交信息正文', () => {
  /**
   * 列表与标题只用首行（`%s`），正文（`%b`）只在详情里出现。
   *
   * 本方仓库的提交常态是「`build: …` 一行当标题，真正的改动说明写正文」，
   * 只显示首行等于详情什么都没说。
   */
  it('有正文时，首行之后的段落一起渲染在标题下方', async () => {
    installMockGit({ commitBody: 'TPMS: 新增 0x682 测试报文\n\nTPMS: AES 不做 RF 过滤' });
    await openHistory();

    const { container } = render(<DetailPanel />);
    const body = container.querySelector('.d-body');
    expect(body?.textContent).toBe('TPMS: 新增 0x682 测试报文\n\nTPMS: AES 不做 RF 过滤');
    // 位置：紧跟标题（`.d-msg`），且排在 `.d-meta` 之前
    expect(body?.previousElementSibling?.className).toContain('d-msg');
    expect(body?.nextElementSibling?.className).toContain('d-meta');
  });

  it('没有正文 → 不渲染空段落', async () => {
    installMockGit({});
    await openHistory();

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('.d-msg')).toBeInTheDocument();
    expect(container.querySelector('.d-body')).toBeNull();
  });
});

/* ==================== v0.5：提交详情的「状态」行 ==================== */

describe('DetailPanel · 提交详情的推送状态', () => {
  it('未推送的提交 → 状态显示「未推送」', async () => {
    installMockGit({ unpushed: ['9b43b16aa'] });
    await openHistory();

    const { container } = render(<DetailPanel />);
    const cell = container.querySelector('[data-push-state]');
    expect(cell?.getAttribute('data-push-state')).toBe('unpushed');
    expect(screen.getByText('未推送')).toBeInTheDocument();
  });

  it('有上游且已推送 → 显示「已推送」', async () => {
    installMockGit({});
    await openHistory();

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'pushed',
    );
    expect(screen.getByText('已推送')).toBeInTheDocument();
  });

  it('当前分支没有上游 → 显示「无上游」', async () => {
    installMockGit({ hasUpstream: false });
    await openHistory();
    // mock 的 branches 里 upstream 为 null，详情据此显示「无上游」
    const { container } = render(<DetailPanel />);
    expect(container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'none',
    );
    expect(screen.getByText('无上游')).toBeInTheDocument();
  });

  it('已不在任何 ref 上（后端 orphaned）→ 显示「已丢弃」，不显示「已推送」', async () => {
    /*
     * 模拟「重置回列表里的第 2 条」之后的首条提交：后端对它跑
     * `rev-list <锚点> --not --all` 判出 `orphaned = true`（清单在 `log.rs` 有 Rust 用例）。
     * 它的 `unpushed` 必为 false —— 照 `unpushed` 显示「已推送」等于告诉用户
     * 「它还好好地在分支上」，而实际只剩 reflog。
     */
    installMockGit({
      log: [
        {
          hash: '9b43b16aa',
          shortHash: '9b43b16',
          msg: 'feat: 被丢弃的提交',
          author: 'tianlan',
          authorEmail: 'tianlan@example.com',
          ts: '2026-10-26T19:43:00+08:00',
          parents: ['21f0e08aa'],
          isMerge: false,
          unpushed: false,
          orphaned: true,
        },
        {
          hash: '21f0e08aa',
          shortHash: '21f0e08',
          msg: 'feat: 重置目标',
          author: 'tianlan',
          authorEmail: 'tianlan@example.com',
          ts: '2026-10-26T19:40:00+08:00',
          parents: [],
          isMerge: false,
          unpushed: false,
          orphaned: false,
        },
      ],
    });
    await openHistory();

    // v0.3.18：`title` 换成自绘 tooltip，所以要把气泡宿主一起挂上才能读到说明
    const { container } = render(
      <>
        <DetailPanel />
        <TooltipLayer />
      </>,
    );
    expect(container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'orphaned',
    );
    expect(screen.getByText('已丢弃')).toBeInTheDocument();
    /*
     * 悬停说明要给出「怎么找回来」，不能只说一句「不在分支上」。
     * 断言的是**说明行**（`.ti-d`）而不是整段文本：主行只有「已不在任何分支上」，
     * 用 `toHaveTextContent` 断整段会退化成「有这几个字就算过」。
     */
    const orphaned = container.querySelector('.d-push.is-orphaned');
    expect(orphaned?.getAttribute('title')).toBeNull();
    if (orphaned === null) {
      throw new Error('没有 .d-push.is-orphaned');
    }
    fireEvent.mouseOver(orphaned);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-d')).toHaveTextContent('reflog');
    });
    expect(screen.queryByText('已推送')).not.toBeInTheDocument();
  });

  /**
   * **列表外**的提交（`logEntry` 命中不了）也必须说对话。
   *
   * 两个真实入口：① 详情里点「父提交」，跳到更老的、被 reset 丢弃的那条；
   * ② 选中态被保留、列表却因 reset / 提交换了链（`applyRepo` 不清 `commit`）。
   * 兜底必须由**后端**（`get_commit_detail` 的 `orphaned`）给出 —— 前端只剩 `listEntry`
   * 一条回落路径，对这两种情况都是空的。
   */
  it('列表里没有这条 + 详情回包 orphaned → 仍显示「已丢弃」，不回落成「已推送」', async () => {
    installMockGit({});
    await openHistory();

    const base = invokeMock.getMockImplementation();
    if (base === undefined) {
      throw new Error('mock 未安装');
    }
    invokeMock.mockImplementation(async (cmd: string, args?: Parameters<typeof base>[1]) => {
      if (cmd === 'get_commit_detail') {
        // 一条**不在 log 里**、且谁都不指着它的提交
        return {
          commit: {
            hash: 'outside0aa',
            shortHash: 'outside',
            msg: 'feat: 列表外的丢弃提交',
            author: 'tianlan',
            authorEmail: 'tianlan@example.com',
            ts: '2026-10-20T10:00:00+08:00',
            parents: [],
            isMerge: false,
            unpushed: false,
            orphaned: true,
          },
          files: [],
          body: '',
        };
      }
      return base(cmd, args);
    });

    await act(async () => {
      await useAppStore.getState().selectCommit('outside0aa');
    });

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'orphaned',
    );
    expect(screen.getByText('已丢弃')).toBeInTheDocument();
    expect(screen.queryByText('已推送')).not.toBeInTheDocument();
  });

  it('列表外但确实在分支上的提交 → 照旧「已推送」（回落不是一律标丢弃）', async () => {
    installMockGit({});
    await openHistory();

    const base = invokeMock.getMockImplementation();
    if (base === undefined) {
      throw new Error('mock 未安装');
    }
    invokeMock.mockImplementation(async (cmd: string, args?: Parameters<typeof base>[1]) => {
      if (cmd === 'get_commit_detail') {
        return {
          commit: {
            hash: 'outside1aa',
            shortHash: 'outside',
            msg: 'feat: 列表外的正常提交',
            author: 'tianlan',
            authorEmail: 'tianlan@example.com',
            ts: '2026-10-20T10:00:00+08:00',
            parents: [],
            isMerge: false,
            unpushed: false,
            orphaned: false,
          },
          files: [],
          body: '',
        };
      }
      return base(cmd, args);
    });

    await act(async () => {
      await useAppStore.getState().selectCommit('outside1aa');
    });

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'pushed',
    );
  });

  it('「状态」标签与其它 k/v 行同级（同一 .k / .v 结构）', async () => {
    installMockGit({ unpushed: ['9b43b16aa'] });
    await openHistory();

    const { container } = render(<DetailPanel />);
    const labels = [...container.querySelectorAll('.d-meta .k')].map((node) => node.textContent);
    expect(labels).toContain('状态');
    // 紧跟其后的兄弟节点是 .v
    const statusKey = [...container.querySelectorAll('.d-meta .k')].find(
      (node) => node.textContent === '状态',
    );
    expect(statusKey?.nextElementSibling?.className).toContain('v');
  });
});

/* ==================== v0.3.2：提交详情的「分支」行 ==================== */

describe('DetailPanel · 提交详情的分支行', () => {
  /**
   * 「分支」行 = **指向这条提交**的 ref（本地 / 远程 / 标签），复用历史行的 `.ref` chip。
   *
   * mock 里当前分支 `main` 指向 `9b43b16aa`，所以要选中的这条提交必然挂着 `head` chip；
   * 同一条提交上再加一个 tag，用来钉住「多颗 chip 会一起渲染」。
   */
  it('指向这条提交的分支 / 标签都渲染成 chip', async () => {
    installMockGit({ tags: ['v1.0.0'] });
    await openHistory();

    const { container } = render(<DetailPanel />);
    const labels = [...container.querySelectorAll('.d-meta .k')].map((node) => node.textContent);
    expect(labels).toContain('分支');

    const cell = container.querySelector('.d-meta .v.is-chips');
    expect(cell?.getAttribute('data-commit-branches')).toBe('2');
    expect(cell?.querySelector('.ref.head')?.textContent).toBe('main');
    expect(cell?.querySelector('.ref.tag')?.textContent).toBe('v1.0.0');
  });

  it('没有 ref 指向这条提交 → 分支行给「（无）」而不是空白', async () => {
    installMockGit({});
    await openHistory();
    // 把当前分支挪到另一条提交上，模拟「历史中段的提交没有任何 ref」
    act(() => {
      useAppStore.setState({
        branches: {
          local: [
            {
              name: 'main',
              isRemote: false,
              commitHash: '21f0e08aa',
              upstream: 'origin/main',
              ahead: 0,
              behind: 0,
              isCurrent: true,
            },
          ],
          remote: [],
          tags: [],
        },
      });
    });

    const { container } = render(<DetailPanel />);
    const cell = container.querySelector('.d-meta .v.is-chips');
    expect(cell?.getAttribute('data-commit-branches')).toBe('0');
    expect(cell?.textContent).toBe('（无）');
  });
});

/* ==================== v0.2.1：提交框只在变更视图里出现 ==================== */

describe('DetailPanel · 提交框只在变更视图', () => {
  /**
   * 用户明确要求「只改变更视图」：提交框搬到 E 区顶部这条改动只能在 `view === 'changes'`
   * 分支里生效。历史视图必须还是「消息 + meta + 文件列表」，一个提交输入框都不能有。
   */
  it('历史视图不出现提交框（#msgBox），且 .d-head 结构保持原样', async () => {
    installMockGit({ unpushed: ['9b43b16aa'] });
    await openHistory();

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('#msgBox')).toBeNull();
    expect(container.querySelector('.commit-box')).toBeNull();
    // 历史分支的头部一个字没动：`.d-head` 仍在，且第一项是提交消息
    expect(container.querySelector('.detail > .d-head')).not.toBeNull();
    expect(container.querySelector('.d-head .d-msg')?.textContent).toBe(
      'feat: ZGit 一期原型（可交互 HTML）',
    );
  });

  /**
   * 贮藏分支与变更分支是**互斥**的兄弟分支（`stashIndex !== null` 优先于 `view`），
   * 提交框只能长在后者里 —— 只看历史视图是不够的：如果有人把 `<CommitBox />`
   * 提到函数最上面（三个分支的公共前缀），历史视图那条用例会红、但没有贮藏这条兜底，
   * 就只剩一条用例替两个分支站岗。
   */
  it('贮藏视图不出现提交框（#msgBox），.d-head 仍是「贮藏 + 弹出」那一套', async () => {
    installMockGit({
      stashes: [
        {
          index: 0,
          msg: 'WIP: 试试贮藏',
          branch: 'main',
          base: '9b43b16a',
          ts: '2024-05-01T10:00:00+08:00',
          fileCount: 1,
        },
      ],
    });
    await openChanges();
    await act(async () => {
      await useAppStore.getState().selectStash(0);
    });

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('#msgBox')).toBeNull();
    expect(container.querySelector('.commit-box')).toBeNull();
    expect(screen.getByText('弹出到工作区')).toBeInTheDocument();
  });

  /**
   * 「搬到顶部」不只是「存在」：提交框必须是 `.detail` 的**第一个** flex 子项，
   * 否则 `order` / 源码顺序被改回中间时，预览仍会把它挤到下面去 —— 而
   * `flex: none` 的断言（CSS 契约测试）只保证它不被压扁，不保证它在最上面。
   */
  it('变更视图里提交框是 .detail 的第一个子元素（在预览之上）', async () => {
    installMockGit({ files: [change('src/a.ts', false)] });
    await openChanges();

    const { container } = render(<DetailPanel />);
    const detail = container.querySelector('.detail');
    expect(detail?.firstElementChild?.className).toBe('commit-box');
  });
});

/* ==================== v0.9.1：文件行的状态改成图标徽标 ==================== */

describe('DetailPanel · 文件行的状态是图标徽标', () => {
  /**
   * 用户反馈的那一处：变更列表已经是图标，提交详情的文件列表还是字母
   * （截图里 `M app/src/App.tsx`）。现在两边共用 `StatusBadge`，
   * 行首是一个 14×14 的方块 + 图示，字母只留在 `aria-label` 里给读屏。
   */
  it('提交详情的文件行渲染图标徽标（svg + data-status + aria-label），不含裸字母文本', async () => {
    installMockGit({ unpushed: ['9b43b16aa'] });
    await openHistory();

    const { container } = render(<DetailPanel />);
    const rows = container.querySelectorAll('.d-files .d-file');
    expect(rows).toHaveLength(1);

    const row = rows[0] as Element;
    const badge = row.querySelector('.st');
    expect(badge).not.toBeNull();
    expect(badge?.classList.contains('st')).toBe(true);
    expect(badge?.classList.contains('is-badge')).toBe(true);
    // 状态自成一个类名，配色靠 `.st.is-badge.<状态>` 挑
    expect(badge?.classList.contains('M')).toBe(true);
    expect(badge?.getAttribute('data-status')).toBe('M');
    expect(badge?.getAttribute('aria-label')).toBe('修改');
    expect(badge?.querySelectorAll('svg')).toHaveLength(1);
    // 块里只剩图形：不能再出现状态字母
    expect(badge?.textContent).toBe('');

    // 整行文本只有「路径 + 行数」，字母时代的那个 `M` 不再出现
    expect(row.textContent).toBe('src/App.tsx+12-3');
  });
});

/* ==================== 2026-12-14：首行超长不再吃满整块 E 区 ==================== */

describe('DetailPanel · 提交首行超长', () => {
  /**
   * 截图里的那条 `Merge branch 'zhangjian1110' into 'model'`：合并提交的首行由 git /
   * GitLab 按分支名拼出来，分支名一长首行就跟着长；再加上有人习惯把整段日志塞进
   * `-m`，首行几百字是真实会发生的输入。
   *
   * 结构上的故障是：`.d-head` 没有高度上限、也不滚动，`.d-files` 才是 E 区唯一的
   * 滚动容器（`flex: 1 1 auto`）—— 标题越长，文件列表被压得越扁，最后压到 0 高连
   * 滚都滚不了。修法分两层，这里钉的是**行为层**（行数封顶在 `styles.css`，
   * 由 `detailMsg.css.test.ts` 钉住）。
   */
  const longMsg = `Merge branch '${'feature/very-long-branch-name-'.repeat(8)}' into 'model'`;

  const longLog = [
    {
      hash: '9b43b16aa',
      shortHash: '9b43b16',
      msg: longMsg,
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: '2026-10-26T19:43:00+08:00',
      parents: ['21f0e08aa'],
      isMerge: true,
      unpushed: false,
    },
    {
      hash: '21f0e08aa',
      shortHash: '21f0e08',
      msg: 'chore: 忽略构建/渲染临时产物',
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: '2026-10-26T19:40:00+08:00',
      parents: [],
      isMerge: false,
      unpushed: false,
    },
  ];

  it('首行一个字都不丢（截断只交给 CSS，不在 JS 里砍字符串）', async () => {
    installMockGit({ log: longLog });
    await openHistory();

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('.d-msg')?.textContent).toBe(longMsg);
    // 也没有退化成原生 `title`（全站只用自绘 .tip）
    expect(container.querySelector('.d-msg')?.hasAttribute('title')).toBe(false);
  });

  it('点标题不再展开：没有 onClick、没有 is-open（2026-12-14 二次收口）', async () => {
    installMockGit({ log: longLog });
    await openHistory();

    const { container } = render(<DetailPanel />);
    const title = container.querySelector('.d-msg') as HTMLElement;
    fireEvent.click(title);

    // 类名只有一个 `d-msg`：既不展开，也没有任何「展开中」的痕迹
    expect(title.className).toBe('d-msg');
    expect(container.querySelector('.d-msg.is-open')).toBeNull();
  });

  /**
   * 500 字硬上限（用户口径）：标题最多 2 行、点击不展开，气泡是唯一的全文出口；
   * 但气泡本身也封 500 字 —— 首行写成几千字时，460px 宽的气泡会折成几十行糊住窗口。
   * 超过 500 字的部分**不进 DOM**，想看全走右键「复制提交日志」到编辑器。
   */
  describe('500 字上限', () => {
    const head = 'fix: 一次性导入 TPMS 全量日志 '; // 让裁剪点落在一眼能认的位置
    // 尾巴放一个唯一标记：断言「第 501 个字之后就没了」时，`x` 满篇都是、断不出来
    const hugeMsg = `${head}${'x'.repeat(900)}TAIL-UNIQUE-END`;

    const hugeLog = [{ ...longLog[0]!, msg: hugeMsg }, longLog[1]!];

    /** jsdom 没有布局：要判「被卡住」得手动把两个读数架上去。 */
    function clamp(el: Element): void {
      Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 120 });
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: 45 });
    }

    it('标题只渲染前 500 字（没有任何尾注、也不留多余的字）', async () => {
      installMockGit({ log: hugeLog });
      await openHistory();

      const { container } = render(<DetailPanel />);
      const title = container.querySelector('.d-msg') as HTMLElement;
      // `CommitMessage` 会把 `fix:` 拆进 `.scope`，拼回来的 `textContent` 就是原文前缀
      expect(title.textContent).toBe(hugeMsg.slice(0, 500));
      // 没有尾注节点（展开态撤掉后，尾注看不见就不该留在 DOM 里）
      expect(title.querySelector('.d-msg-cut')).toBeNull();
      // 第 501 个字起，一个字都不在面板里
      expect(title.textContent).not.toContain('TAIL-UNIQUE-END');
    });

    it('点标题也不改变渲染：仍然 500 字、仍然没有展开态', async () => {
      installMockGit({ log: hugeLog });
      await openHistory();

      const { container } = render(<DetailPanel />);
      const title = container.querySelector('.d-msg') as HTMLElement;
      fireEvent.click(title);

      expect(title.className).toBe('d-msg');
      expect(title.textContent).toBe(hugeMsg.slice(0, 500));
    });

    it('短于 500 字但超两行 → 气泡给全文，并说明「已折叠」', async () => {
      installMockGit({ log: longLog });
      await openHistory();

      const { container } = render(
        <>
          <DetailPanel />
          <TooltipLayer />
        </>,
      );
      const title = container.querySelector('.d-msg') as HTMLElement;
      clamp(title);

      hideTip();
      fireEvent.mouseOver(title);
      const bubble = await waitFor(
        () => {
          const found = screen.getByRole('tooltip');
          expect(found.querySelector('.ti-t')?.textContent).toBe(longMsg);
          return found;
        },
        { timeout: 2000 },
      );

      expect(bubble.querySelector('.ti-d')?.textContent).toContain('已折叠');
      expect(bubble.querySelector('.ti-d')?.textContent).toContain('复制提交日志');
    });

    it('悬停气泡也只到 500 字，并在说明行交代总字数', async () => {
      installMockGit({ log: hugeLog });
      await openHistory();

      const { container } = render(
        <>
          <DetailPanel />
          <TooltipLayer />
        </>,
      );
      const title = container.querySelector('.d-msg') as HTMLElement;
      clamp(title);

      hideTip();
      fireEvent.mouseOver(title);
      // 气泡是模块级单例：等它变成**这一颗**（主行 500 字 + 省略号）再断言，
      // 否则读到上一个用例残留的（那会是假绿/假红）
      const bubble = await waitFor(
        () => {
          const found = screen.getByRole('tooltip');
          expect(Array.from(found.querySelector('.ti-t')?.textContent ?? '')).toHaveLength(501);
          return found;
        },
        { timeout: 2000 },
      );

      expect(bubble.querySelector('.ti-t')?.textContent?.endsWith('…')).toBe(true);
      expect(bubble.querySelector('.ti-d')?.textContent).toContain(String(hugeMsg.length));
      expect(bubble.querySelector('.ti-d')?.textContent).toContain('复制提交日志');
    });
  });
});
