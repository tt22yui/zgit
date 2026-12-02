/**
 * 克隆仓库弹窗（v0.3 T13 / M-02，v0.3.3 重排版式 + 平台适配）。
 *
 * 两个字段：`仓库地址` / `克隆到（父目录）`，下方**独占一行**实时回显
 * `将克隆到 <父目录><分隔符><仓库名>`。
 * 点「开始克隆」时**按顺序**校验（文案逐字）：
 * 1. `请填写仓库地址`
 * 2. `地址要以 https:// 、ssh:// 或 git@ 开头`
 * 3. `请填写克隆到的目录`
 * 4. 仅 macOS：`~` 开头的目录（后端不会展开 `~`，与其让 `git` 报「目录不存在」，不如在这里说清楚）
 *
 * ## 两个平台的差别（都落在这一屏里）
 *
 * - **路径分隔符**：Windows 用户粘进来的路径多半是 `D:\repo\my`，直接拼 `/` 会得到
 *   `D:\repo\my/demo` 这种反斜杠斜杠混排。这里让分隔符**跟随输入风格**（写了 `\` 就用 `\`），
 *   并且把整段统一成同一种，不再混排；macOS 恒为 `/`。
 *   注意不要一律按平台硬转反斜杠：PRD M-02③ 的验收回显是 `D:/repo/clone/hello-zgit`，
 *   `d:/…` 这种正斜杠路径在 Windows 上同样合法，用户怎么打就怎么显示。
 * - **目录选择器**：Windows 叫「浏览…」，macOS 叫「选择…」（各自系统对话框的用词）。
 * - **占位符**：`D:\GitHub` / `/Users/…/GitHub` —— 盘符与用户主目录是两套心智。
 *
 * 成功后关闭弹窗，新仓库作为**新标签激活**（由 `store.cloneRepo` 完成）+ toast。
 * 失败不留残标签（后端 clone 失败时不返回快照，前端也就不建标签）。
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';

import { pickFolder } from '../lib/folder';
import { errorDetail, errorText } from '../lib/err';
import {
  isSvnScheme,
  remoteAllowed,
  remoteHint,
  resolveCloneVcs,
  vcsLabel,
  type CloneVcs,
} from '../lib/cloneUrl';
import { PLATFORM, type Platform } from '../lib/platform';
import { useAppStore, type ClonePrefill } from '../store';
import { IconWarn } from './Icons';
import { tip } from './Tooltip';

const IS_MAC = PLATFORM === 'mac';

/** 仓库名算法（与后端 `repo_name_from_url` 保持一致）。 */
export function repoNameFromUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  const last = trimmed.split(/[/:]/).pop() ?? '';
  return last.replace(/\.git$/, '');
}

/**
 * 回显该用哪种分隔符：macOS 恒 `/`；Windows 跟随输入（含 `\` 就用 `\`）。
 *
 * 只影响**显示**，发给 git 的仍是用户输入的原样字符串（git 两种都认）。
 */
export function sepOf(path: string, platform: Platform = PLATFORM): '/' | '\\' {
  if (platform === 'mac') {
    return '/';
  }
  return path.includes('\\') ? '\\' : '/';
}

/** 把整段路径统一成 `sep`，避免 `D:\a/b` 这种混排。 */
export function withSep(path: string, sep: '/' | '\\'): string {
  return sep === '\\' ? path.replace(/\//g, '\\') : path.replace(/\\/g, '/');
}

/**
 * 父目录 + 仓库名 → 回显用的目标路径。
 *
 * 任一为空就返回空串（父目录空了没什么可回显的，仓库名空了更不用说）。
 */
export function cloneTargetPath(
  parent: string,
  name: string,
  platform: Platform = PLATFORM,
): string {
  const trimmed = parent.trim().replace(/[\\/]+$/, '');
  if (trimmed === '' || name === '') {
    return '';
  }
  const sep = sepOf(trimmed, platform);
  return `${withSep(trimmed, sep)}${sep}${name}`;
}

/**
 * 最近一个仓库的父目录（用作「克隆到」的默认值）。
 *
 * 不做这一步的话，每次克隆都要重新选一遍目录 —— 而用户九成会把新仓库放在上一次的位置。
 * 最近列表里的路径来自后端，恒为 `/` 分隔；这里按平台转成显示形态。
 */
export function parentDirOf(path: string, platform: Platform = PLATFORM): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  if (cut < 0) {
    return '';
  }
  let parent = path.slice(0, cut);
  if (parent === '') {
    // 仓库直接挂在根目录：`/repo` → `/`
    parent = '/';
  } else if (/^[A-Za-z]:$/.test(parent)) {
    // 仓库直接挂在盘符根：`D:/repo` → `D:\`
    parent = `${parent}\\`;
  }
  return platform === 'mac' ? withSep(parent, '/') : withSep(parent, '\\');
}

