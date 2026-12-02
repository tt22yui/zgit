/**
 * 应用内比对浮层（P0-6 降级路径 / AC-10）。
 *
 * 当 `open_diff_window` 返回 `windowOpened=false`（WebView2 建窗失败）时，
 * store 把 payload 放进 `diffFloat`，这里用**同一个 `DiffColumns`** 渲染，
 * 视觉与独立窗口一致（`.float-win` 对齐原型 `openFloatWindow`）。
 *
 * 为什么**没有标签条**（刻意取舍，不是漏做）：
 * 浮层是独立窗口创建失败时的兜底，一次只展示刚点的那一份 diff（`diffFloat` 是单值），
 * 而且它活在主窗口里——主窗口已经有自己的标签栏与页面结构，再嵌一层页签会让
 * 「这是临时降级」的信号消失。要同时看多个文件，请让独立对比窗口正常打开（它才有标签页）。
 *
 * 关闭方式：右上角 ×、`Esc`、点击遮罩外侧。
 */
import { useEffect, type ReactElement } from 'react';

import { usePresence } from '../hooks/usePresence';
import * as ipc from '../lib/ipc';
import { useAppStore } from '../store';
import { DiffColumns } from './DiffColumns';
import { IconClose } from './Icons';
import { tipIcon } from './Tooltip';

export function FloatDiff(): ReactElement | null {
  const payloadValue = useAppStore((state) => state.diffFloat);
  const repo = useAppStore((state) => state.repo);
  const closeDiffFloat = useAppStore((state) => state.closeDiffFloat);
  // 关闭时先留在屏上跑完退场（见 hooks/usePresence）
  const { value: payload, closing } = usePresence(payloadValue);

  useEffect(() => {
    if (payload === null) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeDiffFloat();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [payload, closeDiffFloat]);

  if (payload === null) {
    return null;
  }

  const openFolder = (): void => {
    if (repo === null) {
      return;
    }
    void ipc.openInShell(repo.path, 'dir').catch((e: unknown) => {
      console.warn('[zgit] 打开目录失败', e);
    });
  };

  return (
    <div
      className={closing ? 'float-mask is-closing' : 'float-mask'}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeDiffFloat();
        }
      }}
    >
      <div className="float-win" role="dialog" aria-label="文件比对">
        <header className="fw-bar">
          <span className="p">{payload.path}</span>
          <span className="ctx">{payload.contextLabel}</span>
          <button className="fw-x" type="button" {...tipIcon({ title: '关闭', desc: 'Esc' }, '关闭比对浮层')} onClick={closeDiffFloat}>
            <IconClose />
          </button>
        </header>
        <div className="fw-body">
          <DiffColumns payload={payload} onOpenFolder={openFolder} />
        </div>
      </div>
    </div>
  );
}
