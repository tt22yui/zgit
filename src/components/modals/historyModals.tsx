/**
 * 历史列表右键相关的两个弹窗（v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * - 改提交信息（`AmendMessageModal`）：只改 HEAD；
 * - 危险动作确认（`ConfirmHistoryModal`）：回滚 / 检出 / 拣选 / 合并 / 变基，
 *   文案表在 `historyCopy` 里。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';

import * as ipc from '../../lib/ipc';
import { useAppStore, type HistoryAction, type HistoryOutcome } from '../../store';
import { IconWarn } from '../Icons';
import { ModalShell } from './shell';

/**
 * 改最新提交的提交信息。
 *
 * 只能改 HEAD：更早的提交要交互式 rebase（菜单项已禁用），这里再挡一次。
 */
export function AmendMessageModal({ hash, message }: { hash: string; message: string }): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const amendMessage = useAppStore((state) => state.amendMessage);
  const repo = useAppStore((state) => state.repo);
  /**
   * 暂存区里有多少文件。
   *
   * 为什么这个弹窗必须知道：`git commit --amend -m` 会把**已暂存**的改动一起并进提交，
   * 用户以为只改了个错别字，实际顺手把暂存区的内容也提交了。只在 >0 时提醒，
   * 否则每次改信息都吓一跳。
   */
  const stagedCount = useAppStore(
    (state) => (state.status?.changes ?? []).filter((item) => item.staged).length,
  );

  const [value, setValue] = useState(message);
  /** 预填的原文（用于「没改就别点保存」）。取到全文后会跟着更新。 */
  const [baseline, setBaseline] = useState(message);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    areaRef.current?.focus();
    areaRef.current?.select();
  }, []);

  /**
   * 列表里的 `msg` 只有标题（`%s`），这里补一次全文（`%B`）。
   *
   * 不补的后果：带正文的提交（合并提交 / conventional commits 的说明段）改完标题后
   * 正文会被 `--amend -m` 静默丢掉。取失败就退回标题，不挡用户操作。
   */
  useEffect(() => {
    if (repo === null) {
      return;
    }
    let alive = true;
    void ipc
      .commitMessage(repo.path, hash)
      .then((full) => {
        if (!alive || full.trim() === '') {
          return;
        }
        setValue(full);
        setBaseline(full);
      })
      .catch(() => {
        /* 读不到全文就按标题改：退化行为，不影响主流程 */
      });
    return () => {
      alive = false;
    };
  }, [repo, hash]);

  const submit = async (): Promise<void> => {
    if (value.trim() === '') {
      setError('提交信息不能为空');
      return;
    }
    setSubmitting(true);
    const outcome = await amendMessage(hash, value.trim());
    if (outcome === 'ok') {
      setOverlay(null);
      return;
    }
    setError('修改失败，具体原因看右下角的提示');
    setSubmitting(false);
  };

  return (
    <ModalShell
      title="修改提交信息"
      sub={`提交 ${hash.slice(0, 7)} · 会重写这条提交（hash 会变）`}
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
            className="btn primary"
            type="button"
            disabled={submitting || value.trim() === '' || value.trim() === baseline.trim()}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '保存中…' : '保存'}
          </button>
        </>
      }
    >
      {stagedCount > 0 ? (
        <div className="modal-note is-dim">
          <span className="modal-note-body">暂存区的改动会一起并进这次提交</span>
        </div>
      ) : null}
      <textarea
        ref={areaRef}
        className="modal-textarea"
        value={value}
        rows={5}
        spellCheck={false}
        onChange={(event) => {
          setValue(event.target.value);
          setError('');
        }}
      />
      <div className="err">{error}</div>
    </ModalShell>
  );
}

/**
 * 每个危险动作的文案与后果（确认弹窗的「说清楚」全靠这张表）。
 *
 * `count` 只影响支持批量的两个动作（回滚 / 拣选）：>1 条时标题改成条数，
 * 并补一句「中途冲突会停下来，可以继续或放弃」。单条文案与旧版逐字一致。
 */
