// @vitest-environment jsdom
/**
 * 文件内容预览组件（v0.3.1）。
 *
 * 四态：文本 / 图片 / 不能预览 / 加载中，外加「超过 2000 行」的粘条。
 * 取数走真实 `ipc.readFilePreview` → 被 `gitMock` 的 `read_file_preview` 拦下，
 * 所以「暂存版与工作区版读的是不同内容」这类断言是可信的。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { FilePreview, formatBytes, MAX_TEXT_LINES } from '../FilePreview';
import { installMockGit, textPreview, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import type { FilePreview as FilePreviewDto } from '../../lib/types';

function reset(): void {
  useAppStore.setState({
    repo: null,
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    branches: { local: [], remote: [], tags: [] },
    status: null,
    previewTarget: null,
    previewRev: 0,
    overlay: null,
    busy: null,
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

let mock: MockGit;

beforeEach(() => {
  reset();
});

/** 渲染预览（`onOpenDiff` 只用来断言「出口在」）。 */
function renderPreview(path: string, staged: boolean): { container: HTMLElement; onOpenDiff: () => void } {
  const onOpenDiff = vi.fn();
  const { container } = render(<FilePreview path={path} staged={staged} onOpenDiff={onOpenDiff} />);
  return { container, onOpenDiff };
}

describe('FilePreview · 文本', () => {
  it('工作区版：渲染行号 + 内容，且请求带 staged=false', async () => {
    mock = installMockGit({});
    await openRepo();

    const { container } = renderPreview('src/a.ts', false);
    await waitFor(() => {
      expect(container.querySelector('.pv-text')?.textContent).toContain('工作区版：src/a.ts');
    });
    expect(container.querySelectorAll('.pv-line').length).toBe(1);
    expect(container.querySelector('.pv-no')?.textContent).toBe('1');
    expect(mock.lastArgs('read_file_preview')).toEqual({
      path: 'D:/tmp/fake-repo',
      filePath: 'src/a.ts',
      staged: false,
    });
  });

  it('暂存版：同一个路径读到的是 index 里那份（内容不同）', async () => {
    mock = installMockGit({});
    await openRepo();

    const { container } = renderPreview('src/a.ts', true);
    await waitFor(() => {
      expect(container.querySelector('.pv-text')?.textContent).toContain('暂存版：src/a.ts');
    });
    expect(mock.lastArgs('read_file_preview')?.['staged']).toBe(true);
  });

  it('超过 2000 行 → 只渲染前 2000 行 + 粘条「只显示前 2000 行」', async () => {
    const lines = Array.from({ length: MAX_TEXT_LINES + 20 }, (_, index) => `line ${index + 1}`);
    const preview: FilePreviewDto = {
      kind: 'text',
      text: `${lines.join('\n')}\n`,
      byteSize: 12_345,
      lineCount: lines.length,
      truncated: false,
      worktreeDiffers: false,
    };
    mock = installMockGit({ preview });
    await openRepo();

    const { container } = renderPreview('big.log', false);
    await waitFor(() => {
      expect(container.querySelectorAll('.pv-line').length).toBe(MAX_TEXT_LINES);
    });
    expect(container.querySelector('.pv-sticky')?.textContent).toContain(
      `只显示前 ${MAX_TEXT_LINES} 行`,
    );
    expect(screen.getByRole('button', { name: '在新窗口比对' })).toBeInTheDocument();
  });

  it('后端标了 truncated（只读了前 1MB）→ 粘条说明 + 出口', async () => {
    const preview: FilePreviewDto = {
      kind: 'text',
      text: 'a\nb\n',
      byteSize: 2 * 1024 * 1024,
      lineCount: 2,
      truncated: true,
      worktreeDiffers: false,
    };
    mock = installMockGit({ preview });
    await openRepo();

    const { container } = renderPreview('huge.txt', false);
    await waitFor(() => {
      expect(container.querySelector('.pv-sticky')?.textContent).toContain('只读了前 1 MB');
    });
    expect(container.querySelector('.pv-sticky')?.textContent).toContain('2.0 MB');
  });

  it('没有截断时不渲染粘条（别没事吓人）', async () => {
    mock = installMockGit({});
    await openRepo();
    const { container } = renderPreview('a.ts', false);
    await waitFor(() => {
      expect(container.querySelector('.pv-text')).not.toBeNull();
    });
    expect(container.querySelector('.pv-sticky')).toBeNull();
  });
});

