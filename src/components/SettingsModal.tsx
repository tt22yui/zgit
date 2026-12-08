/**
 * 设置弹窗（v0.3 T13 / S-01~S-06，替代一期的「快捷键帮助」弹窗）。
 *
 * 左分组右内容（按同类客户端布局）：`外观 / 列表 / 提交 / 工具 / Git / 快捷键 / 关于`。
 * - 切分组只重渲右侧（`section` 是组件局部 state，不必进 store）；
 * - 每一项改动**当场生效 + 当场写盘**（`setPref` 内部完成）；
 * - 「恢复默认」全部回默认 + toast；
 * - 首页尺寸按 R-7 的口径：宽 780、左列 168、内容区 `min-height 432 / max-height 66vh`、底部常驻。
 *
 * 账号（署名 / 各站点凭据）已经不在这里：它是标题栏那颗账号键打开的**独立弹窗**
 * （`components/AccountModal.tsx` → `Overlay{kind:'account'}`），理由见那个文件的头注释。
 * 这一页因此只剩七组，「装好就不动」的偏好与「会反复回访」的账号分开。
 */
import { useEffect, useState, type ReactElement, type ReactNode } from 'react';

import { AppError, errorText } from '../lib/err';
import { pickFile } from '../lib/folder';
import * as ipc from '../lib/ipc';
import { PLATFORM } from '../lib/platform';
import {
  CUSTOM_KEY,
  candidatesOf,
  defaultPathOf,
  isCustomKey,
  probeKey,
  probeRequest,
  probedPath,
  toolInstalled,
  toolList,
  type ToolKind,
  type ToolProbeMap,
} from '../lib/tools';
import type { LogLevel } from '../lib/types';
import { useAppStore, type SettingsSection } from '../store';
import { IconClose } from './Icons';
import { Select, type SelectOption } from './Select';
import { tip, tipIcon } from './Tooltip';

/** 分组键（v0.3.9：类型搬到 store.ts 的 `SettingsSection`，`Overlay.section` 也用它）。 */
type Section = SettingsSection;

