/**
 * 通用确认弹窗（v0.3 D-09 ①「放弃更改」等危险操作）。
 *
 * 与错误弹窗的区别：这里**只有**「取消 / 确认」两个出口，主按钮用危险色；
 * 文案由调用方给全（不猜意图）。
 *
 * `progress` 是可选的长任务进度（目前只有「下载更新」用）：有值时在正文下面画一条
 * 确定进度条。20MB 的包走公网要好几秒，只显示「处理中…」用户不知道是在下载还是卡死了。
 */
import { useState, type ReactElement } from 'react';

import type { UpdateProgress } from '../lib/types';
import { useAppStore } from '../store';
import { IconWarn } from './Icons';

export interface ConfirmModalProps {
  title: string;
  /** 主说明（可以是多段） */
  body: string;
  /** 次要说明（灰字） */
  note?: string;
  /** 确认按钮文案 */
  confirmLabel: string;
  /** 执行确认动作；抛错时保持弹窗不关闭 */
  onConfirm: () => Promise<void> | void;
  /**
   * 取消时的动作（可选）。省略 = 关掉弹窗（`setOverlay(null)`）。
   *
   * 只有「取消之后要回到上一层弹窗」的场景才需要它：目前是分组合并确认 ——
   * 取消要带着刚输入的名字回到改名框，而不是把用户丢回主界面。
   */
  onCancel?: () => void;
  /** 长任务进度（可选）：有值时在正文下方画进度条 */
  progress?: UpdateProgress | null;
}

/** 字节数 → `12.3 MB`（更新包都是 MB 级，不用考虑 KB） */
function mbText(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 进度 → 一句话文案 + 百分比（`total` 为 0 时百分比未知，返回 null 让条子走不确定态） */
function progressView(progress: UpdateProgress): { label: string; percent: number | null } {
  if (progress.phase === 'verify') {
    return { label: '校验安装包（sha256）…', percent: 100 };
  }
  if (progress.phase === 'launch') {
    return { label: '准备重启…', percent: 100 };
  }
  if (progress.total <= 0) {
    return { label: `正在下载 ${mbText(progress.copied)}…`, percent: null };
  }
  const percent = Math.min(100, Math.round((progress.copied / progress.total) * 100));
  return {
    label: `正在下载 ${percent}%（${mbText(progress.copied)} / ${mbText(progress.total)}）`,
    percent,
  };
}

export function ConfirmModal({
  title,
  body,
  note,
  confirmLabel,
  onConfirm,
  onCancel,
  progress = null,
}: ConfirmModalProps): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const [submitting, setSubmitting] = useState(false);
  const view = progress === null ? null : progressView(progress);

  return (
    <div className="modal" data-region="confirm">
      <div className="modal-h">{title}</div>
      <div className="modal-b">
        <div className="modal-note">
          <IconWarn />
          <span className="modal-note-body">{body}</span>
        </div>
        {note === undefined ? null : (
          <div className="modal-note is-dim">
            <span className="modal-note-body">{note}</span>
          </div>
        )}
        {view === null ? null : (
          <div className="upd-progress">
            <div
              className="upd-bar"
              role="progressbar"
              aria-label="更新下载进度"
              aria-valuemin={0}
              aria-valuemax={100}
              // 百分比未知时不报 valuenow，读屏软件按「不确定进度」处理
              {...(view.percent === null ? {} : { 'aria-valuenow': view.percent })}
            >
              <i
                className={view.percent === null ? 'is-indet' : undefined}
                // 宽度走 transform: scaleX()（见 styles.css `.upd-bar > i`）：
                // 改 width 会让整条弹窗每帧重排
                style={
                  view.percent === null ? undefined : { transform: `scaleX(${view.percent / 100})` }
                }
              />
            </div>
            <span className="upd-text">{view.label}</span>
          </div>
        )}
      </div>
      <div className="modal-f">
        <button
          className="btn"
          type="button"
          disabled={submitting}
          onClick={() => {
            if (onCancel !== undefined) {
              onCancel();
              return;
            }
            setOverlay(null);
          }}
        >
          取消
        </button>
        <button
          className="btn primary"
          type="button"
          disabled={submitting}
          onClick={() => {
            setSubmitting(true);
            void Promise.resolve(onConfirm()).finally(() => {
              setSubmitting(false);
              setOverlay(null);
            });
          }}
        >
          {submitting ? '处理中…' : confirmLabel}
        </button>
      </div>
    </div>
  );
}
