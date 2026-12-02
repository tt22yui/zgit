/**
 * 账号管理 V1 的纯展示逻辑（v0.3.18）。
 *
 * 只放「可单测、不碰 IO」的东西：站点 → 令牌创建页、状态 → 文案 / 色调。
 * 真正的读写都在 `ipc.ts` → Rust；组件只负责把返回值摆出来。
 */
import type { CredentialStatus } from './types';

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

/** 列表左侧那块方形头像里的字：host 的首字母（大写）。 */
export function hostInitial(host: string): string {
  const first = host.trim().charAt(0);
  return first === '' ? '?' : first.toUpperCase();
}
