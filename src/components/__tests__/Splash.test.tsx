// @vitest-environment jsdom
/**
 * 启动层的契约（按阶段）：
 *
 * 1. **文案按阶段给**：探测 / 读仓库（冷启动）与克隆 / 初始化（新增项目的等待层）
 *    共用这一棵树，四段文案都要能被认出来（`role=status` 也要在 ——
 *    读屏软件靠它播报「正在…」）。克隆与初始化还必须显示「对象」是谁：
 *    `repoName` 分别是克隆地址与文件夹名。
 * 2. **交接不是硬切**：`useSplashGate` 要等满最短驻留（560ms）再进 `out`，
 *    再 160ms 才 `hidden`。直接卸载会让描到一半的字形当场消失。
 * 3. **离开时立刻让路**：`out` 相必须把 `pointer-events` 交给下层（CSS 负责）并把
 *    `aria-busy` 置 false —— 否则读屏软件会一直说「忙」。
 */
import { describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';

import { SplashScreen, useSplashGate } from '../Splash';

describe('SplashScreen · 文案与可达性', () => {
  it('探测阶段：播报「正在检测 Git…」，并说明在检查什么', () => {
    render(<SplashScreen stage="probing" repoName={null} leaving={false} />);

    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getByText('正在检测 Git…')).toBeInTheDocument();
    expect(screen.getByText('检查本机 git.exe 是否可用')).toBeInTheDocument();
  });

  it('读仓库阶段且不知道仓库名：文案退回通用句，不留空行', () => {
    const { container } = render(<SplashScreen stage="loading" repoName={null} leaving={false} />);

    expect(screen.getByText('正在打开仓库…')).toBeInTheDocument();
    expect(screen.getByText('读取分支、历史与工作区状态')).toBeInTheDocument();
    expect(container.querySelector('.splash-detail')?.textContent).not.toBe('');
  });

  it('知道仓库名时只替换说明行（标题不变 → 高度不跳）', () => {
    render(<SplashScreen stage="loading" repoName="zgit" leaving={false} />);

    expect(screen.getByText('正在打开仓库…')).toBeInTheDocument();
    expect(document.querySelector('.splash-detail')?.textContent).toContain('读取 zgit 的分支、历史与工作区状态');
    // 仓库名单独用等宽包起来（它与旁边的中文不是一类东西）
    expect(document.querySelector('.splash-detail b')?.textContent).toBe('zgit');
  });

  it('克隆阶段：状态行是「正在克隆仓库…」，地址进说明行并用等宽包起来', () => {
    const url = 'https://github.com/tt22yui/zgit.git';
    render(<SplashScreen stage="cloning" repoName={url} leaving={false} />);

    expect(screen.getByText('正在克隆仓库…')).toBeInTheDocument();
    const detail = document.querySelector('.splash-detail');
    expect(detail?.textContent).toContain(url);
    // 地址单独成 <b>：CSS 给它 max-width + overflow-wrap，长 URL 才不会撑破等待层
    expect(detail?.querySelector('b')?.textContent).toBe(url);
  });

  it('克隆阶段没有地址：说明行退回通用句，不留空行', () => {
    render(<SplashScreen stage="cloning" repoName={null} leaving={false} />);

    expect(screen.getByText('正在克隆仓库…')).toBeInTheDocument();
    expect(screen.getByText('从远端取回对象与文件')).toBeInTheDocument();
  });

  it('克隆有真实进度：换成确定态进度条，并报阶段 / 百分比 / 总数', () => {
    render(
      <SplashScreen
        stage="cloning"
        repoName={null}
        leaving={false}
        progress={{ phase: '接收对象', percent: 45, detail: '450/1000', overall: 32 }}
      />,
    );

    const bar = screen.getByRole('progressbar', { name: '克隆进度' });
    expect(bar.getAttribute('aria-valuenow')).toBe('32');
    expect(screen.getByText('接收对象')).toBeInTheDocument();
    expect(screen.getByText('45%')).toBeInTheDocument();
    // 分母就是 git 给的总数（对象数），不编也不换算
    expect(screen.getByText(/450 \/ 共 1,000 个对象/)).toBeInTheDocument();
    // 确定态时不再画不确定态走带
    expect(document.querySelector('.splash-track')).toBeNull();
  });

  it('检出阶段总数按「个文件」说；其它阶段不认残留的克隆进度', () => {
    const { rerender } = render(
      <SplashScreen
        stage="cloning"
        repoName={null}
        leaving={false}
        progress={{ phase: '检出文件', percent: 60, detail: '300/500', overall: 93 }}
      />,
    );
    expect(screen.getByText(/300 \/ 共 500 个文件/)).toBeInTheDocument();

    // 「正在打开仓库」拿到克隆的残留 tick 也不能画百分比
    rerender(
      <SplashScreen
        stage="loading"
        repoName="zgit"
        leaving={false}
        progress={{ phase: '检出文件', percent: 60, detail: '300/500', overall: 93 }}
      />,
    );
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(document.querySelector('.splash-track')).not.toBeNull();
  });

  it('初始化阶段：状态行是「正在初始化仓库…」，说明行说清在哪建 .git', () => {
    render(<SplashScreen stage="initializing" repoName="zgit" leaving={false} />);

    expect(screen.getByText('正在初始化仓库…')).toBeInTheDocument();
    expect(document.querySelector('.splash-detail')?.textContent).toContain('在 zgit 中创建 .git 与初始配置');
    expect(document.querySelector('.splash-detail b')?.textContent).toBe('zgit');
  });

  it('初始化阶段没有目录名：仍有通用说明行，不留空', () => {
    const { container } = render(<SplashScreen stage="initializing" repoName={null} leaving={false} />);

    expect(screen.getByText('正在初始化仓库…')).toBeInTheDocument();
    expect(screen.getByText('创建 .git 与初始配置')).toBeInTheDocument();
    expect(container.querySelector('.splash-detail')?.textContent).not.toBe('');
  });

  it('淡出相：加 is-out、撤掉 aria-busy（读屏软件不该继续播「忙」）', () => {
    const { container } = render(<SplashScreen stage="loading" repoName={null} leaving />);

    const layer = container.querySelector('.splash-layer');
    expect(layer?.className).toContain('is-out');
    expect(layer?.getAttribute('aria-busy')).toBe('false');
  });

  it('启动层在标题栏之下：这层不渲染标题栏本身，靠 CSS 的 top: 44px 让位', () => {
    const { container } = render(<SplashScreen stage="probing" repoName={null} leaving={false} />);

    expect(container.querySelector('.titlebar')).toBeNull();
    expect(container.querySelector('.splash-layer')).not.toBeNull();
  });
});

