# ZGit IPC 命令清单（实有 105 条 / 下表收录 52 条）

来源：`src-tauri/src/init/app.rs` 的 `generate_handler![]`（命令体在 `src-tauri/src/commands/`）。**新增命令前先在这里找一遍**，
`git log` 里最常见的重复劳动就是「又加了一条其实已经有的命令」。

> 下表只收录了其中 52 条，与注册表对不齐时**以 `generate_handler![]` 为准**；补条目时顺手编号。

| # | 命令 | 前端封装（`src/lib/ipc.ts`） | 说明 |
|---|---|---|---|
| 1 | `probe_git` | `probeGit()` | 探测 git.exe（R-1），结果进程内缓存 |
| 2 | `get_prefs` | `getPrefs()` | 读偏好（内存缓存） |
| 3 | `set_prefs` | `setPrefs()` | 覆盖偏好并落盘 |
| 4 | `list_recent_repos` | `listRecentRepos()` | 最近仓库（`exists` 实时校正） |
| 5 | `forget_recent_repo` | `forgetRecentRepo()` | 从最近列表移除 |
| 6 | `open_repo` | `openRepo()` | 打开仓库，返回 `RepoSnapshot` |
| 7 | `refresh_repo` | `refreshRepo()` | 重拉快照 |
| 8 | `get_refs` | `getRefs()` | 分支 / 标签集合 |
| 9 | `get_log` | `getLog()` | 分页历史 |
| 10 | `get_status` | `getStatus()` | 工作区状态 |
| 11 | `get_commit_detail` | `getCommitDetail()` | 单提交详情 |
| 12 | `get_stash_list` | `getStashList()` | 贮藏列表 |
| 13 | `get_stash_detail` | `getStashDetail()` | 单条贮藏的 diff |
| 14 | `open_diff_window` | `openDiffWindow()` | 开/复用 `diff` 窗口并注册标签 |
| 15 | `get_diff_tabs` | `getDiffTabs()` | 对比窗口首帧拉全部标签 |
| 16 | `close_diff_tab` | `closeDiffTab()` | 关标签；最后一个关掉时返回 `true` 由 Rust 连带关窗 |
| 16b | `set_diff_ws` | `setDiffWs()` | 切「忽略空白」并按 `git diff -w` 重算该标签（`DiffPayload.ignoreWs` 权威回传） |
| 16c | `set_diff_full` | `setDiffFull()` | 切「全文件」并按 `git diff -U999999` 重算该标签（v0.3.10，**默认开**；越行数上限时后端自动降级，`DiffPayload.fullContext` 权威回传） |
| 17 | `stage_file` | `stageFile()` | 暂存单文件 |
| 18 | `unstage_file` | `unstageFile()` | 取消暂存 |
| 19 | `stage_all` | `stageAll()` | 暂存全部 |
| 20 | `unstage_all` | `unstageAll()` | 全部取消暂存 |
| 21 | `commit` | `commit()` | 提交（可带 `pushAfter`） |
| 22 | `fetch` | `fetch()` | 拉远端（不改工作区） |
| 23 | `pull` | `pull()` | 拉取（可能 non-ff → `NonFastForward`） |
| 23b | `pull_rebase` | `pullRebase()` | 「拉取 ▾ → 变基更新」：`git pull --rebase`，冲突回 `OPERATION_CONFLICT`（仓库停在 rebase 中间态） |
| 23c | `pull_merge` | `pullMerge()` | 「拉取 ▾ → 合并更新」：`git pull --no-rebase --ff`，分叉时生成合并提交；冲突回 `OPERATION_CONFLICT`（仓库停在 `MERGE_HEAD` 态） |
| 24 | `push` | `push()` | 推送（`rejected` → `NonFastForward`） |
| 25 | `update_branch` | `updateBranch()` | 更新单个分支 |
| 26 | `update_all_branches` | `updateAllBranches()` | 批量更新并回 `UpdateAllReport` |
| 27 | `checkout_branch` | `checkoutBranch()` | 切本地分支 |
| 28 | `create_branch` | `createBranch()` | 新建分支 |
| 29 | `stash_push` | `stashPush()` | 贮藏当前改动 |
| 30 | `stash_pop` | `stashPop()` | 弹出贮藏（冲突 → `StashConflict`） |
| 31 | `open_in_shell` | `openInShell()` | 用资源管理器 / 编辑器 / 终端打开 |
| 32 | `init_repo` | `initRepo()` | `git init`（R-2） |
| 33 | `restore_files` | `restoreFiles()` | 放弃更改 |
| 34 | `stash_push_paths` | `stashPushPaths()` | 按路径贮藏 |
| 35 | `ignore_paths` | `ignorePaths()` | 写 `.gitignore` 并停止跟踪 |
| 36 | `clone_repo` | `cloneRepo()` | 克隆 |
| 37 | `get_data_dir` | `getDataDir()` | 便携模式：数据目录自检 |
| 38 | `get_remote_tags` | `getRemoteTags()` | 远端 tag 集合（60s 缓存，**永不抛错**，失败给 `ok:false`） |
| 39 | `app_version` | `appVersion()` | 当前版本 |
| 40 | `check_update` | `checkUpdate()` | 查更新（GitHub Releases 的 `latest.json`） |
| 41 | `install_update` | `installUpdate()` | 下载 + 交棒替换器 |
| 42 | `quit_app` | `quitApp()` | 退出（更新前调用） |
| 43 | `set_ssh_key` | `setSshKey()` | 指定 SSH 私钥 |
| 44 | `test_ssh_key` | `testSshKey()` | 用指定私钥试连远端 |
| 45 | `checkout_tag` | `checkoutTag()` | 检出标签 |
| 46 | `push_tag` | `pushTag()` | 推送标签（同名标签冲突 → `TAG_EXISTS_SAME_COMMIT` / `TAG_EXISTS_OTHER_COMMIT`） |
| 46b | `override_tag` | `overrideTag()` | 覆盖远端同名标签：仅当两边指向同一提交才放行（先重新核对远端） |
| 47 | `delete_tag` | `deleteTag()` | 删本地标签 |
| 48 | `delete_remote_tag` | `deleteRemoteTag()` | 删远端标签 |
| 49 | `rename_branch` | `renameBranch()` | 分支改名 |
| 50 | `delete_branch` | `deleteBranch()` | 删分支（未合并 → `BranchNotMerged`） |
| 51 | `checkout_remote_branch` | `checkoutRemoteBranch()` | 检出远端分支（自动建跟踪分支） |

