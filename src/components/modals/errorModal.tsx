/**
 * 通用错误弹窗（R-7 / R-11，v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 这是整套弹窗里最长的一个：文案来自 `lib/err.ts` 的错误码表，动作来自
 * `ErrorAction`，还带着内联登录表单（v0.3.4）。单独成文件，是为了让「按错误码
 * 渲染」这件事有一处完整的上下文可读。
 */
import { useState, type ReactElement } from 'react';

import * as ipc from '../../lib/ipc';
import { tokenPageUrl } from '../../lib/account';
import { copyText } from '../../lib/clipboard';
import { AppError, errorDetail, errorInfoOf, errorText, type ErrorAction } from '../../lib/err';
import { openExternal } from '../../lib/external';
import { PLATFORM } from '../../lib/platform';
import type { CredentialProbe } from '../../lib/types';
import { useAppStore, type ClonePrefill } from '../../store';
import { IconWarn } from '../Icons';
import { ModalShell } from './shell';
import { hostFromRemoteUrl } from './remoteUrl';

/* ==================== R-7 / R-11：按错误码渲染的弹窗 ==================== */

/**
 * 通用错误弹窗：文案与动作全部来自 `lib/err.ts` 的 `ERROR_INFO`（错误码是唯一契约）。
 *
 * R-7（`NON_FAST_FORWARD`）：标题「远端有你本地没有的提交，推送被拒绝」，
 * 主按钮「先拉取（--ff-only）」，可展开「查看详细输出」（`.nonff-detail` 渲染 stderr 原文）。
 * R-11（`AUTH_REQUIRED`）：主按钮「登录」就地展开「用户名 + 访问令牌」表单（v0.3.4）——
 * 填完存进系统凭据助手，然后重跑刚才失败的那次推送（`store.retryAfterAuth`）。
 * SSH 的认证失败（`SSH_AUTH_REQUIRED`）不给令牌表单：那边只能换钥匙 / 补公钥。
 *
 * 表单三分支（由 `CredentialProbe` 决定，**不是**由「有没有 GCM」决定能不能存）：
 * - `hasHelper === false`：一个凭据助手都没有 → `approve` 是空操作 → **不渲染表单**，
 *   只给「去装 GCM / 改用 SSH」的说明 + 打开终端（避免一次假成功）；
 * - `hasHelper && hasGcm`：提示存进 Windows 凭据管理器；
 * - `hasHelper && !hasGcm`：提示存进「你配置的凭据助手」（`store` / `cache` 也算）。
 */
