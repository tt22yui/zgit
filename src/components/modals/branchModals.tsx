/**
 * 新建 / 重命名**分支**的弹窗（v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 两个都是「一个输入框 + 校验 + 一个动作」，共用 `validateBranchName` 那套规则；
 * 删除分支因为要和远端判据、强制/安全两档纠缠，单独在 `deleteBranchModal.tsx`。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';

import * as ipc from '../../lib/ipc';
import { validateBranchName } from '../../lib/branchName';
import { AppError, errorText } from '../../lib/err';
import { useAppStore } from '../../store';
import { Select } from '../Select';
import { ModalShell } from './shell';

/**
 * 新建分支弹窗。
 *
 * 四个入口共用同一个弹窗，差别只在「基点从哪来」：
 * - 侧栏 / 工具栏分支下拉的 `+`（`base === undefined`，`from` 也没传）：给出「从」下拉，
 *   默认当前分支；**游离 HEAD 时默认 `HEAD（当前游离提交）`**；
 * - 侧栏右键某个分支 → 「创建分支…」（`newBranchFrom`，`from` 是被右键的分支）：同一个下拉，
 *   初始选中的就是那个分支 —— 否则界面会写着「基于 main 创建」，而用户明明是在 `dev`
 *   上点的「创建分支」；
 * - 历史 / 提交右键（`newBranchAt`，`base` 是完整 hash）：基点由那条提交决定，只读展示。
 *
 * 为什么还要**显式**把 hash 传给后端：`git switch -c <name>` 不带 base 时从 HEAD 拉，
 * 而「当前分支」与 HEAD 只在没切换过的时候等价。用户在下拉里选了 `dev` 之后，
 * 必须让 git 真的从 `dev` 的提交拉，否则界面写着「基于 dev」、实际却基于 main。
 *
 * **游离 HEAD 是这条规则的反例，必须单独处理**：此时没有任何分支是「当前分支」，
 * 若顺手把 `locals[0]`（通常是 main）当基点，新分支会挂在 main 尖端，而用户眼前那条
 * 游离提交依旧无人引用 —— 分支建出来了，却和他想接的那条线毫无关系。
 */