## 事件（`emit` → `listen`，不是命令）

| 事件名 | 方向 | 载荷 | 前端订阅 |
|---|---|---|---|
| `diff:open` | 主窗口 → `diff` 窗口 | `{ tabId }` | `DiffWindow` 收到后重拉标签并切换 |
| `update-available` | Rust → 主窗口 | `UpdateInfo` | `onUpdateAvailable()`（**v1.1.5 起 Rust 不再发送**：启动探测已移除，无订阅方，留着备用） |
| `update:progress` | Rust → 主窗口 | `UpdateProgress`（`phase`/`copied`/`total`） | `onUpdateProgress()`（安装弹窗的进度条，每 256KB 一条，末条 `verify`） |
| `git:progress` | Rust → 主窗口 | `GitProgressEvent`（`path`/`kind`/`phase`/`percent`/`detail`） | hook `useGitProgress`（按钮承载 pull/push 进度） |

## 错误码（`src-tauri/src/infra/error.rs` ↔ `src/lib/types.ts`）

`GIT_MISSING` · `NOT_A_REPO` · `ALREADY_REPO` · `TARGET_NOT_EMPTY` · `PATH_MISSING` · `NO_REMOTE` · `NO_UPSTREAM` ·
`NON_FAST_FORWARD` · `TAG_EXISTS_SAME_COMMIT` · `TAG_EXISTS_OTHER_COMMIT` · `DIVERGED` · `AUTH_REQUIRED` · `STASH_CONFLICT` · `NOTHING_TO_COMMIT` ·
`NOTHING_TO_STASH` · `INVALID_BRANCH_NAME` · `BRANCH_EXISTS` · `BRANCH_NOT_MERGED` ·
`COMMIT_IDENTITY_MISSING` · `WORKTREE_DIRTY` · `OPERATION_CONFLICT` · `TOO_LARGE` · `TIMEOUT` · `BUSY` ·
`DIFF_WINDOW_FAILED` · `GIT_FAILED`

新增错误码必须**两边同时改**，且只需回答一个问题：前端要不要**按码分支**？
（要 → 单独成码；只是换一句文案 → 用 `GIT_FAILED`。）
