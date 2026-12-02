/**
 * 标签（repo tab）的两个输入弹窗（v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 设置别名（ALS-01 / ALS-02）与新建分组并移入（GRP-01）。两者都从标签右键菜单
 * 打开、都只有一个输入框、都按**码点**裁长度（不是 `maxlength` 的 UTF-16 码元）。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';

import { baseName } from '../../lib/paths';
import { limitChars, MAX_ALIAS_CHARS, MAX_GROUP_CHARS } from '../../lib/tabs';
import { useAppStore } from '../../store';
import { ModalShell } from './shell';

/* ==================== v0.9：标签别名 / 新建分组（右键菜单） ==================== */

/**
 * 设置别名（ALS-01 / ALS-02）。
 *
 * 三条规则来自 PRD 4.2，都在这里落地：
 * - 预填「别名 → 仓库名 / 目录名」并**全选**（用户多半是来改的，直接输入覆盖最省事）。
 *   v0.3.18 起不再只预填别名：没设过别名时输入框里带出仓库名（`meta.name`，未加载的标签
 *   退到路径末段），这样「想缩短一个很长的名字」只要删几个字，不用从空白开始敲；
 * - `maxLength = 20`（**硬限制**，打字到不了第 21 个字符，不弹错误）；
 * - 空串 / 纯空格保存 = **删除别名**（回落目录名，ALS-03），由 `setAlias` 归一化成 null，
 *   所以这里不需要区分「新增」与「清空」两条路径。**值等于预填的默认名也按「删除」处理**：
 *   存一个和默认名一字不差的别名，等于没起别名，却会白白多出一条 prefs 记录。
 *
 * Esc 取消：`ModalHost` 没有全局 Esc（各弹窗自己管），这里在输入框上处理即可 ——
 * 弹窗里唯一的输入焦点就是它。
 */
export function TabAliasModal({ path }: { path: string }): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const setAlias = useAppStore((state) => state.setAlias);
  const meta = useAppStore((state) => state.tabMeta[path]);

  /** 默认名（别名清掉之后标签上显示的那个）：仓库名优先，未加载的标签退到路径末段。 */
  const fallback = meta?.name ?? baseName(path);

  const [value, setValue] = useState(meta?.alias ?? fallback);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const save = (): void => {
    const text = value.trim();
    // `null` / 空串 / 等于默认名三者等价（都是「没有自定义别名」），归一化交给 store
    setAlias(path, text === '' || text === fallback ? null : value);
    setOverlay(null);
  };

  return (
    <ModalShell
      region="tab-alias"
      title="设置别名"
      sub={path}
      footer={
        <>
          <button
            className="btn"
            type="button"
            onClick={() => {
              setOverlay(null);
            }}
          >
            取消
          </button>
          <button
            className="btn primary"
            type="button"
            onClick={() => {
              save();
            }}
          >
            保存
          </button>
        </>
      }
    >
      <input
        ref={inputRef}
        type="text"
        value={value}
        /*
         * 不用 `maxLength`：HTML 的 maxlength 按 **UTF-16 码元**计数，一个 emoji 占 2，
         * 20 的上限实际只能输 10 个 emoji；而 `normalizeAlias` 是按**码点**截 20 的。
         * 改成在 onChange 里按码点裁，两端口径才一致（ALS-02「输入框硬限制 20」）。
         */
        placeholder={fallback}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setValue(limitChars(event.target.value, MAX_ALIAS_CHARS));
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            save();
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            setOverlay(null);
          }
        }}
      />
      <div className="modal-note is-dim">
        <span className="modal-note-body">
          最多 20 个字符；留空并保存等于删除别名，标签会回到目录名。
        </span>
      </div>
    </ModalShell>
  );
}

/**
 * 新建分组并移入（GRP-01）。
 *
 * - `maxLength = 16`（PRD GRP-01①：1–16 字符）；
 * - 空名**不关闭**弹窗，只在下方提示 `请填写分组名`（关掉的话用户还得重新右键一遍）；
 * - 与现有分组同名（忽略大小写）不新建第二个：`createGroupAndMove` 内部会复用该分组
 *   并 toast「已移动到「xxx」」，弹窗这边只管关掉自己。
 */