export function historyCopy(action: HistoryAction, hash: string, count = 1): {
  title: string;
  body: string;
  /** 只有「光看 body 想不到」的后果才填：空串表示不画第二段。 */
  note: string;
  confirmLabel: string;
  /**
   * 冲突后「放弃这次操作」的终端命令。
   *
   * 必须按动作分开给：`git merge --abort` 对 revert 冲突无效，
   * 用户照着抄只会得到一句 "There is no merge to abort"。reset / checkout 不会产生冲突。
   */
  abort: string;
} {
  const short = hash.slice(0, 7);
  const batch = count > 1;
  switch (action) {
    case 'revert':
      return {
        title: batch ? `回滚这 ${count} 条提交？` : `回滚提交 ${short}？`,
        body: batch
          ? `git 会按从新到旧的顺序为这 ${count} 条提交各生成一条反向提交；原来的提交还在历史里，不会消失。`
          : 'git 会生成一条反向提交来抵消它；原来的提交还在历史里，不会消失。',
        note: batch ? '中途遇到冲突会停下来，处理冲突后可以继续（git revert --continue）或放弃这次回滚。' : '',
        confirmLabel: batch ? `回滚 ${count} 条` : '回滚',
        abort: 'git revert --abort',
      };
    case 'checkout':
      return {
        title: `检出提交 ${short}？`,
        body: 'HEAD 会切到这个提交上，进入游离状态：这里提交不会属于任何分支。',
        note: '',
        confirmLabel: '检出',
        abort: '',
      };
    case 'cherryPick':
      return {
        title: batch ? `把这 ${count} 条提交拣选到当前分支？` : `把 ${short} 拣选到当前分支？`,
        body: batch
          ? `会按从旧到新的顺序，把这 ${count} 条提交的改动依次复制成当前分支上的新提交（hash 与原提交不同）。`
          : '会把这个提交的改动复制成当前分支上的一条新提交（hash 与原提交不同）。',
        note: batch ? '中途遇到冲突会停下来，处理冲突后可以继续（git cherry-pick --continue）或放弃这次拣选。' : '',
        confirmLabel: batch ? `拣选 ${count} 条` : '拣选',
        abort: 'git cherry-pick --abort',
      };
    case 'merge':
      return {
        title: `把 ${short} 合并进当前分支？`,
        body: '会把这个提交所在的历史合并到当前分支；两边都有新提交时会生成一个合并提交。',
        note: '合并产生冲突时，git 会停在合并中间状态，需要你手工解决。',
        confirmLabel: '合并',
        abort: 'git merge --abort',
      };
    case 'rebase':
      return {
        title: `把当前分支变基到 ${short} 之上？`,
        body: '当前分支的本地提交会被逐个重放到这个提交之上：内容一样，但 hash 全都会变。',
        note: '已推送过的分支变基后要强推，会影响同事。',
        confirmLabel: '变基',
        abort: 'git rebase --abort',
      };
  }
}

/**
 * 危险动作的确认弹窗（回滚 / 检出 / 拣选 / 合并 / 变基）。
 *
 * 为什么不用 `ConfirmModal`：这几个动作都可能**冲突**，冲突后必须留在弹窗里
 * 告诉用户「去终端解决，或点放弃」，而 `ConfirmModal` 的 `finally` 一定会关掉自己。
 *
 * v0.3.1：重置从这里搬走了（`ResetCommitModal`，多一个 Mixed/Hard 的选择）。
 */
