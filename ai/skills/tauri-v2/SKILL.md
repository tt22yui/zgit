---
name: tauri-v2
description: "ZGit 的 Tauri 2 前后端约定（本项目专用，不是通用教程）。触发场景：src-tauri / #[tauri::command] / generate_handler / invoke / ipc.ts / capabilities / 新增或修改 IPC 命令 / 白屏 / ACL 报错 / 多窗口 / 打包发布。"
---

# ZGit · Tauri 2 开发约定

> 这是**本仓库**的约定，不是 Tauri 官方向导。凡是与官方文档冲突的地方，以这里为准，
> 因为这里的每条都对应一个已经踩过的坑。

## 30 秒定位

| 我要做什么 | 看这里 |
|---|---|
| 加一条 IPC 命令 | 命令体 `src-tauri/src/commands/<域>.rs`，注册 `src-tauri/src/init/app.rs` 的 `generate_handler![]`，前端封装 `src/lib/ipc.ts` |
| 查已有命令有哪些 | `references/command-inventory.md`（104 条，按域分组） |
| 加错误码 | `src-tauri/src/infra/error.rs::ErrCode` + `src/lib/types.ts::ErrCode`（必须同改） |
| 权限被拒 / ACL 报错 | `src-tauri/capabilities/default.json` |
| 数据/偏好存哪 | `src-tauri/src/infra/paths.rs`（跟着 exe 走的 `data/`） |
| 窗口尺寸/DPI | `src-tauri/src/infra/window_fit.rs` + `src-tauri/tauri.conf.json` |
| 自动更新 | `src-tauri/src/system/update.rs`（**不用** plugin-updater，理由见文件头注释） |
| 打包发布 | `scripts/pack.mjs`（`npm run pack`） |
| 整体架构 | `docs/02-architecture.md`、`docs/archive/01-v0.3-界面重构.md` |

## 铁律

1. **前端只允许 `src/lib/ipc.ts` 里调用 `invoke`。**
   组件里出现 `import { invoke } from '@tauri-apps/api/core'` 一律视为错误——
   那样会绕过 `normalizeError()`，错误码契约当场破产。

2. **错误码是唯一契约。** 后端返回 `Result<T, AppError>`（`code` / `message` / `detail`），
   前端只 `switch (err.code)`，**永远不解析 stderr 文本**（可能是中文、可能是英文、
   取决于用户装的 Git 版本）。stderr 原文只放 `detail`，给「查看详细输出」用。

3. **新增命令要改三处，少一处就运行时炸**：
   `lib.rs` 写函数 → `generate_handler![]` 注册 → `ipc.ts` 加类型化封装。
   漏注册的报错是 `command xxx not found`（**运行时**才报，编译和类型检查都不管）。

4. **长任务不许阻塞 IPC 线程。** 跑 git 的异步命令统一 `off_thread(move || ...).await`，
   否则一个 `git fetch` 卡住会把整个窗口的 IPC 一起冻住。

5. **写操作串行化。** 暂存 / 提交 / 同步 / 分支切换这类写操作走 `AppState` 的 busy 守卫，
   并发进来直接返回 `Busy`，不要靠前端防抖兜底。

6. **数据跟着 exe 走。** 便携优先：`prefs.json`、WebView2 目录都在 exe 同级的 `data/` 下。
   不要往 `%APPDATA%` 写业务数据，也不要把安装目录改到别处——那等于让用户「打开后仓库列表空了」。
   （macOS 例外：落 `~/Library/Application Support/zgit`，见 `paths.rs`。）

7. **capabilities 逐条 allow。** 只开真正用到的权限，并显式列出窗口 label
   （目前是 `main` + `diff`）。新增窗口忘了加进 `windows` 数组，表现是「窗口能开但按钮全没反应」。

## 新增一条命令：完整 checklist

```rust
// ① src-tauri/src/commands/<域>.rs —— 命令名 snake_case，返回 Result<T, AppError>
/// #52 `revert_commit` —— 反做一次提交（不带 -n，直接生成新提交）。
#[tauri::command]
async fn revert_commit(path: String, hash: String, state: State<'_, AppState>) -> Result<StatusSnapshot, AppError> {
    require_dir(&path)?;                       // 路径守卫：不存在就 PathMissing
    let _guard = state.begin_write()?;         // 写操作守卫：并发进来抛 Busy
    let target = path.clone();
    let snap = off_thread(move || ops::revert(&target, &hash)).await?;  // git 一定要下线程
    Ok(snap)
}

// ② 同一文件底部 generate_handler![] 里按域插入（保持「编号 + 域注释」的排版）
//    44~50 侧栏右键：…
//    51~52 …
//    revert_commit,
```

