/**
 * 设置 → 账号（v0.3.18 · 账号管理 V1）。
 *
 * 两件事，故意放在同一页：**署名**（我是谁，写进 `git config --global`）与
 * **凭据**（我怎么向站点证明自己，每站一把，令牌交给系统凭据助手）。
 * 两者没有绑定关系 —— 这正是 2026-11-13 定下的口径，V2 的多账号也不会改这一条。
 *
 * 交互口径：
 * - 署名是**草稿**：改完点保存才写全局配置，失败保留输入；
 * - 凭据是**每站一把**（V1）：保存 = `git credential approve`，断开 = `credential reject`；
 * - 「在浏览器中创建令牌」只打开站点的令牌页，不假装是 OAuth；创建完粘回这里；
 * - 测试连接会真的打一次站点 API（GitHub / GitLab 系 / Gitee），未知站点只提示不支持。
 */
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';

import {
  credentialStatusText,
  credentialStatusTone,
  hostInitial,
  tokenPageUrl,
} from '../lib/account';
import { AppError, errorDetail, errorText } from '../lib/err';
import { openExternal } from '../lib/external';
import * as ipc from '../lib/ipc';
import { applyTrimmedPaste } from '../lib/paste';
import { shortTime } from '../lib/time';
import type { CredentialMeta, CredentialProbe, GitIdentity } from '../lib/types';
import { useAppStore } from '../store';
import { IconWarn } from './Icons';
import { protocolFromRemoteUrl } from './modals/remoteUrl';

/** 把 IPC 异常拼成一行可读文案（与错误弹窗同一口径）。 */
function describe(error: unknown): string {
  if (error instanceof AppError) {
    return [errorText(error), errorDetail(error)].filter((text) => text !== '').join(' · ');
  }
  return String(error);
}

const EMPTY_DRAFT = { host: '', username: '', token: '' };