export function ConfirmHistoryModal({
  action,
  hash,
  hashes,
}: {
  action: HistoryAction;
  hash: string;
  /** 多选批量动作的提交列表（顺序已由菜单按动作排好）；单条时不传 */
  hashes?: string[];
}): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const revertCommit = useAppStore((state) => state.revertCommit);
  const checkoutCommit = useAppStore((state) => state.checkoutCommit);
  const cherryPick = useAppStore((state) => state.cherryPick);
  const mergeCommit = useAppStore((state) => state.mergeCommit);
  const rebaseOnto = useAppStore((state) => state.rebaseOnto);

  const [submitting, setSubmitting] = useState(false);
  /** `conflict` / `dirty` 是「需要用户决策」，不是失败：留在弹窗里说明，不关窗 */
  const [blocked, setBlocked] = useState<'conflict' | 'dirty' | null>(null);
  const [error, setError] = useState('');
  const list = hashes !== undefined && hashes.length > 0 ? hashes : [hash];
  const copy = historyCopy(action, hash, list.length);

  const run = async (): Promise<HistoryOutcome> => {
    switch (action) {
      case 'revert':
        return revertCommit(list);
      case 'checkout':
        return checkoutCommit(hash);
      case 'cherryPick':
        return cherryPick(list);
      case 'merge':
        return mergeCommit(hash);
      case 'rebase':
        return rebaseOnto(hash);
      default:
        // `HistoryAction` 是封闭联合，这里只是让 tsc 的返回值分析闭嘴
        return 'failed';
    }
  };

  const submit = async (): Promise<void> => {
    setSubmitting(true);
    const outcome = await run();
    if (outcome === 'ok') {
      setOverlay(null);
      return;
    }
    setSubmitting(false);
    if (outcome === 'conflict' || outcome === 'dirty') {
      setBlocked(outcome);
      return;
    }
    setError('操作失败，具体原因看右下角的提示');
  };

  return (
    <ModalShell
      title={copy.title}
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
            {blocked === null ? '取消' : '关闭'}
          </button>
          {blocked === null ? (
            <button
              className="btn primary"
              type="button"
              disabled={submitting}
              onClick={() => {
                void submit();
              }}
            >
              {submitting ? '处理中…' : copy.confirmLabel}
            </button>
          ) : null}
        </>
      }
    >
      <div className="modal-note">
        <IconWarn />
        <span className="modal-note-body">{copy.body}</span>
      </div>
      {copy.note === '' ? null : (
        <div className="modal-note is-dim">
          <span className="modal-note-body">{copy.note}</span>
        </div>
      )}
      {blocked === 'conflict' ? (
        <div className="modal-note">
          <IconWarn />
          <span className="modal-note-body">
            有冲突需要手动解决：到终端里处理（<code>git status</code> 看冲突文件，
            <code>{copy.abort}</code> 可以放弃这次操作）。仓库现在停在冲突中间状态，
            关掉这个弹窗不会自动撤销。
          </span>
        </div>
      ) : null}
      {blocked === 'dirty' ? (
        <div className="modal-note">
          <IconWarn />
          <span className="modal-note-body">
            工作区有未提交的改动：先提交或贮藏这些改动再操作。
          </span>
        </div>
      ) : null}
      <div className="err">{error}</div>
    </ModalShell>
  );
}


/**
 * 多选「压缩提交」弹窗：输入压缩后的新提交信息。
 *
 * 默认文案由菜单按「旧 → 新」把选中提交的首行拼好带进来（`message`）；
 * 后端会再次校验连续性 / 未推送 / 最新是 HEAD，这里只负责收字与展示错误。
 */
export function SquashCommitsModal({
  hashes,
  message,
}: {
  hashes: string[];
  message: string;
}): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const squashCommits = useAppStore((state) => state.squashCommits);
  const [value, setValue] = useState(message);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    areaRef.current?.focus();
    areaRef.current?.select();
  }, []);

  const submit = async (): Promise<void> => {
    if (value.trim() === '') {
      setError('提交信息不能为空');
      return;
    }
    setSubmitting(true);
    const outcome = await squashCommits(hashes, value.trim());
    if (outcome === 'ok') {
      setOverlay(null);
      return;
    }
    setSubmitting(false);
    if (outcome === 'dirty') {
      setError('工作区有未提交的改动：先提交或贮藏这些改动再压缩');
      return;
    }
    setError('压缩失败，具体原因看右下角的提示');
  };

  return (
    <ModalShell
      title={`压缩 ${hashes.length} 条提交`}
      sub={`合并成一条新提交 · 会改写历史（hash 会变）`}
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
            className="btn primary"
            type="button"
            disabled={submitting || value.trim() === ''}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '压缩中…' : '压缩'}
          </button>
        </>
      }
    >
      <div className="modal-note is-dim">
        <span className="modal-note-body">新的提交信息（默认按从旧到新拼好，可修改）</span>
      </div>
      <textarea
        ref={areaRef}
        className="modal-textarea"
        value={value}
        rows={5}
        spellCheck={false}
        onChange={(event) => {
          setValue(event.target.value);
          setError('');
        }}
      />
      <div className="err">{error}</div>
    </ModalShell>
  );
}
