// @vitest-environment jsdom
/**
 * QA 独立验证（Edward）—— 需求 B：被丢弃的提交不能显示成「已推送 / 未推送」，
 * 必须单独一档「已丢弃」；以及视觉红线的源码级守卫。
 *
 * ## 前端契约（当前实现）
 *
 * 判据在**后端**：`src-tauri/src/log.rs::mark_orphaned` 用一次
 * `rev-list <rev> --not --all` 算出「`rev` 可达、但任何 ref / HEAD 都不可达」的集合，
 * 写进 `Commit.orphaned`（可选字段，`undefined` 等同 `false`）。
 * 前端**不再有任何客户端启发式**（搜索态 / 筛选器 / 游离 HEAD 都不参与判定），
 * 只消费这个字段 —— 所以这里的用例直接构造带 `orphaned` 的数据，
 * 断言的是「前端是否忠实、且优先级正确地把这一档画出来」。
 *
 * 数据前提（被丢弃行的 `unpushed` 一定是 `false`）已由
 * `src/store.headAnchor.qa.test.ts` 的端到端用例钉住。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { DetailPanel } from './components/DetailPanel';
import { TooltipLayer } from './components/Tooltip';
import { HistoryList } from './components/HistoryList';
import { installMockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';
import type { BranchSet, Commit, RepoSnapshot } from './lib/types';

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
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
    filter: null,
    q: '',
    sel: [],
    anchor: null,
    activeFile: null,
    busy: null,
    bgSync: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    overlay: null,
    logLoading: false,
    moreLoading: false,
    hasMore: false,
  });
}

/*
 * 5 行历史（新→旧）。前两行是「被 reset 摘下来」的那一截：
 * `unpushed` 故意留 `false` —— 这正是现实里后端的算法结果，也是这个 bug 的成因。
 * 第 3 行是重置目标（= 现在的 HEAD）。
 */
const DROPPED_TIP = 'aaa1111aa';
const DROPPED_2 = 'bbb2222aa';
const HEAD_ROW = 'ccc3333aa';
const ANCESTOR = 'ddd4444aa';
const ROOT = 'eee5555aa';

function history(): Commit[] {
  return [
    { hash: DROPPED_TIP, orphaned: true, msg: 'feat: 被丢弃的提交' },
    { hash: DROPPED_2, orphaned: true, msg: 'fix: 也被丢弃' },
    { hash: HEAD_ROW, msg: 'feat: 重置目标' },
    { hash: ANCESTOR, msg: 'refactor: 正常祖先' },
    { hash: ROOT, msg: 'docs: 根提交' },
  ].map((row, index) => ({
    hash: row.hash,
    shortHash: row.hash.slice(0, 7),
    msg: row.msg,
    author: 'tianlan',
    authorEmail: 'tianlan@example.com',
    ts: `2026-10-2${9 - index}T10:00:00+08:00`,
    parents: index + 1 < 5 ? [['bbb2222aa', 'ccc3333aa', 'ddd4444aa', 'eee5555aa', ''][index] ?? ''] : [],
    isMerge: false,
    // 关键：被丢弃的提交 unpushed 一定是 false（后端按分支算，算不到它们）
    unpushed: false,
    orphaned: row.orphaned === true,
  }));
}

/** 重置之后那一刻的真实状态：HEAD 退到第 3 行，锚点仍是原来的 HEAD（第 1 行）。 */
async function openAfterReset(): Promise<void> {
  const commitList = history();
  installMockGit({ log: commitList });
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
  await act(async () => {
    const state = useAppStore.getState();
    const repo = state.repo as RepoSnapshot;
    const branches: BranchSet = {
      local: [
        {
          name: 'main',
          isRemote: false,
          commitHash: HEAD_ROW,
          upstream: 'origin/main',
          ahead: 0,
          behind: 0,
          isCurrent: true,
        },
      ],
      remote: [],
      tags: [],
    };
    useAppStore.setState({
      log: commitList,
      branches,
      repo: { ...repo, headHash: HEAD_ROW.slice(0, 7) },
      // 锚点故意落后于 HEAD：重置之后就是这样（列表才不会缩）
      filter: { kind: 'local', name: 'main', hash: DROPPED_TIP.slice(0, 7), short: 'current' },
    });
  });
}