export function NewBranchModal({ base, from: fromProp }: { base?: string; from?: string }): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const branches = useAppStore((state) => state.branches);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const refreshActiveTab = useAppStore((state) => state.refreshActiveTab);
  const pushToast = useAppStore((state) => state.pushToast);

  const locals = branches.local;
  const currentName = locals.find((branch) => branch.isCurrent)?.name ?? '';
  /**
   * 是否游离 HEAD。
   *
   * 两个判据取「或」：`repo.detached` 是后端权威答案（`rev-parse --abbrev-ref HEAD` 返回
   * `HEAD`），而「一个 `isCurrent` 分支都没有」是**同一件事在前端数据里的样子** ——
   * 刷新过程中两者可能短暂不同步，任一为真就说明「HEAD 不挂在任何分支上」。
   */
  const detached = repo?.detached === true || currentName === '';

  /**
   * 「从」下拉的候选。
   *
   * 游离 HEAD 时最前面多一项 `HEAD（当前游离提交）`，`value` 用空串 —— 它代表
   * 「不带 base，让 git 从 HEAD 拉」，正好对上 `rev === null` 那条路径。
   */
  const fromOptions = [
    ...(detached ? [{ value: '', label: 'HEAD（当前游离提交）' }] : []),
    ...locals.map((branch) => ({
      value: branch.name,
      // 标出当前分支：多数时候用户就是从当前分支拉，别让他再核对一遍
      label: branch.isCurrent ? `${branch.name}（当前）` : branch.name,
    })),
  ];

  /**
   * 有没有得选：只有一个候选时不画下拉（空仓库里一个孤零零的选项比没有下拉更困惑）。
   * 历史右键那条路（`base` 有值）基点已经定死，也不画。
   */
  const pickable = base === undefined && fromOptions.length > 1;

  /**
   * 「从」下拉的初始选中项。
   *
   * 1. `fromProp`（右键哪个分支就从哪个拉），且它此刻还在 `branches.local` 里；
   *    不在（弹窗打开前刚被删 / 改名）时**静默**回退 —— 此刻弹窗什么都没做，
   *    弹一句「分支不存在」只会让用户以为是自己点错了。
   * 2. 游离 HEAD → `''`，即 `HEAD（当前游离提交）`。**绝不退到 `locals[0]`**。
   * 3. 其余 → 当前分支。
   */
  const initialFrom =
    fromProp !== undefined && locals.some((branch) => branch.name === fromProp)
      ? fromProp
      : detached
        ? ''
        : currentName;
  const [from, setFrom] = useState(initialFrom);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const existing = [...branches.local.map((branch) => branch.name), ...branches.remote.map((branch) => branch.name)];

  const fromHash = from === '' ? '' : (locals.find((branch) => branch.name === from)?.commitHash ?? '');
  /**
   * 真正交给 `create_branch` 的基点（`null` = 让后端从 HEAD 拉）。
   *
   * - `base`（历史右键）优先；
   * - `from === ''`（HEAD 选项）→ `null`；
   * - 所选分支的 `commitHash` 为空串（还没加载出来 / 分支刚消失）→ 也 `null`，
   *   绝不把空串当 revision 传下去、再让 git 报一句 `fatal: invalid reference`。
   */
  const rev: string | null = base ?? (fromHash === '' ? null : fromHash);

  /**
   * 副标题必须**跟着实际 `rev` 走**，不能只看「有没有下拉」：
   * 文案说 A 做 B 正是这一轮要治的病（选了不存在的分支、commitHash 还没到，
   * 都会退回 HEAD 路径 —— 那就要老实说「基于当前 HEAD」）。
   */
  const sub =
    base !== undefined
      ? `基于提交 ${base.slice(0, 7)} 创建，并立即切换过去`
      : rev === null
        ? '基于当前 HEAD 创建，并立即切换过去'
        : `基于 ${from} 创建，并立即切换过去`;

  const submit = async (): Promise<void> => {
    if (repo === null) {
      return;
    }
    const message = validateBranchName(name, existing);
    if (message !== '') {
      setError(message);
      return;
    }
    setSubmitting(true);
    try {
      await ipc.createBranch(repo.path, name.trim(), rev);
      setOverlay(null);
      pushToast('ok', `已创建并切换到 ${name.trim()}`);
      await refreshActiveTab();
    } catch (e) {
      const err = e instanceof AppError ? e : new AppError('GIT_FAILED', '创建分支失败', String(e));
      setError(errorText(err));
      setSubmitting(false);
    }
  };

  return (
    <ModalShell
      title="新建分支"
      sub={sub}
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
            disabled={submitting || name.trim() === ''}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '创建中…' : '创建'}
          </button>
        </>
      }
    >
      {/* 「从」这行只在有得选的时候出现；排版复用重置弹窗那套 k/v 两列（同一张脸） */}
      {pickable ? (
        <div className="reset-rows">
          <div className="reset-row">
            <span className="reset-k">从</span>
            <span className="reset-v">
              <Select
                value={from}
                options={fromOptions}
                onChange={(value) => {
                  setFrom(value);
                  setError('');
                }}
                ariaLabel="基于哪个分支创建"
              />
            </span>
          </div>
        </div>
      ) : null}
      <input
        ref={inputRef}
        type="text"
        value={name}
        placeholder="例如 feature/新功能"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setName(event.target.value);
          setError('');
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <div className="err">{error}</div>
    </ModalShell>
  );
}

/* ================ v0.6：分支重命名 / 删除（侧栏右键） ================ */

/** 重命名本地分支：输入框预填旧名，校验规则与「新建分支」同一套。 */
export function RenameBranchModal({ name }: { name: string }): ReactElement {
  const branches = useAppStore((state) => state.branches);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const renameBranch = useAppStore((state) => state.renameBranch);

  const [value, setValue] = useState(name);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  // 重名判定要排除自己（否则「改成一个字都没变」会被自己挡住）
  const existing = branches.local.map((branch) => branch.name).filter((item) => item !== name);

  const submit = async (): Promise<void> => {
    const message = validateBranchName(value, existing);
    if (message !== '') {
      setError(message);
      return;
    }
    setSubmitting(true);
    const ok = await renameBranch(name, value.trim());
    if (ok) {
      setOverlay(null);
      return;
    }
    setError('改名失败，具体原因看右下角的提示');
    setSubmitting(false);
  };

  return (
    <ModalShell
      title="重命名分支"
      sub={`${name} → 新名字（上游跟踪关系会一起改）`}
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
            disabled={submitting || value.trim() === '' || value.trim() === name}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '重命名中…' : '重命名'}
          </button>
        </>
      }
    >
      <input
        ref={inputRef}
        type="text"
        value={value}
        placeholder="新的分支名"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setValue(event.target.value);
          setError('');
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <div className="err">{error}</div>
    </ModalShell>
  );
}
