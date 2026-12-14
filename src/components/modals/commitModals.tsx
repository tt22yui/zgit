/**
 * 提交相关的两个弹窗（v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * - 游离 HEAD 上提交前的确认（R-4）；
 * - 撤销最近一次提交（v0.3.1）。
 *
 * 两者都在讲「这一下 HEAD 会去哪、改动去哪了」，放在一起便于对齐口径。
 */
import { useState, type ReactElement } from 'react';

import { clipTip } from '../../lib/clip';
import { useAppStore } from '../../store';
import { IconWarn } from '../Icons';
import { tip } from '../Tooltip';
import { ModalShell, PlanRow } from './shell';

/* ==================== R-4：游离 HEAD 提交确认 ==================== */

export function DetachedCommitModal(): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const commitChanges = useAppStore((state) => state.commitChanges);

  return (
    <ModalShell
      title="当前是游离 HEAD"
      sub="提交不会自动归属于任何分支"
      footer={
        <>
          <button
            className="btn"
            type="button"
            onClick={() => {
              setOverlay(null);
            }}
          >
            取消
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              setOverlay('newBranch');
            }}
          >
            先新建分支
          </button>
          <button
            className="btn primary"
            type="button"
            onClick={() => {
              setOverlay(null);
              void commitChanges({ confirmedDetached: true });
            }}
          >
            仍然提交
          </button>
        </>
      }
    >
      <div className="modal-note">
        <IconWarn /> 你当前不在任何分支上（detached HEAD）。在这里提交会生成一个「游离提交」，
        切到别的分支后可能再也找不到它。
      </div>
      <div className="modal-note is-dim">
        更稳妥的做法：先点侧栏「本地分支」旁的 + 建一个新分支，再提交。
      </div>
    </ModalShell>
  );
}

/* ==================== v0.3.1：撤销最近一次提交 ==================== */

/**
 * 「撤销最近一次提交」弹窗（v0.3.1）。
 *
 * 只讲三件事：撤哪条、撤完 HEAD 在哪、改动去哪了（**退回暂存区**）。
 * 已推送的情况在菜单层就禁用了（`Toolbar` 的 caret 菜单），这里不出现红字分支 ——
 * 本版本不支持改写远端历史，就没必要吓唬用户。
 */
export function UndoCommitModal(): ReactElement {
  const log = useAppStore((state) => state.log);
  const branches = useAppStore((state) => state.branches);
  const repo = useAppStore((state) => state.repo);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const undoLastCommit = useAppStore((state) => state.undoLastCommit);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const branch = branches.local.find((item) => item.isCurrent)?.name ?? repo?.currentBranch ?? '当前分支';
  const head = log[0] ?? null;
  const parent = log[1] ?? null;

  const submit = async (): Promise<void> => {
    setSubmitting(true);
    setError('');
    const outcome = await undoLastCommit();
    if (outcome === 'ok') {
      setOverlay(null);
      return;
    }
    setSubmitting(false);
    setError('撤销失败，具体原因看右下角的提示');
  };

  return (
    <ModalShell
      region="undo-commit"
      title="撤销最近一次提交"
      sub="提交会从分支上撤回，改动留在暂存区"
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
            disabled={submitting}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '处理中…' : '撤销这次提交'}
          </button>
        </>
      }
    >
      <div className="reset-rows">
        <PlanRow label="分支">{branch}</PlanRow>
        <PlanRow label="要撤销">
          <span className="mono">{head?.shortHash ?? '—'}</span>
          <span className="reset-msg" {...tip(clipTip(head?.msg ?? '', { clipHint: '完整内容请复制提交日志查看' }))}>
            {head?.msg ?? '（没有提交信息）'}
          </span>
        </PlanRow>
        <PlanRow label="撤销后">
          <span className="mono">{parent?.shortHash ?? 'HEAD~1'}</span>
          <span className="reset-msg" {...tip(clipTip(parent?.msg ?? '', { clipHint: '完整内容请复制提交日志查看' }))}>
            {parent?.msg ?? '上一条提交'}
          </span>
        </PlanRow>
        <PlanRow label="改动去向">留在「已暂存」框</PlanRow>
      </div>
      <div className="modal-note is-dim">
        <span className="modal-note-body">
          提交会从当前分支撤回，改动退回暂存区，工作区文件不动。远端不受影响。
        </span>
      </div>
      <div className="err">{error}</div>
    </ModalShell>
  );
}
