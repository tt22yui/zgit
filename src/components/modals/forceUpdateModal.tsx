/**
 * 「强制更新」弹窗（v0.3.1，v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 用远端覆盖本地，是应用里破坏性最强的一步 —— 所以它坚持先算一份计划
 * （丢几条提交、几个已暂存/已修改文件、几个未跟踪文件会留下）再让人点。
 */
import { useEffect, useState, type ReactElement } from 'react';

import * as ipc from '../../lib/ipc';
import { AppError, errorText } from '../../lib/err';
import type { ForceUpdatePlan } from '../../lib/types';
import { useAppStore } from '../../store';
import { ModalShell, PlanRow } from './shell';

/**
 * 「强制更新」弹窗（v0.3.1）。
 *
 * 打开时先调 `prepareForceUpdate`（fetch + 算计划）—— 没有这一步就没法告诉用户
 * 「会丢几个提交、几个文件」。plan 失败（没 remote / 没上游 / 离线）时**留在弹窗里**
 * 显示原因并禁用主按钮：直接关掉窗口会让人不知道到底发生了什么。
 */
export function ForceUpdateModal(): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const log = useAppStore((state) => state.log);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const forceUpdate = useAppStore((state) => state.forceUpdate);

  const [plan, setPlan] = useState<ForceUpdatePlan | null>(null);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const path = repo?.path ?? null;

  useEffect(() => {
    if (path === null) {
      return;
    }
    let alive = true;
    setPlan(null);
    setError('');
    void ipc
      .prepareForceUpdate(path)
      .then((value) => {
        if (alive) {
          setPlan(value);
        }
      })
      .catch((e: unknown) => {
        if (alive) {
          setError(e instanceof AppError ? errorText(e) : String(e));
        }
      });
    return () => {
      alive = false;
    };
  }, [path]);

  const upstreamSubject =
    plan === null
      ? ''
      : (log.find((commit) => commit.hash === plan.upstreamHead)?.msg ?? '');

  const submit = async (): Promise<void> => {
    setSubmitting(true);
    const outcome = await forceUpdate();
    if (outcome === 'ok') {
      setOverlay(null);
      return;
    }
    setSubmitting(false);
    setError('强制更新失败，具体原因看右下角的提示');
  };

  const ready = plan !== null && error === '';

  return (
    <ModalShell
      region="force-update"
      title="强制更新到远端"
      sub="用远端覆盖本地，不可恢复"
      footer={
        <>
          <button
            className="btn"
            type="button"
            disabled={submitting}
            onClick={() => {
              setOverlay(null);
            }}
          >
            关闭
          </button>
          <button
            className="btn primary"
            type="button"
            disabled={!ready || submitting}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '处理中…' : '强制更新'}
          </button>
        </>
      }
    >
      {plan === null ? (
        <div className="modal-note is-dim">
          <span className="modal-note-body">
            {error === '' ? '正在获取远端并计算影响…' : ''}
          </span>
        </div>
      ) : (
        <div className="reset-rows">
          <PlanRow label="当前分支">{plan.branch}</PlanRow>
          <PlanRow label="上游">
            <span className="mono">{plan.upstream}</span>
            <span className="mono">{plan.upstreamHead.slice(0, 7)}</span>
            {upstreamSubject === '' ? null : <span className="reset-msg">{upstreamSubject}</span>}
          </PlanRow>
          <PlanRow label="将丢弃的本地提交">
            {plan.discardCommits} 个
          </PlanRow>
          <PlanRow label="未提交的文件">
            {plan.stagedFiles} 个已暂存 · {plan.dirtyFiles} 个已修改
          </PlanRow>
          <PlanRow label="未跟踪文件（会保留）">{plan.untrackedFiles} 个</PlanRow>
        </div>
      )}
      <div className="modal-danger">
        会用远端覆盖本地：未推送的本地提交、暂存区、未提交的改动全部丢弃，且不可恢复（只能靠
        reflog 碰运气）。未跟踪文件不会被删除。
      </div>
      <div className="err">{error !== '' ? error : ''}</div>
    </ModalShell>
  );
}
