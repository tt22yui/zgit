/**
 * 从远端地址里取**协议**（`http` / `https`）。
 *
 * 凭据助手是按「协议 + 主机」存的（GCM 在 Windows 上就是 `git:https://host` 这种键），
 * 所以 `http://` 远端拿 `https` 去写，会写进一条永远没人查的记录 ——
 * 表现就是「填完用户名密码 → 回到克隆框 → 再点还是弹登录」。
 *
 * scp 风格（`git@host:path`）与 `ssh://` 的远端不需要 HTTP 凭据，按 https 兜底
 * （与历史行为一致，且不会有副作用：真的用到时 git 自己会忽略）。
 */
export function protocolFromRemoteUrl(url: string): 'http' | 'https' {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url.trim());
  if (scheme !== null && (scheme[1] ?? '').toLowerCase() === 'http') {
    return 'http';
  }
  return 'https';
}

/** 各协议的默认端口：默认端口不写进主机名（git 自己也会规范掉）。 */
const DEFAULT_PORTS: Record<string, string> = { http: '80', https: '443', ssh: '22', git: '9418' };

/**
 * 从远端地址里取主机名（`host[:port]`，v0.3.4，v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 归属说明：这段逻辑原来长在 `Modal.tsx` 里，只因为它是登录表单（`ErrorModal`）的
 * 前置计算。拆文件时它跟着「谁在用」走会破坏 `Modal.tsx` 的导出面，所以单独成文件、
 * 由 `Modal.tsx` 原样 re-export —— 外部 `import { hostFromRemoteUrl } from '../Modal'`
 * 一个字都不用改。
 *
 * 登录表单要把令牌存到「某个主机」名下（`git credential approve` 的 `host=`），
 * 而应用里唯一能拿到主机的地方就是 remote URL。四种写法都要认：
 * `https://github.com/a/b.git`、`https://user@github.com:443/a/b`、
 * `git@github.com:a/b.git`、`ssh://git@github.com:22/a/b.git`。
 *
 * **非默认端口要留着**（`http://192.168.8.160:8080/a/b` → `192.168.8.160:8080`）：
 * git 查凭据时 host 字段带端口，这里若一律剥掉，自建服务永远匹配不上。
 *
 * 取不出来返回空串 —— 调用方据此拦住提交，并让用户去终端配置（凭空猜一个主机名
 * 写进凭据助手，比不做更糟）。
 */
export function hostFromRemoteUrl(url: string): string {
  const text = url.trim();
  if (text === '') {
    return '';
  }
  // scp 风格：`git@github.com:a/b.git`（没有 `://`，主机在 `@` 之后、`:` 之前）
  const scp = /^[^/@\s]+@([^:/\s]+):/.exec(text);
  if (scp !== null) {
    return (scp[1] ?? '').toLowerCase();
  }
  // 带协议：剥掉 `scheme://` 与可选的 `user@`，再按协议决定端口留不留
  const withScheme = /^([a-z][a-z0-9+.-]*):\/\/(?:[^/@\s]+@)?([^/?#\s]+)/i.exec(text);
  if (withScheme !== null) {
    const scheme = (withScheme[1] ?? '').toLowerCase();
    const hostPort = (withScheme[2] ?? '').toLowerCase();
    const port = /:(\d+)$/.exec(hostPort)?.[1];
    if (port === undefined || port === DEFAULT_PORTS[scheme]) {
      return hostPort.replace(/:\d+$/, '');
    }
    return hostPort;
  }
  return '';
}

/**
 * 把用户在「站点」栏里打的一行字归一成凭据助手认得的 `host[:port]`（v1.3）。
 *
 * 为什么需要它：`hostFromRemoteUrl` 只认**完整远端地址**，裸主机一律返回空串 ——
 * 而主动登录（账号弹窗的「添加凭据」）时用户手里没有远端地址，他只会在那一栏打
 * `github.com`。三种写法都要认：
 *
 * 1. 裸主机：`github.com` / `192.168.8.160:8080`（最常见）；
 * 2. 带协议：`https://github.com` / `http://192.168.8.160:8080/g/r.git`；
 * 3. scp 风格（从命令行 `git remote -v` 里抄来的）：`git@github.com:a/b.git`。
 *
 * 先按原样交给 `hostFromRemoteUrl`（它认得 2、3），认不出（返回空串）才补一个协议
 * 再解析一遍 —— 这就是 1 那条路。补的协议由 `protocolFromRemoteUrl` 决定，
 * 所以 `http://` 开头的输入不会被改写成 https。
 *
 * 返回值**已小写**（`hostFromRemoteUrl` 内部就是小写），非默认端口原样保留。
 * 解析不出来（空串 / 一堆空格 / 纯乱码）时返回空串，调用方据此拦住提交。
 */
export function normalizeSiteHost(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') {
    return '';
  }
  const direct = hostFromRemoteUrl(trimmed);
  if (direct !== '') {
    return direct;
  }
  return hostFromRemoteUrl(`${protocolFromRemoteUrl(trimmed)}://${trimmed}`);
}