/** 七个分组（顺序即左侧导航顺序）。 */
const SECTIONS: { key: Section; label: string }[] = [
  { key: 'appearance', label: '外观' },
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
 * 「工具」页的一行（v1.3）：标题 + 一句「这项管什么」+ 下拉 chip，**自定义档**才多出路径行。
 *
 * 为什么整行收成一个组件：三组（编辑器 / 资源管理器 / Shell）除了文案与数据源之外
 * 完全同构。散在 `pane()` 里写三遍的话，「未找到」「一个都没探到」「自定义 + 空路径」
 * 这三个边缘态就要各写三次 —— 那正是上一版三个输入框排成一堵墙的根因。
 *
 * 「预设不显示路径」是这一版的核心取舍：预设的语义就是「用它装在该在的地方」，
 * 所以路径不可改也不常显；要看它到底指向哪个 exe，把下拉展开（每项的第二行就是路径）。
 */
function ToolRow({
  label,
  action,
  emptyText,
  options,
  value,
  path,
  pathPlaceholder,
  hint,
  custom,
  gone,
  noneFound,
  onPick,
  onPath,
  onBrowse,
}: {
  label: string;
  /** 第二行：这一项决定哪个动作（「用编辑器打开」） */
  action: string;
  /** 本机一个预设都没探到时的第二行（实话，不留空） */
  emptyText: string;
  options: SelectOption[];
  value: string;
  path: string;
  pathPlaceholder: string;
  hint: ReactNode;
  custom: boolean;
  /** 当前选的预设**现在**探不到（程序被卸了 / 挪走了） */
  gone: boolean;
  noneFound: boolean;
  onPick: (key: string) => void;
  onPath: (next: string) => void;
  onBrowse: () => void;
}): ReactElement {
  // 自定义档但还没填路径：描边转警示色 + 一行说明，**不拦「完成」** ——
  // 后端对空路径本来就是「交给系统默认」，拦住反而让用户以为这项坏了。
  const emptyPath = custom && path.trim() === '';
  return (
    <div className="set-trow">
      <div className="set-th">
        <div className="set-tt">
          <span className="set-tn">{label}</span>
          <span className={noneFound || gone ? 'set-td is-warn' : 'set-td'}>
            {noneFound ? emptyText : action}
          </span>
        </div>
        {gone ? <span className="set-gone">未找到</span> : null}
        <Select
          className="set-chip"
          ariaLabel={label}
          value={value}
          options={options}
          onChange={onPick}
        />
      </div>
      {custom ? (
        <>
          <div className="set-tedit">
            <input
              className={emptyPath ? 'set-input is-empty' : 'set-input'}
              type="text"
              value={path}
              placeholder={pathPlaceholder}
              spellCheck={false}
              autoComplete="off"
              aria-label={`${label}的路径`}
              onChange={(event) => {
                onPath(event.target.value);
              }}
            />
            <button className="btn" type="button" onClick={onBrowse}>
              选择…
            </button>
          </div>
          <div className="set-thint">{hint}</div>
          {emptyPath ? <div className="set-twarn">还没指定程序，这项会退回系统默认</div> : null}
        </>
      ) : null}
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
   * 自动更新（v0.4，v1.1.5 收窄为纯手动）。
   *
   * 版本号来自 Rust 的 `app_version`（编译期 `CARGO_PKG_VERSION`）；
   * 更新入口只剩这里：状态栏版本号改成纯展示、标题栏红点移除、启动也不再探测，
   * 用户不主动打开「关于」就完全不会被催更。
   *
   * 结论仍存在 `store.updateInfo`（下载进度弹窗等共用），但写入方只有本组件的「检查更新」。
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
        // 已是最新：必须清空 —— 旧结论会让按钮一直停在「更新到 vX」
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

  /**
   * 「工具」页的探测结果：`<kind>:<key>` → 命中的路径（`null` = 本机没装）。
   *
   * `null` 这个**初值有含义**：还不知道 → 三组照旧全列（`toolInstalled` 对 `null` 一律当真）。
   * 先按「全都有」渲染、探完再收窄，比先塌成空的再长回来稳当得多。
   */
  const [probes, setProbes] = useState<ToolProbeMap | null>(null);

  /**
   * 打开「工具」页时才探（懒加载），且只探一次。
   *
   * 为什么不跟弹窗一起探：设置页默认停在「外观」，多数人不会进「工具」；
   * 这一页要 stat 十几条路径，没必要为一次没打开的页面付钱。
   */
  useEffect(() => {
    if (section !== 'tools' || probes !== null) {
      return;
    }
    let alive = true;
    void ipc
      .probeTools(probeRequest())
      .then((rows) => {
        if (!alive || !Array.isArray(rows) || rows.length === 0) {
          return;
        }
        const map: ToolProbeMap = {};
        for (const row of rows) {
          map[probeKey(row.kind as ToolKind, row.key)] = row.path === '' ? null : row.path;
        }
        setProbes(map);
      })
      /*
       * 探失败就停在 `null`（= 全列）。这里**不能**塞一个空表：
       * 那等于宣称「你一个都没装」，三个下拉会全部塌成「选择程序」——
       * 一次 IPC 抖动换来一个看起来像坏了设置页，不值。
       */
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [section, probes]);

  /**
   * 换工具下拉（v1.3 语义）。
   *
   * - 选**预设** → 写 key，并把路径设成该程序**探到的实际位置**（探不到时退回表里的默认值）；
   * - 选**自定义** → 只写 key，**不动路径**：起点就是刚才那个程序的路径，
   *   用户就地改成便携版（`...\CodeBuddy\CodeBuddy.exe`）比重新挑一次文件省事。
   *   这是刻意的取舍 —— 清空看似更「干净」，却让最常见的那条路径多两步。
   */
  const pickProgram = (kind: ToolKind, next: string): void => {
    if (isCustomKey(next)) {
      if (kind === 'editor') {
        setPref('editor', CUSTOM_KEY);
      } else if (kind === 'filesMgr') {
        setPref('filesMgr', CUSTOM_KEY);
      } else {
        setPref('shell', CUSTOM_KEY);
      }
      return;
    }
    const option = toolList(kind).find((item) => item.k === next);
    const path = option === undefined ? defaultPathOf(kind, next) : probedPath(probes, kind, option);
    if (kind === 'editor') {
      setPref('editor', next);
      setPref('editorPath', path);
      return;
    }
    if (kind === 'filesMgr') {
      setPref('filesMgr', next);
      setPref('filesMgrPath', path);
      return;
    }
    setPref('shell', next);
    setPref('shellPath', path);
  };

  /** 「选择…」→ 系统文件对话框；取消不改值（S-04）。 */
  const chooseProgram = async (kind: ToolKind): Promise<void> => {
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

  /**
   * 右侧内容区。
   *
   * ⚠️ 这个函数**没有兜底分支**：`about` 是末尾那个裸 `return`，不是
   * `if (section === 'about')`。所以「`SECTIONS` / `SettingsSection` 里加了新分组，
   * 这里忘了加分支」不会报错也不会崩 —— 用户点进新分组会**静默看到「关于」页**
   * （数据目录、日志级别、版本号），看起来像点错了。
   *
   * 新增分组时两处一起改：`SECTIONS` 加一项 + 这里加一条 `if`，并且**加在
   * `about` 那个裸 return 之前**。删分组则两处一起删 —— 只删 `if`、留着 `SECTIONS`
   * 那一项的话，用户点进去会看到「关于」页，而界面上一句提示都没有。
   */
  const pane = (): ReactElement => {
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
          </div>
        </>
      );
    }

    if (section === 'tools') {
      /*
       * v1.3「工具」页：一张分组的列表，三行同构；**路径只在自定义档出现**。
       *
       * 两条规则来自维护者的明确要求：
       * 1. 每个下拉的末尾有「自定义…」—— 装在别处 / 绿色版的人有出口；
       * 2. 除「自定义」以外的项**不能改路径** —— 预设的语义就是「用它装在该在的地方」。
       *    所以预设态连输入框都不渲染（不是置灰）：置灰的框仍然在说「这里能改」。
       *
       * 第三个约束是这一版才补的：下拉**只列本机探测到的程序**
       * （`probe_tools`，见 `lib/tools.ts::probeRequest`），没装的不出现。
       */
      const isMac = PLATFORM === 'mac';
      /** 当前值 + 当前路径（三组各取各的字段）。 */
      const currentOf = (kind: ToolKind): { key: string; path: string } => {
        if (kind === 'editor') {
          return { key: prefs.editor, path: prefs.editorPath };
        }
        if (kind === 'filesMgr') {
          return { key: prefs.filesMgr, path: prefs.filesMgrPath };
        }
        return { key: prefs.shell, path: prefs.shellPath };
      };
      const setPath = (kind: ToolKind, next: string): void => {
        if (kind === 'editor') {
          setPref('editorPath', next);
          return;
        }
        if (kind === 'filesMgr') {
          setPref('filesMgrPath', next);
          return;
        }
        setPref('shellPath', next);
      };

      /**
       * 下拉里的项：**已装上的预设** + （当前值探不到时）**当前值本身** + 一句说明 + 「自定义…」。
       *
       * 当前值必须留住：程序被卸载 / 挪走之后把它滤掉，等于让用户的选择凭空消失，
       * chip 还会显示一个列表里不存在的名字 —— 那比「列出一个未找到的项」糟得多。
       */
      const optionsOf = (kind: ToolKind): SelectOption[] => {
        const { key } = currentOf(kind);
        const list = toolList(kind);
        const descOf = (option: (typeof list)[number]): string => {
          if (!toolInstalled(probes, kind, option)) {
            return `未找到 · ${probedPath(probes, kind, option) || '（没有默认路径）'}`;
          }
          return probedPath(probes, kind, option) || '交给系统（按文件关联打开）';
        };
        const out: SelectOption[] = list
          .filter((option) => toolInstalled(probes, kind, option))
          .map((option) => ({
            value: option.k,
            label: option.n,
            desc: descOf(option),
          }));
        const currentPreset = list.find((option) => option.k === key);
        if (currentPreset !== undefined && !toolInstalled(probes, kind, currentPreset)) {
          out.push({
            value: currentPreset.k,
            label: currentPreset.n,
            desc: descOf(currentPreset),
            descWarn: true,
          });
        }
        out.push({
          value: '',
          label: '只列出本机探测到的程序。装了却没出现，用下面的「自定义…」直接指定。',
          note: true,
        });
        out.push({ value: CUSTOM_KEY, label: '自定义…', chip: '自定义', sep: true });
        return out;
      };

      /** 本机一个预设都没探到（= 只剩「系统默认程序」这一档）。 */
      const noneFound = (kind: ToolKind): boolean =>
        probes !== null &&
        !toolList(kind).some(
          (option) => candidatesOf(option).length > 0 && toolInstalled(probes, kind, option),
        );

      return (
        <>
          <div className="set-note" style={{ margin: '0 0 10px' }}>
            这三项分别决定 B 区「打开目录」「打开终端」「用编辑器打开」实际拉起的程序。
          </div>
          <div className="set-tgroup">
            {(
              [
                { kind: 'editor' as const, label: '外部编辑器', action: '「用编辑器打开」', noun: '编辑器' },
                {
                  kind: 'filesMgr' as const,
                  // mac 上没有「资源管理器」这个概念，Finder 是文件管理器（Q-03）
                  label: isMac ? '外部文件管理器' : '外部资源管理器',
                  action: '「打开目录」',
                  noun: isMac ? '文件管理器' : '资源管理器',
                },
                {
                  kind: 'shell' as const,
                  label: isMac ? '终端程序' : 'Shell',
                  action: '「打开终端」',
                  noun: isMac ? '终端' : 'Shell',
                },
              ] satisfies { kind: ToolKind; label: string; action: string; noun: string }[]
            ).map((row) => {
              const { key, path } = currentOf(row.kind);
              const custom = isCustomKey(key);
              const preset = toolList(row.kind).find((option) => option.k === key);
              return (
                <ToolRow
                  key={row.kind}
                  label={row.label}
                  action={row.action}
                  emptyText={`没探到已安装的${row.noun} —— 用「自定义…」指一个`}
                  options={optionsOf(row.kind)}
                  value={key}
                  path={path}
                  pathPlaceholder={
                    isMac ? '留空 = 交给系统默认' : '粘贴完整路径，如 D:\\App\\编辑器\\editor.exe'
                  }
                  hint={
                    isMac ? (
                      <>
                        粘贴完整路径即可：可以是 <code>.app</code> 应用包（如{' '}
                        <code>/Applications/Sublime Text.app</code>）或可执行文件；留空 = 交给系统默认。
                      </>
                    ) : (
                      <>
                        粘贴完整路径即可；<code>%USER%</code> 启动时替换成当前用户名，
                        <code>%HOME%</code> 替换成用户主目录。
                      </>
                    )
                  }
                  custom={custom}
                  gone={preset !== undefined && !toolInstalled(probes, row.kind, preset)}
                  noneFound={noneFound(row.kind)}
                  onPick={(next) => {
                    pickProgram(row.kind, next);
                  }}
                  onPath={(next) => {
                    setPath(row.kind, next);
                  }}
                  onBrowse={() => {
                    void chooseProgram(row.kind);
                  }}
                />
              );
            })}
          </div>
        </>
      );
    }

    if (section === 'git') {
      const keyEmpty = keyDraft.trim() === '';
      return (
        <>
          {/* 这一分组是「应用能不能用」的前置条件：Git 安装位置与 SSH 认证 */}
          <div className="set-note" style={{ margin: '0 0 14px' }}>
            这一页配置本机 Git 的安装位置与 SSH 认证。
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
