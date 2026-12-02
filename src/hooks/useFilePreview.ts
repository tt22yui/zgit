/**
 * 文件内容预览的取数 hook（v0.3.1）。
 *
 * 三件事必须由它统一处理，否则「点得快一点」就会看到错的内容：
 * 1. **竞态守卫**（`seq`）：连续点 A → B → C 时，A 的响应可能最后才回来；
 *    只认「最后一次请求」的结果；
 * 2. **卸载丢弃**（`alive`）：组件已经卸载（切标签 / 收起详情）后迟到的 setState
 *    在 React 19 里不再报警，但会把内存里的旧数据留在闭包里 —— 一律丢弃更干净；
 * 3. **`rev` 级联**：`repo + path + staged + rev` 一起当依赖，任何一项变化都重新请求
 *    （`rev` 是 store 的 `previewRev`，暂存 / 放弃 / 提交 / 重置之后 +1）。
 *
 * `repo === null`（还没打开仓库 / 空态）时**不发请求**：那种情况下路径没有任何意义。
 */
import { useEffect, useRef, useState } from 'react';

import { AppError, errorText } from '../lib/err';
import * as ipc from '../lib/ipc';
import type { FilePreview } from '../lib/types';

export interface FilePreviewState {
  /** 正在读（首帧与每次重取都是 true） */
  loading: boolean;
  preview: FilePreview | null;
  /** 传输层 / 仓库路径错误（「读不出来」不走这里 —— 那是 `preview.kind === 'blocked'`） */
  error: string | null;
}

/**
 * 读一个文件的内容预览。
 *
 * @param repo 仓库根路径；`null` = 没有仓库，不发请求
 * @param path 仓库相对路径
 * @param staged `true` 读 index 里的那份，`false` 读工作区
 * @param rev 重取信号（store 的 `previewRev`）
 */
export function useFilePreview(
  repo: string | null,
  path: string,
  staged: boolean,
  rev: number,
): FilePreviewState {
  const [state, setState] = useState<FilePreviewState>({
    loading: repo !== null,
    preview: null,
    error: null,
  });
  /** 请求序号：只有最后一次发出的请求能写回状态 */
  const seqRef = useRef(0);

  useEffect(() => {
    if (repo === null || path === '') {
      setState({ loading: false, preview: null, error: null });
      return;
    }
    let alive = true;
    seqRef.current += 1;
    const seq = seqRef.current;
    setState({ loading: true, preview: null, error: null });
    void ipc
      .readFilePreview(repo, path, staged)
      .then((preview) => {
        if (!alive || seq !== seqRef.current) {
          return;
        }
        setState({ loading: false, preview, error: null });
      })
      .catch((error: unknown) => {
        if (!alive || seq !== seqRef.current) {
          return;
        }
        const normalized =
          error instanceof AppError
            ? error
            : new AppError('GIT_FAILED', '读取预览失败', String(error));
        setState({ loading: false, preview: null, error: errorText(normalized) });
      });
    return () => {
      alive = false;
    };
  }, [repo, path, staged, rev]);

  return state;
}