describe('useSplashGate · 最短驻留与淡出', () => {
  it('就绪太快也等满 560ms，再走 160ms 的 out', () => {
    vi.useFakeTimers();
    try {
      const view = renderHook(({ active }: { active: boolean }) => useSplashGate(active), {
        initialProps: { active: true },
      });
      expect(view.result.current).toBe('in');

      // 100ms 就准备好了
      act(() => {
        vi.advanceTimersByTime(100);
      });
      view.rerender({ active: false });
      expect(view.result.current).toBe('in');

      // 还差 460ms 才满最短驻留
      act(() => {
        vi.advanceTimersByTime(459);
      });
      expect(view.result.current).toBe('in');

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(view.result.current).toBe('out');

      act(() => {
        vi.advanceTimersByTime(159);
      });
      expect(view.result.current).toBe('out');

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(view.result.current).toBe('hidden');
    } finally {
      vi.useRealTimers();
    }
  });

  it('已经等够 560ms：就绪即淡出，不再多等', () => {
    vi.useFakeTimers();
    try {
      const view = renderHook(({ active }: { active: boolean }) => useSplashGate(active), {
        initialProps: { active: true },
      });

      act(() => {
        vi.advanceTimersByTime(900);
      });
      view.rerender({ active: false });
      // left = 0 → 下一个宏任务就进 out
      act(() => {
        vi.advanceTimersByTime(0);
      });
      expect(view.result.current).toBe('out');
    } finally {
      vi.useRealTimers();
    }
  });

  it('hold=false（切到未加载的标签）：不等驻留，就绪即淡出', () => {
    vi.useFakeTimers();
    try {
      const view = renderHook(
        ({ active }: { active: boolean }) => useSplashGate(active, false),
        { initialProps: { active: true } },
      );
      act(() => {
        vi.advanceTimersByTime(80);
      });
      view.rerender({ active: false });
      act(() => {
        vi.advanceTimersByTime(0);
      });
      // 冷启动要等 560ms，这里 80ms 就该走 —— 否则每次切标签都被强行拖慢半秒
      expect(view.result.current).toBe('out');
    } finally {
      vi.useRealTimers();
    }
  });

  it('一开始就不在启动（热重载 / 已在主界面）：直接 hidden，不闪一层', () => {
    const view = renderHook(({ active }: { active: boolean }) => useSplashGate(active), {
      initialProps: { active: false },
    });
    expect(view.result.current).toBe('hidden');
  });
});
