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
 *
 * ## 分组（v0.3.20）
 *
 * 「克隆到」之后多一个 `.field`：把这次克隆出来的仓库**直接放进**某个标签分组。
 *
 * - 已有分组时：一行自绘下拉（首项恒为「不分组」），下面一行「＋ 新建分组…」；
 * - **一个分组都没有**时不画下拉（空选择器只是噪音），只留一行「＋ 新建分组并放进去」；
 * - 点建组入口 → **就地**把那一行换成输入行（不弹第二个对话框、不关弹窗）：
 *   回车 = 确定、Esc = 取消。确定后下拉的值变成新组名，但**先不落 store** ——
 *   克隆失败不该在标签条上留下一个空分组，登记发生在 `store.addTab` 里；
 * - 默认恒为「不分组」，**不记忆上次选择**。
 */
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from 'react';

import { pickFolder } from '../lib/folder';
import { errorDetail, errorInfoOf, errorText } from '../lib/err';
import { remoteAllowed, remoteHint } from '../lib/cloneUrl';
import { PLATFORM, type Platform } from '../lib/platform';
import { MAX_SESSION_TABS } from '../lib/session';
import { GROUP_COLORS, MAX_GROUPS, normalizeTabGroup, sameGroupName } from '../lib/tabs';
import { useAppStore } from '../store';
import { IconWarn } from './Icons';
import { Select } from './Select';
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

