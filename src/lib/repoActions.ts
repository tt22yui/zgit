/**
 * 「打开 / 新建仓库」两个入口的动作实现（加号菜单与起始界面共用，v0.8）。
 *
 * 为什么抽出来：这两段逻辑在 `RepoMenu` 和 `Guard`（起始界面）里各写过一遍，
 * 文案、toast、先-open-后问的顺序都是隐式约定 —— 两份一旦漂移，用户在两处点同一个
 * 名字会得到不同结果。现在只有一个实现，两个入口只负责长什么样。
 *
 * 两者都不返回值：结果全部通过 store（`repo` / `overlay`）和 toast 表达，
 * 调用方不需要知道成功与否。
 */
import { useAppStore } from '../store';
import { AppError, errorText } from './err';
import { pickFolder } from './folder';

/** 非 IPC 异常（例如对话框被系统拒绝）也要给出可读文案。 */
function describe(e: unknown): string {
  return e instanceof AppError ? errorText(e) : String(e);
}

/** 把「错误码 + stderr 原文」拼成一行 toast 副标题（空的一段直接丢掉）。 */
function detailOf(error: AppError): string {
  return [errorText(error), describe(error)].filter((text) => text !== '').join(' · ');
}

/**
 * 「打开仓库文件夹…」：选目录 → `open_repo`。
 *
 * 失败处理分两种情况：
 * - 当前**没有**仓库（起始界面）→ 什么都不做，`open_repo` 已经把 `repoError` 写进 store，
 *   起始界面会自己渲染成「不是 Git 仓库」并给出「在此处初始化仓库」；
 * - 当前**已有**仓库（加号菜单里换仓库）→ 必须 toast，否则界面不切、用户以为点了没反应。
 */
export async function pickAndOpenRepo(): Promise<void> {
  const store = useAppStore.getState();
  store.setOverlay(null);
  /*
   * 前置守卫：满员时**连目录选择器都不弹**。
   *
   * 之前只在 `addTab`（链路末端）判，用户选完目录、`open_repo` 也跑完才看到
   * 「最多同时打开 N 个仓库」—— 白操作一场。入口先问一次，代价是一次数组长度比较。
   */
  if (store.blockIfTabsFull()) {
    return;
  }
  try {
    const path = await pickFolder();
    if (path === null) {
      return;
    }
    const error = await store.openRepo(path);
    if (error !== null && useAppStore.getState().repo !== null) {
      /*
       * 选到不是仓库的目录 → 只提示，不再写 `lastPickPath` 去引导初始化。
       * 「打开」只做打开这一件事；想新建请走「新建仓库」入口。
       */
      if (error.code === 'NOT_A_REPO') {
        store.pushToast(
          'error',
          '这里不是 Git 仓库',
          '要在它上面开始 Git 仓库，请用「新建仓库（git init）」',
        );
        return;
      }
      store.pushToast('error', '打开仓库失败', detailOf(error));
    }
  } catch (e) {
    store.pushToast('error', '打开文件夹失败', describe(e));
  }
}

/**
 * 「新建仓库（git init）…」：选目录 → `init_repo`。**只做新建这一件事。**
 *
 * v0.1.5 重构（对应原型里 b/c 的判定矩阵）：
 * - 以前是「先 `open_repo` 试开，成功就切过去」—— 选到一个已有仓库时**替你打开**了。
 *   两个入口在前半段完全重合，唯一的区别藏在选完目录之后。
 * - 现在直接 `init_repo`；后端发现是仓库返回 `ALREADY_REPO`，这里只**提示**
 *   「去用『打开仓库文件夹』」，什么都不做。
 *
 * 为什么该这样：点「新建」的意图是「这里还没有仓库」。能走到这个分支说明选错了目录，
 * 此时该把事实说出来，而不是默默换成另一个操作 —— 替用户改主意，比什么都不做更让人困惑。
 *
 * 顺带一个收益：省掉一次 `open_repo`（要读 refs / log / status 全量），
 * 现在只需要一次 `rev-parse`。
 *
 * 注意 `git init` **允许非空目录**（它只建 `.git`，不动已有文件），所以这里不拦非空。
 */
export async function pickAndInitRepo(): Promise<void> {
  const store = useAppStore.getState();
  store.setOverlay(null);
  // 同 `pickAndOpenRepo`：先看有没有座位，再看目录。满员时选完目录只会得到一个
  // 「已经 git init 了、但没标签装它」的半成品，那比拒绝更糟。
  if (store.blockIfTabsFull()) {
    return;
  }
  let path: string | null = null;
  try {
    path = await pickFolder();
  } catch (e) {
    store.pushToast('error', '选择文件夹失败', describe(e));
    return;
  }
  if (path === null) {
    return;
  }

  const error = await store.initRepo(path);
  if (error === null) {
    return; // 成功：store 内部已经建标签 + toast
  }
  if (error.code === 'ALREADY_REPO') {
    store.pushToast(
      'error',
      '这个文件夹已经是 Git 仓库',
      '不用再新建。要打开它，请用「打开仓库文件夹」',
    );
    return;
  }
  // 其余错误 store 已经 toast 过，这里不再重复
}

/**
 * 「克隆仓库…」：只需要把弹窗叫出来，其余交给 `CloneModal`。
 *
 * 满员时**不开框**：克隆是几十秒到几分钟的网络 + 落盘写操作，开到一半再拒等于让用户
 * 白等（弹窗里的「克隆」按钮也会因此保持 disabled，双保险）。
 */
export function openCloneDialog(): void {
  const store = useAppStore.getState();
  if (store.blockIfTabsFull()) {
    store.setOverlay(null); // 关掉 + 菜单，别让 toast 埋在同一层浮层后面
    return;
  }
  store.setOverlay({ kind: 'clone' });
}