describe('FilePreview · 图片', () => {
  it('渲染 data: URL，底部给出格式与大小', async () => {
    const preview: FilePreviewDto = {
      kind: 'image',
      mime: 'image/png',
      dataBase64: 'iVBORw0KGgo=',
      byteSize: 131_072,
      worktreeDiffers: false,
    };
    mock = installMockGit({ preview });
    await openRepo();

    const { container } = renderPreview('logo.png', false);
    await waitFor(() => {
      expect(container.querySelector('.pv-img img')).not.toBeNull();
    });
    const img = container.querySelector('.pv-img img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    // jsdom 不解码图片 → 尺寸显示 `…`，但格式与大小必须在
    expect(container.querySelector('.pv-meta')?.textContent).toContain('PNG');
    expect(container.querySelector('.pv-meta')?.textContent).toContain('128 KB');
  });

  /**
   * v0.3.1：`MM` 的**位图**同样要能拿到工作区那份。
   * `worktree_differs` 现在长在 `PreviewImage` 上，提示条件也不再要求 `kind === 'text'`。
   */
  it('image + worktreeDiffers → 出提示条，点了按 staged=false 重新请求', async () => {
    const stagedImage: FilePreviewDto = {
      kind: 'image',
      mime: 'image/png',
      dataBase64: 'b2xk',
      byteSize: 68,
      worktreeDiffers: true,
    };
    const worktreeImage: FilePreviewDto = {
      kind: 'image',
      mime: 'image/png',
      dataBase64: 'bmV3',
      byteSize: 69,
      worktreeDiffers: false,
    };
    mock = installMockGit({
      preview: (_filePath, staged) => (staged ? stagedImage : worktreeImage),
    });
    await openRepo();

    const { container } = renderPreview('logo.png', true);
    await waitFor(() => {
      expect(container.querySelector('.pv-hint')?.textContent).toContain('工作区还有更新的改动');
    });
    expect(
      (container.querySelector('.pv-img img') as HTMLImageElement).getAttribute('src'),
    ).toBe('data:image/png;base64,b2xk');

    await userEvent.click(screen.getByRole('button', { name: '工作区版本' }));

    await waitFor(() => {
      expect(
        (container.querySelector('.pv-img img') as HTMLImageElement).getAttribute('src'),
      ).toBe('data:image/png;base64,bmV3');
    });
    expect(mock.lastArgs('read_file_preview')?.['staged']).toBe(false);
  });
});

describe('FilePreview · 不能预览', () => {
  it.each([
    ['binary', '这是二进制文件（12 KB），没法当文本预览'],
    ['tooLarge', '图片太大（8.0 MB），超过 4.0 MB 不在这里预览'],
    ['deleted', '暂存区里没有这个文件了'],
    ['noPermission', '没有权限读这个文件'],
  ] as const)('reason=%s → 显示后端给的整句 + 出口', async (reason, message) => {
    const preview: FilePreviewDto = { kind: 'blocked', reason, message, byteSize: 12_288 };
    mock = installMockGit({ preview });
    await openRepo();

    const { container } = renderPreview('x.bin', false);
    await waitFor(() => {
      expect(container.querySelector('.pv-block-msg')?.textContent).toBe(message);
    });
    expect(screen.getByRole('button', { name: '在新窗口比对' })).toBeInTheDocument();
  });
});

describe('FilePreview · 加载与异常', () => {
  it('首帧显示「正在读取预览…」', async () => {
    mock = installMockGit({});
    await openRepo();
    const { container } = renderPreview('a.ts', false);
    expect(container.querySelector('.pv-loading')?.textContent).toContain('正在读取预览');
    await waitFor(() => {
      expect(container.querySelector('.pv-loading')).toBeNull();
    });
  });

  it('IPC 失败 → 显示原因 + 出口（不是白屏）', async () => {
    mock = installMockGit({});
    await openRepo();
    mock.failOnce('read_file_preview', 'GIT_FAILED', 'fatal: bad object');
    const { container } = renderPreview('a.ts', false);
    // 等「出口按钮」出现才算读完（loading 态里 `.pv-block-msg` 根本不存在，
    // 直接断言它的 textContent 会立刻通过，等于没断言）
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '在新窗口比对' })).toBeInTheDocument();
    });
    expect((container.querySelector('.pv-block-msg')?.textContent ?? '').length).toBeGreaterThan(0);
  });

  it('repo 为 null 时不发请求', async () => {
    mock = installMockGit({});
    renderPreview('a.ts', false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mock.count('read_file_preview')).toBe(0);
    expect(screen.getByText('没有可预览的内容')).toBeInTheDocument();
  });
});