export function AccountSettings(): ReactElement {
  const repoPath = useAppStore((state) => state.repo?.path ?? '');
  const pushToast = useAppStore((state) => state.pushToast);

  const [identity, setIdentity] = useState<GitIdentity | null>(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [creds, setCreds] = useState<CredentialMeta[]>([]);
  const [helper, setHelper] = useState<CredentialProbe | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [savingIdentity, setSavingIdentity] = useState(false);
  const [savingCred, setSavingCred] = useState(false);
  const [busyHost, setBusyHost] = useState<string | null>(null);
  const [confirmHost, setConfirmHost] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [formError, setFormError] = useState('');
  /** 「重新登录」把表单滚进视野：凭据多的时候表单在列表下面。 */
  const formRef = useRef<HTMLDivElement | null>(null);

  /** 只刷新凭据列表（不覆盖署名草稿）。 */
  const reloadCreds = useCallback(async (): Promise<void> => {
    setCreds(await ipc.listCredentials());
  }, []);

  /** 首次进入：署名 / 凭据 / 助手能力一起拉。 */
  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError('');
    try {
      const [nextIdentity, nextCreds, nextHelper] = await Promise.all([
        ipc.readGitIdentity(repoPath),
        ipc.listCredentials(),
        ipc.probeCredentialHelper(repoPath),
      ]);
      setIdentity(nextIdentity);
      setName(nextIdentity.name);
      setEmail(nextIdentity.email);
      setCreds(nextCreds);
      setHelper(nextHelper);
    } catch (error) {
      setLoadError(describe(error));
    } finally {
      setLoading(false);
    }
  }, [repoPath]);

  useEffect(() => {
    void load();
  }, [load]);

  const identityDirty =
    identity !== null && (name !== identity.name || email !== identity.email);
  const canSaveIdentity =
    identityDirty && name.trim() !== '' && email.trim() !== '' && !savingIdentity;

  const saveIdentity = async (): Promise<void> => {
    if (!canSaveIdentity) {
      return;
    }
    setSavingIdentity(true);
    try {
      const next = await ipc.writeGitIdentity(name, email);
      setIdentity(next);
      setName(next.name);
      setEmail(next.email);
      pushToast('ok', '署名已保存', '已写进 git config --global');
    } catch (error) {
      pushToast('error', '保存署名失败', describe(error));
    } finally {
      setSavingIdentity(false);
    }
  };

  const noHelper = helper !== null && !helper.hasHelper;
  const canSubmitCred =
    !savingCred &&
    !noHelper &&
    draft.host.trim() !== '' &&
    draft.username.trim() !== '' &&
    draft.token.trim() !== '';

  const saveCredential = async (): Promise<void> => {
    if (!canSubmitCred) {
      return;
    }
    setSavingCred(true);
    setFormError('');
    try {
      // 站点栏允许填 `github.com` 或 `https://github.com`：协议跟着输入走，默认 https
      await ipc.saveCredential(
        repoPath,
        protocolFromRemoteUrl(draft.host),
        draft.host,
        draft.username,
        draft.token,
      );
      setAdding(false);
      setDraft(EMPTY_DRAFT);
      await reloadCreds();
      pushToast('ok', '凭据已保存', '已交给系统凭据助手，命令行 git 也能用');
    } catch (error) {
      setFormError(describe(error));
    } finally {
      setSavingCred(false);
    }
  };

  const checkCredential = async (meta: CredentialMeta): Promise<void> => {
    setBusyHost(meta.host);
    try {
      const result = await ipc.checkCredential(repoPath, meta.protocol, meta.host, meta.username);
      await reloadCreds();
      const kind = result.status === 'ok' ? 'ok' : result.status === 'expired' ? 'warn' : 'info';
      const title =
        result.status === 'ok'
          ? '连接正常'
          : result.status === 'expired'
            ? '凭据已失效'
            : result.found
              ? '暂时无法判断'
              : '本机没有这条凭据';
      pushToast(kind, title, result.detail);
    } catch (error) {
      pushToast('error', '测试连接失败', describe(error));
    } finally {
      setBusyHost(null);
    }
  };

  const forgetCredential = async (meta: CredentialMeta): Promise<void> => {
    if (confirmHost !== meta.host) {
      setConfirmHost(meta.host);
      return;
    }
    setBusyHost(meta.host);
    try {
      setCreds(await ipc.forgetCredential(repoPath, meta.protocol, meta.host, meta.username));
      pushToast('ok', '已断开', `${meta.host} 的凭据已从系统助手删除`);
    } catch (error) {
      pushToast('error', '断开失败', describe(error));
    } finally {
      setBusyHost(null);
      setConfirmHost(null);
    }
  };

  const draftTokenPage = tokenPageUrl(draft.host);

  if (loading) {
    return <div className="set-note is-dim">正在读取署名与凭据…</div>;
  }

  return (
    <div className="acct">
      {loadError === '' ? null : (
        <div className="inline-notice" role="alert">
          <span className="in-ico">
            <IconWarn />
          </span>
          <div className="in-main">
            <p>读取账号信息失败</p>
            <p>{loadError}</p>
          </div>
        </div>
      )}

      <section className="acct-sec">
        <div className="acct-head">
          <h3>署名</h3>
          <span className="acct-tag">全局一份</span>
          <span className="acct-spacer" />
          {identityDirty ? <span className="acct-dirty">未保存</span> : null}
        </div>
        <p className="set-note">
          提交记录里的作者就是它，写进 <code>git config --global user.name / user.email</code>，
          不需要密码。
        </p>
        <div className="acct-id">
          <label className="field">
            <span className="field-k">姓名</span>
            <input
              type="text"
              value={name}
              placeholder="例如：张三"
              autoComplete="off"
              spellCheck={false}
              disabled={savingIdentity}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
          </label>
          <label className="field">
            <span className="field-k">邮箱</span>
            <input
              type="text"
              value={email}
              placeholder="例如：zhang@example.com"
              autoComplete="off"
              spellCheck={false}
              disabled={savingIdentity}
              onChange={(event) => {
                setEmail(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void saveIdentity();
                }
              }}
            />
          </label>
        </div>
        <div className="acct-actions">
          <button
            className="btn primary"
            type="button"
            disabled={!canSaveIdentity}
            onClick={() => {
              void saveIdentity();
            }}
          >
            {savingIdentity ? '保存中…' : '保存署名'}
          </button>
          {identityDirty ? (
            <button
              className="btn"
              type="button"
              disabled={savingIdentity}
              onClick={() => {
                if (identity !== null) {
                  setName(identity.name);
                  setEmail(identity.email);
                }
              }}
            >
              撤销修改
            </button>
          ) : null}
        </div>
        {identity !== null && (identity.localName !== null || identity.localEmail !== null) ? (
          <div className="set-hint">
            当前仓库单独设置了{' '}
            {[identity.localName === null ? null : 'user.name', identity.localEmail === null ? null : 'user.email']
              .filter((item) => item !== null)
              .join(' / ')}
            ，提交时以仓库的为准；这里保存的是全局默认。
          </div>
        ) : null}
      </section>

      <section className="acct-sec">
        <div className="acct-head">
          <h3>凭据</h3>
          <span className="acct-tag">{creds.length} 个站点</span>
          <span className="acct-spacer" />
          <button
            className="btn"
            type="button"
            onClick={() => {
              setAdding((open) => !open);
              setFormError('');
            }}
          >
            {adding ? '取消添加' : '添加凭据'}
          </button>
        </div>
        <p className="set-note">
          每个站点一把访问令牌，交给系统凭据助手保存（ZGit 自己不落盘），命令行 git 也能用。
          这里只列出在 ZGit 里保存过的站点；命令行里已有的凭据不会被自动发现。
        </p>

        {noHelper ? (
          <div className="inline-notice" role="alert">
            <span className="in-ico">
              <IconWarn />
            </span>
            <div className="in-main">
              <p>这台机器没有配置凭据助手</p>
              <p>无法保存凭据。请安装 Git Credential Manager，或改用 SSH。</p>
            </div>
          </div>
        ) : helper === null ? null : (
          <div className="set-hint">
            {helper.hasGcm
              ? '凭据会存进系统凭据库（GCM），命令行 git 也能用。'
              : '凭据会存进你配置的凭据助手（store / cache 也算），命令行 git 也能用。'}
          </div>
        )}

        {creds.length === 0 ? (
          <div className="acct-empty">还没有保存任何凭据。第一次推送被拒时，也可以直接在弹出的窗口里登录。</div>
        ) : (
          <div className="acct-list">
            {creds.map((cred) => {
              const busy = busyHost === cred.host;
              const confirming = confirmHost === cred.host;
              return (
                <div className="acct-row" key={cred.host}>
                  <span className="acct-avatar" aria-hidden="true">
                    {hostInitial(cred.host)}
                  </span>
                  <span className="acct-main">
                    <span className="acct-host">{cred.host}</span>
                    <span className="acct-user">
                      {cred.username === '' ? '未记录用户名' : cred.username}
                      {cred.checkedAt === null
                        ? ' · 未验证'
                        : ` · ${shortTime(cred.checkedAt)} 检查`}
                    </span>
                  </span>
                  <span className="acct-chip" data-tone={credentialStatusTone(cred.status)}>
                    {credentialStatusText(cred.status)}
                  </span>
                  {confirming ? (
                    <>
                      <button
                        className="btn danger"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          void forgetCredential(cred);
                        }}
                      >
                        {busy ? '断开中…' : '确认断开'}
                      </button>
                      <button
                        className="btn"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setConfirmHost(null);
                        }}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        className="btn"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          void checkCredential(cred);
                        }}
                      >
                        {busy ? '检查中…' : '测试连接'}
                      </button>
                      <button
                        className="btn"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setAdding(true);
                          setFormError('');
                          setDraft({ host: cred.host, username: cred.username, token: '' });
                          window.setTimeout(() => {
                            // jsdom 没有 scrollIntoView，老 WebView 也不保证有：有才滚。
                            const node = formRef.current;
                            if (node !== null && typeof node.scrollIntoView === 'function') {
                              node.scrollIntoView({ block: 'nearest' });
                            }
                          }, 0);
                        }}
                      >
                        重新登录
                      </button>
                      <button
                        className="btn danger"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          void forgetCredential(cred);
                        }}
                      >
                        断开
                      </button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {adding ? (
          <div className="acct-form" ref={formRef}>
            <div className="acct-form-row">
              <label className="field">
                <span className="field-k">站点</span>
                <input
                  type="text"
                  value={draft.host}
                  placeholder="github.com 或 https://github.com"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={savingCred}
                  onChange={(event) => {
                    setDraft((prev) => ({ ...prev, host: event.target.value }));
                    setFormError('');
                  }}
                />
              </label>
              <label className="field">
                <span className="field-k">用户名</span>
                <input
                  type="text"
                  value={draft.username}
                  placeholder="站点上的登录名"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={savingCred}
                  onChange={(event) => {
                    setDraft((prev) => ({ ...prev, username: event.target.value }));
                    setFormError('');
                  }}
                  onPaste={(event) => {
                    // 粘进来的账号常带前后空白：看不见，却会让认证失败（同登录表单）
                    if (applyTrimmedPaste(event, (username) => {
                      setDraft((prev) => ({ ...prev, username }));
                    })) {
                      setFormError('');
                    }
                  }}
                />
              </label>
            </div>
            <label className="field">
              <span className="field-k">访问令牌</span>
              <input
                type="password"
                value={draft.token}
                placeholder="粘贴 Personal Access Token"
                autoComplete="off"
                spellCheck={false}
                disabled={savingCred || noHelper}
                onChange={(event) => {
                  setDraft((prev) => ({ ...prev, token: event.target.value }));
                  setFormError('');
                }}
                onPaste={(event) => {
                  // 令牌从网页 / 聊天里复制常带换行：这行是「看不见的密码错误」的最大来源
                  if (applyTrimmedPaste(event, (token) => {
                    setDraft((prev) => ({ ...prev, token }));
                  })) {
                    setFormError('');
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void saveCredential();
                  }
                }}
              />
            </label>
            <div className="acct-form-note">
              {draftTokenPage === null ? (
                <span>请到该站点的「个人设置 → 访问令牌」里创建，再把令牌粘回来。</span>
              ) : (
                <button
                  className="text-link"
                  type="button"
                  onClick={() => {
                    if (draftTokenPage !== null) {
                      void openExternal(draftTokenPage);
                    }
                  }}
                >
                  在浏览器中创建令牌 →
                </button>
              )}
              <span className="dim"> 令牌只会交给系统凭据助手，ZGit 不保存副本。</span>
            </div>
            <div className="err">{formError}</div>
            <div className="acct-form-actions">
              <button
                className="btn"
                type="button"
                disabled={savingCred}
                onClick={() => {
                  setAdding(false);
                  setDraft(EMPTY_DRAFT);
                  setFormError('');
                }}
              >
                取消
              </button>
              <button
                className="btn primary"
                type="button"
                disabled={!canSubmitCred}
                onClick={() => {
                  void saveCredential();
                }}
              >
                {savingCred ? '保存中…' : '保存凭据'}
              </button>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
