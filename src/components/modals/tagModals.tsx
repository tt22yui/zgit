/**
 * 标签（tag）的两个弹窗（v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 两个都带「远端那一格」勾选（新建时可选同步推送、删除时可选同时删远端），
 * 外框与置灰样式抽在 `shell.TagOptionRow` 里 —— 只抽外壳，勾不勾、能不能勾
 * 仍由各自决定（两处的置灰理由完全不同）。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';

import { remoteNameOf, useAppStore } from '../../store';
import { IconWarn } from '../Icons';
import { ModalShell, TagOptionRow } from './shell';

/**
 * 删除标签的确认弹窗（v0.3.17，计划第 22 条）。
 *
 * 侧栏原来有两条删除入口（「从本地删除标签」/「从远端删除标签」），删一个同步标签
 * 要点两次、还得记住删过哪边。现在合成一条，远端那一步由这里的勾选框决定：
 *
 * 1. **默认勾上**（`onRemote` 为真时）：标签几乎总是同步存在的，只删本地会在远端留
 *    一份幽灵标签，下次 `fetch` 又冒出来；
 * 2. 远端**没有**同名标签时置灰并说明，但**不隐藏**勾选框 —— 隐藏会让人以为应用
 *    根本没有「删远端」这个能力（或以为上次删的时候顺手删掉了）；
 * 3. 远端状态**没确认到**（离线 / 没有远端）也置灰，理由照实写，不假装「没有」。
 *
 * 顺序与失败处理都在 `store.deleteTag(tag, alsoRemote)` 里：先本地、后远端；
 * 远端那步失败只 toast「本地已删、远端没删掉」，弹窗照常关闭 —— 本地删除已经发生，
 * 留着这一屏只会让人以为「还没删」。
 */
export function DeleteTagModal({ name }: { name: string }): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const deleteTag = useAppStore((state) => state.deleteTag);
  const repo = useAppStore((state) => state.repo);
  const branches = useAppStore((state) => state.branches);
  const remoteTags = useAppStore((state) => state.remoteTags);
  const refreshTagsIfStale = useAppStore((state) => state.refreshTagsIfStale);

  /**
   * 用户的勾选；`null` = 还没动过，跟着事实走。
   *
   * 为什么不是 `useState(onRemote)`：`remoteTags` 可能在弹窗打开之后才回来
   * （TTL 过期时是一条真命令）。用 `null` 当「未表态」，事实一到就自动跟着变成
   * 「勾上」，而用户一旦自己点过，就再也不覆盖他的选择。
   */
  const [choice, setChoice] = useState<boolean | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // 打开就核一次远端事实：5 分钟 TTL 内是白读，过期才真的问一次后端
  useEffect(() => {
    void refreshTagsIfStale();
  }, [refreshTagsIfStale]);

  const remoteName = remoteNameOf(branches.remote.map((branch) => branch.name));
  /** 远端 tag 集合；`null` = 还没查 / 查不到（`ok === false` 也算查不到） */
  const remoteNames =
    remoteTags !== null && remoteTags.ok ? remoteTags.names : null;
  const onRemote = remoteNames !== null && remoteNames.includes(name);
  const checked = choice ?? onRemote;

  /**
   * 勾不了的原因（`null` = 可勾）。三种说法必须分开，不能合并成一句「远端没有」：
   * 仓库根本没有远端、远端确认没有这个标签、远端状态没查成 —— 用户对下一步的
   * 判断完全不同（去配远端 / 直接删 / 检查网络）。
   */
  const offReason: string | null = onRemote
    ? null
    : repo === null || !repo.hasRemote
      ? '这个仓库没有配置远端，只能删本地。'
      : remoteNames === null
        ? '暂时没能确认远端状态（可能离线），只能先删本地。'
        : '远端没有同名标签，这一项不需要勾。';

  const submit = async (): Promise<void> => {
    setSubmitting(true);
    await deleteTag(name, checked);
    setOverlay(null);
  };

  return (
    <ModalShell
      title={`删除标签 ${name}？`}
      sub="本地标签会被删除；提交本身不受影响"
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
            disabled={submitting}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '删除中…' : '删除标签'}
          </button>
        </>
      }
    >
      <div className="modal-note">
        <IconWarn />
        <span className="modal-note-body">
          本地那份一定会删掉
          {onRemote ? `；远端 ${remoteName} 上有同名标签，要不要一起删由下面的勾选决定。` : '。'}
        </span>
      </div>

      <TagOptionRow
        id="delete-tag-remote"
        off={offReason !== null}
        on={checked}
        checked={checked}
        disabled={offReason !== null || submitting}
        onChange={(next) => {
          setChoice(next);
        }}
        label={
          <>
            同时删除远端标签
            {onRemote ? (
              <code>
                {remoteName}/{name}
              </code>
            ) : null}
          </>
        }
        hint={offReason ?? '标签通常是同步的，一起删不容易在远端留下孤儿标签。'}
      />

      <div className={checked && onRemote ? 'del-sum is-danger' : 'del-sum'}>
        {checked && onRemote ? (
          <>
            将删除本地标签 <code>{name}</code> 与{' '}
            <code>
              {remoteName}/{name}
            </code>
            。删远端是写操作，需要网络与推送权限。
          </>
        ) : remoteNames === null ? (
          /*
           * 远端状态没查成时**不能**写「远端本来就没有」：那是替 git 编结论
           * （同 v0.3.14 删除分支弹窗里「不许把不知道说成没有」的口径）。
           */
          <>
            只删除本地标签 <code>{name}</code>；远端状态这次没确认到，远端不会有任何改动。
          </>
        ) : onRemote ? (
          <>
            只删除本地标签 <code>{name}</code>；远端{' '}
            <code>
              {remoteName}/{name}
            </code>{' '}
            会保留，下次 fetch 仍会看到它。
          </>
        ) : (
          <>
            只删除本地标签 <code>{name}</code>；远端本来就没有这个标签。
          </>
        )}
      </div>
    </ModalShell>
  );
}