describe('FilePreview · 「看哪一份」工具条（MM 场景）', () => {
  /** `MM`：add 之后又改了 —— 暂存版带 worktreeDiffers，工作区版不带。 */
  const mmPreview = (filePath: string, staged: boolean): FilePreviewDto =>
    textPreview(filePath, staged, staged);

  it('staged 预览且 worktreeDiffers → 出提示，切到工作区那份还能切回来', async () => {
    mock = installMockGit({ preview: mmPreview });
    await openRepo();

    const { container } = renderPreview('src/a.ts', true);
    await waitFor(() => {
      expect(container.querySelector('.pv-hint')?.textContent).toContain('工作区还有更新的改动');
    });
    expect(container.querySelector('.pv-text')?.textContent).toContain('暂存版：src/a.ts');

    await userEvent.click(screen.getByRole('button', { name: '工作区版本' }));

    await waitFor(() => {
      expect(container.querySelector('.pv-text')?.textContent).toContain('工作区版：src/a.ts');
    });
    expect(mock.lastArgs('read_file_preview')?.['staged']).toBe(false);
    // 切过去之后提示消失（已经在看最新的那份），开关仍在（能切回去）
    expect(container.querySelector('.pv-hint')?.textContent).not.toContain('工作区还有更新的改动');

    await userEvent.click(screen.getByRole('button', { name: '暂存版本' }));
    await waitFor(() => {
      expect(container.querySelector('.pv-text')?.textContent).toContain('暂存版：src/a.ts');
    });
  });

  it('worktreeDiffers 为 false（add 后没再改）→ 两份内容相同，整条工具条不出现', async () => {
    mock = installMockGit({ preview: (filePath, staged) => textPreview(filePath, staged) });
    await openRepo();

    const { container } = renderPreview('src/a.ts', true);
    await waitFor(() => {
      expect(container.querySelector('.pv-text')).not.toBeNull();
    });
    // 没有差异就不占这一行：既没有提示，也没有开关
    expect(container.querySelector('.pv-hint')).toBeNull();
    expect(screen.queryByRole('button', { name: '工作区版本' })).toBeNull();
  });

  it('未暂存的文件没有这条工具条（只有工作区一份）', async () => {
    mock = installMockGit({ preview: mmPreview });
    await openRepo();

    const { container } = renderPreview('src/a.ts', false);
    await waitFor(() => {
      expect(container.querySelector('.pv-text')?.textContent).toContain('工作区版：src/a.ts');
    });
    expect(container.querySelector('.pv-hint')).toBeNull();
  });

  /**
   * v0.3.1 QA #B：切版本时会重新请求，`loading` 期间**工具条不能消失**。
   *
   * 原来的实现把 `{hint}` 放在 `if (loading) return ...` 之后，于是点一下之后
   * 100~200ms 里按钮没了又出现（布局塌一下、手也悬空）。现在工具条在 loading 之外，
   * 按钮保留但 disabled —— 这里用「持续挂着的 useFilePreview 加载态」来验证：
   * 让 mock 的 promise 永远不 resolve，断言工具条与两个按钮仍在。
   */
  it('切换版本请求未返回时：工具条仍在、按钮 disabled（不塌陷）', async () => {
    let resolveSecond: ((value: FilePreviewDto) => void) | null = null;
    let calls = 0;
    const first = textPreview('src/a.ts', true, true);
    mock = installMockGit({
      preview: () => {
        calls += 1;
        if (calls === 1) {
          return first;
        }
        // 第二次（切版本后）卡住不返回 —— 模拟慢仓库
        return new Promise<FilePreviewDto>((resolve) => {
          resolveSecond = resolve;
        }) as unknown as FilePreviewDto;
      },
    });
    await openRepo();

    const { container } = renderPreview('src/a.ts', true);
    await waitFor(() => {
      expect(container.querySelector('.pv-hint')?.textContent).toContain('工作区还有更新的改动');
    });

    await userEvent.click(screen.getByRole('button', { name: '工作区版本' }));

    // 请求还挂着：容器与工具条都在，按钮保留但按不动
    await waitFor(() => {
      expect(container.querySelector('.pv-loading')).not.toBeNull();
    });
    expect(container.querySelector('.d-preview')).not.toBeNull();
    expect(container.querySelector('.pv-hint')).not.toBeNull();
    expect(screen.getByRole('button', { name: '暂存版本' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '工作区版本' })).toBeDisabled();

    // 收尾：让挂起的请求返回，避免影响后续用例
    if (resolveSecond !== null) {
      (resolveSecond as (value: FilePreviewDto) => void)(textPreview('src/a.ts', false));
    }
  });
});

describe('formatBytes', () => {
  it('三档：B / KB / MB', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB');
  });
});