beforeEach(() => {
  reset();
});

/* ============================ 需求 B · 历史行 ============================ */

describe('需求 B · 被丢弃的行画成独立一档（不是已推送、也不是未推送）', () => {
  it('两行丢弃：`is-orphaned` + 「已丢弃」徽标 + 虚线灰圈，且没有 `is-unpushed` / 实心节点', async () => {
    await openAfterReset();
    // v0.5：行内 `title` 换成自绘气泡，说明文字改从气泡读
    const { container } = render(
      <>
        <HistoryList />
        <TooltipLayer />
      </>,
    );
    const rows = [...container.querySelectorAll('.hist-row')];
    expect(rows).toHaveLength(5);

    for (const row of rows.slice(0, 2)) {
      expect(row.className).toContain('is-orphaned');
      // 不许同时被当成「未推送」（那一档的语义是「等着推上去」）
      expect(row.className).not.toContain('is-unpushed');
      // 行内徽标
      expect(row.querySelector('.ref.orphaned')?.textContent).toBe('已丢弃');
      /*
       * 2026-12-10 起行根不再挂气泡（那一档要被「提交信息被截断」独占，否则未推送的
       * 几十行悬停出来全是同一句话），说明改挂角标；v1.2.8 起角标也撤了 ——
       * 那套「只剩 reflog / 右键重置找回」只在右侧详情（状态一栏）里讲，
       * 行内一个说明性气泡都没有。所以这里只钉「不弹」，正文断言见 `DetailPanel`。
       */
      fireEvent.mouseOver(row.querySelector('.ref.orphaned') as Element);
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(screen.queryByRole('tooltip')).toBeNull();

      const node = row.querySelector('svg circle');
      // 虚线 = 「这一圈表示的历史不成立了」
      expect(node?.getAttribute('stroke-dasharray')).toBe('3 2');
      // 灰描边 + 挖空（fill 与行底色同源，不留「芯」）
      expect(node?.getAttribute('stroke')).toBe('var(--text-3)');
      expect(node?.getAttribute('fill')).toBe('var(--row-bg)');
      // 泳道线单独一档（`.orphaned`），不复用未推送的 `.un`
      const lines = [...row.querySelectorAll('svg line:not(.cap-start):not(.cap-end)')];
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every((line) => line.getAttribute('class') === 'orphaned')).toBe(true);
    }
  });

  it('重置目标行是「当前」，正常祖先行不带任何丢弃痕迹', async () => {
    await openAfterReset();
    const { container } = render(<HistoryList />);
    const rows = [...container.querySelectorAll('.hist-row')];

    // 第 3 行 = 重置目标：泳道箭头与 aria-current 落在这里（v1.2.8 起不再有「当前」徽标）
    expect(rows[2]?.className).toContain('is-head');
    expect(rows[2]?.querySelector('svg .head-arrow')).not.toBeNull();
    expect(rows[2]?.getAttribute('aria-current')).toBe('true');
    expect(rows[0]?.querySelector('.head-arrow')).toBeNull();
    expect(rows[0]?.getAttribute('aria-current')).toBeNull();
    expect(rows[0]?.className).not.toContain('is-head');
    expect(rows[2]?.querySelector('.ref.orphaned')).toBeNull();
    expect(rows[2]?.querySelector('svg circle')?.getAttribute('stroke-dasharray')).toBeNull();

    // 第 4、5 行 = 正常祖先：没有徽标、没有虚线
    for (const row of rows.slice(3)) {
      expect(row.className).not.toContain('is-orphaned');
      expect(row.querySelector('.ref.orphaned')).toBeNull();
      expect(row.querySelector('svg circle')?.getAttribute('stroke-dasharray')).toBeNull();
    }
    // 整页只该有两处「已丢弃」
    expect(container.querySelectorAll('.ref.orphaned')).toHaveLength(2);
  });

  it('`orphaned` 与 `unpushed` 同时为真时，按「已丢弃」画（优先级最高）', async () => {
    const commitList = history();
    // 现实里 unpushed 会是 false，但口径变了（换后端）也不能让实心圆点漏出来
    commitList[0] = { ...(commitList[0] as Commit), unpushed: true };
    installMockGit({ log: commitList });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    await act(async () => {
      const state = useAppStore.getState();
      const repo = state.repo as RepoSnapshot;
      useAppStore.setState({
        log: commitList,
        repo: { ...repo, headHash: HEAD_ROW.slice(0, 7) },
        filter: { kind: 'local', name: 'main', hash: DROPPED_TIP.slice(0, 7), short: 'current' },
      });
    });

    const { container } = render(<HistoryList />);
    const first = container.querySelector('.hist-row') as HTMLElement;
    expect(first.className).toContain('is-orphaned');
    expect(first.className).not.toContain('is-unpushed');
    /*
     * 节点的三种画法必须**互斥**：
     * - 已推送 = 实心（fill 是泳道色）；
     * - 未推送 = 空心 + 同色描边（fill 是行底色、无虚线）；
     * - 已丢弃 = 空心 + **虚线灰描边**。
     * 这里钉住第三种：fill 回到行底色（挖空）、描边是灰、有虚线。
     */
    const node = first.querySelector('svg circle');
    expect(node?.getAttribute('fill')).toBe('var(--row-bg)');
    expect(node?.getAttribute('stroke')).toBe('var(--text-3)');
    expect(node?.getAttribute('stroke-dasharray')).toBe('3 2');
    // 两条线里只要有一端是丢弃的，整条走 `.orphaned`（不退回 `.un`）
    const classes = [...first.querySelectorAll('svg line:not(.cap-start):not(.cap-end)')].map((line) => line.getAttribute('class'));
    expect(classes.every((name) => name === 'orphaned')).toBe(true);
  });

  it('字段**缺失**（老后端 / 回放数据）按 false 处理：不冒标记，详情显示「已推送」', async () => {
    /*
     * 形状约定：后端 `orphaned` 是必有字段（`#[serde(default)]`），前端类型是**可选**。
     * 所以「字段不存在」必须是合法输入，且一律按 `false` 处理 ——
     * 若哪处写成 `!commit.orphaned` 之外的否定判断（或 `commit.orphaned !== false`），
     * `undefined` 会被当成「已丢弃」，整页历史都会挂上「已丢弃」徽标。
     * 这里把字段整个删掉（不是设成 false），逐条走一遍列表 + 详情。
     */
    const withoutField = history().map((commit) => {
      const copy: Record<string, unknown> = { ...commit };
      delete copy['orphaned'];
      return copy as unknown as Commit;
    });
    expect('orphaned' in withoutField[0]!).toBe(false);

    installMockGit({ log: withoutField });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    await act(async () => {
      const state = useAppStore.getState();
      const repo = state.repo as RepoSnapshot;
      useAppStore.setState({
        log: withoutField,
        repo: { ...repo, headHash: HEAD_ROW.slice(0, 7) },
        filter: { kind: 'local', name: 'main', hash: DROPPED_TIP.slice(0, 7), short: 'current' },
      });
    });

    const list = render(<HistoryList />);
    expect(list.container.querySelector('.hist-row.is-orphaned')).toBeNull();
    expect(list.container.querySelector('.ref.orphaned')).toBeNull();
    expect(list.container.textContent).not.toContain('已丢弃');
    list.unmount();

    // 详情面板同理：缺字段不能走进第四档
    await act(async () => {
      await useAppStore.getState().selectCommit(DROPPED_TIP);
    });
    const detail = render(<DetailPanel />);
    expect(detail.container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'pushed',
    );
    expect(detail.container.textContent).not.toContain('已丢弃');
  });

  it('没有 orphaned 标志时一条都不带（常态：锚点 = HEAD，后端一条都不标）', async () => {
    const plain = history().map((commit) => ({ ...commit, orphaned: false }));
    installMockGit({ log: plain });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    await act(async () => {
      const state = useAppStore.getState();
      const repo = state.repo as RepoSnapshot;
      useAppStore.setState({ log: plain, repo: { ...repo, headHash: HEAD_ROW.slice(0, 7) } });
    });

    const { container } = render(<HistoryList />);
    expect(container.querySelector('.hist-row.is-orphaned')).toBeNull();
    expect(container.querySelector('.ref.orphaned')).toBeNull();
    expect(container.textContent).not.toContain('已丢弃');
  });
});

