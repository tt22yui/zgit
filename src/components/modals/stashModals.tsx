/**
 * 贮藏（stash）相关的两个弹窗（v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 新建与重命名放在一起：两者都是「预填一段消息、整段替换、回车提交」，
 * 区别只在提交后调 store 的哪个动作。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';

import { limitChars } from '../../lib/tabs';
import { MAX_STASH_MESSAGE_CHARS } from '../../lib/stashMessage';
import { useAppStore } from '../../store';
import { IconWarn } from '../Icons';
import { ModalShell } from './shell';

/**
 * 重命名贮藏（v0.1.9）。
 *
 * 取代原来的 `window.prompt('新的贮藏名称', msg)`：原生 prompt 不跟主题走，也没有
 * 任何校验反馈。这里预填旧消息并全选，空名直接禁用按钮 —— `store.stashRename` 对空名
 * 是**静默 return**，弹窗不拦的话用户会觉得「点了没反应」。
 */
export function RenameStashModal({ index, message }: { index: number; message: string }): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const stashRename = useAppStore((state) => state.stashRename);

  const [value, setValue] = useState(message);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const submit = async (): Promise<void> => {
    const next = value.trim();
    if (next === '') {
      return;
    }
    setSubmitting(true);
    // 失败原因由 store 统一 toast（`failWith`），这里不再重复报错
    await stashRename(index, next);
    setOverlay(null);
  };

  return (
    <ModalShell
      title="重命名贮藏"
      sub={`stash@{${index}} → 新消息（改名后会被移到最前面）`}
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
            disabled={submitting || value.trim() === '' || value.trim() === message}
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
        placeholder="新的贮藏消息"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setValue(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void submit();
          }
        }}
      />
    </ModalShell>
  );
}

/**
 * 新建贮藏（v0.3.2）。
 *
 * 以前侧栏的 `+` 点了就直接 `git stash push`：工作区**当场**被清空，改过的文件立刻从
 * 「变更」里消失。贮藏本身可恢复，所以它不算危险动作 —— 但代价来得太突然，用户
 * 连「要收哪几个文件 / 能不能顺手改个名字」都没机会看。这一步确认只说两件事：
 * 会清空工作区、改动可以在贮藏列表里随时恢复。
 *
 * 消息预填 git 原生的 `WIP on <branch>: <base> <subject>`，与 `store.stashCreate()`
 * 无参时用的是**同一个纯函数**（`lib/stashMessage.ts`），所以「弹窗里看到的」就是
 * 「贮藏列表里躺着的」。
 */
export function NewStashModal({ message }: { message: string }): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const stashCreate = useAppStore((state) => state.stashCreate);
  /**
   * 弹窗自己再数一遍改动条数。
   *
   * 侧栏那颗 `+` 虽然已经按 `totalChanges === 0` 禁用了，但弹窗打开之后工作区可能被
   * 别处改空（后台 fetch 的收尾、另一个窗口）。此时点「贮藏」只会收到一条
   * `NOTHING_TO_STASH` 的 toast —— 不如在弹窗里就说清楚。
   */
  const changeCount = useAppStore((state) => state.status?.changes.length ?? 0);

  const [value, setValue] = useState(message);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    // 预填的是 WIP 文案，多半要整段替换 → 全选比把光标丢在末尾省事
    inputRef.current?.select();
  }, []);

  const blocked = changeCount === 0;

  const submit = async (): Promise<void> => {
    if (submitting || blocked) {
      return;
    }
    setSubmitting(true);
    // 先关弹窗再发命令：贮藏会挂 store 的 busy 指示（侧栏 / 工具栏都要看得见），
    // 弹窗压在屏上会把那颗「贮藏中…」挡掉，用户只看到一个点不动的按钮。
    setOverlay(null);
    await stashCreate(value);
  };

  return (
    <ModalShell
      region="new-stash"
      title="新建贮藏"
      sub={`${changeCount} 个文件会收进贮藏`}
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
            disabled={submitting || blocked}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '贮藏中…' : '贮藏'}
          </button>
        </>
      }
    >
      <div className="modal-note">
        <IconWarn />
        <span className="modal-note-body">
          贮藏后工作区会被清空（改动从「变更」里消失），它们可以在贮藏列表里随时恢复。
        </span>
      </div>
      <input
        ref={inputRef}
        type="text"
        value={value}
        /*
         * 用 `limitChars` 在 onChange 里按**码点**裁，而不是 `maxLength`：
         * HTML 的 maxlength 数的是 UTF-16 码元，一条 emoji 算两个 —— 会和 store 里
         * `clampStashMessage` 的口径对不上（同 `.modal` 里别名 / 分组输入框的做法）。
         */
        placeholder="贮藏消息（可以改成好认的名字）"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setValue(limitChars(event.target.value, MAX_STASH_MESSAGE_CHARS));
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void submit();
          }
        }}
      />
      {blocked ? <div className="err">工作区没有改动了，没什么可贮藏</div> : null}
    </ModalShell>
  );
}