```ts
// ③ src/lib/ipc.ts —— 唯一允许 invoke 的地方
/** #52 `revert_commit` —— 反做一次提交，返回新的仓库快照。 */
export function revertCommit(path: string, hash: string): Promise<StatusSnapshot> {
  return call<StatusSnapshot>('revert_commit', { path, hash });
}
```

入参保持 **camelCase**（`{ path, hash }`），Tauri 2 会自动映射到 Rust 侧的 snake_case 形参；
命令名本身是 snake_case 字符串，与 Rust 函数名一致。

## 常见坑

| 症状 | 原因 / 处理 |
|---|---|
| `command xxx not found` | 忘了 `generate_handler![]` 注册（见铁律 3） |
| 启动白屏 | `devUrl` 端口（本项目 **2607**，不是 Tauri 默认的 1420）与 `vite.config.ts` 不一致；或 `npm run dev` 没起来 |
| `Port 1420 is already in use` | 你跑的是**别人的** Tauri 项目，或者有残留的 dev server 占着端口；本项目用 2607，撞不到 |
| `xxx not allowed by ACL` | `capabilities/default.json` 缺 permission，或 `windows` 数组没列当前窗口 label |
| 窗口能开但按钮全无反应 | 同上：新窗口没进 `windows` 数组 |
| 一个操作卡住，整个界面无响应 | 忘了 `off_thread`，git 在 IPC 线程上同步跑 |
| 参数收到 `undefined` | 前端传了 snake_case，Tauri 2 的形参映射按 camelCase 走 |
| 主窗口切主题，对比窗口还是旧配色 | 两个 WebView 各有独立 DOM；靠 `storage` 事件同步（`hooks/useCrossWindowPrefs.ts`） |
| 换 exe 时 `Permission denied` | 旧进程没退干净（更新器会等主进程退出后再换位，见 `update.rs`） |
| 前端 `err.message` 是英文 | 后端把 stderr 直接当 message 抛了；必须走 `AppError::new(ErrCode, 中文一句话)` + `with_detail` |
| 打包后资源路径 404 | `frontendDist` 是 `../dist`，先 `npm run build` 再 `tauri build`（`npm run pack` 已经串好） |

## 几个「已经决定过、不要重做」的决定

- **不用 `tauri-plugin-updater`**：它只认 http(s) 端点，而发布包放在 SMB 共享上；
  更关键的是它的 Windows 安装环节会跑 NSIS 按默认目录安装，**exe 路径一变，旁边的 `data/` 就丢了**。
  现有的自制更新（清单 → 下载到同目录 → 等旧进程退出 → 换位 → 重启）就是为了守住这条。
- **不用 Tailwind / 组件库**：样式是手写 CSS 变量（`src/styles.css`）。这是从原型 1:1 移植的
  视觉基准，重写必然走形；改样式只动这一份。
- **窗口是无边框 + 自绘三键**（`decorations:false`，46×44，与 Win11 一致）。
  窗口是 **`transparent: true` + CSS 圆角**（`--window-r`，见 `styles.css`「窗口圆角」一节）：
  外壳 `.app` / `div.diff-win` 负责底色 + `border-radius` + 裁剪，
  `html` / `body` / `#root` 一律透明，`position: fixed; inset: 0` 的全屏遮罩单独补圆角。
  代价：Windows 上透明窗口**拿不到 DWM 系统阴影**（`shadow: true` 对它无效），
  且会引出 1px 绿边（见 lessons「窗口与主题」），所以 `shadow: false`。
- **diff 只有一个窗口**（label 固定 `diff`），多文件靠窗口内标签页；路由是 `index.html?win=diff`。

## 验证

```bash
npm run typecheck      # tsc --noEmit
npm test               # vitest（纯函数 + jsdom 组件测试）
npm run build          # vite build
npm run tauri dev      # 真机联调（Rust 改动必须走这个；前端改动 vite 会热更）
```

Rust 侧改完至少跑一次 `cargo check`（`src-tauri/` 下）；单测在 `src-tauri/src/**` 里跟着模块走
（`#[cfg(test)] mod tests`），`cargo test` 可离线跑。