/* ================= 前端不再有客户端闸门（判据只在后端） ================= */

describe('契约 · 「已丢弃」只看 `Commit.orphaned`，不再有客户端启发式', () => {
  /*
   * 旧实现在前端有三道闸门（搜索态 / 非「当前分支」筛选 / 游离 HEAD）——
   * 那是因为前端拿「HEAD 祖先闭包」当判据，这三种场景下那个判据是错的。
   * 现在判据在 git 侧（`rev-list <rev> --not --all`），三种场景都由后端天然答对：
   * - 搜索态：`--grep` 只过滤显示，不影响可达性 → 标记照旧正确；
   * - 「所有分支」：`rev = None` 时后端直接跳过（每行必然被某个 ref 覆盖）；
   * - 游离 HEAD：`--all` 含 HEAD，整条链都被覆盖 → 不会有标记。
   * 所以前端**不该**再拦：后端说标就标，后端说不标就没有。
   */
  it('带 orphaned 的数据在搜索态 / 全部分支 / 游离 HEAD 下同样显示（前端不拦）', async () => {
    await openAfterReset();

    // 1) 搜索态
    await act(async () => {
      useAppStore.setState({ q: '提交' });
    });
    const searched = render(<HistoryList />);
    expect(searched.container.querySelectorAll('.hist-row.is-orphaned')).toHaveLength(2);
    searched.unmount();

    // 2) 「所有分支」筛选（此时后端不会发 orphaned；这里只验前端不额外加戏）
    await act(async () => {
      useAppStore.setState({ q: '', filter: null });
    });
    const all = render(<HistoryList />);
    expect(all.container.querySelectorAll('.hist-row.is-orphaned')).toHaveLength(2);
    all.unmount();

    // 3) 游离 HEAD
    await act(async () => {
      const repo = useAppStore.getState().repo as RepoSnapshot;
      useAppStore.setState({
        repo: { ...repo, detached: true },
        filter: { kind: 'local', name: 'main', hash: DROPPED_TIP.slice(0, 7), short: 'current' },
      });
    });
    const detached = render(<HistoryList />);
    expect(detached.container.querySelectorAll('.hist-row.is-orphaned')).toHaveLength(2);
  });

  it('不带 orphaned 的数据在任何状态下都不冒出来（没有第二种判据）', async () => {
    await openAfterReset();
    const plain = history().map((commit) => ({ ...commit, orphaned: false }));
    await act(async () => {
      useAppStore.setState({ log: plain, q: '提交', filter: null });
    });
    const { container } = render(<HistoryList />);
    expect(container.querySelector('.hist-row.is-orphaned')).toBeNull();
    expect(container.querySelector('.ref.orphaned')).toBeNull();
  });
});