/**
 * 在某个提交上打轻量标签。
 *
 * 校验是 git 标签名规则的**最小子集**：非空、不含空白、不以 `/` 或 `.` 开头。
 * 其余（`~^:?*[\`、`..`、结尾的 `.lock` …）交给 git 判，报错原文经 `failWith` 回来。
 *
 * `branch` 只有侧栏入口会传（「在当前分支的头上打一个」）：把分支名和短 hash 一起写进
 * 「指向」，用户才确认得了打在哪条线上；历史右键的基点是某个提交，与分支无关。
 *
 * v0.3.17（计划第 22 条）：多了「同时推送到远端」（**默认不勾**）。两个入口
 * （历史右键「创建标签…」/ 侧栏标签区的 `+`）本来就共用这一个组件，所以勾选框
 * 只写一遍 —— 两处行为不可能不一致。
 */
export function NewTagModal({
  rev,
  shortHash,
  branch,
}: {
  rev: string;
  shortHash: string;
  branch?: string;
}): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const createTagAt = useAppStore((state) => state.createTagAt);
  const repo = useAppStore((state) => state.repo);
  const branches = useAppStore((state) => state.branches);

  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  /**
   * 「同时推送到远端」，**默认不勾**（v0.3.17，计划第 22 条）。
   *
   * 与删除那边正好相反，两个默认值都是刻意的：新标签往往要等 CI 跑过、或跟构建
   * 产物一起发；默认推上去等于「先在远端宣布了一个还不存在的版本」。
   */
  const [push, setPush] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const remoteName = remoteNameOf(branches.remote.map((item) => item.name));
  /** 没有远端时勾了也推不上去：置灰并说明，但不隐藏（隐藏会让人以为没这个能力） */
  const canPush = repo !== null && repo.hasRemote;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  /** 本地校验：返回错误文案，空串表示通过。 */
  const check = (value: string): string => {
    const trimmed = value.trim();
    if (trimmed === '') {
      return '标签名不能为空';
    }
    if (/\s/.test(trimmed)) {
      return '标签名不能包含空格';
    }
    if (trimmed.startsWith('/') || trimmed.startsWith('.')) {
      return '标签名不能以 / 或 . 开头';
    }
    return '';
  };

  const submit = async (): Promise<void> => {
    const message = check(name);
    if (message !== '') {
      setError(message);
      return;
    }
    setSubmitting(true);
    /*
     * v0.3.17：勾了「同时推送」就把这件事交给 `createTagAt` —— 创建成功后接着推，
     * 推送失败**不视为创建失败**（它会自己 toast「已创建、没推上去」并返回 true），
     * 所以这里不会因为网络问题把弹窗留住、再报一句「创建标签失败」。
     */
    const ok = await createTagAt(name, rev, push && canPush);
    if (ok) {
      setOverlay(null);
      return;
    }
    setError('创建标签失败，具体原因看右下角的提示');
    setSubmitting(false);
  };

  return (
    <ModalShell
      title="创建标签"
      sub={
        branch === undefined
          ? `轻量标签，指向提交 ${shortHash}`
          : `轻量标签，指向 ${branch} 的 ${shortHash}`
      }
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
      <input
        ref={inputRef}
        type="text"
        value={name}
        placeholder="例如 v0.7.0"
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
      {/* v0.3.17（计划第 22 条）：创建时可选一起推到远端，默认不勾 */}
      <TagOptionRow
        id="new-tag-push"
        off={!canPush}
        on={push}
        checked={push && canPush}
        disabled={!canPush || submitting}
        onChange={(next) => {
          setPush(next);
        }}
        label={
          <>
            同时推送到远端
            {canPush ? <code>{remoteName}</code> : null}
          </>
        }
        hint={
          canPush
            ? '默认不推：新标签通常要等 CI 跑过或跟构建产物一起发。推失败不会影响本地标签。'
            : '这个仓库没有配置远端，只能先在本地打标签。'
        }
      />
    </ModalShell>
  );
}
