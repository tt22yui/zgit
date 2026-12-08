/**
 * 账号管理 V1 的纯展示逻辑（v0.3.18）。
 *
 * 只放「可单测、不碰 IO」的东西：站点 → 令牌创建页、状态 → 文案 / 色调。
 * 真正的读写都在 `ipc.ts` → Rust；组件只负责把返回值摆出来。
 */
import type { CredentialMeta, CredentialStatus, SystemCredential } from './types';

/** 状态的中文文案（V1 四态：已连接 / 已过期 / 未验证 / 未登录）。 */
export function credentialStatusText(status: CredentialStatus): string {
  switch (status) {
    case 'ok':
      return '已连接';
    case 'expired':
      return '已过期';
    case 'none':
      return '未登录';
    default:
      return '未验证';
  }
}

/** 状态的视觉档（对应 `.acct-chip` 的 `data-tone`）。 */
export function credentialStatusTone(status: CredentialStatus): 'ok' | 'warn' | 'muted' | 'bad' {
  switch (status) {
    case 'ok':
      return 'ok';
    case 'expired':
      return 'bad';
    case 'none':
      return 'warn';
    default:
      return 'muted';
  }
}

/**
 * 站点的「创建访问令牌」页面。
 *
 * 这不是 OAuth 登录：V1 选的是「浏览器打开令牌页 → 用户创建 → 粘回 ZGit」，
 * 不依赖我们注册 client_id。未知站点返回 `null`（不猜路径，界面上只给一句通用提示）。
 *
 * - GitHub：带 `repo` + `read:user` 范围，描述写 ZGit，方便用户以后在 GitHub 里认出来；
 * - GitLab / 极狐：个人访问令牌页，路径固定 `/-/profile/personal_access_tokens`；
 * - Gitee：个人令牌页。
 */
export function tokenPageUrl(host: string): string | null {
  const normalized = host.trim().toLowerCase();
  if (normalized === 'github.com') {
    return 'https://github.com/settings/tokens/new?scopes=repo,read:user&description=ZGit';
  }
  if (normalized === 'gitee.com') {
    return 'https://gitee.com/profile/personal_access_tokens';
  }
  if (normalized === 'gitlab.com' || normalized === 'jihulab.com' || normalized.includes('gitlab')) {
    return `https://${normalized}/-/profile/personal_access_tokens`;
  }
  return null;
}

/**
 * 登录弹窗里「使用网页授权」要打开的页面（v1.2.x）。
 *
 * 只认 **GitHub / Gitee** 两家：
 * - GitHub：带 `repo` 与 `read:user` 范围的令牌创建页（描述写 ZGit，方便日后辨认）；
 * - Gitee：私人令牌页。
 *
 * 其它站点返回 `null` —— 自建 GitLab / 内网服务的令牌页路径各不相同，猜一个打开只会
 * 让用户对着 404 发呆；调用方据此把按钮退回成「打开终端」，那条路对任何远端都成立。
 *
 * 注意这**不是** OAuth：真正的 OAuth 需要注册应用拿 client_id（GitHub 的 device flow）
 * 或 client_secret（Gitee 的授权码流程，不能放进开源客户端），见 `docs` 里的说明。
 * 这里做的是「把人送到正确的那一页，回来接着填」，一行代码就能跑，且不会因为
 * 应用没注册而失败。
 */
export function webAuthPageUrl(host: string): string | null {
  const normalized = host.trim().toLowerCase();
  if (normalized === 'github.com' || normalized === 'gitee.com') {
    return tokenPageUrl(normalized);
  }
  return null;
}

/** 列表左侧那块方形头像里的字：host 的首字母（大写）。 */export function hostInitial(host: string): string {
  const first = host.trim().charAt(0);
  return first === '' ? '?' : first.toUpperCase();
}

/**
 * 「从系统凭据导入」面板的一行。
 *
 * `exists` = 这个站点已经在元数据表里。已有的行照样展示，但不可选 ——
 * 元数据按 host 唯一（`upsert_meta` 会覆盖），让用户看得见「为什么只勾得动这几条」。
 */
export interface ImportRow extends SystemCredential {
  exists: boolean;
}

/**
 * 把扫描结果跟当前列表对齐（纯函数，面板直接用）。
 *
 * 排序口径：已经在列表里的沉底，剩下的能读的在前，同组按 host 字母序 ——
 * 用户第一步要做的永远是「勾那些没见过的」。
 */
export function importRows(scanned: SystemCredential[], existing: CredentialMeta[]): ImportRow[] {
  const known = new Set(existing.map((meta) => meta.host.trim().toLowerCase()));
  return scanned
    .map((item) => ({ ...item, exists: known.has(item.host.trim().toLowerCase()) }))
    .sort((left, right) => {
      if (left.exists !== right.exists) {
        return left.exists ? 1 : -1;
      }
      if (left.readable !== right.readable) {
        return left.readable ? -1 : 1;
      }
      return left.host.localeCompare(right.host);
    });
}
