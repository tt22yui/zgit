/**
 * 变更区右栏的文件内容预览（v0.3.1）。
 *
 * 三态（由后端 `FilePreview` 的 `kind` 决定）：
 * - **文本**：行号列 + 等宽内容，最多渲染前 [`MAX_TEXT_LINES`] 行（超出给粘条提示）；
 * - **图片**：`data:` URL + `object-fit: contain`，底部一行 `宽 × 高 · 格式 · 大小`；
 * - **不能预览**：图标 + 后端拼好的原因（二进制 / 太大 / 没权限 / 已删除）+ 「在新窗口比对」。
 *
 * 为什么文本要自己限行：后端已经把内容截到 1MB，但 1MB 的日志文件仍是 2 万行 ——
 * 一次性挂 2 万个 DOM 行会让「点一下文件」卡住半秒。前 2000 行覆盖了绝大多数源码文件，
 * 超出部分本来也该去对比窗口看。
 *
 * 「在新窗口比对」由父层传进来（`onOpenDiff`）：这个组件只管展示，不碰 diff 窗口逻辑
 * （那需要 `status` / `source` / `contextLabel`，只有 `DetailPanel` 知道）。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';

import { useFilePreview } from '../hooks/useFilePreview';
import { useAppStore } from '../store';
// 这里组件也叫 `FilePreview`：导入的后端 DTO 换个名字（类型空间不冲突，但同名读起来容易误会）
import type { FilePreview as FilePreviewDto, PreviewBlockReason } from '../lib/types';
import { IconWarn } from './Icons';
import { tip } from './Tooltip';

/** 文本最多渲染多少行（超出给一条粘条）。 */
export const MAX_TEXT_LINES = 2000;

/** 人读的字节数（与后端 `preview::human` 同口径，但这里只用在前端自拼的图片信息行）。 */
export function formatBytes(bytes: number): string {
  const KB = 1024;
  const MB = 1024 * 1024;
  if (bytes >= MB) {
    return `${(bytes / MB).toFixed(1)} MB`;
  }
  if (bytes >= KB) {
    return `${Math.round(bytes / KB)} KB`;
  }
  return `${bytes} B`;
}