/* ========================= 需求 B · 详情面板 ========================= */

describe('需求 B · 详情面板第四档：已丢弃 / 已推送 / 未推送 三种落点', () => {
  /** 选中某条提交（走真实的 `selectCommit` → `get_commit_detail`）。 */
  async function pick(hash: string): Promise<void> {
    await act(async () => {
      await useAppStore.getState().selectCommit(hash);
    });
  }

  it('丢弃的提交：`data-push-state="orphaned"` + 「已丢弃」，且不出现「已推送」', async () => {
    await openAfterReset();
    await pick(DROPPED_TIP);

    // v0.3.18：`title` 换成自绘 tooltip，说明内容要挂气泡宿主才读得到
    const { container } = render(
      <>
        <DetailPanel />
        <TooltipLayer />
      </>,
    );
    expect(container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'orphaned',
    );
    const orphaned = container.querySelector('.d-push.is-orphaned');
    expect(orphaned?.textContent).toBe('已丢弃');
    if (orphaned === null) {
      throw new Error('没有 .d-push.is-orphaned');
    }
    fireEvent.mouseOver(orphaned);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-d')).toHaveTextContent('reflog');
    });
    expect(container.textContent).not.toContain('已推送');
  });

  it('重置目标（= HEAD 且已推送）：照旧显示「已推送」', async () => {
    await openAfterReset();
    await pick(HEAD_ROW);

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'pushed',
    );
    expect(container.textContent).toContain('已推送');
    expect(container.textContent).not.toContain('已丢弃');
  });

  it('正常祖先：也显示「已推送」（不是整页都被标成丢弃）', async () => {
    await openAfterReset();
    await pick(ANCESTOR);

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'pushed',
    );
  });

  it('丢弃 + 未推送同时为真：仍显示「已丢弃」（详情与列表同一优先级）', async () => {
    await openAfterReset();
    const state = useAppStore.getState();
    const log = state.log.map((commit) =>
      commit.hash === DROPPED_TIP ? { ...commit, unpushed: true } : commit,
    );
    await act(async () => {
      useAppStore.setState({ log });
    });
    await pick(DROPPED_TIP);

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'orphaned',
    );
    expect(container.textContent).not.toContain('未推送');
  });

  it('详情回包不带 orphaned 时，仍按列表那一行判「已丢弃」（`get_commit_detail` 不跑 rev-list）', async () => {
    /*
     * 真实后端里 `get_commit_detail` 返回的 `Commit.orphaned` 是 `false`（那条命令不跑
     * `rev-list --not --all`，那是列表口径）。所以详情面板必须**回落到列表里那一行**，
     * 否则「从列表点开被丢弃的提交」这一路会显示「已推送」—— 正是这个 bug 的翻版。
     */
    await openAfterReset();
    await pick(DROPPED_TIP);
    await act(async () => {
      const detail = useAppStore.getState().commitDetail;
      if (detail === null) {
        throw new Error('详情没加载');
      }
      useAppStore.setState({ commitDetail: { ...detail, commit: { ...detail.commit, orphaned: false } } });
    });

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'orphaned',
    );
    expect(container.textContent).not.toContain('已推送');
  });

  it('列表外打开（该提交已不在 `log` 里）：靠详情回包自己的 orphaned 判「已丢弃」', async () => {
    /*
     * 最容易漏掉的入口：**选中态被保留、列表却换了链**（reset / 提交 / amend 之后
     * `applyRepo` 不清 `commit`），或者详情里点父提交跳到更老的丢弃提交 ——
     * 这时 `commitDetail.commit` 根本不在 `log` 里，列表那一行的回落失效，
     * 只能靠 **详情回包自己的 `orphaned`**（`commit.rs::get_commit_detail` 并行跑
     * `is_orphaned()` 打的那个标）。少了它，面板会对着一条只剩 reflog 的提交说「已推送」。
     */
    await openAfterReset();
    await pick(DROPPED_TIP);
    // 模拟「列表已经换成新链，被选中的那条不在列表里了」
    await act(async () => {
      const state = useAppStore.getState();
      useAppStore.setState({ log: state.log.filter((commit) => commit.hash !== DROPPED_TIP) });
    });
    expect(useAppStore.getState().log.some((commit) => commit.hash === DROPPED_TIP)).toBe(false);

    const { container } = render(<DetailPanel />);
    expect(container.querySelector('[data-push-state]')?.getAttribute('data-push-state')).toBe(
      'orphaned',
    );
    expect(container.querySelector('.d-push.is-orphaned')?.textContent).toBe('已丢弃');
    expect(container.textContent).not.toContain('已推送');
  });
});

