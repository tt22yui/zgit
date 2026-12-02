/**
 * 设置弹窗（v0.3 T13 / S-01~S-06，替代一期的「快捷键帮助」弹窗）。
 *
 * 左分组右内容（按同类客户端布局）：`外观 / 账号 / 列表 / 提交 / 工具 / Git / 快捷键 / 关于`。
 * - 切分组只重渲右侧（`section` 是组件局部 state，不必进 store）；
 * - 每一项改动**当场生效 + 当场写盘**（`setPref` 内部完成）；
 * - 「恢复默认」全部回默认 + toast；
 * - 首页尺寸按 R-7 的口径：宽 780、左列 168、内容区 `min-height 432 / max-height 66vh`、底部常驻。
 */
import { useEffect, useState, type ReactElement, type ReactNode } from 'react';

import { AppError, errorText } from '../lib/err';
import { pickFile } from '../lib/folder';
import * as ipc from '../lib/ipc';
import { PLATFORM } from '../lib/platform';
import { defaultPathOf, toolList } from '../lib/tools';
import type { LogLevel } from '../lib/types';
import { useAppStore, type SettingsSection } from '../store';
import { AccountSettings } from './AccountSettings';
import { IconClose } from './Icons';
import { Select } from './Select';
import { tip, tipIcon } from './Tooltip';

/** 分组键（v0.3.9：类型搬到 store.ts 的 `SettingsSection`，`Overlay.section` 也用它）。 */
type Section = SettingsSection;

/** 八个分组（顺序即左侧导航顺序）。 */
const SECTIONS: { key: Section; label: string }[] = [
  { key: 'appearance', label: '外观' },
  { key: 'account', label: '账号' },
  { key: 'list', label: '列表' },
  { key: 'commit', label: '提交' },
  { key: 'tools', label: '工具' },
  { key: 'git', label: 'Git' },
  { key: 'keys', label: '快捷键' },
  { key: 'about', label: '关于' },
];

/** 分段控件。 */
function Seg<T extends string | number>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { v: T; t: string }[];
  onChange: (next: T) => void;
}): ReactElement {
  return (
    <div className="seg">
      {options.map((option) => (
        <button
          key={String(option.v)}
          className={String(value) === String(option.v) ? 'is-on' : ''}
          type="button"
          onClick={() => {
            onChange(option.v);
          }}
        >
          {option.t}
        </button>
      ))}
    </div>
  );
}

/** 一个设置行：左标题 + 右控件（控件可以是一组：路径 + 标记 + 按钮）。 */
function Row({ label, children }: { label: string; children: ReactNode }): ReactElement {
  return (
    <div className="set-row">
      <span className="set-k">{label}</span>
      {children}
    </div>
  );
}

/**
 * @param initialSection 打开时停在哪个分组（缺省 `appearance`）。
 *
 * v0.3.9：`overlay` 从字面量 `'settings'` 扩成 `{ kind:'settings'; section? }` 之后，
 * 「未找到 Git」页的「设置 Git 路径…」能直接落到 Git 分组。不传时行为与以前完全一致。
 */