export function ErrorModal({
  error,
  context,
  path,
  remoteUrl,
  prefill,
}: {
  error: AppError;
  context: string;
  /** 失败发生在哪个目录（clone 场景是父目录）；省略时用当前仓库 */
  path?: string;
  /** 失败涉及的远端地址（clone 场景是待克隆的地址）；省略时用当前仓库的 remote */
  remoteUrl?: string;
  /** clone 场景的回程票：保存成功后回到克隆框并把这两项填回去 */
  prefill?: ClonePrefill;
}): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const pushToast = useAppStore((state) => state.pushToast);
  const syncPull = useAppStore((state) => state.syncPull);
  const retryAfterAuth = useAppStore((state) => state.retryAfterAuth);
  const authRetry = useAppStore((state) => state.authRetry);

  const [showDetail, setShowDetail] = useState(false);
  /** 登录表单是否展开（只有 `AUTH_REQUIRED` 会用到） */
  const [loginOpen, setLoginOpen] = useState(false);
  const [probe, setProbe] = useState<CredentialProbe | null>(null);
  /**
   * 探测本身失败了（IPC 出错），**与 `probe === null`（探测中）分开存**。
   *
   * 为什么不能用 `null` 兼任两件事（QA P3-1）：`probe === null` 的界面是「正在检查凭据助手…」
   * 且提交按钮禁用；如果 catch 里也 `setProbe(null)`，一次失败就永远停在「正在检查」，
   * 只剩取消 / 打开终端 —— 那是又一个死胡同。失败要有自己的界面与出口（「重新检查」）。
   */
  const [probeFailed, setProbeFailed] = useState(false);
  const [username, setUsername] = useState('git');
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  const info = errorInfoOf(error);
  const detail = errorDetail(error);
  /** 「打开终端」「保存凭据」用的工作目录：clone 场景 store 里可能没有（或有别的）仓库 */
  const workDir = path ?? repo?.path ?? '';
  const remoteName = repo?.remotes[0] ?? 'origin';
  const url = remoteUrl ?? repo?.remoteUrls?.[remoteName] ?? '';
  const host = hostFromRemoteUrl(url);
  /** 一个凭据助手都没有：`approve` 存不了东西，表单不该出现 */
  const noHelper = probe !== null && !probe.hasHelper;

  /**
   * 主按钮文案：说清「点下去会发生什么」。
   *
   * - clone 回来的一趟：存完凭据回到克隆框（`保存并重新克隆`）；
   * - 有 `authRetry`（push 失败留下的记录）：存完自动重推（`保存并重试`）；
   * - 其余（例如 pull 失败）：只存，不假装会重试（`保存`）。
   */
  const submitLabel =
    prefill !== undefined ? '保存并重新克隆' : authRetry !== null ? '保存并重试' : '保存';

  const openTerminal = (): void => {
    if (workDir === '') {
      pushToast('warn', '还没有可以打开的目录', '先在主界面打开一个仓库，再到终端里执行');
      return;
    }
    void ipc.openInShell(workDir, 'term', null).catch((e: unknown) => {
      pushToast('error', '打开终端失败', e instanceof AppError ? errorText(e) : String(e));
    });
  };

  /**
   * 复制仓库地址（R-11）。
   *
   * 后端 `RepoSnapshot.remoteUrls` 现在带真实 URL（`git config --get-regexp '^remote\..*\.url$'`），
   * 直接复制它；老后端没有该字段时退化为复制一条 `git remote get-url <remote>` 命令。
   */
  const copyRemote = (): void => {
    const target = url !== '' ? url : `git -C "${workDir === '' ? '.' : workDir}" remote get-url ${remoteName}`;
    void copyText(target).then((ok) => {
      pushToast(
        ok ? 'ok' : 'warn',
        ok
          ? url !== ''
            ? `已复制 ${remoteName} 的仓库地址`
            : '已复制命令，粘贴到终端即可看到仓库地址'
          : '复制失败，请手动复制',
        target,
      );
    });
  };

  /**
   * 复制「打印公钥」的命令（SSH 认证失败时的第一动作）。
   *
   * 为什么复制命令而不是公钥内容：公钥在 `~/.ssh/*.pub` 里，WebView 读不到本地文件，
   * 为此新加一条后端命令只为了复制一段文本并不值当。命令更通用 ——
   * 用户粘进终端就能看到全部公钥（多把钥匙时也能自己挑）。
   */
  const copyPublicKey = (): void => {
    const command =
      PLATFORM === 'mac'
        ? 'cat ~/.ssh/id_ed25519.pub ~/.ssh/id_rsa.pub 2>/dev/null'
        : 'type %USERPROFILE%\\.ssh\\id_ed25519.pub %USERPROFILE%\\.ssh\\id_rsa.pub';
    void copyText(command).then((ok) => {
      pushToast(
        ok ? 'ok' : 'warn',
        ok ? '已复制命令，粘贴到终端即可打印公钥' : '复制失败，请手动打开 ~/.ssh',
        ok ? '把公钥内容贴到站点的 SSH Keys 页面' : command,
      );
    });
  };

  /**
   * 跑一次凭据助手探测。
   *
   * 三种结果用三种状态表达，绝不共用 `null`：
   * - `probe === null && !probeFailed` → **探测中**（「正在检查凭据助手…」，提交禁用）；
   * - `probe === null && probeFailed` → **探测失败**（失败提示 + 「重新检查」，不给表单：
   *   不知道这台机器能不能存，就不该让用户白填一遍）；
   * - `probe !== null` → 拿到结果（再分「有助手 / 没有助手」两支）。
   */
  const runProbe = (): void => {
    setProbeFailed(false);
    setProbe(null);
    void ipc
      .probeCredentialHelper(workDir === '' ? null : workDir)
      .then((result) => {
        setProbe(result);
      })
      .catch(() => {
        setProbe(null);
        setProbeFailed(true);
      });
  };

  /** 展开登录表单，并顺带问一次「令牌会存到哪」；上次失败过就再试一次。 */
  const openLogin = (): void => {
    setLoginOpen(true);
    setFormError('');
    if (probe !== null) {
      return;
    }
    runProbe();
  };

  /**
   * 保存令牌 → 关弹窗（或回到克隆框）→ 需要时重跑刚才失败的那次操作。
   *
   * 失败**就地**显示在这张表单下面，不新开弹窗。
   */
  const submitLogin = async (): Promise<void> => {
    if (saving) {
      return;
    }
    const user = username.trim();
    const secret = token.trim();
    if (host === '') {
      setFormError('没能从远端地址里认出主机名，去终端配置更稳妥');
      return;
    }
    if (user === '') {
      setFormError('请填写用户名');
      return;
    }
    if (secret === '') {
      setFormError('请填写访问令牌');
      return;
    }
    setSaving(true);
    setFormError('');
    try {
      await ipc.saveCredential(workDir, host, user, secret);
    } catch (e) {
      // 就地显示：凭据没存进去时用户还停在表单上，可以改完再试
      setSaving(false);
      setFormError(e instanceof AppError ? errorText(e) : String(e));
      return;
    }
    setSaving(false);
    setToken('');
    if (prefill !== undefined) {
      /*
       * clone：凭据存好了，把用户刚才填的地址与父目录送回克隆框，让他再点一次
       * 「开始克隆」。**不自动克隆** —— 那是一次会落盘、会建目录的网络写操作，
       * 替用户重来一次太自作主张；回到填好的表单既省事又可控。
       */
      setOverlay({ kind: 'clone', prefill });
      return;
    }
    setOverlay(null);
    await retryAfterAuth();
  };

  const runAction = (action: ErrorAction): void => {
    switch (action.kind) {
      case 'pull-ff-only':
        setOverlay(null);
        void syncPull();
        return;
      case 'open-terminal':
        openTerminal();
        return;
      case 'copy-remote':
        copyRemote();
        return;
      case 'copy-public-key':
        copyPublicKey();
        return;
      case 'login-credential':
        openLogin();
        return;
      case 'show-detail':
        setShowDetail(true);
        return;
      case 'retry':
        // v0.3.4：原来是「只是关掉弹窗」—— 按钮写着「重试」却什么都不重试，是误导。
        // 现在关窗后重跑刚才失败的那次推送（没有记录时是空操作）。
        setOverlay(null);
        void retryAfterAuth();
        return;
      case 'open-download-page':
        // 交给系统浏览器（`window.open` 在 Tauri 里会开出裸 webview），见 lib/external.ts
        void openExternal('https://git-scm.com/download/win');
        return;
      default:
        setOverlay(null);
    }
  };

  const actions: ErrorAction[] = info.actions;

  return (
    <ModalShell
      region="error-modal"
      title={info.title}
      sub={context}
      footer={
        loginOpen ? (
          <>
            <button
              className="btn"
              type="button"
              disabled={saving}
              onClick={() => {
                setLoginOpen(false);
                setFormError('');
                setToken('');
              }}
            >
              取消
            </button>
            {probeFailed ? (
              /*
               * 探测失败（P3-1）：给两条出路，绝不留在「正在检查」上。
               * 「重新检查」重跑 `probeCredentialHelper`；「打开终端」是任何凭据问题的保底。
               */
              <>
                <button
                  className="btn"
                  type="button"
                  onClick={() => {
                    openTerminal();
                  }}
                >
                  打开终端
                </button>
                <button
                  className="btn primary"
                  type="button"
                  onClick={() => {
                    runProbe();
                  }}
                >
                  重新检查
                </button>
              </>
            ) : noHelper ? (
              <button
                className="btn primary"
                type="button"
                onClick={() => {
                  openTerminal();
                }}
              >
                打开终端
              </button>
            ) : (
              <button
                className="btn primary"
                type="button"
                // 探测还没回来时先别让人提交：否则可能是「无助手机器上的假成功」
                disabled={saving || probe === null}
                onClick={() => {
                  void submitLogin();
                }}
              >
                {saving ? '保存中…' : submitLabel}
              </button>
            )}
          </>
        ) : (
          <>
            <button
              className="btn"
              type="button"
              onClick={() => {
                setOverlay(null);
              }}
            >
              关闭
            </button>
            {actions.map((action) => (
              <button
                key={`${action.kind}-${action.label}`}
                className={`btn ${action.primary === true ? 'primary' : ''}`}
                type="button"
                onClick={() => {
                  runAction(action);
                }}
              >
                {action.label}
              </button>
            ))}
          </>
        )
      }
    >
      {info.hint === undefined ? null : <div className="modal-note">{info.hint}</div>}
      {error.message !== '' && error.message !== info.title ? (
        <div className="modal-note is-dim">{error.message}</div>
      ) : null}
      {showDetail ? (
        detail === '' ? (
          <div className="modal-note is-dim">git 没有输出更多信息。</div>
        ) : (
          <pre className="nonff-detail">{detail}</pre>
        )
      ) : null}
      {loginOpen ? (
        /*
         * 内联登录表单（v0.3.4）。只出现在 `AUTH_REQUIRED` 上。
         *
         * 三分支由 `CredentialProbe` 决定（见函数头注释）：没有助手时**连输入框都不给**，
         * 因为 `git credential approve` 在没有助手时是空操作 —— 让用户填一遍再「成功」
         * 只是把 401 推迟到下一次重试。复用 `.field` / `.err` 已有样式，不新增 CSS。
         */
        <div data-region="auth-login">
          {probeFailed ? (
            <div className="modal-note" data-region="auth-probe-failed">
              <IconWarn />
              <span className="modal-note-body">
                没能检查本机的凭据助手（探测失败）。
              </span>
            </div>
          ) : probe === null ? (
            <div className="modal-note is-dim">正在检查凭据助手…</div>
          ) : noHelper ? (
            <div className="modal-note" data-region="auth-no-helper">
              <IconWarn />
              <span className="modal-note-body">
                这台机器没有配置凭据助手，无法保存凭据。请安装 Git Credential Manager，或改用 SSH。
              </span>
            </div>
          ) : (
            <>
              <label className="field">
                <span className="field-k">用户名</span>
                <input
                  type="text"
                  value={username}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={saving}
                  onChange={(event) => {
                    setUsername(event.target.value);
                    setFormError('');
                  }}
                />
              </label>
              <label className="field">
                <span className="field-k">访问令牌</span>
                <input
                  type="password"
                  value={token}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={saving}
                  placeholder="粘贴 Personal Access Token"
                  onChange={(event) => {
                    setToken(event.target.value);
                    setFormError('');
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void submitLogin();
                    }
                  }}
                />
              </label>
              <div className="modal-note is-dim" data-region="auth-helper-hint">
                {probe.hasGcm
                  ? '凭据会存进 Windows 凭据管理器，命令行 git 也能用。'
                  : '凭据会存进你配置的凭据助手，命令行 git 也能用。'}
              </div>
              <div className="err">{formError}</div>
              {host === '' ? null : (
                <div className="modal-note is-dim">
                  将保存到 <code>{host}</code>
                  {tokenPageUrl(host) === null ? null : (
                    <>
                      {' · '}
                      <button
                        className="text-link"
                        type="button"
                        onClick={() => {
                          const page = tokenPageUrl(host);
                          if (page !== null) {
                            void openExternal(page);
                          }
                        }}
                      >
                        在浏览器中创建令牌
                      </button>
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      ) : null}
    </ModalShell>
  );
}