/* ========================== CSS 红线（源码守卫） ========================== */

describe('CSS 红线 · 行底色单一来源 & 新档不写 background', () => {
  /*
   * jsdom 环境下 `import.meta.url` 不是 file: 协议，`new URL('./styles.css', import.meta.url)`
   * 会抛 “URL must be of scheme file”；vitest 的 cwd 是仓库根，直接按相对路径读。
   */
  const css = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8').replace(
    /\r\n/g,
    '\n',
  );
  /** 剥掉注释：注释里会写 `background: var(--bg)` 这种反面教材，那不是样式。 */
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

  interface Rule {
    selector: string;
    body: string;
  }

  function rules(): Rule[] {
    const out: Rule[] = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    for (let m = re.exec(code); m !== null; m = re.exec(code)) {
      out.push({ selector: (m[1] ?? '').trim(), body: m[2] ?? '' });
    }
    return out;
  }

  /** 是否作用在 `.hist-row` 本身（不含子元素规则）。 */
  function targetsRowItself(selector: string): boolean {
    return /^\.hist-row((?::[a-z-]+(?:\([^)]*\))?)|(?:\.is-[a-z-]+))*$/.test(selector);
  }

  it('`.hist-row` 本身的 `background` 仍然只有 `var(--row-bg)` 一个来源', () => {
    const decls: { selector: string; value: string }[] = [];
    for (const rule of rules()) {
      for (const selector of rule.selector.split(',').map((part) => part.trim())) {
        if (!targetsRowItself(selector)) {
          continue;
        }
        const re = /(?:^|[\s;])background\s*:\s*([^;]+);/g;
        for (let m = re.exec(rule.body); m !== null; m = re.exec(rule.body)) {
          decls.push({ selector, value: (m[1] ?? '').trim() });
        }
      }
    }
    expect(decls.length).toBeGreaterThan(0);
    for (const decl of decls) {
      expect(decl.value, `${decl.selector} 的 background 写死了令牌`).toBe('var(--row-bg)');
    }
  });

  it('新增的 `.hist-row.is-orphaned` 规则不碰 background（否则空心节点的「芯」会露馅）', () => {
    const hits = rules().filter((rule) =>
      rule.selector
        .split(',')
        .map((part) => part.trim())
        .some((one) => one.includes('.hist-row.is-orphaned')),
    );
    // 反向确认：规则确实存在（否则这条断言是空转）
    expect(hits.length).toBeGreaterThan(0);
    /*
     * 关键：**没有任何**一条 `.is-orphaned` 规则作用在行本身。
     * 一旦有人写 `.hist-row.is-orphaned { background: ... }`，行底色就多了一个来源
     * （`histRowBg.css.test.ts` 钉的正是「background 只能读 --row-bg」），
     * 而空心节点读的是 `--row-bg` —— 两条路一分叉，圆心上就会印出一块更亮的「芯」。
     */
    for (const rule of hits) {
      for (const one of rule.selector.split(',').map((part) => part.trim())) {
        if (!one.includes('.hist-row.is-orphaned')) {
          continue;
        }
        expect(targetsRowItself(one), `${one} 作用在行本身，不许覆盖行底色`).toBe(false);
      }
      expect(rule.body).not.toMatch(/(?:^|[\s;])background\s*:/);
    }
    // 具体的证据：现有规则只是把这一行的提交信息弱化一档
    expect(code).toMatch(/\.hist-row\.is-orphaned\s+\.msg\s*\{[^}]*color:/);
  });

  it('`.ref.orphaned` 只改描边与颜色，不写 background（它是状态，不是实心 chip）', () => {
    const hits = rules().filter((rule) =>
      rule.selector
        .split(',')
        .map((part) => part.trim())
        .includes('.ref.orphaned'),
    );
    expect(hits.length).toBeGreaterThan(0);
    const body = hits.map((rule) => rule.body).join('\n');
    expect(body).not.toMatch(/(?:^|[\s;])background\s*:/);
    expect(body).toMatch(/border-style:\s*dashed/);
  });

  it('泳道第三档用独立令牌 `--lane-orphan-op`，且比「未推送」更淡', () => {
    expect(code).toMatch(/\.hist-row svg \.orphaned\s*\{[^}]*stroke-opacity:\s*var\(--lane-orphan-op\)/);
    const readVar = (name: string): number => {
      const found = new RegExp(`${name}:\\s*([0-9.]+)\\s*;`).exec(code);
      expect(found, `${name} 没有定义`).not.toBeNull();
      return Number(found?.[1] ?? '1');
    };
    const orphan = readVar('--lane-orphan-op');
    const unpushed = readVar('--lane-un-op');
    expect(orphan).toBeLessThan(unpushed);
    expect(orphan).toBeGreaterThanOrEqual(0.1);
  });
});