export function SettingsModal({ initialSection }: { initialSection?: Section } = {}): ReactElement {
  const prefs = useAppStore((state) => state.prefs);
  const resolvedTheme = useAppStore((state) => state.resolvedTheme);
  const setPref = useAppStore((state) => state.setPref);
  const resetPrefs = useAppStore((state) => state.resetPrefs);
  const resetCols = useAppStore((state) => state.resetCols);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const pushToast = useAppStore((state) => state.pushToast);
  const dataDir = useAppStore((state) => state.dataDir);
  const openDataDir = useAppStore((state) => state.openDataDir);
  const openLogDir = useAppStore((state) => state.openLogDir);
  const repoPath = useAppStore((state) => state.repo?.path ?? null);

  const [section, setSection] = useState<Section>(initialSection ?? 'appearance');

  /**
   * SSH 私钥（v0.6）：输入框是**草稿**，「选择… / 测试连接 / 清除」才提交。
   *
   * 为什么不边打字边存：私钥路径半截时后端校验必然失败，
   * 会让输入框疯狂弹错。草稿只在提交时校验一次。
   */
  const [keyDraft, setKeyDraft] = useState(prefs.sshKey);
  /**
   * Git 可执行文件路径（v0.3.9，计划第 9 条）：同样是**草稿**，失焦 / 选完才提交。
   *
   * 与私钥的区别：这条写成功后必须**重新探测一次**（`bootstrap()`），
   * 因为「未找到 Git」那一页是拿 `probe_git` 的结果渲染的 —— 不重探测的话，
   * 用户设完路径回到界面还是那张「未找到 Git」。
   */
  const [gitDraft, setGitDraft] = useState(prefs.gitPath);
  useEffect(() => {
    setKeyDraft(prefs.sshKey);
  }, [prefs.sshKey]);

  /**
   * 提交私钥路径给后端（`''` = 取消注入）。
   *
   * @returns 是否成功（失败已 toast，调用方不必再提示）
   */
  const applySshKey = async (value: string): Promise<boolean> => {
    try {
      const next = await ipc.setSshKey(value);
      setPref('sshKey', next.sshKey ?? '');
      return true;
    } catch (err) {
      const text = err instanceof AppError ? errorText(err) : String(err);
      pushToast('warn', value.trim() === '' ? '取消失败' : '这个私钥不能用', text);
      return false;
    }
  };

  const applyGitPath = async (value: string): Promise<boolean> => {
    try {
      const next = await ipc.setGitPath(value);
      setPref('gitPath', next.gitPath ?? '');
      /*
       * 只刷新探测结果，**不**重跑整条 `bootstrap()`（v0.3.9 修复，QA 缺陷 2）。
       *
       * 整条 bootstrap 会重读数据目录、重读最近仓库，末尾还会兜底「自动打开最近那个仓库」——
       * 用户只是改了个 git 路径，却会在设置弹窗背后被打开一个仓库。
       * `set_git_path` 后端已经校验 / 落盘 / 清缓存，这里问一次 `probe_git` 就够了。
       */
      await useAppStore.getState().refreshGitProbe();
      return true;
    } catch (err) {
      const text = err instanceof AppError ? errorText(err) : String(err);
      pushToast('warn', value.trim() === '' ? '恢复默认失败' : '这个文件不是可用的 git', text);
      return false;
    }
  };

  const chooseGitPath = async (): Promise<void> => {
    try {
      const path = await pickFile('选择 git 可执行文件');
      if (path === null) {
        return;
      }
      setGitDraft(path);
      if (await applyGitPath(path)) {
        pushToast('ok', '已指定 Git', '之后所有 git 命令都用这个可执行文件');
      }
    } catch {
      pushToast('warn', '没能打开系统文件选择器', '可以直接把 git.exe 的路径粘进输入框');
    }
  };

  const chooseSshKey = async (): Promise<void> => {
    try {
      const path = await pickFile('选择 SSH 私钥');
      if (path === null) {
        return;
      }
      setKeyDraft(path);
      if (await applySshKey(path)) {
        pushToast('ok', '已启用这个私钥', '下次推送就用它了');
      }
    } catch {
      pushToast('warn', '没能打开系统文件选择器', '可以直接把私钥路径粘进输入框');
    }
  };

  const testSshKey = async (): Promise<void> => {
    if (repoPath === null) {
      pushToast('warn', '先打开一个仓库', '要有个仓库才知道去测哪个远端');
      return;
    }
    // 先落盘再测：否则「测通了但实际推送还是老私钥」最迷惑
    if (keyDraft !== prefs.sshKey && !(await applySshKey(keyDraft))) {
      return;
    }
    try {
      const message = await ipc.testSshKey(keyDraft, repoPath);
      pushToast('ok', '私钥可用', message);
    } catch (err) {
      const text = err instanceof AppError ? errorText(err) : String(err);
      pushToast('warn', '连不上远端', text);
    }
  };

  /**
   * 自动更新（v0.4）。
   *
   * 版本号来自 Rust 的 `app_version`（编译期 `CARGO_PKG_VERSION`）；
   * 「关于」页是用户主动找版本的地方，所以这里也放一个检查入口。
   *
   * 更新结论不在这里订阅，读的是 `store.updateInfo` —— 顶层 `useUpdateWatch` 是
   * 唯一订阅方，标题栏红点与状态栏的「更新 vX」读的是同一份，手动检查的结果
   * 也就能立刻反映到红点上（以前两处各存一份局部 state，各自为政）。
   */
  /** 日志级别（Rust 侧 `prefs.json`）：正式版默认 `off`，用户开了才落盘 */
  const [logLevel, setLogLevelState] = useState<LogLevel>('off');
  const [version, setVersion] = useState('');
  const update = useAppStore((state) => state.updateInfo);
  const setUpdateInfo = useAppStore((state) => state.setUpdateInfo);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let alive = true;
    void ipc
      .getLogLevel()
      .then((value) => {
        if (alive) setLogLevelState(value);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    void ipc
      .appVersion()
      .then((value) => {
        if (alive) {
          setVersion(value);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const checkUpdate = async (): Promise<void> => {
    if (checking) {
      return;
    }
    if (update !== null) {
      // 已经知道有新版本：直接进确认弹窗（会替换掉当前设置弹窗）
      setOverlay({ kind: 'confirmUpdate', info: update });
      return;
    }
    setChecking(true);
    try {
      const info = await ipc.checkUpdate();
      if (info !== null) {
        setUpdateInfo(info);
        pushToast('info', `发现新版本 v${info.version}`, '点「下载并重启」即可更新');
      } else {
        // 已是最新：必须清空 —— 探测那次留下的旧结论会让标题栏红点一直挂着
        setUpdateInfo(null);
        pushToast('ok', '已是最新版本', version === '' ? undefined : `当前 v${version}`);
      }
    } catch (err) {
      const text = err instanceof AppError ? errorText(err) : String(err);
      pushToast('warn', '检查更新失败', text);
    } finally {
      setChecking(false);
    }
  };

  /** 换工具下拉 → 自动填该程序的默认路径（S-04）。 */
  const pickProgram = (kind: 'editor' | 'filesMgr' | 'shell', key: string): void => {
    const path = defaultPathOf(kind, key);
    if (kind === 'editor') {
      setPref('editor', key);
      setPref('editorPath', path);
      return;
    }
    if (kind === 'filesMgr') {
      setPref('filesMgr', key);
      setPref('filesMgrPath', path);
      return;
    }
    setPref('shell', key);
    setPref('shellPath', path);
  };

  /** 「选择…」→ 系统文件对话框；取消不改值（S-04）。 */
  const chooseProgram = async (kind: 'editor' | 'filesMgr' | 'shell'): Promise<void> => {
    try {
      const path = await pickFile();
      if (path === null) {
        return;
      }
      if (kind === 'editor') {
        setPref('editorPath', path);
      } else if (kind === 'filesMgr') {
        setPref('filesMgrPath', path);
      } else {
        setPref('shellPath', path);
      }
    } catch {
      pushToast('warn', '没能打开系统文件选择器', '可以直接把可执行文件路径粘进输入框');
    }
  };

  const pane = (): ReactElement => {
    if (section === 'account') {
      return <AccountSettings />;
    }
    if (section === 'appearance') {
      return (
        <>
          <Row label="主题">
            <Seg
              value={prefs.theme}
              options={[
                { v: 'dark' as const, t: '深色' },
                { v: 'light' as const, t: '浅色' },
                { v: 'warm' as const, t: '暖沙' },
                { v: 'auto' as const, t: '自动' },
              ]}
              onChange={(next) => {
                setPref('theme', next);
              }}
            />
          </Row>
          <div className="set-note">
            浅色是冷灰底（石墨），暖沙是暖灰纸感 —— 两者都压掉了原来的纯白，久看更省眼。
          </div>
          {prefs.theme === 'auto' ? (
            <div className="set-hint">
              跟随系统：当前系统是<b>{resolvedTheme === 'dark' ? '深色' : '浅色'}</b>
              ，系统一换界面跟着换
            </div>
          ) : null}
          {/*
           * v0.3.17：原来的「列表密度（舒适 / 紧凑）」整行已删 —— 默认密度就是唯一
           * 合理的那档，留着第二个开关等于每次改列表都要多考虑一套行高与字号。
           * 老 prefs 里的 `density` 由 `sanitizePrefs` 自然忽略，也没有隐藏开关。
           */}
        </>
      );
    }

    if (section === 'list') {
      return (
        <>
          <Row label="提交时间">
            <Seg
              value={prefs.time}
              options={[
                { v: 'relative' as const, t: '相对' },
                { v: 'absolute' as const, t: '绝对' },
              ]}
              onChange={(next) => {
                setPref('time', next);
              }}
            />
          </Row>
          {/*
           * v0.3.17：「每行最多显示标记（1/2/3 个）」整行已删 —— 固定 3 个
           * （`lib/refs.ts::REF_CHIP_LIMIT`），超出的照旧收成 `+N`、悬停看全量。
           * 三段式里三档几乎没人选 1 或 2，留着只是让同一个规则在三个地方各写一遍。
           */}
          {/*
           * v0.3.18：「欢迎页的最近项目」整行已删 —— 固定 8 条（`lib/recent.ts::RECENT_LIMIT_FIXED`）。
           * 那一页只是过渡页，为它长期维护一个四档分段控件不值当；老 prefs 里的 `recentLimit`
           * 仍由 `sanitizePrefs` 夹成合法值（不改字段、不动落盘格式），只是不再有 UI 写它。
           */}
          <Row label="历史列表的列宽">
            <button
              className="btn"
              type="button"
              onClick={() => {
                resetCols();
                pushToast('info', '列宽已恢复默认');
              }}
            >
              恢复默认列宽
            </button>
          </Row>
          <div className="set-note">也可以直接拖表头的分隔线；双击分隔线只复位那一列。</div>
        </>
      );
    }

    if (section === 'commit') {
      return (
        <>
          <Row label="提交后立即推送">
            <button
              className={`switch ${prefs.pushAfter ? 'on' : ''}`}
              type="button"
              role="switch"
              aria-checked={prefs.pushAfter}
              /*
               * 纯图标开关（里面只有一个 `.track`），而且外层 `<Row label>` 渲染的是
               * `<span>` 不是 `<label>` —— 没有 `aria-label` 时读屏只会念「开关，已选中」，
               * 念不出这是哪个开关。用 `tipIcon` 一并把可访问名补上。
               */
              {...tipIcon(
                { title: '提交后立即推送', desc: '变更视图里那个开关的默认值' },
                '提交后立即推送',
              )}
              onClick={() => {
                setPref('pushAfter', !prefs.pushAfter);
              }}
            >
              <span className="track" />
            </button>
          </Row>
          <div className="set-note">
            这是「变更」视图提交框里那个开关的默认值；每个仓库勾过的状态在切标签时会各自记住。
            只对 Git 仓库生效 —— SVN 没有「推送」这个动作，工作副本里那颗开关不渲染。
          </div>
        </>
      );
    }

    if (section === 'tools') {
      // 三张表按**当前平台**取：mac 上不能出现 `C:\...` 选项，也不能把终端叫「Shell」
      const editors = toolList('editor');
      const filesMgrs = toolList('filesMgr');
      const shells = toolList('shell');
      const isMac = PLATFORM === 'mac';
      const editorEmpty = prefs.editor === 'system' || prefs.editorPath.trim() === '';
      return (
        <>
          <div className="set-label">外部编辑器</div>
          <Select
            ariaLabel="外部编辑器"
            value={prefs.editor}
            options={editors.map((item) => ({ value: item.k, label: item.n }))}
            onChange={(next) => {
              pickProgram('editor', next);
            }}
          />
          <div className="set-label">路径</div>
          <div className="set-pathrow">
            <input
              className="set-input"
              type="text"
              value={editorEmpty ? '' : prefs.editorPath}
              placeholder={editorEmpty ? '系统默认程序（无固定路径）' : ''}
              spellCheck={false}
              autoComplete="off"
              disabled={editorEmpty}
              onChange={(event) => {
                setPref('editorPath', event.target.value);
              }}
            />
            <button
              className="btn"
              type="button"
              disabled={editorEmpty}
              onClick={() => {
                void chooseProgram('editor');
              }}
            >
              选择…
            </button>
          </div>

          <div className="set-label" style={{ marginTop: '16px' }}>
            {/* mac 上没有「资源管理器」这个概念，Finder 是文件管理器（Q-03） */}
            {isMac ? '外部文件管理器' : '外部资源管理器'}
          </div>
          <Select
            ariaLabel={isMac ? '外部文件管理器' : '外部资源管理器'}
            value={prefs.filesMgr}
            options={filesMgrs.map((item) => ({ value: item.k, label: item.n }))}
            onChange={(next) => {
              pickProgram('filesMgr', next);
            }}
          />
          <div className="set-label">路径</div>
          <div className="set-pathrow">
            <input
              className="set-input"
              type="text"
              value={prefs.filesMgrPath}
              placeholder={isMac ? '系统默认（Finder）' : ''}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                setPref('filesMgrPath', event.target.value);
              }}
            />
            <button
              className="btn"
              type="button"
              onClick={() => {
                void chooseProgram('filesMgr');
              }}
            >
              选择…
            </button>
          </div>

          <div className="set-label" style={{ marginTop: '16px' }}>
            {isMac ? '终端程序' : 'Shell'}
          </div>
          <Select
            ariaLabel={isMac ? '终端程序' : 'Shell'}
            value={prefs.shell}
            options={shells.map((item) => ({ value: item.k, label: item.n }))}
            onChange={(next) => {
              pickProgram('shell', next);
            }}
          />
          <div className="set-label">路径</div>
          <div className="set-pathrow">
            <input
              className="set-input"
              type="text"
              value={prefs.shellPath}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                setPref('shellPath', event.target.value);
              }}
            />
            <button
              className="btn"
              type="button"
              onClick={() => {
                void chooseProgram('shell');
              }}
            >
              选择…
            </button>
          </div>

          <div className="set-note">
            这三项分别决定 B 区「打开目录」「打开终端」「用编辑器打开」实际拉起的程序；
            换选项会自动填该程序的默认路径，也可以手改。
            {isMac
              ? 'macOS 上可以填 .app 应用包路径（如 /Applications/Sublime Text.app）或可执行文件路径；留空 = 交给系统默认。'
              : '%USER% 会在启动时替换成当前用户名，%HOME% 替换成用户主目录。'}
          </div>
        </>
      );
    }

    if (section === 'git') {
      const keyEmpty = keyDraft.trim() === '';
      return (
        <>
          {/* 这一分组只服务于 Git：svn 不读 git 配置，认证走 svn 自己的服务端账号 / 缓存 */}
          <div className="set-note" style={{ margin: '0 0 14px' }}>
            这一页是 <b>Git 专用</b>配置。SVN 工作副本不读它们 —— 提交署名来自服务端账号，
            认证由 svn 自己管理。
          </div>
          {/*
           * v0.3.9（计划第 9 条）：Git 安装目录。
           *
           * 放在 SSH 私钥**上面**：它是「应用能不能用」的前置条件（找不到 git 连仓库都打不开），
           * 私钥只是「推送会不会被拒」。留空 = 走 PATH，与从前完全一致。
           */}
          <div className="set-label">Git 安装目录</div>
          <div className="set-pathrow">
            <input
              className="set-input"
              type="text"
              value={gitDraft}
              placeholder="留空 = 用 PATH 里的 git"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                setGitDraft(event.target.value);
              }}
              onBlur={() => {
                // 手改完失焦即生效；值没变就跳过（避免每点一下都打一次 IPC + 重探测）
                if (gitDraft !== prefs.gitPath) {
                  void applyGitPath(gitDraft);
                }
              }}
            />
            <button
              className="btn"
              type="button"
              onClick={() => {
                void chooseGitPath();
              }}
            >
              选择…
            </button>
          </div>
          <div className="set-note" style={{ margin: '6px 0 14px' }}>
            留空就用 PATH 里的 git。装在非默认目录（或没进 PATH）时在这里指定
            <code style={{ fontFamily: 'var(--mono)', margin: '0 4px' }}>git.exe</code>
            的完整路径。
          </div>

          <div className="set-label">SSH 私钥</div>
          <div className="set-pathrow">
            <input
              className="set-input"
              type="text"
              value={keyDraft}
              placeholder="留空 = 用系统默认（~/.ssh 里的钥匙逐个试）"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                setKeyDraft(event.target.value);
              }}
              onBlur={() => {
                // 手改完失焦即生效；值没变就跳过（避免每次点一下都打一次 IPC）
                if (keyDraft !== prefs.sshKey) {
                  void applySshKey(keyDraft);
                }
              }}
            />
            <button
              className="btn"
              type="button"
              onClick={() => {
                void chooseSshKey();
              }}
            >
              选择…
            </button>
          </div>
          <div className="set-pathrow" style={{ marginTop: '8px' }}>
            <button
              className="btn"
              type="button"
              disabled={repoPath === null}
              {...tip(
                repoPath === null
                  ? { title: '测试连接', desc: '先打开一个仓库，才能用它试这把私钥' }
                  : '用这把私钥跑一次 git ls-remote',
              )}
              onClick={() => {
                void testSshKey();
              }}
            >
              测试连接
            </button>
            <button
              className="btn"
              type="button"
              disabled={keyEmpty && prefs.sshKey === ''}
              onClick={() => {
                setKeyDraft('');
                void applySshKey('').then((done) => {
                  if (done) {
                    pushToast('info', '已改回系统默认', '以后按 ~/.ssh 的默认规则找钥匙');
                  }
                });
              }}
            >
              清除
            </button>
          </div>
          <div className="set-note">
            填<b>私钥</b>本身（如 <code>C:/Users/你/.ssh/id_ed25519</code>），不是 <code>.pub</code>。
            指定后 zgit 的所有 fetch / pull / push 都用 <code>GIT_SSH_COMMAND</code> 显式带这把钥匙，
            不再依赖 ssh 的默认查找。这也是同类客户端能推、命令行却报
            <code>Permission denied (publickey)</code> 的原因。
          </div>
          <div className="set-note">
            私钥有口令时不会弹框（后台进程没有终端）：请先 <code>ssh-add</code> 到 ssh-agent，
            或改用无口令的密钥。HTTPS 远端走的是系统凭据，与本项无关。
          </div>
        </>
      );
    }

    if (section === 'keys') {
      // Q-5：**恰好 5 行**；`F5` / `↑↓` 只作一行灰色说明，不算第 6 行
      return (
        <>
          <Row label="聚焦搜索">
            <kbd>/</kbd>
          </Row>
          <Row label="在提交框内提交">
            <span className="set-keys">
              <kbd>Ctrl</kbd>
              <kbd>Enter</kbd>
            </span>
          </Row>
          <Row label="切换浅色 / 深色">
            <span className="set-keys">
              <kbd>Ctrl</kbd>
              <kbd>L</kbd>
            </span>
          </Row>
          <Row label="显示 / 隐藏区域编号">
            <span className="set-keys">
              <kbd>Shift</kbd>
              <kbd>R</kbd>
            </span>
          </Row>
          <Row label="关闭浮层 / 弹窗">
            <kbd>Esc</kbd>
          </Row>
          <div className="set-note">
            <code>F5</code> 刷新仓库、<code>↑↓</code> 上下条提交。
          </div>
        </>
      );
    }

    /**
     * 是否渲染「浏览器数据目录」这一行。
     *
     * - Windows：后端给 `<data>/webview`（`init_webview_env` 把 WebView2 指过去），永远非空 → 永远显示；
     * - macOS：后端返回**空串** —— WKWebView 的数据目录由系统托管（`~/Library/WebKit/com.zgit.app` 一带），
     *   我们既不设置它，也不该凭空造一条路径让用户去找 → 整行不渲染；
     * - 加载中（`dataDir === null`）按平台预判，免得 mac 上先闪一行「读取中…」再消失。
     */
    const showWebviewPath = dataDir === null ? PLATFORM === 'windows' : dataDir.webviewPath !== '';

    return (
      <>
        <Row label="版本">
          <span className="set-v">泽吉 v{version || '—'}</span>
          {/*
            自动更新入口：清单与载荷都在 GitHub Releases 上，Rust 侧发 HTTPS。
            查到新版本时按钮改成「更新到 vX」——点了才走确认弹窗，
            程序不会在用户不知情的时候自己重启。
          */}
          <button
            className="btn"
            type="button"
            disabled={checking}
            {...tip({ title: '检查更新', desc: '从 GitHub Releases 取最新版本' })}
            onClick={() => {
              void checkUpdate();
            }}
          >
            {update === null
              ? checking
                ? '检查中…'
                : '检查更新'
              : `更新到 v${update.version}`}
          </button>
        </Row>
        {update !== null && update.notes !== '' ? (
          <div className="set-hint">发版说明：{update.notes}</div>
        ) : null}
        <Row label="更新来源">
          <span className="set-v">GitHub Releases · tt22yui/zgit</span>
        </Row>
        <Row label="设置存放">
          <span className="set-v">localStorage · zgit.prefs.v1</span>
        </Row>

        {/* 便携模式：数据目录（Windows 可写时是 exe 同级 data/，否则回退系统目录） */}
        <Row label="数据目录">
          <span className="set-path" {...tip(dataDir?.path ?? '')}>
            {dataDir === null ? '读取中…' : dataDir.path}
          </span>
          {/*
           * 只在 Windows 上打「回退」标：mac 的 `portable` 恒为 false，但那是**设计中的固定位置**
           * （`~/Library/Application Support/zgit`），不是「程序目录不可写只好退回系统目录」。
           * 文案与 tooltip 都是 Windows 口径，mac 上一条都不该出现。
           */}
          {dataDir !== null && !dataDir.portable && PLATFORM === 'windows' ? (
            <span
              className="set-tag"
              {...tip(dataDir.fallbackReason ?? '程序目录不可写，已回退到系统目录')}
            >
              (回退到系统目录)
            </span>
          ) : null}
          <button
            className="btn"
            type="button"
            disabled={dataDir === null}
            {...tip({ title: '打开数据目录', desc: '偏好设置、日志都落在这里' })}
            onClick={() => {
              void openDataDir();
            }}
          >
            打开目录
          </button>
        </Row>

        {/* 浏览器的用户数据（Windows 上是 localStorage 真正落盘的地方） */}
        {showWebviewPath ? (
          <Row label="浏览器数据目录">
            <span className="set-path" {...tip(dataDir?.webviewPath ?? '')}>
              {dataDir === null ? '读取中…' : dataDir.webviewPath}
            </span>
          </Row>
        ) : null}

        {/* 日志级别：正式版默认关闭，用户主动开才落盘（立刻生效，不用重启） */}
        <Row label="日志级别">
          <Seg
            value={logLevel}
            options={[
              { v: 'off', t: '关闭' },
              { v: 'error', t: '仅错误' },
              { v: 'info', t: '标准' },
              { v: 'debug', t: '详细' },
            ]}
            onChange={(next) => {
              setLogLevelState(next);
              void ipc.setLogLevel(next).catch((e) => {
                pushToast('error', '切换日志级别失败', errorText(e));
              });
            }}
          />
          <span className="set-v">
            {logLevel === 'off'
              ? '不写日志文件'
              : logLevel === 'debug'
                ? '含每条 git 命令的耗时，文件增长较快'
                : '记录启动与慢命令'}
          </span>
        </Row>

        {/* 日志：用户报问题时让他点这里，把 zgit.log 发过来 */}
        <Row label="日志目录">
          <span className="set-path" {...tip(dataDir?.logPath ?? '')}>
            {dataDir === null ? '读取中…' : dataDir.logPath}
          </span>
          <button
            className="btn"
            type="button"
            disabled={dataDir === null}
            {...tip({ title: '打开日志目录', desc: '出问题时要看的那份 zgit.log' })}
            onClick={() => {
              void openLogDir();
            }}
          >
            打开目录
          </button>
        </Row>

        <div className="set-note">
          {dataDir !== null && dataDir.portable
            ? '便携模式：prefs.json 与前端设置在 exe 同级的 data/ 下，拷走整个程序目录即带走全部数据。'
            : PLATFORM === 'mac'
              ? 'prefs.json 与前端设置都在上面的目录里（macOS 固定在 ~/Library/Application Support/zgit）。'
              : 'prefs.json 与前端设置都在上面的目录里；程序目录不可写时才会回退到系统目录。'}
        </div>
        <Row label="说明文档">
          <span className="set-v">docs/</span>
        </Row>
      </>
    );
  };

  return (
    <div className="modal modal-set">
      <div className="modal-h">
        设置<span className="sub">改完立即生效，记在这台机器上</span>
        {/*
         * 右上角关闭键（v0.3.8）：与「完成」同一个出口，只是挪到眼睛最先找的位置。
         * Esc 本来就能关（`useShortcuts` 的 overlay 分支），这颗键只是把「怎么退出」
         * 从底部一行字里搬到标题旁边 —— 不新增任何状态，`setOverlay(null)` 与原路径一致。
         * 样式只在 `.modal-set` 作用域内（见 `styles.css`），其它弹窗没有这颗键。
         */}
        <button
          className="modal-x"
          type="button"
          aria-label="关闭"
          {...tip('关闭')}
          onClick={() => {
            setOverlay(null);
          }}
        >
          <IconClose />
        </button>
      </div>
      <div className="set-wrap">
        <nav className="set-nav">
          {SECTIONS.map((item) => (
            <button
              key={item.key}
              className={`set-nav-item ${section === item.key ? 'is-on' : ''}`}
              type="button"
              data-sec={item.key}
              onClick={() => {
                setSection(item.key);
              }}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <div className="set-pane">{pane()}</div>
      </div>
      <div className="modal-f">
        {/* v0.3.8：「恢复默认」推到最左，与右端的「完成」分列两端（见 `.modal-set .set-reset`） */}
        <button
          className="btn set-reset"
          type="button"
          onClick={() => {
            resetPrefs();
          }}
        >
          恢复默认
        </button>
        <button
          className="btn primary"
          type="button"
          onClick={() => {
            setOverlay(null);
          }}
        >
          完成
        </button>
      </div>
    </div>
  );
}