export function TabGroupModal({ path }: { path: string }): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const createGroupAndMove = useAppStore((state) => state.createGroupAndMove);
  const groups = useAppStore((state) => state.groups);

  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const save = (): void => {
    if (value.trim() === '') {
      setError('请填写分组名');
      return;
    }
    createGroupAndMove(path, value);
    setOverlay(null);
  };

  return (
    <ModalShell
      region="tab-group"
      title="新建分组"
      sub="创建后这个标签会移动到该分组"
      footer={
        <>
          <button
            className="btn"
            type="button"
            onClick={() => {
              setOverlay(null);
            }}
          >
            取消
          </button>
          <button
            className="btn primary"
            type="button"
            onClick={() => {
              save();
            }}
          >
            创建并移入
          </button>
        </>
      }
    >
      <input
        ref={inputRef}
        type="text"
        value={value}
        /* 同别名：按码点裁 16，而不是让 `maxlength` 按 UTF-16 码元算（GRP-01①） */
        placeholder={groups.length > 0 ? `例如 ${groups[0]}` : '例如 前端'}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setValue(limitChars(event.target.value, MAX_GROUP_CHARS));
          setError('');
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            save();
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            setOverlay(null);
          }
        }}
      />
      <div className="err">{error}</div>
      {groups.length > 0 ? (
        <div className="modal-note is-dim">
          <span className="modal-note-body">
            已有的分组：{groups.join('、')}（填同名的会直接移进去，不会重复创建）
          </span>
        </div>
      ) : null}
    </ModalShell>
  );
}

/**
 * 重命名分组（2026-11-30，标签右键菜单的组头 ✎）。
 *
 * 与「新建分组」同一套外壳，差别只有三点：
 * - 输入框**预填当前组名并全选**（用户多半是来改的，直接打字覆盖）；
 * - 保存调 `renameGroup`：空名只提示、不关窗；撞名由 store **合并**（文案里说清楚，
 *   不在这里弹第二个确认 —— 分组的归类语义下，同名并存本来就不成立）；
 * - 组内标签数在副标题里给出来，让「改的是哪一组、会影响几张标签」一目了然。
 *
 * 长度仍按**码点**裁 16（`MAX_GROUP_CHARS`），不用 `maxlength` 的 UTF-16 码元 ——
 * 理由见 `limitChars` 与 `TabAliasModal` 的同一段注释。
 */
export function TabGroupRenameModal({ name, draft }: { name: string; draft?: string }): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const renameGroup = useAppStore((state) => state.renameGroup);
  const tabMeta = useAppStore((state) => state.tabMeta);
  const groups = useAppStore((state) => state.groups);

  const count = Object.values(tabMeta).filter(
    (meta) => meta.group !== null && meta.group.toLowerCase() === name.toLowerCase(),
  ).length;

  // `draft` 只在「合并确认点取消」回来时有值：把用户刚打的名字填回去（同样全选，好改）
  const [value, setValue] = useState(draft ?? name);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const save = (): void => {
    const next = limitChars(value.trim(), MAX_GROUP_CHARS);
    if (next === '') {
      setError('请填写分组名');
      return;
    }
    /*
     * 撞名先问一句（2026-11-30，与原型口径一致）：合并会把两个组的标签并到一起、
     * 源分组随即消失，虽然标签不会被关，但要再拆回去得手动一张张移。
     * 这里只负责把「目标是谁」写进 overlay，真正的合并仍由 `renameGroup` 完成 ——
     * 弹窗不直接调 store 的业务动作，路由与文案留在 `confirmRoutes`。
     */
    const duplicate = groups.find(
      (item) => item.toLowerCase() !== name.toLowerCase() && item.toLowerCase() === next.toLowerCase(),
    );
    if (duplicate !== undefined) {
      setOverlay({ kind: 'confirmMergeGroup', from: name, to: duplicate, draft: next });
      return;
    }
    renameGroup(name, value);
    setOverlay(null);
  };

  return (
    <ModalShell
      region="tab-group-rename"
      title="重命名分组"
      sub={`「${name}」· ${count} 个标签`}
      footer={
        <>
          <button
            className="btn"
            type="button"
            onClick={() => {
              setOverlay(null);
            }}
          >
            取消
          </button>
          <button
            className="btn primary"
            type="button"
            onClick={() => {
              save();
            }}
          >
            保存
          </button>
        </>
      }
    >
      <input
        ref={inputRef}
        type="text"
        value={value}
        aria-label="新分组名"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setValue(limitChars(event.target.value, MAX_GROUP_CHARS));
          setError('');
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            save();
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            setOverlay(null);
          }
        }}
      />
      <div className="err">{error}</div>
      <div className="modal-note is-dim">
        <span className="modal-note-body">
          最多 16 个字符；改完这一组的所有标签会一起跟着改名。填已有分组名会先问一句是否合并。
        </span>
      </div>
    </ModalShell>
  );
}