export function CloneModal({ prefill }: { prefill?: ClonePrefill } = {}): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const cloneRepo = useAppStore((state) => state.cloneRepo);
  const busy = useAppStore((state) => state.busy);

  /*
   * 懒初始化：默认值只算一次，挂载后用户改过的内容不会被后面几次 store 更新覆盖回去。
   *
   * `prefill`（v0.3.4）只在「认证失败 → 登录 → 保存」回来那一趟有值：错误弹窗替换了
   * 克隆框（overlay 单槽），`CloneModal` 被卸载过，用户填的地址与父目录只存在于
   * overlay 的 `prefill` 里 —— 用它们初始化，用户回来就能直接点「开始克隆」。
   */
  const [dir, setDir] = useState(
    () =>
      (prefill !== undefined && prefill.dir !== '' ? prefill.dir : null) ??
      parentDirOf(useAppStore.getState().recentRepos[0]?.path ?? ''),
  );
  const [url, setUrl] = useState(() => prefill?.url ?? '');
  /**
   * 版本库类型（v0.4.13）：默认「自动」，按地址 scheme 判（`svn://` / `svn+ssh://` → SVN）。
   * `http(s)://` 的地址两边都常见，自动模式一律按 Git —— 想检出 svn 就手动选 SVN。
   */
  const [kind, setKind] = useState<CloneVcs>('auto');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  /** 目标目录非空 → 停下来问一次，而不是直接失败（`TARGET_NOT_EMPTY` 不是终态） */
  const [nonEmpty, setNonEmpty] = useState(false);
  const urlRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    urlRef.current?.focus();
  }, []);

  const name = repoNameFromUrl(url);
  const target = cloneTargetPath(dir, name);
  /** 这一单实际走哪条命令（自动模式下由地址决定，显式选择优先）。 */
  const vcs = resolveCloneVcs(url, kind);
  const verb = vcs === 'svn' ? '检出' : '克隆';

  /**
   * `mergeNonEmpty = true` 时走合并式克隆（目标目录已确认非空）。
   *
   * `TARGET_NOT_EMPTY` 不当错误显示 —— 它不是失败，是后端在问「要不要合并」。
   * 前端把按钮换成「换个位置 / 仍然克隆」，用户点了才带 `true` 再来一次。
   */
  const submit = async (mergeNonEmpty = false): Promise<void> => {
    if (submitting || busy?.kind === 'clone') {
      return;
    }
    const remote = url.trim();
    const parent = dir.trim();
    if (remote === '') {
      setError('请填写仓库地址');
      return;
    }
    if (!remoteAllowed(remote, vcs)) {
      setError(remoteHint(vcs));
      return;
    }
    if (parent === '') {
      setError('请填写克隆到的目录');
      return;
    }
    if (IS_MAC && /^~(\/|$)/.test(parent)) {
      setError('macOS 上 ~ 不会被展开：请填 /Users/… 这样的完整路径，或用「选择…」');
      return;
    }
    setError('');
    setSubmitting(true);
    const failure = await cloneRepo(remote, parent, { mergeNonEmpty, vcs: kind });
    setSubmitting(false);
    if (failure === null) {
      setOverlay(null);
      return;
    }
    if (failure.code === 'TARGET_NOT_EMPTY') {
      setNonEmpty(true);
      return;
    }
    /*
     * v0.3.4：认证失败不走这行红字，改走**统一错误弹窗**。
     *
     * 红字只能说明「失败了」，用户没有下一步；同一个错误码在推送那边已经有一条完整出路
     * （登录表单 → 存凭据 → 重试），clone 没有理由自己再造一套文案。
     * 带上 `path`（父目录）与 `remoteUrl`（待克隆地址）：clone 还没有仓库，
     * 弹窗里的「打开终端」「保存到哪个主机」只能靠这两个值。
     * `prefill` 是回程票：overlay 是单槽，克隆框会被错误弹窗替换掉（本组件被卸载），
     * 凭据存好之后靠它把用户填过的地址 / 父目录送回克隆框。**不自动克隆** ——
     * 那是一次会落盘、会建目录的网络写操作，让用户自己再点一次更稳。
     */
    if (failure.code === 'AUTH_REQUIRED' || failure.code === 'SSH_AUTH_REQUIRED') {
      setOverlay({
        kind: 'error',
        error: failure,
        path: parent,
        remoteUrl: remote,
        prefill: { url: remote, dir: parent },
      });
      return;
    }
    setError(
      [errorText(failure), errorDetail(failure)].filter((text) => text !== '').join(' · '),
    );
  };

  const chooseParent = async (): Promise<void> => {
    try {
      const picked = await pickFolder('选择克隆到的父目录');
      if (picked !== null) {
        setDir(picked);
        setError('');
      }
    } catch {
      setError('没能打开系统文件夹选择器，可以直接把路径粘进来');
    }
  };

  /** 两个平台一致：Enter 提交、Esc 关闭（此前只能点按钮）。 */
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void submit();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setOverlay(null);
    }
  };

  const pickerLabel = IS_MAC ? '选择…' : '浏览…';

  return (
    <div className="modal modal-clone" data-region="clone">
      <div className="modal-h">
        克隆仓库
        <span className="sub">从远端复制一份到本机（Git 克隆 / SVN 检出），完事直接打开</span>
      </div>
      <div className="modal-b">
        {/* 类型放在地址上面：它决定下面那行校验规则与等价命令，先选再填更顺 */}
        <div className="field">
          <span className="field-k">类型</span>
          <div className="clone-kind" role="group" aria-label="版本库类型">
            {(
              [
                ['auto', '自动'],
                ['git', 'Git'],
                ['svn', 'SVN'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                className={kind === value ? 'is-on' : ''}
                type="button"
                aria-pressed={kind === value}
                onClick={() => {
                  setKind(value);
                  setError('');
                  setNonEmpty(false);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="clone-kind-hint">
            {kind === 'auto'
              ? isSvnScheme(url)
                ? '已按地址识别为 SVN（svn checkout）'
                : '按 Git 处理；http(s) 的 SVN 地址请手动选「SVN」'
              : `${vcsLabel(vcs)}：${vcs === 'svn' ? 'svn checkout' : 'git clone'} 到该目录`}
          </div>
        </div>

        <label className="field">
          <span className="field-k">仓库地址</span>
          <input
            ref={urlRef}
            id="cloneUrl"
            type="text"
            value={url}
            placeholder={
              vcs === 'svn'
                ? 'https://svn.example.com/repo/trunk'
                : 'https://github.com/user/repo.git'
            }
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setUrl(event.target.value);
              setError('');
            }}
            onKeyDown={onKeyDown}
          />
        </label>

        <div className="field">
          <label className="field-k" htmlFor="cloneDir">
            克隆到（父目录）
          </label>
          {/* 输入框与「浏览…」同一行：按钮单独占一行会把下面的回显挤成两截 */}
          <div className="field-row">
            <input
              id="cloneDir"
              type="text"
              value={dir}
              placeholder={IS_MAC ? '/Users/你的用户名/GitHub' : 'D:\\GitHub'}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setDir(event.target.value);
                setError('');
              }}
              onKeyDown={onKeyDown}
            />
            <button
              className="btn"
              type="button"
              onClick={() => {
                void chooseParent();
              }}
            >
              {pickerLabel}
            </button>
          </div>
          {/* 回显独占一行：长路径自动省略，全文放 title 里。
              整句必须是**一个**文本节点（别拆成两个 span）：拆开后读屏与 `getByText`
              都拿不到完整的一句话，PRD M-02③ 的回显也就不成立了。 */}
          <div
            className={target === '' ? 'clone-target is-empty' : 'clone-target'}
            {...tip(target === '' ? '' : target)}
          >
            {target === '' ? '填好父目录后显示最终位置' : `将克隆到 ${target}`}
          </div>
        </div>

        {/* 目标目录非空时，这里换成一次明确的确认，而不是把错误甩在 `.err` 里 */}
        {nonEmpty ? (
          <div className="modal-note" data-region="clone-non-empty">
            <IconWarn />
            <span className="modal-note-body">
              <b>目标目录不是空的。</b>
              {vcsLabel(vcs)} 不允许{verb}到非空目录，但 泽吉 可以先拉到临时目录再合并进来：
              同名文件<b>保留你本地的版本</b>（之后会显示为「已修改」），其余补进来。
            </span>
          </div>
        ) : null}
        <div className="err">{error}</div>
      </div>
      <div className="modal-f">
        {nonEmpty ? (
          <>
            <button
              className="btn"
              type="button"
              disabled={submitting}
              onClick={() => {
                setNonEmpty(false);
                setError('');
              }}
            >
              换个位置
            </button>
            <button
              className="btn primary"
              type="button"
              disabled={submitting || busy?.kind === 'clone'}
              onClick={() => {
                void submit(true);
              }}
            >
              {submitting || busy?.kind === 'clone' ? '合并中…' : `仍然${verb}`}
            </button>
          </>
        ) : (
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
              disabled={submitting || busy?.kind === 'clone'}
              onClick={() => {
                void submit();
              }}
            >
              {submitting || busy?.kind === 'clone' ? `${verb}中…` : `开始${verb}`}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
