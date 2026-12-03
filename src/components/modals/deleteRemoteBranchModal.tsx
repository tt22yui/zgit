/**
 * 删除**远端**分支（右键远端分支 →「删除 origin/xxx…」）。
 *
 * 和「删除本地分支」分成两张弹窗是有意的：那张框的判据是「分支 tip 是不是 HEAD
 * 的祖先」，对 `refs/remotes/*` 没有意义（它永远不是 HEAD 的祖先链上的东西）。
 * 这里只有一件事要确认 —— 云端那份会消失，**git 不给 undo**。
 *
 * 会不会丢提交取决于别处还有没有副本，所以先把「本地有没有同名分支、是不是同一个
 * 提交」摆出来；这是用户判断「能不能删」的唯一依据，不能省。
 *
 * 失败**不关窗**：删远端常见的失败是保护分支 / 没权限，用户需要当场看到结论，
 * 被丢回主界面再去猜「到底删没删」更糟。
 */
import { useState, type ReactElement } from 'react';

import { useAppStore } from '../../store';
import { IconCloud } from '../Icons';
import { ModalShell } from './shell';

export function DeleteRemoteBranchModal({
  remote,
  branch,
}: {
  remote: string;
  branch: string;
}): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const deleteRemoteBranch = useAppStore((state) => state.deleteRemoteBranch);
  const branches = useAppStore((state) => state.branches);
  const busy = useAppStore((state) => state.busy);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const ref = `${remote}/${branch}`;
  const local = branches.local.find((item) => item.name === branch) ?? null;
  const copy = branches.remote.find((item) => item.name === ref) ?? null;
  /** 本地和远端指着同一个提交：删远端只是少一份副本，不会丢任何提交 */
  const sameCommit = local !== null && copy !== null && local.commitHash === copy.commitHash;
  /* 同一时刻只允许一个写操作：busy 时 store 会直接拒绝，按钮先灰掉，别让人点了才发现没反应 */
  const blocked = submitting || busy !== null;

  const submit = async (): Promise<void> => {
    setSubmitting(true);
    setError('');
    const ok = await deleteRemoteBranch(branch, remote);
    if (!ok) {
      setError('删除失败：多半是保护分支，或这个账号没有删除权限（详情看右下角提示）。');
      setSubmitting(false);
      return;
    }
    setOverlay(null);
  };

  return (
    <ModalShell
      title={`删除远端分支 ${ref}？`}
      sub="只删远端这份引用，本地分支和提交都还在"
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
            取消
          </button>
          <button
            className="btn danger"
            type="button"
            disabled={blocked}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '删除中…' : '删除远端分支'}
          </button>
        </>
      }
    >
      <div className="reset-rows">
        <div className="reset-row">
          <span className="reset-k">远端分支</span>
          <span className="reset-v">
            <IconCloud />
            <span className="del-fact-mono">{ref}</span>
          </span>
        </div>
        <div className="reset-row">
          <span className="reset-k">本地副本</span>
          <span className="reset-v">
            {local === null ? (
              <span className="del-no-remote">没有同名分支</span>
            ) : (
              <>
                <span className="del-fact-mono">{local.name}</span>
                <span className="reset-msg">{sameCommit ? '同一个提交' : '提交不同'}</span>
              </>
            )}
          </span>
        </div>
      </div>

      <div className="modal-note">
        <IconCloud />
        <span className="modal-note-body">
          {local === null
            ? '本地没有同名分支 —— 删掉远端这份之后，这些提交只能靠别的克隆或 reflog 找回。'
            : sameCommit
              ? `本地 ${local.name} 指向同一个提交，删掉远端只是少一份副本。`
              : `本地 ${local.name} 和远端不是同一个提交，远端独有的那些提交会一起消失。`}
        </span>
      </div>

      <div className="del-sum">
        将执行 <code>git push {remote} --delete {branch}</code>。
      </div>
      <div className="err">{error}</div>
    </ModalShell>
  );
}
