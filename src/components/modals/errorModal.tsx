/**
 * 通用错误弹窗（R-7 / R-11，v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 这是整套弹窗里最长的一个：文案来自 `lib/err.ts` 的错误码表，动作来自
 * `ErrorAction`，还带着内联登录表单（v0.3.4）。单独成文件，是为了让「按错误码
 * 渲染」这件事有一处完整的上下文可读。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';

import * as ipc from '../../lib/ipc';
import { copyText } from '../../lib/clipboard';
import { AppError, errorDetail, errorInfoOf, errorText, type ErrorAction } from '../../lib/err';
import { applyTrimmedPaste } from '../../lib/paste';
import { webAuthPageUrl } from '../../lib/account';
import { openExternal } from '../../lib/external';
import { PLATFORM } from '../../lib/platform';
import type { CredentialProbe, DeviceCodeInfo, DevicePollInfo } from '../../lib/types';
import { useAppStore, type ClonePrefill } from '../../store';
import { IconWarn } from '../Icons';
import { ModalShell } from './shell';
import { hostFromRemoteUrl, protocolFromRemoteUrl } from './remoteUrl';

/* ==================== R-7 / R-11：按错误码渲染的弹窗 ==================== */

/**
 * 取不到令牌归属时用的用户名。
 *
 * GitHub 的 HTTP 认证**只校验令牌**，用户名那栏不参与比对（`x-access-token` 是官方给的
 * 占位写法）。取得到 `login` 时当然用真名，看起来更可信。
 */
const DEVICE_FALLBACK_USER = 'x-access-token';

/** Device Flow 的过程态与终态（终态才能「重新获取」）。 */
type DeviceStatus = 'waiting' | 'saving' | 'expired' | 'denied' | 'error';