/** mime → 短格式名（图片信息行里用：`PNG` / `JPG` …）。 */
function mimeLabel(mime: string): string {
  switch (mime) {
    case 'image/png':
      return 'PNG';
    case 'image/jpeg':
      return 'JPG';
    case 'image/gif':
      return 'GIF';
    case 'image/webp':
      return 'WEBP';
    case 'image/bmp':
      return 'BMP';
    case 'image/x-icon':
      return 'ICO';
    default:
      return mime.replace(/^image\//, '').toUpperCase();
  }
}

/** 各类「不能预览」的图标（一个就够了：都是「这里没有内容可看」）。 */
function blockedIcon(): ReactElement {
  return <IconWarn />;
}

/** 「不能预览」的兜底文案（后端 message 为空时才用）。 */
function blockedHint(reason: PreviewBlockReason): string {
  switch (reason) {
    case 'binary':
      return '这是二进制文件，没法当文本预览';
    case 'tooLarge':
      return '文件太大，不在这里预览';
    case 'noPermission':
      return '没有权限读这个文件';
    case 'deleted':
      return '这个文件已经不在了';
    default:
      return '读不到这个文件';
  }
}

/** 文本分支：行号列 + 内容，超过 `MAX_TEXT_LINES` 行给粘条。 */
function TextPreview({
  preview,
  onOpenDiff,
}: {
  preview: Extract<FilePreviewDto, { kind: 'text' }>;
  onOpenDiff: () => void;
}): ReactElement {
  const lines = preview.text.split('\n');
  // 末尾换行会多出一个空串：去掉它，行号才和编辑器对齐
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const shown = lines.slice(0, MAX_TEXT_LINES);
  const clipped = lines.length > MAX_TEXT_LINES;
  const truncated = clipped || preview.truncated;

  return (
    <>
      <pre className="pv-text" aria-label="文件内容预览">
        {shown.map((line, index) => (
          <span className="pv-line" key={`${index}-${line.length}`}>
            <span className="pv-no" aria-hidden="true">
              {index + 1}
            </span>
            <span className="pv-src">{line === '' ? ' ' : line}</span>
          </span>
        ))}
      </pre>
      {truncated ? (
        <div className="pv-sticky">
          <span>
            {clipped
              ? `只显示前 ${MAX_TEXT_LINES} 行`
              : `文件较大，只读了前 1 MB（共 ${formatBytes(preview.byteSize)}）`}
          </span>
          <button className="link" type="button" onClick={onOpenDiff}>
            在新窗口比对
          </button>
        </div>
      ) : null}
    </>
  );
}

/** 图片分支：`data:` URL + 尺寸 / 格式 / 大小。 */
function ImagePreview({
  preview,
  onOpenDiff,
}: {
  preview: Extract<FilePreviewDto, { kind: 'image' }>;
  onOpenDiff: () => void;
}): ReactElement {
  /** 真实像素尺寸只有图片自己知道：`onLoad` 里读 `naturalWidth/Height` */
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const source = `data:${preview.mime};base64,${preview.dataBase64}`;

  // 换了图片就把尺寸清掉，避免「新图配旧尺寸」那一帧
  useEffect(() => {
    setSize(null);
  }, [source]);

  return (
    <>
      <div className="pv-img">
        <img
          src={source}
          alt="图片预览"
          onLoad={(event) => {
            setSize({
              width: event.currentTarget.naturalWidth,
              height: event.currentTarget.naturalHeight,
            });
          }}
          onDoubleClick={onOpenDiff}
        />
      </div>
      <div className="pv-meta">
        <span className="mono">
          {size === null ? '…' : `${size.width} × ${size.height}`}
        </span>
        <span className="sep">·</span>
        <span>{mimeLabel(preview.mime)}</span>
        <span className="sep">·</span>
        <span>{formatBytes(preview.byteSize)}</span>
      </div>
    </>
  );
}

/** 「不能预览」分支：图标 + 原因 + 出口。 */
function BlockedPreview({
  preview,
  onOpenDiff,
}: {
  preview: Extract<FilePreviewDto, { kind: 'blocked' }>;
  onOpenDiff: () => void;
}): ReactElement {
  return (
    <div className="pv-block">
      <span className="pv-block-ico" aria-hidden="true">
        {blockedIcon()}
      </span>
      <div className="pv-block-msg">{preview.message !== '' ? preview.message : blockedHint(preview.reason)}</div>
      <button className="btn" type="button" onClick={onOpenDiff}>
        在新窗口比对
      </button>
    </div>
  );
}

export interface FilePreviewProps {
  /** 仓库相对路径 */
  path: string;
  /** `true` = 预览 index 里的那份 */
  staged: boolean;
  /** 打开对比窗口（由父层提供，这里不关心 source / 上下文） */
  onOpenDiff: () => void;
}

/**
 * 「看哪一份」工具条（v0.3.1）—— `MM` 场景的唯一出口。
 *
 * 两件事合成一行：
 * 1. **两态开关**（`暂存版本 | 工作区版本`）：`git status` 把 `MM` 归成一条
 *    `staged = true`，预览目标因此永远指向 index；只给提示不给控件的话，用户刚写进
 *    磁盘的内容仍然够不着；
 * 2. **说明这行为什么在这**：看暂存版时说「工作区还有更新的改动」，看工作区版时说
 *    「现在看的是工作区版本」。
 *
 * 整条只在「两份真的不同」时渲染（见调用处的 `showBar`）：没有差异时它不占地方。
 * 一旦出现过差异，切到工作区版仍保留（可切回），换文件 / 换暂存态才复位。
 */
function VersionBar({
  viewWorktree,
  disabled,
  onChange,
}: {
  viewWorktree: boolean;
  /** 正在读另一份：开关保留在原位（不许消失），只是暂时按不动 */
  disabled: boolean;
  onChange: (worktree: boolean) => void;
}): ReactElement {
  return (
    <div className="pv-hint">
      {viewWorktree ? (
        // 已经在看磁盘那份了，再说「工作区还有更新的改动」就是自相矛盾
        <span className="pv-hint-msg is-dim">现在看的是工作区版本（暂存区里是另一份）</span>
      ) : (
        <>
          <span className="pv-hint-ico" aria-hidden="true">
            {blockedIcon()}
          </span>
          <span className="pv-hint-msg">工作区还有更新的改动</span>
        </>
      )}
      <span className="pv-seg" role="group" aria-label="预览哪一份内容">
        <button
          type="button"
          aria-pressed={!viewWorktree}
          disabled={disabled}
          {...tip({ title: '暂存区里保存的那份', desc: 'git index，下次提交会带上的内容' })}
          onClick={() => {
            onChange(false);
          }}
        >
          暂存版本
        </button>
        <button
          type="button"
          aria-pressed={viewWorktree}
          disabled={disabled}
          {...tip({ title: '磁盘上的当前内容', desc: '可能还带未暂存的改动' })}
          onClick={() => {
            onChange(true);
          }}
        >
          工作区版本
        </button>
      </span>
    </div>
  );
}

/**
 * 文件预览容器：加载态 / 三态结果 / 读失败（+ 暂存版 ↔ 工作区版的切换提示）。
 *
 * 只读 store 里的 `repo` 与 `previewRev`，其余全是 props ——
 * 这样它在 `DetailPanel` 里换一个文件只等于换一组 props。
 *
 * 「看工作区版本」用**组件本地 state**，不动 store 的 `previewTarget`：
 * 那是一位「这次点击时想先看哪一份」的临时视图偏好，换文件 / 换仓库就该复位，
 * 塞进 store 反而会跟单选状态打架。
 */
export function FilePreview({ path, staged, onOpenDiff }: FilePreviewProps): ReactElement {
  const repoPath = useAppStore((state) => state.repo?.path ?? null);
  /**
   * SVN：工作副本没有 index，「暂存」只是客户端影子清单 —— 那边**只有一份内容**。
   * 所以 `staged=true` 不能去读 `git cat-file :path`（工作副本上必然失败，
   * 会显示成「暂存区里没有这个文件了」），一律读磁盘那一份；两版切换条也不渲染。
   */
  const isSvn = useAppStore((state) => state.repo?.vcs) === 'svn';
  const rev = useAppStore((state) => state.previewRev);
  /** 用户按过「看工作区版本」→ 这一帧改读磁盘那份 */
  const [viewWorktree, setViewWorktree] = useState(false);
  const effectiveStaged = staged && !viewWorktree && !isSvn;
  const { loading, preview, error } = useFilePreview(repoPath, path, effectiveStaged, rev);

  /**
   * 「两份是否不同」——文本与**图片**都带这个标记（`Blocked` 没有：它连一份都读不出来，
   * 谈不上「另一份」）。
   *
   * 为什么要记住上一次的值（`lastDiffers`）：切版本会重新请求，`loading` 期间
   * `preview` 是 null，若直接依赖它，提示文案会在 100~200ms 里闪成「预览的是这份」。
   */
  const differsNow =
    preview !== null &&
    (preview.kind === 'text' || preview.kind === 'image') &&
    preview.worktreeDiffers;
  const lastDiffers = useRef(false);
  if (differsNow) {
    lastDiffers.current = true;
  }
  // 换文件 / 换暂存状态 / 换仓库：上一次的判断不再适用
  useEffect(() => {
    setViewWorktree(false);
    lastDiffers.current = false;
  }, [path, staged, repoPath]);

  /**
   * 工具条只在「两份真的不一样」时出现：
   * - 未暂存的文件只有一个版本（工作区），挂开关是噪音；
   * - 已暂存但工作区没再改过（`git add` 之后没动），两份内容相同，同样不占这一行。
   *
   * 一旦确认有差异（`lastDiffers`），即使切到工作区版也继续显示 —— 否则切过去之后
   * `worktreeDiffers` 变回 false，工具条当场消失，用户就再也切不回来了。
   *
   * **它必须留在 `loading` 分支之外**：切换版本时组件会重新请求，
   * 若这段时间把整条工具条去掉，按钮会消失再出现（布局塌一下、用户手也悬空）。
   * 现在的做法是「条一直在，按钮 disabled」。
   */
  const showBar = staged && !isSvn && (differsNow || lastDiffers.current);
  const hint = showBar ? (
    <VersionBar viewWorktree={viewWorktree} disabled={loading} onChange={setViewWorktree} />
  ) : null;

  let body: ReactElement;
  if (loading) {
    body = (
      <div className="pv-loading" role="status" aria-live="polite">
        <span className="loading-spin is-sm" aria-hidden="true" />
        正在读取预览…
      </div>
    );
  } else if (error !== null) {
    body = (
      <div className="pv-block">
        <span className="pv-block-ico" aria-hidden="true">
          {blockedIcon()}
        </span>
        <div className="pv-block-msg">{error}</div>
        <button className="btn" type="button" onClick={onOpenDiff}>
          在新窗口比对
        </button>
      </div>
    );
  } else if (preview === null) {
    body = <div className="pv-block-msg">没有可预览的内容</div>;
  } else if (preview.kind === 'text') {
    body = <TextPreview preview={preview} onOpenDiff={onOpenDiff} />;
  } else if (preview.kind === 'image') {
    body = <ImagePreview preview={preview} onOpenDiff={onOpenDiff} />;
  } else {
    body = <BlockedPreview preview={preview} onOpenDiff={onOpenDiff} />;
  }

  return (
    <div className="d-preview">
      {hint}
      {body}
    </div>
  );
}