export function CloneModal(): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const cloneRepo = useAppStore((state) => state.cloneRepo);
  const busy = useAppStore((state) => state.busy);
  const groups = useAppStore((state) => state.groups);
  /*
   * 标签满员 = 克隆完也没有标签装它。正常路径上 `openCloneDialog` 已经不开框；
   * 这里再拦一次是为了「框已经开着、标签数在别处变了」的窗口，以及认证回来重开的场景。
   */
  const tabsFull = useAppStore((state) => state.openTabs.length >= MAX_SESSION_TABS);
  const capacityNote = `最多同时打开 ${MAX_SESSION_TABS} 个仓库：先关掉一个标签再克隆`;

  /*
   * 懒初始化：默认值只算一次，挂载后用户改过的内容不会被后面几次 store 更新覆盖回去。
   *
   * 没有「回程票」这回事了（v1.2.x）：认证失败后凭据存好会**直接开始克隆**，
   * 不会再弹一次这个框让用户重填。
   */
  const [dir, setDir] = useState(
    () => parentDirOf(useAppStore.getState().recentRepos[0]?.path ?? ''),
  );
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  /** 目标目录非空 → 停下来问一次，而不是直接失败（`TARGET_NOT_EMPTY` 不是终态） */
  const [nonEmpty, setNonEmpty] = useState(false);
  /**
   * 分组（v0.3.20）：`''` = 不分组（**默认值，不记忆上次选择**）。
   *
   * 下一次打开克隆框仍然是 `''`。
   */
  const [group, setGroup] = useState('');
  /** 建组输入行是否展开（就地展开，不弹第二个对话框） */
  const [newOpen, setNewOpen] = useState(false);
  /** 建组输入框的内容（点开入口时带上当前选中的组名，方便「建一个差不多的」） */
  const [draft, setDraft] = useState('');
  const urlRef = useRef<HTMLInputElement | null>(null);
  const groupInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    urlRef.current?.focus();
  }, []);

  /** 展开输入行就把焦点送进去：用户刚点的是「新建」，下一步一定是打字 */
  useEffect(() => {
    if (newOpen) {
      groupInputRef.current?.focus();
    }
  }, [newOpen]);

  const name = repoNameFromUrl(url);
  const target = cloneTargetPath(dir, name);

  /** 克隆进行中：下拉与建组入口都要停手（此时改分组没有意义，落库也来不及） */
  const cloning = submitting || busy?.kind === 'clone';
  /** 分组已到上限：入口禁用，tooltip 说明为什么 */
  const groupFull = groups.length >= MAX_GROUPS;

  /**
   * 下拉的**当前值**：把状态里的拼写换成登记过的那一份。
   *
   * 登记忽略大小写（`sameGroupName`），而 `Select` 的 value 匹配是逐个 `===`。
   * 用户刚新建的名字可能是 `work`、登记的是 `Work` —— 不换的话
   * `value` 在 `options` 里找不到，按钮会退化成「请选择」（明明有值却显示没值）。
   * 提交时仍交给 `normalizeTabGroup` 收敛，这里只是让**显示**与登记一致。
   */
  const groupCurrent =
    group === ''
      ? ''
      : (groups.find((registered) => sameGroupName(registered, group)) ?? group);

  /*
   * 下拉选项：首项恒为「不分组」，其余按 `groups` 的登记顺序排（顺序 = 创建顺序，
   * 与标签条上的色号 `index % 6` 同源，所以色标在菜单里和标签条上是同一个颜色）。
   *
   * 第三段是**本地临时项**：用户刚在弹窗里新建、还没登记进 store 的组。没有它的话，
   * 下拉显示不出这个名字（`value` 不在 `options` 里 → 退化成「请选择」），
   * 看起来像「建组没成功」。
   * 判据用 `sameGroupName` 而不是 `groups.includes`：登记是忽略大小写的，
   * 用 `includes` 会在菜单里排出 `Work` 与 `work` 两行同义分组。
   */
  const groupOptions = [
    { value: '', label: '不分组' },
    ...groups.map((groupName, index) => ({
      value: groupName,
      label: groupName,
      swatch: `var(--tag-g${index % GROUP_COLORS})`,
    })),
    ...(group !== '' && !groups.some((registered) => sameGroupName(registered, group))
      ? [
          {
            value: group,
            label: group,
            swatch: `var(--tag-g${groups.length % GROUP_COLORS})`,
          },
        ]
      : []),
  ];

  /** 点「＋ 新建分组…」：就地展开输入行，并把当前选择带进输入框 */
  const openGroupInput = (): void => {
    setNewOpen(true);
    setDraft(group);
  };

  /** 「取消」：收起输入行，下拉的值保持原样（用户只是改主意了） */
  const cancelGroup = (): void => {
    setNewOpen(false);
    setDraft('');
  };

  /**
   * 输入框里的名字 → 归一化后的组名（`null` = 空名字 / 已满 24 组，都不该生效）。
   *
   * `normalizeTabGroup` 会 trim、截 16 字、忽略大小写匹配已有分组（命中就用登记的拼写）。
   * 副本 `next` 只是为了让「满 24 组」返回 `null` 时不污染真 `groups` —— 真正的登记
   * 发生在 `store.addTab`（克隆成功那一刻），这样克隆失败不会留下空分组。
   */
  const resolveDraft = (): string | null => {
    if (draft.trim() === '') {
      return null;
    }
    return normalizeTabGroup(draft, [...groups]);
  };

  /** 「确定」：收下名字、收起输入行（下拉的值立刻变成它） */
  const confirmGroup = (): void => {
    const picked = resolveDraft();
    if (picked === null) {
      // 空名字（按钮本来已禁用）/ 到上限：兜底，别把无效值塞进下拉
      return;
    }
    setGroup(picked);
    setNewOpen(false);
    setDraft('');
  };

  /**
   * 输入行里的回车 / Esc：只作用于这一行，别把 Esc 泄露给「关闭弹窗」。
   *
   * 输入法（微软拼音 / 搜狗）组字时按 Enter 是「上屏」、按 Esc 是「取消候选」，
   * 两者都不该被当成「确定 / 取消建组」。但 **Esc 的 `stopPropagation` 必须先做**：
   * 组字中提前 return 的话，这次 keydown 会冒到 `useShortcuts` 的 window 监听上，
   * 整个克隆框被关掉 —— 用户填好的地址与父目录一起丢，比「取消建组」严重得多。
   *
   * 所以顺序是：Esc 先拦（无条件）→ 组字中只是不 `cancelGroup`（让输入法自己吞）→
   * 非组字才真的收起输入行。Enter 则反过来：组字中什么都不做。
   */
  const onGroupKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      /*
       * 必须拦住：`useShortcuts` 在 window 上监听 Esc 并关掉 overlay（见该文件「浮层菜单 →
       * 弹窗 → 输入框失焦」那段），不 stopPropagation 的话「取消建组」会连整个克隆框一起关掉。
       */
      event.stopPropagation();
      if (!event.nativeEvent.isComposing) {
        cancelGroup();
      }
      return;
    }
    /*
     * 输入法选词时按 Enter，WebView2 照样给 `key === 'Enter'`（`keyCode` 是 229），
     * `isComposing` 才是「这次按键属于输入法」的正解。不拦的话，没上屏的拼音会被当成
     * 组名提交（「zhongwen」直接变成组名）。与地址 / 父目录两个输入框同一条判据。
     */
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      confirmGroup();
    }
  };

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
    if (!remoteAllowed(remote)) {
      setError(remoteHint());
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
    /*
     * 容量检查放在所有输入校验之后、`cloneRepo` 之前。
     * 顺序有讲究：地址 / 目录都没填对时，先说那句话才有用；但**绝不能**跑完 `git clone`
     * 才说「标签满了」—— 那样仓库已经落到磁盘上，用户还得手动收拾。
     */
    if (tabsFull) {
      setError(capacityNote);
      return;
    }
    setError('');
    /*
     * 提交这一刻「真正生效的分组」。
     *
     * 输入行还开着、里面又已经打了名字时，按「用户就是想让这个名字生效」处理：否则打完
     * 名字直接点「开始克隆」，会**静默**按「不分组」克隆（名字白打了，仓库也没进组）。
     * 顺手把输入行收掉，让界面与真正提交的值一致 —— 失败留在弹窗里重试时也不会看错。
     */
    const picked = newOpen ? (resolveDraft() ?? group) : group;
    if (newOpen) {
      setNewOpen(false);
      setDraft('');
    }
    if (picked !== group) {
      setGroup(picked);
    }
    setSubmitting(true);
    const failure = await cloneRepo(remote, parent, {
      mergeNonEmpty,
      // `''` = 不分组；组名的登记交给 store（克隆成功才登记，失败不留空组）
      group: picked === '' ? null : picked,
    });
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
     * `prefill` 是「登录后自动克隆」的回程票：错误弹窗（overlay 单槽）会顶掉克隆框，
     * 用户填的地址 / 父目录 / 分组只在这一份上；凭据存好后 `errorModal` 直接拿它克隆。
     * 失败时也要带上（见 `errorModal.submitLogin`），否则第二次登录会退化成「只保存不克隆」。
     */
    if (failure.code === 'AUTH_REQUIRED' || failure.code === 'SSH_AUTH_REQUIRED') {
      setOverlay({
        kind: 'error',
        error: failure,
        path: parent,
        remoteUrl: remote,
        prefill: {
          url: remote,
          dir: parent,
          // 分组也一起带回去：让用户回来时不用重选一遍（`undefined` = 当时没选）
          group: picked === '' ? undefined : picked,
        },
      });
      return;
    }
    /*
     * v1.2.x：网络层失败**不把 stderr 原文糊进这行红字**。
     *
     * 用户遇到的就是这条：私有仓库克隆时 `OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0`
     * 占了小半个弹窗，读完只会以为「我没登录」。这行要说的是「去检查网络或代理」，
     * 原文留给设置里的日志（要深挖再去翻），弹窗本身只需要一句能行动的话。
     */
    if (failure.code === 'NETWORK') {
      const hint = errorInfoOf(failure).hint ?? '';
      setError([errorText(failure), hint].filter((text) => text !== '').join(' · '));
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
    /*
     * 输入法选词时的 Enter / Esc 不是「提交 / 关闭」：微软拼音上屏那一下同样给
     * `key === 'Enter'`（`keyCode` 229），照旧提交就会拿没上屏的拼音去克隆。
     * 与建组输入行用同一条判据（`isComposing`），三处输入框行为一致。
     */
    if (event.nativeEvent.isComposing) {
      return;
    }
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
        <span className="sub">从远端复制一份到本机，完事直接打开</span>
      </div>
      <div className="modal-b">
        <label className="field">
          <span className="field-k">仓库地址</span>
          <input
            ref={urlRef}
            id="cloneUrl"
            type="text"
            value={url}
            placeholder="https://github.com/user/repo.git"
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

        {/* 分组（v0.3.20）：0 个分组时不画空下拉，只留一行建组入口 */}
        <div className="field">
          <span className="field-k">分组（可选）</span>
          {/*
           * `group !== ''` 不能省：用户刚新建了一个组、store 里一个组都还没登记时，
           * 这就是「有值、但 `groups` 还是空」的合法状态。只看 `groups.length` 的话
           * 下拉不画，用户看不到刚建的名字，点「开始克隆」却真的进了那个组 ——
           * 他以为自己在「不分组」。
           */}
          {groups.length > 0 || group !== '' ? (
            <Select
              className="set-select clone-group-sel"
              ariaLabel="克隆后放进哪个分组"
              value={groupCurrent}
              options={groupOptions}
              onChange={setGroup}
              disabled={cloning}
            />
          ) : null}
          {newOpen ? (
            /* 就地换成输入行：不弹第二个对话框、不关弹窗（高度只差这一行） */
            <div className="field-row">
              <input
                ref={groupInputRef}
                id="cloneGroupName"
                type="text"
                value={draft}
                /*
                 * 按 **UTF-16 码元**计数，与 `normalizeTabGroup` 的「按码点截 16」差一点
                 * （一个 emoji 占 2 个码元）。这里只是别让输入框无限长，真正的截断在
                 * `normalizeTabGroup`，两处都做才既看得见上限又不会被截歪。
                 */
                maxLength={16}
                placeholder="新分组名（最多 16 字）"
                aria-label="新分组名"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setDraft(event.target.value);
                }}
                onKeyDown={onGroupKeyDown}
              />
              <button
                className="btn"
                type="button"
                /*
                 * `resolveDraft()` 为 `null` = 名字是空的（**或**已满 24 组登记不进去）。
                 * 后一种情况不置灰就是「能点、点了没反应」—— 用户只会以为按钮坏了。
                 */
                disabled={resolveDraft() === null || cloning}
                onClick={confirmGroup}
              >
                确定
              </button>
              <button className="btn" type="button" onClick={cancelGroup}>
                取消
              </button>
            </div>
          ) : (
            <button
              className="clone-group-new"
              type="button"
              disabled={groupFull || cloning}
              title={groupFull ? `最多 ${MAX_GROUPS} 个分组，先去掉一些再用` : undefined}
              onClick={openGroupInput}
            >
              {groups.length > 0 ? '＋ 新建分组…' : '＋ 新建分组并放进去'}
            </button>
          )}
        </div>

        {/* 目标目录非空时，这里换成一次明确的确认，而不是把错误甩在 `.err` 里 */}
        {nonEmpty ? (
          <div className="modal-note" data-region="clone-non-empty">
            <IconWarn />
            <span className="modal-note-body">
              <b>目标目录不是空的。</b>
              Git 不允许克隆到非空目录，但 泽吉 可以先拉到临时目录再合并进来：
              同名文件<b>保留你本地的版本</b>（之后会显示为「已修改」），其余补进来。
            </span>
          </div>
        ) : null}
        {/* 满员时把原因常驻在这里：按钮已被 disabled，光靠点击没反馈等于没解释 */}
        <div className="err">{tabsFull ? capacityNote : error}</div>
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
              disabled={submitting || busy?.kind === 'clone' || tabsFull}
              onClick={() => {
                void submit(true);
              }}
            >
              {submitting || busy?.kind === 'clone' ? '合并中…' : '仍然克隆'}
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
              disabled={submitting || busy?.kind === 'clone' || tabsFull}
              onClick={() => {
                void submit();
              }}
            >
              {submitting || busy?.kind === 'clone' ? '克隆中…' : '开始克隆'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