/**
 * 通用错误弹窗：文案与动作全部来自 `lib/err.ts` 的 `ERROR_INFO`（错误码是唯一契约）。
 *
 * R-7（`NON_FAST_FORWARD`）：标题「远端有你本地没有的提交，推送被拒绝」，
 * 主按钮「先拉取（--ff-only）」，可展开「查看详细输出」（`.nonff-detail` 渲染 stderr 原文）。
 * R-11（`AUTH_REQUIRED`）：主按钮「登录」就地展开「用户名 + 密码」表单（v0.3.4）——
 * 填完存进系统凭据助手，然后按来源收尾：clone 直接开始克隆，push 重跑刚才失败的那次推送
 * （`store.retryAfterAuth`）。表单里只有两个输入框，不放任何说明文字（v1.2.x）。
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
  const cloneRepo = useAppStore((state) => state.cloneRepo);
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
  /**
   * 用户名**不预填**（v1.2.x）。
   *
   * 原来默认 `git` —— 那是 SSH 远端约定俗成的账号名，在 HTTP(S) 这张表里几乎总是错的
   * （GitLab 要的是登录名 / 邮箱，GitHub 是你的账号名）。预填一个错值比留空更糟：
   * 用户不检查就直接点保存，然后拿到一次莫名其妙的 401。
   */
  const [username, setUsername] = useState('');
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  /** 刚把用户送去网页授权：等他切回窗口时把焦点放回密码框，省得再点一次 */
  const [webAuthOpened, setWebAuthOpened] = useState(false);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  /** GitHub Device Flow 的设备码（非 null = 正在等用户在网页上授权） */
  const [device, setDevice] = useState<DeviceCodeInfo | null>(null);
  const [deviceStatus, setDeviceStatus] = useState<DeviceStatus>('waiting');
  const [deviceDetail, setDeviceDetail] = useState('');
  /** 正在向 GitHub 申请设备码（这一步是网络请求，要 1 秒上下） */
  const [deviceOpening, setDeviceOpening] = useState(false);
  /**
   * 浏览器那一步的结果：`null` = 正在打开，`false` = 没能打开（capability 缺
   * `opener:allow-default-urls`、系统没注册默认浏览器、用户在系统弹窗里点了取消），
   * `true` = 已经交给系统浏览器。
   *
   * 为什么用三态而不是布尔：界面原来一上来就写「浏览器已打开」，而 `openExternal`
   * 是个异步调用 —— 真正失败时那句话已经挂在屏幕上好几帧了（v1.2.x 实机：点了没反应，
   * 界面还在说打开了）。三态能保证**没说成的事不先说**。
   */
  const [browserBlocked, setBrowserBlocked] = useState<boolean | null>(null);

  const info = errorInfoOf(error);
  const detail = errorDetail(error);
  /** 「打开终端」「保存凭据」用的工作目录：clone 场景 store 里可能没有（或有别的）仓库 */
  const workDir = path ?? repo?.path ?? '';
  const remoteName = repo?.remotes[0] ?? 'origin';
  const url = remoteUrl ?? repo?.remoteUrls?.[remoteName] ?? '';
  const host = hostFromRemoteUrl(url);
  /** 凭据要按远端真实协议存：http 站点按 https 存会「存成功但查不到」（克隆弹窗死循环） */
  const protocol = protocolFromRemoteUrl(url);
  /** 一个凭据助手都没有：`approve` 存不了东西，表单不该出现 */
  const noHelper = probe !== null && !probe.hasHelper;

  /**
   * 「使用网页授权」的目标页（v1.2.x）。
   *
   * 只有 GitHub / Gitee 有；自建 GitLab 等返回 `null`，按钮退回「打开终端」——
   * 宁可退回一个一定有用的动作，也不给一个只会打开 404 的按钮。
   *
   * `noHelper` / `probeFailed` 时同样退回：这两态下应用**存不住**凭据，
   * 把人送去网页拿令牌等于让他白跑一趟（拿回来也没地方放）。
   */
  const authPage = webAuthPageUrl(host);
  const showWebAuth = authPage !== null && !noHelper && !probeFailed;

  /**
   * 提示语按**来源**说话（v1.2.x）。
   *
   * 码表里只有一句通用兜底，而且老文案写死「推送」—— 克隆失败时用户看到「推送需要这一站的
   * 凭据」，说的压根不是他刚做的事；「凭据 / 远端」也是行话。这里按回程票 / 待重试的动作
   * 补上准确的动词。
   *
   * 措辞里**不承诺**「以后不用再填」：这句在「没有凭据助手」的机器上是假话，而那张表单
   * 恰恰不会渲染（v0.3.4 QA P3-3 的教训：同一屏不能自己打自己）。
   */
  const hintText = ((): string | undefined => {
    if (error.code !== 'AUTH_REQUIRED') {
      return info.hint;
    }
    /* 只有推送会挂 `authRetry`（拉取失败不记），三档够用：克隆 → 推送 → 继续 */
    const verb = prefill !== undefined ? '克隆' : authRetry !== null ? '推送' : '继续';
    return `${verb}之前要先登录这个站点。点「登录」填一下账号密码就能继续。`;
  })();

  /**
   * 主按钮文案：说清「点下去会发生什么」。
   *
   * - clone 回来的一趟：凭据存好直接开始克隆（`登录并克隆`）；
   * - 有 `authRetry`（push 失败留下的记录）：存完自动重推（`保存并重试`）；
   * - 其余（例如 pull 失败）：只存，不假装会重试（`保存`）。
   */
  const submitLabel =
    prefill !== undefined ? '登录并克隆' : authRetry !== null ? '保存并重试' : '保存';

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
   * 「使用网页授权」：打开站点的令牌页，同时把表单展开。
   *
   * 为什么连表单一起展开：网页上拿到令牌之后，用户要有个地方粘 —— 提前展开，
   * 切回来时焦点正好落在密码框（见下面的 `focus` 监听），粘完按回车就走。
   */
  const startWebAuth = (): void => {
    if (host === 'github.com') {
      // GitHub 有 Device Flow：浏览器里点一下授权，令牌自动回来，不用手粘
      void startDeviceAuth();
      return;
    }
    if (authPage === null) {
      return;
    }
    // Gitee 只有授权码流程（要 client_secret，进不了开源客户端）：打开令牌页，回来粘
    openLogin();
    setWebAuthOpened(true);
    /* 没打开成就说一声：令牌页地址界面上没有，静默失败等于「点了没反应」 */
    void openExternal(authPage).then((opened) => {
      if (!opened) {
        pushToast('warn', '没能自动打开浏览器', `手动打开：${authPage}`);
      }
    });
  };

  /**
   * GitHub Device Flow：申请设备码 → 打开浏览器 → 轮询到令牌。
   *
   * 申请失败（常见：OAuth App 没勾「Enable Device Flow」、代理改了响应）不弹死胡同：
   * 把原因写在表单里，并退回「打开令牌页手填」那条一定走得通的路。
   */
  const startDeviceAuth = async (): Promise<void> => {
    if (deviceOpening) {
      return;
    }
    /*
     * **不要在这里调 `openLogin()`**（v1.2.x 实机踩到）。
     *
     * 授权码要等 `github_device_start` 回来，中间是 1 秒上下的网络请求。原来先展开表单
     * 再申请，用户看到的就是「点了网页授权，画面先跳到用户名 / 密码，再跳到授权码」——
     * 一次没必要的闪烁，还让人以为要手填。
     *
     * 表单只在**申请失败**、退回「打开令牌页手填」时才展开；成功路径等设备码到手，
     * 与授权码面板一起出现（`loginOpen` 在拿到 info 之后才置 true）。
     */
    setDeviceOpening(true);
    setBrowserBlocked(null);
    setDeviceStatus('waiting');
    setDeviceDetail('');
    try {
      const info = await ipc.githubDeviceStart();
      setDevice(info);
      // 授权码面板挂在 `loginOpen` 里，拿到码再展开，避免上面那次闪烁
      setLoginOpen(true);
      // 8 位码要用户手输到网页里：先放进剪贴板，省一次手工选中
      void copyText(info.userCode);
      const opened = await openExternal(info.verificationUri);
      setBrowserBlocked(!opened);
    } catch (e) {
      setDevice(null);
      openLogin();
      setFormError(e instanceof AppError ? errorText(e) : String(e));
      if (authPage !== null) {
        void openExternal(authPage);
      }
    } finally {
      setDeviceOpening(false);
    }
  };

  /** 拿到令牌之后：存进凭据助手，然后接上「克隆 / 重试」的收尾。 */
  const finishDevice = async (result: DevicePollInfo): Promise<void> => {
    if (result.token === null) {
      setDeviceStatus('error');
      setDeviceDetail('GitHub 没有返回令牌，重新获取一个试试');
      return;
    }
    setDeviceStatus('saving');
    setDeviceDetail('授权成功，正在保存凭据…');
    try {
      /*
       * 最后一个参数 `true` = 「这枚令牌刚被验证过」。
       *
       * 能走到这里就说明后端拿它问过 `GET /user` 并拿到了 login（`whoami`），
       * 令牌是好的、账号也是对的。所以元数据直接记成 `ok`：用户随后打开
       * 设置 → 账号，那一行就应该是「已连接」，而不是「未验证」等他再点一次测试连接。
       */
      await ipc.saveCredential(
        workDir,
        protocol,
        host,
        result.username ?? DEVICE_FALLBACK_USER,
        result.token,
        true,
      );
    } catch (e) {
      setDeviceStatus('error');
      setDeviceDetail(e instanceof AppError ? errorText(e) : String(e));
      return;
    }
    await finishAfterSaved();
  };

  /*
   * 从浏览器切回应用时，把焦点送回密码框：用户手里正拿着刚复制的令牌，
   * 少点一次就少一次「粘贴到哪儿」的犹豫。
   */
  useEffect(() => {
    if (!webAuthOpened) {
      return;
    }
    const focusPassword = (): void => {
      passwordRef.current?.focus();
    };
    window.addEventListener('focus', focusPassword);
    return () => {
      window.removeEventListener('focus', focusPassword);
    };
  }, [webAuthOpened]);

  /*
   * Device Flow 的轮询：每隔 `interval` 秒问一次「授权好了吗」。
   *
   * 三条原则：
   * 1. `pending` 是正常中间态 —— 继续问，不弹错；
   * 2. 网络抖动也不打断（下一次接着问），否则手机热点闪一下就把授权页废了；
   * 3. 本地也守一个 `expiresIn` 的截止时间：GitHub 会先说过期，但万一响应丢了，
   *    不该让这个弹窗永远转下去。
   */
  useEffect(() => {
    if (device === null || deviceStatus !== 'waiting') {
      return;
    }
    let cancelled = false;
    let handle = 0;
    // GitHub 给的是秒；异常值（0 / 负数）退回 5 秒，别把轮询打成死循环
    let intervalMs = device.interval > 0 ? device.interval * 1000 : 5000;
    const deadline = Date.now() + device.expiresIn * 1000;

    const ask = async (): Promise<void> => {
      if (cancelled) {
        return;
      }
      if (Date.now() > deadline) {
        setDeviceStatus('expired');
        setDeviceDetail('这个码过期了，重新获取一个');
        return;
      }
      let result: DevicePollInfo;
      try {
        result = await ipc.githubDevicePoll(device.deviceCode);
      } catch {
        handle = window.setTimeout(() => void ask(), intervalMs);
        return;
      }
      if (cancelled) {
        return;
      }
      if (result.status === 'ok') {
        void finishDevice(result);
        return;
      }
      if (result.status === 'slow-down') {
        // GitHub 要求把间隔再加 5 秒，照做，别把它惹毛
        intervalMs += (result.interval ?? 5) * 1000;
      }
      if (result.status !== 'pending' && result.status !== 'slow-down') {
        setDeviceStatus(result.status);
        setDeviceDetail(result.detail);
        return;
      }
      handle = window.setTimeout(() => void ask(), intervalMs);
    };

    handle = window.setTimeout(() => void ask(), intervalMs);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
    // finishDevice 每次渲染都是新的，但它只依赖 props/state 的快照，这里刻意不放进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device, deviceStatus]);

  /**
   * 粘贴时把前后的空白删掉（v1.2.x）。
   *
   * 令牌 / 密码从聊天窗口或网页复制过来，经常带着换行与空格；在密码框里它们不可见
   * （只显示圆点），却足以让服务端核对失败 —— 用户只会以为自己密码打错了。
   * 只在**真的有空白**时才接管（`applyTrimmedPaste` 返回 false 就放行浏览器默认行为）。
   */
  const pasteTrimmed = (
    event: React.ClipboardEvent<HTMLInputElement>,
    apply: (value: string) => void,
  ): void => {
    if (applyTrimmedPaste(event, apply)) {
      setFormError('');
    }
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
      setFormError('请填写密码');
      return;
    }
    setSaving(true);
    setFormError('');
    try {
      await ipc.saveCredential(workDir, protocol, host, user, secret);
    } catch (e) {
      // 就地显示：凭据没存进去时用户还停在表单上，可以改完再试
      setSaving(false);
      setFormError(e instanceof AppError ? errorText(e) : String(e));
      return;
    }
    setSaving(false);
    await finishAfterSaved();
  };

  /**
   * 凭据进系统助手之后的共同收尾（手填密码与网页授权拿到令牌，走同一条路）。
   *
   * - clone 来的：直接开始克隆（v1.2.x；以前会把地址送回克隆框让用户再点一次，
   *   那一跳纯属多余，失败时仍带着同一张 `prefill` 回程票）；
   * - 其它（推送失败留下的记录）：关窗并重跑那次操作。
   */
  const finishAfterSaved = async (): Promise<void> => {
    setToken('');
    if (prefill !== undefined) {
      setOverlay(null);
      const failure = await cloneRepo(prefill.url, prefill.dir, {
        group: prefill.group ?? null,
      });
      if (failure !== null) {
        // 带上同样的 path / remoteUrl / prefill：下一次登录仍然自动重试同一个克隆
        setOverlay({
          kind: 'error',
          error: failure,
          path: prefill.dir,
          remoteUrl: prefill.url,
          prefill,
        });
      }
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
      case 'web-authorize':
        // 认不出的站点由渲染处退回「打开终端」，这里只有「认得」的情况会进来
        startWebAuth();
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
            {device === null ? (
              probeFailed ? (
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
              )
            ) : null}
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
            {actions.map((action) => {
              /*
               * 「使用网页授权」只在认得的站点、且这台机器存得住凭据时才成立；
               * 其余情况退回「打开终端」—— 同一个位置，永远有一个真的能用的动作。
               */
              if (action.kind === 'web-authorize') {
                return showWebAuth ? (
                  <button
                    key="web-authorize"
                    className="btn"
                    type="button"
                    onClick={() => {
                      startWebAuth();
                    }}
                  >
                    {action.label}
                  </button>
                ) : (
                  <button
                    key="web-authorize-fallback"
                    className="btn"
                    type="button"
                    onClick={openTerminal}
                  >
                    打开终端
                  </button>
                );
              }
              return (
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
              );
            })}
          </>
        )
      }
    >
      {hintText === undefined ? null : <div className="modal-note">{hintText}</div>}
      {/*
        GitHub Device Flow 申请授权码的那 1 秒：这里必须有一句「在做什么」。
        早先的版本是先展开账号密码表单顶着，用户看到的是「画面跳到账号密码又跳走」
        （v1.2.x 实机反馈）；现在只留这一行状态，表单等授权码到手才一起出现。
      */}
      {deviceOpening ? (
        <div className="modal-note is-dim" data-region="auth-device-opening">
          正在向 GitHub 申请授权码…
        </div>
      ) : null}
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
          {device !== null ? (
            /* GitHub Device Flow：显示 8 位码 + 等待状态。用户只需要在网页里点一次 Authorize。 */
            <div data-region="auth-device">
              {browserBlocked === null ? (
                <div className="modal-note is-dim" data-region="auth-device-opening-browser">
                  正在打开浏览器…
                </div>
              ) : browserBlocked ? (
                /*
                 * 没打开成浏览器（v1.2.x 实机踩到：capability 缺 `opener:allow-default-urls`
                 * 时 openUrl 被 scope 拒掉、调用点静默）。这时「浏览器已打开」是假话，
                 * 必须把地址摆到屏幕上，再给一个「复制链接」的出口。
                 */
                <>
                  <div className="modal-note" data-region="auth-device-blocked">
                    <IconWarn />
                    <span className="modal-note-body">
                      没能自动打开浏览器。手动打开 <code>{device.verificationUri}</code>，输入下面这串码再点 Authorize。
                    </span>
                  </div>
                  <div className="modal-note-actions">
                    <button
                      className="btn"
                      type="button"
                      onClick={() => {
                        void copyText(device.verificationUri).then((ok) => {
                          pushToast(
                            ok ? 'ok' : 'warn',
                            ok ? '授权页地址已复制' : '复制失败，请手动选中地址',
                            device.verificationUri,
                          );
                        });
                      }}
                    >
                      复制链接
                    </button>
                    <button
                      className="btn"
                      type="button"
                      onClick={() => {
                        void openExternal(device.verificationUri).then((opened) => {
                          setBrowserBlocked(!opened);
                          if (!opened) {
                            pushToast('warn', '还是没能打开浏览器', '手动打开上面的地址');
                          }
                        });
                      }}
                    >
                      再试一次打开
                    </button>
                  </div>
                </>
              ) : (
                <div className="modal-note">
                  浏览器已打开。在网页里输入下面这串码，再点 Authorize：
                </div>
              )}
              <label className="field">
                <span className="field-k">授权码（已复制）</span>
                <input
                  type="text"
                  value={device.userCode}
                  readOnly
                  aria-label="授权码"
                  spellCheck={false}
                  onFocus={(event) => {
                    // 只读框：点一下就全选，方便手动再复制一次
                    event.currentTarget.select();
                  }}
                />
              </label>
              <div
                className={`modal-note${deviceStatus === 'waiting' ? ' is-dim' : ''}`}
                data-region="auth-device-status"
              >
                {deviceStatus === 'waiting'
                  ? `等待你在网页上确认…（${Math.max(1, Math.round(device.expiresIn / 60))} 分钟内有效）`
                  : deviceStatus === 'saving'
                    ? '授权成功，正在保存凭据…'
                    : deviceDetail}
              </div>
              {deviceStatus === 'expired' ||
              deviceStatus === 'denied' ||
              deviceStatus === 'error' ? (
                <button
                  className="btn"
                  type="button"
                  onClick={() => {
                    void startDeviceAuth();
                  }}
                >
                  重新获取授权码
                </button>
              ) : null}
            </div>
          ) : probeFailed ? (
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
                  onPaste={(event) => {
                    pasteTrimmed(event, setUsername);
                  }}
                />
              </label>
              <label className="field">
                <span className="field-k">密码</span>
                <input
                  ref={passwordRef}
                  type="password"
                  value={token}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={saving}
                  onChange={(event) => {
                    setToken(event.target.value);
                    setFormError('');
                  }}
                  onPaste={(event) => {
                    pasteTrimmed(event, setToken);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void submitLogin();
                    }
                  }}
                />
              </label>
              {/* 只留错误：校验失败必须说清楚，其余说明文字一律不进这张表单 */}
              <div className="err">{formError}</div>
            </>
          )}
        </div>
      ) : null}
    </ModalShell>
  );
}
