/**
 * 账号设置（v0.3.18 · 账号管理 V1；本版从「设置」弹窗剥离成独立弹窗，
 * 外壳见 `AccountModal.tsx`，这个文件只管内容）。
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
  importRows,
  tokenPageUrl,
  type ImportRow,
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
  /* ---- 从系统凭据导入（只补元数据，令牌不出后端） ---- */
  const [importOpen, setImportOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  /** `null` = 还没扫过；`[]` = 扫了但一条都没有 */
  const [scanRows, setScanRows] = useState<ImportRow[] | null>(null);
  /** 勾选的 host（元数据按 host 唯一，所以用 host 当键就够） */
  const [picked, setPicked] = useState<string[]>([]);
  const [importBusy, setImportBusy] = useState(false);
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

  /** 关掉导入面板并清干净扫描结果（重开一定是重新扫，不留上次的勾选）。 */
  const closeImport = (): void => {
    setImportOpen(false);
    setScanRows(null);
    setPicked([]);
  };

  /**
   * 打开导入面板：**每次重扫**。
   *
   * 不缓存上一次结果：用户很可能就是去凭据管理器里删了一条又回来，
   * 端着一张旧列表让他勾，勾完点导入才发现「后端说这条读不出来」，白跑一趟。
   */
  const openImport = async (): Promise<void> => {
    setAdding(false);
    setFormError('');
    setImportOpen(true);
    setPicked([]);
    setScanRows(null);
    setScanning(true);
    try {
      const found = await ipc.scanSystemCredentials(repoPath);
      setScanRows(importRows(found, creds));
    } catch (error) {
      setScanRows([]);
      pushToast('error', '扫描系统凭据失败', describe(error));
    } finally {
      setScanning(false);
    }
  };

  const importPicked = async (): Promise<void> => {
    if (picked.length === 0 || importBusy) {
      return;
    }
    setImportBusy(true);
    try {
      const count = picked.length;
      // 后端返回整张新列表：导入只写元数据，列表就是唯一需要刷新的东西
      setCreds(await ipc.importSystemCredentials(picked));
      closeImport();
      pushToast('ok', '已导入', `${count} 个站点已加进列表，令牌仍在系统凭据助手里`);
    } catch (error) {
      pushToast('error', '导入失败', describe(error));
    } finally {
      setImportBusy(false);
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
              void openImport();
            }}
          >
            从系统凭据导入
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              closeImport();
              setAdding((open) => !open);
              setFormError('');
            }}
          >
            {adding ? '取消添加' : '添加凭据'}
          </button>
        </div>
        <p className="set-note">
          每个站点一把访问令牌，交给系统凭据助手保存（ZGit 自己不落盘），命令行 git 也能用。
          这里只列出在 ZGit 里保存过的站点；命令行里早就存过的那些，点「从系统凭据导入」找回来。
        </p>

        {importOpen ? (
          <div className="acct-form">
            <div className="acct-form-head">
              <strong>系统凭据库里的记录</strong>
              {scanning ? <span className="dim">扫描中…</span> : null}
            </div>
            {scanning ? null : scanRows !== null && scanRows.length === 0 ? (
              <div className="acct-empty">
                没找到可导入的记录。只认 Windows 凭据管理器里
                <code> git:https://… </code> 这样的条目；换成
                <code> store </code>
                /
                <code> cache </code>
                这类助手就扫不到了。
              </div>
            ) : (
              <div className="acct-list">
                {(scanRows ?? []).map((row) => {
                  const disabled = row.exists || !row.readable;
                  return (
                    <label
                      className="acct-row"
                      key={`${row.protocol}:${row.host}`}
                      data-disabled={disabled ? '1' : undefined}
                    >
                      <input
                        className="acct-pick"
                        type="checkbox"
                        checked={picked.includes(row.host)}
                        disabled={disabled || importBusy}
                        onChange={(event) => {
                          setPicked((prev) =>
                            event.target.checked
                              ? [...prev, row.host]
                              : prev.filter((host) => host !== row.host),
                          );
                        }}
                      />
                      <span className="acct-avatar" aria-hidden="true">
                        {hostInitial(row.host)}
                      </span>
                      <span className="acct-main">
                        <span className="acct-host">{row.host}</span>
                        <span className="acct-user">
                          {row.username === '' ? '未记录用户名' : row.username}
                          {` · ${row.protocol}`}
                          {row.readable ? '' : ' · 读不出令牌'}
                        </span>
                      </span>
                      <span className="acct-chip" data-tone={row.exists ? 'muted' : row.readable ? 'ok' : 'warn'}>
                        {row.exists ? '已在列表' : row.readable ? '可导入' : '不可读'}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
            <div className="acct-form-actions">
              <button className="btn" type="button" disabled={importBusy} onClick={closeImport}>
                取消
              </button>
              <button
                className="btn primary"
                type="button"
                disabled={picked.length === 0 || importBusy || scanning}
                onClick={() => {
                  void importPicked();
                }}
              >
                {importBusy ? '导入中…' : picked.length === 0 ? '导入' : `导入 ${picked.length} 条`}
              </button>
            </div>
          </div>
        ) : null}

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
                          closeImport();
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
