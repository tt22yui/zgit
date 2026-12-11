# 02 · 经验教训（踩过的坑）

本文件从 13 份开发日志里提炼，**只保留换个人（或换一个 AI 会话）会再踩第二次的坑**。
每条写成「现象 → 原因 → 做法」，2~4 行。今天改了什么这种流水账不收。
原始日志已于 2026-11-18 从仓库移除；需要考古用 `git log -- ai/archive/memory/`。

> 日志里出现的 `app/` 是重构前路径；现在前端与 `src-tauri/` 直接在仓库根，**没有 `app/` 这一层**。

---

## 一、Tauri v2 配置 / IPC

- **启动白屏** → `devUrl` 端口与 `vite.config.ts` 不一致（本项目用 **2607**，不是默认 1420），
  或 `npm run dev` 没起来 / 换了端口没重启 `tauri dev` → 两处一起改，`strictPort: true` 保证撞端口立刻失败而不是静默换端口。
- **改了 `vite.config.ts` 端口后仍白屏** → vite 会自动重启 dev server，但已创建的 Tauri 窗口还连着旧 devUrl
  → 改端口后**必须重启 `npm run tauri dev`**。
- **`command xxx not found`（编译/类型检查都不报）** → 忘了在 `generate_handler![]` 注册 → 新增命令改三处：
  `lib.rs` 写函数、`generate_handler!` 注册、`ipc.ts` 封装。
- **`xxx not allowed by ACL` / 窗口能开但按钮全无反应** → `capabilities/default.json` 缺 permission，
  或 `windows` 数组没列当前窗口 label → 逐条 allow，新窗口记得加 label（现在 `main` + `diff`）。
- **参数收到 `undefined`** → 前端传了 snake_case → Tauri 2 形参按 **camelCase** 映射。
- **`tauri.conf.json` 不能写 `//` 注释** → 它是严格 JSON（serde_json 解析）→ 说明写进 TS/文档注释里。
- **平台配置合并对数组是整体替换**（RFC 7396）→ `tauri.macos.conf.json` 的 `app.windows` 必须把整个窗口对象写全，
  只写装饰键会把 `width/height/minWidth` 冲掉、静默退回 800×600（有 `tauriConf.macos.test.ts` 钉住合并语义）。
- **`transparent:true` 缺 `macOSPrivateApi` 会失效是误判** → 该项在 Tauri 2.12.1+ 已是 no-op（API 恒开）
  → 别为一个不存在的约束改配置。

## 二、窗口与主题

- **启动/切标签先闪一下「还没有打开仓库」起始页** → `open_repo` / 会话恢复是异步的，那几百毫秒里 `repo === null`
  → 主窗配置 `visible:false` + 首帧画完 `revealWindow()`；`repo===null` 时按 `repoLoading || openTabs.length>0` 分流到加载页。
- **首帧白闪（透明/隐藏窗口）** → CSS 到达前有空白帧 → `index.html` 内联 `<style>` 兜底底色 + 窗口先隐藏再显示；
  `revealWindow()` 要留硬兜底定时器（**隐藏窗口双 rAF 永不触发**，只靠它窗口可能永不出现）。
- **`revealWindow()` 在组件测试里让 Vitest 报一堆 uncaught** → jsdom 的 mock window 没有 `show()`，
  同步 TypeError 绕过 `.catch` → `window.ts` 里的窗口操作封装全部 try/catch。
- **透明窗口四周 1px 绿线** → 绿线在 WebView2 渲染表面里，CSS `border` 和 DWM 都够不着
  → **`tauri.conf.json` 的 `shadow: true → false` 才有效**（子窗口 `diff_window.rs` 也是写死 `.shadow(true)`，要一起改）。
  代价：没了系统阴影，别再用 border 盖绿线（实测无效）。
- **双击标题栏最大化「没反应」** → Tauri 注入的 drag.js 在 `mousedown` detail===2 时自己也 toggle 一次，React `onDoubleClick` 再 toggle 一次
  → `onMouseDown` 里对「detail===2 且在拖拽区」`stopPropagation()`，且不给 `internal-toggle-maximize` 权限。
- **最大化时点一下窗口就掉出最大化（像误触）** → drag.js 在 `mousedown(detail===1)` 就 `start_dragging`，
  Windows 对最大化窗口的 caption 拖动会**先还原**再跟手，指针动几像素就触发；内容区空白与标题栏空隙都归 hook 管
  → 最大化时**只放行标题栏**：`useWindowDrag` 同步读 `isDomWindowMax()`（`data-window-max`），
  落点没有 `data-tauri-drag-region` 祖先（= 内容区）就直接 return；标题栏三处属性原样保留
  （`.titlebar` 裸属性 / `.brand` 的 `deep` / `.grow`），按住标题栏把窗口拖下来仍是预期动作。
  **别只加时间阈值**：标题栏那段归 Tauri 脚本、改不到，且误触本质是「位移几像素」不是「按太久」。
- **无边框窗口拿不到 DWM 阴影** → `shadow:true` 对透明窗口无效 → 要圆角就得放弃阴影（本项目选了圆角）。
- **切主题时已打开的对比窗口仍是旧配色** → 两个 WebView 各有独立 DOM，`data-theme` 只在首帧置一次
  → 靠 `storage` 事件同步（`useCrossWindowPrefs`）；注：同文档 `setItem` 不触发自己的 storage 事件，不会自激。
- **三套主题要四处同步** → 加 `warm` 时改漏首帧就闪深色 → `lib/prefs.ts`、`lib/types.ts`、`index.html` 首帧脚本白名单、
  `src-tauri/src/system/prefs.rs::normalize_theme` **四处一起改**。
- **调底色后对比度跌破线** → 浅色压深后 `--tag-g*`、`--chg-guide` 常破 AA / 3:1 → 任何调底色的改动都要复算标签六色与引导线，
  且**逐状态算**（hover 行最容易漏，它是扫列表停留最久的状态）。
- **用 `opacity` 表达次要文字** → 深色 3.80 / 浅色 2.90，全不达 AA → 用不压暗的 `--text-3` 配语义侧标（如 2px accent 竖条）。
- **禁用态只降一档文字色 = 看不出禁用** → `.menu .menu-item[disabled]` 原来用 `--text-2`，只比正文低一级，
  读起来是「能点、只是淡了点」→ 单开 `--text-disabled`（三套主题各一档，**必须比 `--text-3` 更淡**），
  菜单条目与图标一起换；禁用文本按 WCAG 1.4.3 有意低于 AA，压到 4.5 反而和正常条目分不出。
- **危险色规则写在 `[disabled]` 之后 → 禁用条目仍是橙色**（真 bug，不是样式微调）→ `[data-danger="1"]` 与 `[disabled]`
  特异性相同、后者在前，颜色就被危险色拿走 → 危险色规则一律写 `:not([disabled])`，并加一条「所有 `[data-danger]`
  选择器必须带 `:not([disabled])`」的源码契约，否则以后有人挪一行代码就复发。
- **禁用时图标比文字还亮** → `svg` / `.mi-ico` 写死基态 `--text-2`，没有禁用态 → 禁用时用 `color: inherit` 跟随文字色，
  且特异性要压过基态（`.menu-item[disabled] svg` = `0,2,1` > `.menu-item svg` = `0,1,1`），别用 `!important`。
- **按钮上的进行中文案其实来自 store** → 只改 `Toolbar` 的字面量回落串，`busy.label` 里写的仍是「拉取中…」，
  用户在按钮上看到的还是带省略号的那条 → 改这类文案要顺着「谁真正写进 store」找（`store.ts` 的 `set({busy})` 赋值点），
  `Toolbar` 的回落只是兜底；`busyVerb` 用 `replace(/…$/, '').replace(/中$/,'')` 对新旧写法都成立，改文案不必动它。
- **按钮变进度条时，文案不能压在「反白」上** → 进度填充是 `--bg-split` 掺 28% `--accent-prog`，
  浅色 / 暖沙主题下仍是**浅底**，用 `--accent-text` / `--ink-inverse` 会直接消失
  → 覆盖层文案用 `--text`（与三套 `--bg-split` 同族，≥4.5:1）。
  另：文案要从按钮内部搬到**整颗** `.tool-split` 的 `inset:0` 层，才盖得到右侧 32px 的 `.tool-caret`
  ——`z-index` 高于 caret 且 `pointer-events:none`，否则箭头点不动。
  按钮本身要**定宽**（96px 是按最长的常态主文案「发布分支」4 个字算的），否则忙碌文案一变长就把箭头挤走。

### 已知不一致（2026-11-10 记录，尚未统一）

- `.tool-caret:disabled` 仍是 `--text-3` + `opacity: .6`，与菜单条目新的 `--text-disabled` 不是同一档；
  同理 `.sb-ver:disabled`、`.chg-view-btn:disabled`、`.chg-bulk:disabled`、`.chg-row .row-act:disabled`、
  `.inline-notice .link:disabled` 也还是「`--text-3`(+opacity)」这套写法。
- 全站进行中文案仍两套风格：拉取 / 推送 / 更新这条线已无省略号，`提交中…`、`克隆中…`、`处理中…`、
  historyOp 的 `变基中…` 等仍带。要统一是产品决定，不是顺手能改的（会牵动一批测试断言）。
- `.menu-item .mi-sub` 是 `--text-3`：将来出现「禁用项 + 副标题」时副标题会比标题亮（当前 `FloatingMenu` 不渲染它）。
- `.mi-swatch`（分组色标）用内联 `background` 上色，禁用态不会变灰（当前「移动到分组」不会被禁用）。

## 三、Rust 侧 git 集成与测试

- **git 输出解析踩坑（可复用）**：`show --numstat --name-status` 只出 name-status（要两条并行按下标合并）；
  `diff` 没有 `--root`（根提交用 `show --format=` 兜底）；`-z` 隐含 `--no-renames`；
  `status --porcelain=v2` 不给行数（`add/del` 必须可空，别用 `+0` 冒充）；
  `fetch` 引用更新行打在 **stderr**；`ls-remote` 失败给 `ok:false` 不抛错。
- **提交详情只显示首行，正文整段丢失** → `%s` 只给首行，正文是 `%b`；共用 `LOG_FORMAT` 的解析
  永远拿不到正文（这正是 v0.3.10 前的实际表现：`build: …` 当标题、改动说明全在正文的提交，详情等于空白）
  → 列表仍用 `LOG_FORMAT`（几百条不带正文），详情用 `DETAIL_FORMAT`（末尾多一列 `%b`，同一个
  `parse_record` 按第 9 个字段取），前端 `.d-body` 用 `pre-wrap` 原样排。
- **`%(refname:short)` 会把 `refs/remotes/origin/HEAD` 渲染成 `origin`** → 侧栏多一条叫 `origin` 的假远程分支
  → 同时判 `full_name`；**凡是「从 git 拿 ref 名字回传给 git」一律用完整 refname 剥前缀，别用 short**
  （分支名与 HEAD 撞名时 short 会多留 `heads/` 前缀，`git switch heads/x` 直接 fatal）。
- **`GIT_OPTIONAL_LOCKS=0` 全面注入让 `git status` 越来越慢** → 该变量禁止 index 回写，stat/fsmonitor 缓存永不持久化
  → 大仓库要么给 status 放行 optional locks，要么先 `-uno` 再后台补 `-uall`。
- **`child.kill()` 只杀父进程** → git-remote-http 孙进程仍握管道，超时后 join 等不到 EOF
  → 杀进程要杀进程树（Job Object / `taskkill /T`）。
- **平台分支写法**：本机装不上 mac target（镜像 TLS 失败）→ mac 逻辑必须做成**平台无关纯函数**（显式传 `Platform`/`home`/`writable`），
  在 Windows 上就能跑 mac 单测。这是跨平台改动的标准手法（`pick_data_dir_mac` / `plan` / `plan_log_line` 都是这么写的）。
- **`transparent`+自绘按钮不能拖边缩放** → 全仓无 `startResizeDragging`；tao 已内置 `WM_NCHITTEST` 九宫格，
  但删三键后要确认 resize 热区还在（靠截图 / 非客户区尺寸判断，**别只看 `WS_CAPTION` 位**）。
- **Cargo 构建锁被在跑的 `tauri dev` 占着（os error 5）** → `target/debug/.cargo-*-lock` 被锁
  → 用 `CARGO_TARGET_DIR=$TEMP/xxx cargo test`，**跑完删掉**（会全量重编，几个 GB）。
- **`crate-type = ["staticlib","cdylib","rlib"]` 让 `tauri dev` 每次重编 18~27s** → 桌面端只需 rlib，
  staticlib 每次重写 777MB 的 `.lib` → 改 `crate-type = ["rlib"]` + `[profile.dev] debug = 1`（PDB 小一个量级）。

- **「整进程一份」的配置只有一个播种点 → 改完要重启才生效** → `git_path` 只在 `AppState::new()` 里
  `set(prefs.git_path)`；启动那一刻盘未挂载 / exe 不可读 → 全局回落 `None`，之后「重新检测」只读缓存、
  `repo::probe()` 走 PATH，而设置里的输入值没变（失焦不打 IPC）——三条路全堵死，只能重启
  → `probe_git` 在**缓存未命中**那条分支里先按 `prefs.git_path` 重新 `reseed` 一次（命中缓存时不动，别每次都读盘）；
  `reseed` 内部要重新 `validate`，否则坏路径会被当有效值钉进全局槽。
  同理：SSH 私钥、git 路径这类全局槽，动手前先问「谁会改它、改完谁负责重新播种」。
- **一条覆写要覆盖全部调用** → 全仓 54 处 `Command::new("git")` 里，生产代码只剩 `git_runner::command_with` 一处，
  其余 40+ 全在 `#[cfg(test)] mod tests` 内 → 「程序名走 `git_path::program()`」只改一行就覆盖
  probe / status / log / fetch / push。核对时按 `mod tests` 的行号逐文件比，别看文件名就下结论。
- **`cargo test --lib` 默认并发跑 472 个用例会偶发挂死** → 多个用例各自起 git 子进程
  （`checkout_remote_branch_*`、`ignore_creates_gitignore_*`、`file_scope_composes_*` 都中过），
  有 zgit.exe / 杀软占着 `target/` 时会互等到 30s 超时甚至整轮卡住 7 分钟，而单跑该用例 0.75~2.2s 就过
  → 整套跑改用 `cargo test --lib -- --test-threads=4`（实测 49s，472 全过）。
  **不要**为此改测试代码或加 `#[ignore]`，那会把真实的并发问题藏起来；先按 flake 处理，再复跑确认。

- **「守卫写对了」不等于「没漏」：svn 模式下的 git 泄漏只能靠行为测试抓** →
  `repo.vcs === 'svn'` 的守卫散在 store 十几个动作里，逐个 review 全绿，但
  `activate()` 尾部的 `loadPushCtx()` 没守卫 —— 每次切标签都在工作副本上起一个
  `git` 子进程，回一句「不是 Git 仓库」，被 catch 吞成一行 warn。界面毫无异常。
  → 判据要写成**行为**：把 svn 主流程（打开 / 刷新 / 历史 / 选中 / 比对 / 暂存 / 提交 /
  更新 / 切标签）跑一遍、记录所有 IPC 命令名，断言 ⊆ svn 白名单
  （`src/store.vcsIsolation.test.ts`）。新加动作先想「它是不是 git 语义」再往白名单加。
  同一类坑还有：删掉一个后端能力后，前端 `ipc.ts` 的封装与 `types.ts` 的 DTO 会
  一起变成死代码 —— 删能力时按 `grep 命令名` 连根拔，别只删 Rust 那一半。
  **该能力已于 2026-12-02 整体移除（`a1c8819` + `7907c1b`），`vcsIsolation` 测试随之下线；
  但方法论保留**：只要主干出现第二条代码路径，就把「主流程跑一遍、断言 IPC 命令集合」
  当作验收手段，而不是逐个 review 守卫。


- **「太慢就先藏起来」是错的解法**：`git status` 超过 3s 就把未跟踪文件降级掉
  （`--untracked-files=no`）+ 一条橙色横幅，看起来只是少显示几行，实际是**新文件在客户端里
  不存在** —— 看不见、暂存不了、提交不了，只能回命令行。真正该做的是「数据取全 + 显示层收窄」
  （树视图 + 全部收起 + 虚拟滚动）。同理适用于任何「性能兜底」：先问它删掉的是**数据**还是**呈现**，
  删数据的兜底最后都会变成功能缺陷。
  落地时注意两个坑：① 阈值不要写进 `prefs`（它是「这份列表多大」，不是用户偏好）；
  ② 自动收起只能在「进入密集状态」时发生一次，每次刷新都收会把用户刚展开的目录按回去。


## 四、前端虚拟列表与性能

- **长列表每次 store 变动就 O(n²)** → 行组件没 memo、回调每次新建、`sel.includes()` 线性查
  → 行 `memo` + 回调 `useCallback` + 集合 `useMemo`；选中一行只重渲染那一行。
- **memo 失效的隐蔽来源** → `map.get(hash) ?? []` 每次造新空数组，浅比较当场破 → 用模块级 `EMPTY_CHIPS` 常量。
- **虚拟化兜底** → 首帧未量到尺寸 / jsdom 无度量时 `virtualItems.length===0`
  → 退回全量渲染（宁可多挂一帧 DOM，不能让用户看到空列表），写用例守着。
- **「用空态冒充加载态」** → 标签切片初始 `log:[]`，逻辑落到「还没有提交」分支，真数据 1~2s 后才到
  → 按缓存判断加载态（`log.length===0` 才算 loading），列表走「转圈占位」，表头/状态栏不报假计数。
- **泳道图几何全部硬编码 30px 行高** → 紧凑模式行高 24 → SVG 上下各溢 3px、弯线错位
  → 行高参数化 `graphGeometry(row, selected, bg, rowHeight)`，CSS 用 `--row-h-hist`（原定义了没人用）。
- **泳道宽度写死 66px** → 第 6 条泳道溢出压字（`svg overflow:visible` 不裁）→ 泳道列可拖 + 图置底层
  + 文字格 `background:inherit` + `align-self:stretch` + 行 `isolation:isolate`（防盖到 sticky 表头）。
  （用户否掉「按泳道数自动加宽」，会挤没提交信息列。）
- **列宽「拖了左边界跟着跳」** → `minmax(px,1fr)` 弹性列会吸收相邻列变化 → 拆「布局宽 `--c-*` / 视觉宽 `--w-*`」，
  拖动只改视觉宽、轨道冻结，变宽部分被右邻盖住；只有容器尺寸变化才 relayout。
- **表头与行体宽度各自求解 → 列错位 / 多出横向滚动条** → **现象**：列都放得下却冒横向滚动条，或拖动时左边界跳。
  **原因**：表头与行体各自算宽度（旧法 `.hist-scroll { scrollbar-gutter: stable }` + `fillDescWidth` 算列宽，已废弃、全仓 0 命中）。
  **做法**：两边共用 `useListWidth` 量一次 `.hist-scroll` 的 `clientWidth` 写进 `--list-w` 这**单一宽度来源**
  （见 `src/styles.css` 末尾说明、`src/components/HistoryList.tsx` 的 `useListWidth`），列不可能再各自求解。
  排查先量 `scrollWidth - clientWidth`：差 1~3px 是亚像素/安全缝、~10px 是纵向滚动条；也要先确认跑的是不是最新构建。
- **给组件加作用域覆盖（`.detail .x`）后旧 media query 规则静默失效** → 媒体查询不提升特异性
  → 加作用域规则要顺手检查 `@media` 里有没有同名属性的裸规则。
- **`width: max-content` 会让表头与行错位** → 两侧 grid 轨道取值不同（历史上 553px 错位）
  → 全仓约定**不许出现 `max-content`**，有 CSS 契约测试守着；定位元素 shrink-to-fit 只写 `min-width:0` + 内联下限。

- **「变更很少但打开很慢」不是 status 的错** → **现象**：工作区只有 2 条改动，打开 / 刷新仍要 1~3s。
  **原因**：`git status -uall` 本身只要 ~70ms（实测 300 个未跟踪文件也只多 1ms），成本全在后面：
  ① 未跟踪文件逐个 `git diff --no-index` 算行数（每进程 ~70ms，>64 个改全量读盘）；
  ② 单个大文件的 `--numstat` 要读全文做 Myers 对齐（22MB 文本 ≈340ms），与「改了几行」无关。
  **做法（v0.41）**：未跟踪文件不再算行数（`+?`）；未暂存侧 >2MB 的文件用 `fs::metadata` 判大小 +
  `:(exclude,literal)` pathspec 从 numstat **入参**里摘掉；full 路径也只发 `fast` 快照上屏，
  行数由 `topUpCounts` 后台补一次。**教训：凡是按「文件数 × 进程数」结算的开销，别用「改动数」估。**
- **首屏「历史」被最慢的 `git status` 拖住** → **现象**：打开仓库后历史一直转圈，工作区越大转越久（`git status -uall` 实测是 `git log -n 2000` 的 8~9 倍）。
  **原因**：`runRefresh` 把 `get_log` 和 `get_status` 塞进同一个 `Promise.all`，`applyLog` 排在后面；且 full 路径先跑一次 fast probe 再跑一次 full —— 同一个 `git status -uall` 白跑两遍。
  **做法**：历史单独发起、resolve 即落地；其余四条用 `Promise.allSettled`；两个 loading 在 `finally` 兜底清；`lastRefreshAt` / `stale` 只在四条元数据全成功时动（历史失败只算历史失败，有自己的补刷入口 `reloadLog`）。
- **失败一次就永久转圈** → **现象**：某次打开只弹一条 toast，历史一直转，切走再切回才好。
  **原因**：`Promise.all` 一失败全作废，已拿到的 log 被丢弃；catch 只清 `statusLoading`，没人清 `logLoading`。
  **做法**：`allSettled` + `finally` 兜底；probe 失败分支同样要清（并且遵守下面那条 `logInFlight` 判据）。
- **早发起、晚返回的 log 覆盖新筛选结果** → **现象**：搜索框里写着 `fix`，列表却是全部提交。
  **原因**：full 的首页查询与 `reloadLog` 各写各的 `applyLog`，谁后返回谁覆盖。
  **做法**：模块级 `logSeq` 单调序号 —— 发请求前 `++`、落地前比 `mine === logSeq`，**后发起者赢**（不是后返回者赢）；`reloadLog` 单飞命中时**不要**自增（否则会把在飞那条自己作废）；
  `finally` 里**故意不判序号**：被超越的那次仍持有 loading，必须由它自己收，否则永久转圈。
- **巨大工作区标记只在内存里** → **现象**：每次开 App 的第一次打开都要重新慢一遍，后面才快。
  **原因**：`huge_worktree` 是 `Mutex<HashSet>`，进程退出即丢；降级又只在「慢过一次」之后生效。
  **做法**：落盘到 `Prefs.huge_repos`（`serde(default)` 兼容老文件）、启动时播种、`mark_huge` / `clear_huge` 同步写盘（**先释放 huge 锁再写 prefs**，锁序反了会死锁）；
  且 `replace_prefs` 必须保留该字段 —— 前端不认识它，整份覆盖会把列表清空。
- **`tauri dev` 首次打开仓库奇慢 / 一直转圈，点一下刷新立刻就好（生产包不复现）** → **现象**：只有开发模式这样。
  **原因**：React 开发模式把 `useEffect` 跑两遍，两次 `bootstrap()` 是**并发**的，都还没走到
  `restoreSession` 的 `openTabs.length > 0` 判据 → 一次冷启动变成两遍 `open_repo` + 两遍 `addTab`；
  第二遍把刚建好的数据片重置成空、`activate` 又让 `activeEpoch` +1，第一遍那批 `refreshTab('full')`
  的结果被 `alive()` 全丢（连 `finally` 清 loading 也一起跳过）。
  **做法**：`bootstrap` 入口按「在飞的那一个 Promise」去重（`bootstrapInFlight`），settle 后置空；
  改完只有一条 `switch:first-frame epoch=1`、只有一次 `open_repo`（`src/store.bootstrap.test.ts` 守着）。
- **历史行「选中框没了 / 悬停没反应」，只剩左边 2px 竖线** → **现象**：选中一条提交，整行没有底色变化。
  **原因**：状态色从「各自写 `background`」搬进 `--row-bg` 变量之后，文件靠后那条 `.hist-row { background: var(--bg) }`
  （v0.15 图层规则）与前面 `.hist-row { background: var(--row-bg) }` **同特异性**、它赢 → 变量永远没人读；
  连带让空心泳道节点的 fill（读 `--row-bg`，默认曾误设 `--bg-sub`）与真实行底 `--bg` 不一致。
  **做法**：`.hist-row` 的 `background` 全文件只留一条且必须读 `--row-bg`，默认值等于行底色 `--bg`；
  `src/histRowBg.css.test.ts` 把这三件事钉住（同特异性写死令牌会立刻红）。

- **改写 HEAD 之后不刷新 `repo.headHash`，整页会被判成「已推送」** → 默认筛选是
  `{short:'current', hash: repo.headHash}`；`amend` 只 `reloadRefs/reloadLog` 不 `applyRepo`，
  于是 `git log` 仍指**旧 hash**（悬挂对象还在，列表显示改写前那批记录），
  而后端 `mark_unpushed` 用分支名算的是**新** hash 集合 → 旧 hash 一条都不在集合里，全页 `unpushed=false`：
  泳道置淡消失、详情显示「已推送」、撤销提交按钮重新变灰
  → 任何改写 HEAD 的操作（amend / rebase / reset / cherry-pick）成功后都必须
  **先 `refreshRepo` + `applyRepo` 再重拉 log**，并 `invalidateDetails`（旧 hash 的详情缓存还留着）。
- **自绘滚动条盖在原生滚动条上，`pointerdown` 永远收不到** → **现象**：轨道写得对、样式也对，
  点轨道却不跳（原型里却「能用」）。**原因**：Chromium 的 `::-webkit-scrollbar` 是绘制在元素**之上**的
  独立部件，命中测试也优先给它，DOM 里的 `.dm` 只是**视觉上**盖住了那条槽位；原型用合成事件直接派发到轨道，
  所以自测永远发现不了。**做法**：老老实实隐藏原生条（`scrollbar-width: none` + `::-webkit-scrollbar { width: 0 }`），
  在外层容器用 `padding-right` 预留同宽通道，让自绘轨道真正接管点击 / 拖动 / 滚轮（见 `DiffRail.tsx`）；
  另外自绘 `thumb` 必须 `pointer-events: none`，否则它挡住的是标记而不是滚动条。
- **标签拖动「发滞 + 看不清拖到哪」** → **现象**：标签多时拖动像掉帧，而且落点几乎看不见。
  **原因**两条，都跟「怎么表达落点」有关：① 落点靠给标签加 `is-drop-*` 撑开间距来画，
  等于每次跨中线都让整条 flex 重排、被拖的那张被挤出指针底下；② `pointermove` 里**先写**
  浮层 `transform`、**再** `getBoundingClientRect()` 量标签 —— 后者要为上一行的写做一次同步
  样式计算 + 布局，1000Hz 鼠标就是一秒上千次强制重排；而且 2px 插入线画在缝里，浮层的边缘
  正好压在缝上，越接近落点越被盖住。
  **做法（v1.2.8，`RepoTabs.tsx`）**：`pointermove` 只存坐标 → `requestAnimationFrame` 里
  **先读（一轮扫完所有矩形）再写（transform）**；落点改成 `position: fixed` 的独立浮标
  `.rt-seam`（z-index 高于浮层、不参与布局），拖动全程标签条一个像素都不动；
  自动滚改 rAF 连续滚 + 按贴边深度变速。**教训：量尺寸和写样式必须在同一帧里分成两段，
  顺序反了就是强制同步布局 —— 这不是「DOM 查询慢」，是「读写交替」。**

## 五、测试与 CI 假红

- **「DOM 已更新、effect 未执行」是 jsdom 最常见的假红** → 同步断言 `document.title` / focus / scroll 偶发失败
  → 凡是 effect 里写的全局量都包 `await waitFor`。
- **mock 里两个「本该不同形状」的字段给了同一个值 → 测试假绿** → HEAD 判定拿 7 位 `headHash` 比 40 位 `log.hash` 恒假、
  但 mock 里设成同值把 bug 圆过去 → 验证要按真实形状造数据，关键逻辑补变异测试。
  **这个坑实际踩了两次**：第一次是「修改提交信息」按钮永久灰着（于是有了 `isHeadCommit`）；
  第二次是 v0.3.12 的 HEAD 位置标记 —— `HistoryList` 又写了一次 `row.hash === repo.headHash`，
  左缘竖条和「当前」徽标**上线后一次都没亮过**，直到用户反馈才发现。
  修法：所有 HEAD 判定只走 `isHeadCommit(repo, branches, hash)`；
  `src/test/gitMock.ts` 的 `headHash` 必须取 `shortHash`（与 `rev-parse --short` 同形），别再抄完整 hash。
- **集成测试断言「开发者环境的状态」→ 提交后/换机器必假红** → `refresh_repo_fills_change_count` 断言真实仓库有未提交改动
  → 用 `fixture_repo()` 造临时仓库，别断言开发机的当前状态。
- **集成测试隔离靠手工** → `cfg!(test)` 只对 lib 单测生效，忘设 `ZGIT_DATA_DIR` 的集成用例会把开发者真实 `prefs.json`
  复制进 `target/debug/deps/data` → `tests/common/mod.rs` 统一设数据目录隔离，所有集成二进制接入。
- **Windows `symlink_file` 要特权 → 测试静默跳过还报 ok（假绿）** → 用 `mklink /J` 的 junction（免权限，Rust 里同样 `is_symlink()==true`）。
- **共享 fixture 跨平台大小写差异** → Windows 不区分大小写、mac/Linux 区分 → 差异部分改 `cfg(windows)` 单测 + TS 独立用例。
- **CI 只发包、不跑测试（2026-12-02 起）→ mac 兼容性再没有远端安全网** → `cfg(target_os = "macos")`
  分支本地编不到，以前靠 release.yml 的 mac 任务兜；现在只能靠「打 tag 前本地 `cargo test --no-run`」
  + 把 mac 决策逻辑抽成平台无关纯函数（`pick_data_dir_mac` / `mac_app_support_dir` / `mac_legacy_prefs_dirs` /
  `webview_path_for_ui` / `plan_log_line`）用 Windows 单测覆盖。要恢复兜底就往 mac 任务加回 `cargo test`
  （宿主架构，**别加 `--target`**，`--target` 只用于 lipo 出 universal 包）。
- **CI 加 eslint / cargo fmt 前先补配置** → 仓库没有 eslint 配置、rustfmt 未全装，硬加会让本地与 CI 判据不一致
  → 要么先补齐配置单独提，要么不加。
- **外部参照与实现不同口径 → 必然假红** → `get_status_matches_...` 的参照命令传了 `--no-renames`，
  而 `status::snapshot` 不传（`-z` 并不隐含禁用重命名检测）→ 工作区一有 staged 重命名，参照把一条重命名
  算成「删除 + 新增」两条（实测 459 vs 757）→ 参照命令的参数必须与被测实现逐项对齐，注释里写清「别再加回来」。
- **产品语义改了、用例没跟着改 → 长期假红** → `init_repo` 自 v0.15 起对已有仓库**拒绝**（`ALREADY_REPO` + 引导换入口），
  用例仍断言「幂等返回快照」→ 语义变更要同步改断言，**不是把断言放宽**；顺带保留「零副作用」证据（marker / mtime / toplevel）。
- **`TMP` / `TEMP` 被指到仓库内 → 整组「空目录」用例假红** → Windows/Git Bash 里 `TMP` 本来就是**已导出**变量，
  在 shell 里 `TMP=$(...)` 赋值仍会传给子进程；`std::env::temp_dir()` 于是把 `tempdir()` 建进某个 worktree，
  `init_repo` 如实返回 `AlreadyRepo`（产品没错，环境错了）→ 验证脚本别用 `TMP`/`TEMP` 当变量名。

- **假后端把「被测行为」自己实现掉 → 断言在旧实现下也是绿的** → amend 用例断「列表首条 `unpushed: true`」，
  但 mock 的 `amend_message` 自己就把新 hash 打进了未推送集合，旧实现（不刷新 headHash）照样通过；
  真正坏掉的是**查询用的 rev** → 「状态错乱」类用例要断**调用参数**
  （`lastArgs('get_log')['rev'] === 新 headHash`），而不是断一个被 mock 顺带算对的最终状态。
  写完做一次变异：把实现改回旧版跑一遍，必须红，否则用例没牙。
- **夹具用 `button` 冒充 `role="tab"` → 假绿** → 实测 DOM 是 `<div role="tab">`，而 `button` 本就命中
  拖拽区的可点击名单，于是「删掉 `[role="tab"]`」也全绿 → 夹具元素类型必须与真实 DOM 一致。

## 六、打包与发布

- **Tauri 的 `bundle.targets` 没有 `zip`** → 合法值只有 `deb/rpm/appimage/nsis/msi/app/dmg`+`all`
  → 「Windows 出 zip」必须「tauri 只编 exe（`tauri.windows.conf.json` 里 `bundle.active:false`）→ 脚本现打 zip」。
- **Windows 不出 NSIS/MSI** → 安装器按自己默认目录装，而数据（`data/prefs.json`、WebView2）跟着 exe 走
  → 装到别处 = 用户打开后仓库列表空了。只发 exe + zip。
- **一条命令出包** → 用 `posttauri` 钩子看不到子命令（`tauri dev` 之后也跑）
  → 包一层 `scripts/tauri.mjs`：透传 tauri，成功后若是 `build` 且没 `--no-bundle` 再跑 `pack.mjs`。
- **`npm run tauri build` 编译成功后炸在 `'C:\Program' 不是内部或外部命令`** → 包装层 `run()` 原来一律
  `shell: process.platform === "win32"`，而 shell 模式下 Node 只是把「命令 + 参数」用空格拼成一行丢给 `cmd.exe`，
  **不给含空格的路径补引号** → Node 装在 `C:\Program Files\nodejs` 时 `process.execPath` 被截成 `C:\Program`
  （编译那步跑的是仓库内 `node_modules/.bin/tauri.cmd`，路径无空格，所以只有随后出包这步炸）
  → `shell` 按需开：只有 Windows 跑 `.cmd` 才开，跑 `process.execPath` 一律关（参数走数组，不经 cmd 解析）。
- **mac 只出 arm64 → Intel 装不上** → 不带 `--target` 时产物只按 `process.arch` → CI 用 `--target universal-apple-darwin`
  （需先 `rustup target add aarch64-apple-darwin x86_64-apple-darwin`），`pack.mjs` 据此去 `target/<triple>/release` 找产物。
- **更新载荷用 zip 的兼容断点** → 老客户端只认 exe 载荷，清单指向 zip 后「下载→改名 .new.exe→CreateProcess 失败」
  → 真要换必须过渡（清单同时给 `file`=exe 与 `pkg`=zip）；同机千兆下 zip 只省 ~20ms，不值。
- **清单与载荷必须在同一个 Release 里** → 客户端先读 `latest.json`、再按其 `url` 下 exe
  → 少挂一个就是「清单指到空处」；`releases/latest` 只在 Release 非 draft 时生效，所以 CI 一次挂全。
- **更新通道换成 GitHub Releases（11-12）** → 客户端读哪个仓库是常量（`update.rs` 的 `UPDATE_REPO`）
  → `releases/latest/download/latest.json` 是匿名 GET，**仓库必须公开**，否则直接 404、更新链静默死掉。

## 七、macOS / Windows 平台差异

- **mac 上「更新一次丢一次数据」** → `pick_data_dir` 优先 `<exe>/data`，mac 上即 `ZGit.app/Contents/MacOS/data`（可写→命中便携）
  → 换包装新版时数据随旧包进废纸篓、写进签名 bundle 还可能「已损坏」
  → mac 固定落 `~/Library/Application Support/zgit`，便携只保留 `ZGIT_DATA_DIR` 显式指定。
- **mac 兜底读 `APPDATA`** → mac 无此变量 → `None` → 落 `$TMPDIR/zgit`（系统定期清理）→ mac 分支单独判 home。
- **正斜杠进 argv** → `RepoSnapshot.path` 统一成正斜杠，`explorer.exe "D:/x"` 进程起得来但窗口不出、`wt -d` 参数非法不回退
  → Windows 侧 `native_path()` 把 `/` 换 `\`（`cwd` 保持 PathBuf 不转）；**单测夹具别把正斜杠 bug 钉成期望值**。
- **`.app` 是目录** → `resolve_program` 的 `is_file()` 必误判 → mac 放宽为「文件 或 `.app` 目录（去尾斜杠再判）」。
- **mac 自绘三键位置不对** → mac 用系统红绿灯 → `tauri.macos.conf.json` 设 `decorations:true` + `titleBarStyle:"Overlay"`
  + `hiddenTitle:true`，`WindowControls` 在 mac 返回 null，CSS 走 `html[data-platform="mac"]` 让 78px。
- **快捷键 `Ctrl+L` 在 mac 不灵** → 缺 metaKey → 抽纯函数，`Ctrl/Cmd` 都认。
- **截图/DPI 坑** → python 进程不 DPI 感知时 `GetWindowRect` 给缩放后坐标，PrintWindow 截出「右栏被切」假象
  → 先 `SetProcessDpiAwarenessContext(-4)`；`PrintWindow` 左侧那条 1px 绿线/灰阶带是抓图工具伪影，别当 bug 追。

## 八、协作与流程教训

- **多 agent 双写同一批文件撞过三次** → agent 报 failed 常只是收尾被框架掐断、文件其实已落盘
  → 报 failed 先查磁盘 mtime 再决定补派；**同一批文件只允许一个写入者，用物理文件边界隔离**，别靠口头约定。
- **按名字/命令行模糊 kill 会误杀** → 曾按「命令行含 vite.js」批量 kill，误杀 4 个别的项目 node
  → 清理进程只按 PID 精确关；真机验证结束清三样：`zgit.exe`、**vite dev server**、临时后台任务。
- **验证完必须连 dev server 一起收** → 只 kill 应用、vite 还在跑 → 下次 `tauri dev` 撞端口中止
  → 自查 `netstat -ano | findstr :2607`。
- **按「章节标题→大标题」切区间改 CSS 会误删夹在中间的大段** → 反复踩过（把 panel-head/设置样式一起删了）
  → **改 CSS 只用精确唯一片段 replace 或追加覆盖，绝不用两端锚点切区间**；删段落前按字节偏移核对首尾。
- **把组件从一个容器搬到另一个容器 = 换了一整套后代作用域**（v1.2.x 账号弹窗剥离）→
  `AccountSettings` 从 `.set-pane` 搬进 `.modal-b`，TSX 一行没改，但 `.modal-b input`(0,1,1)
  第一次命中它，把 15×15 的勾选框撑成 `width:100%; height:32px`，`.acct-row` 整排崩掉；
  同一批规则还让恒渲染的空 `.err` 占 21px、grid 里的 `.field` 多出 10px 下边距。
  **判据**：换祖先之前先 `grep -n "\.新祖先" src/styles.css` 数一遍会命中哪些后代规则，
  再逐条问「这条当初是给谁写的」—— 新容器上那批规则多半只服务于**某一个**弹窗，只是选择器写得宽。
  两种修法：收窄成那个弹窗的作用域（本次 `.modal-b .field*` → `.modal-clone .field*`），
  或在被搬内容上提特异性反压（`.acct .acct-pick`）。这类回归**跑单测抓不到**（jsdom 不做布局），
  要靠计算值断言或肉眼看。
- **`pane()` 没有兜底分支 → 未知分组静默渲染成「关于」** → `SettingsModal` 的 `pane()` 只有
  6 个 `if`，about 是函数末尾的裸 `return`；所以往 `SettingsSection` 里加一个分组却忘了加分支，
  用户点进去看到的是「关于」页 —— 不是空白也不是报错，比空白更难发现。
  **判据**：「按 key 选内容」的函数，末尾裸 return 应当是**未知值**的兜底（或至少让类型层穷举，
  加联合值时编译就红），不要让它顺手接住「最后一个已知值」。
- **同一件事写了两份实现 → 两边能力不对称**（v1.3 账号凭据录入）→ 账号页的内联表单与登录卡
  都在做「存一条凭据」，但卡上还有凭据助手探测与 GitHub Device Flow（拿令牌的正路），
  表单只有手填令牌 —— 用户在两处得到的可能性不一样，改一处还会忘另一处。
  **判据**：发现重复实现时，按「能力全集」决定留哪一份，把入口并到能力更全的那一份
  （本次入口改 `Overlay{kind:'login'}`、内联表单整块删），不要给两份各补一半。
- **不要给「必然失败」的选项** → 非空目录给「仍然克隆」，点了 git 必然拒绝（用户「这不是耍我吗」）
  → **只有选择能改变结果时才给选择**；风险 ≠ 必然失败。要么真实现（合并式克隆），要么删。
- **不要替用户改主意** → 入口本身在表达意图（「打开」= 我确信它是仓库），结果不符时该说出来，不该偷偷换成另一个操作。
- **hook 写在提前 `return` 之后 → 整个窗口空白**（v0.3.17 详情面板）：`DetailPanel` 有四处提前返回（贮藏 / 变更 / 详情未就绪），
  把 `useState` / `useAppStore` 写进了「提交详情」分支里 —— 停在变更页时少调用三个 hook，一选中提交就多调用，
  React 抛 `Rendered more hooks than during the previous render`，整棵树卸载。**症状不是报错弹窗，而是窗口内容全空**，
  只能从 `data/logs/zgit.log` 的 `[webview] Uncaught Error` 看到。
  → **组件里所有 hook 一律放函数顶部、任何 `return` 之前**；`useAppStore(...)` 也是 hook。
  → **新增分支渲染的用例必须用「同一棵已挂载组件」跨分支 rerender**，各自 `render()` 的用例永远抓不到这个问题
  （每条用例内 hook 数恒定）。见 `DetailPanel.branchSwitch.test.tsx`。
  → 同类问题可用 AST 扫：顶层语句里 hook 出现在提前 return / 条件体内 / 回调里即报。
- **python 文本模式写文件在 Windows 会把 LF 转 CRLF** → 本仓库是 LF → 改完按二进制 `replace(b'\r\n', b'\n')` 还原，否则整文件 diff。
- **关联规则上的字面量坑**：注释里写了会被正则扫到的字面量（如 `anchorOffset={4}`）会把契约测试弄红 → 注释也要避开。
- **提交拆分技巧**：同一文件跨主题拆不开时，`git diff -U3` 导出 patch、按 hunk（内容关键字比行号稳）筛、`git apply --cached --recount`；
  `raw.split("\n")` 末尾多一个空行会撑破最后 hunk，先 pop 掉。拆不动就合成一次提交，**别硬拆中间态**。
- **「删数据目录」曾经不叫重置**（2026-11-12，v0.35 删除迁移）→ 删掉 `<exe>/data` 后启动，
  仓库列表和标签组原封不动地回来了，排查半天：① `prefs.rs::migrate_legacy` 在新位置没有
  `prefs.json` 时从 `%APPDATA%/zgit` **整份复制**；② 前端 `loadSession()` 还会从 WebView2 的
  localStorage（`%LOCALAPPDATA%\com.zgit.app\EBWebView`，**不在 data/ 里**）把 v0.5 的会话搬回来。
  软件未上线 → 两条迁移都删掉，现在 `data/` 是唯一真相：删了就是空启动。
  **判据**：任何「新位置为空就去旧位置捞」的兜底，都会让「删目录」变成假动作；
  真要保留迁移，就得同时提供一个显式的 `--reset`，别让用户靠删目录猜。
  **删 `pub fn` 要连 `tests/` 一起 grep**：373c292 只清了 `src/` 里的内联单测，
  `tests/qa_data_dir.rs`、`tests/qa_mac_data_dir.rs` 还在 import 已删的 `prefs::migrate_from`
  与 `paths::mac_legacy_prefs_dirs`，`cargo test` 直接编译失败（E0425 / E0432），
  CI 从 v0.3.8 起连红三轮才发现。本地跑一次 `cargo test --no-run` 就能拦。
- **换品牌资源是「一套资产」，不是一张 PNG** → 4fdc631 只换了 `src-tauri/icons/*`（任务栏 / 安装包），
  标题栏左上角 `IconMark`（内联 SVG）还是 Tauri 默认的三个空心环 → 同屏两套品牌说法，用户一眼看出来。
  **清单一律列全**：① `src-tauri/icons/*`（`npx tauri icon` 重生成）② `IconMark`（16px 光学版，
  语义必须与图标一致，不许等比缩）③ `.brand-mark` 容器（方块 / 圆）④ 关于页等品牌位。
  对照页 `prototype/brand-mark.html`，契约 `Icons.brandMark.test.tsx`。
- **「对比视图显示不全文件」不是渲染 bug，是 git diff 的语义**（2026-11-13，v0.3.10 全文件开关）→
  `git diff` 默认只输出改动块 ±3 行上下文，文件中间没改的行**根本不在文本里**，
  所以「新文件/未跟踪文件看着是整份、已跟踪改动文件只有几行」这个「有时候」是必然的：
  前者走 `--no-index` / 新增，git 会把整份文件当新增行吐出来。
  → 想看整份文件就在参数里加 `-U999999`（两块间隔 < 2n 会合并，取一个比文件都大的值
  等价于「整份一个 hunk」；**方向不能反过来**，去掉上下文只会更看不到全文）。
  代价是文本量随文件长度线性增长：越过后端 `MAX_LINES` 上限时必须**自动退回 hunk 视图**，
  否则默认开关会把大文件直接变成「已省略展示」，比原来的 hunk 视图更差。
  截断分支别忘了把 `fullContext` 标回 `false` —— 前后端都以这个字段为准，否则按钮亮着却看到提示块。
  顺带：numstat 预判那条分支不读文件内容，`byteSize` 是 0，提示文案别硬拼成「文件过大（0 B / N 行）」。

- **并行跑 `cargo test --lib` 会偶发挂死或挂用例（v0.3.18）** → 症状：`git::sync` /
  `git::push_ctx` 下那些真的 `git init` / `push` / `clone` 的用例，有**两种**表现：
  ① 偶发失败，且**挂点不固定** —— 同一个提交连跑两次全量，两次挂的是不同用例（本轮先后见过
  `pull_ignores_pull_rebase_config` 与 `push_all_pushes_current_branch_and_tags_only`，
  两条这一轮都一行没改）；
  ② **偶发挂死**（更严重）—— 测试二进制还活着但 CPU 不再涨，系统里只剩 1 个 git 子进程，
  本轮两次分别 7 分 34 秒、4 分 28 秒仍不返回，只能 kill。这种会挂住 CI 直到超时。
  **判据**（三条同时成立就不是断言错）：① 单跑必过 ② 串行全绿（`git::` 294 条一条不挂）
  ③ 挂的用例本次未改动 —— 那就是并发跑真 git 时的 tempdir / 子进程争用（Windows 上还会叠上
  杀毒扫临时目录）。断言错不会「换着用例挂」。
  **做法**：先 `cargo test --lib <用例名>` 单跑确认，确认是争用就照常往下走，
  **别当成本次改动引入的回归**去改实现；正式修法是给这些夹具加进程级互斥，或者在 CI 上
  改成 `cargo test --lib -- --test-threads=1`（本地想快可以拆两种跑法：
  `--skip git::` 并行 + `git::` 串行），不是把用例改松。
  **警告**：不要用「失败自动重试」把它遮掉 —— 这批用例是 `--force-with-lease`、refspec、
  裸 `--force` 之类破坏性行为唯一的真实验证，重试会让真正的回归以 1/N 的概率漏过去；
  而挂死那条重试也一样挂。

- **`{...tip()}` 挂在容器上，容器内 `disabled` 按钮自己的气泡就永远弹不出来**（v0.5 动态 `title` 迁移）
  → 症状：容器挂了 `tip('外层')`，里面有一颗 `disabled` 的按钮自带 `tip({ title, desc })`；
  悬停那颗禁用按钮，弹出的是**外层**文案（本例：悬停侧栏被灰掉的 `+`，看到的是「收起」，
  而不是「还没有提交，建不了分支」）。
  原因：`tip()` 靠 `onMouseEnter` 派发，React 对 `disabled` 表单控件**跳过它自己的 enter 派发**，
  但**祖先的照常派发**，且 enter 在冒泡链里**祖先排在后面** → 祖先后执行、后 `schedule()`，
  把内层的 timer 顶掉。`tip()` 里那个 `onMouseOver` 兜底层救不了这一条：它确实会在
  disabled 元素上触发，但 `mouseover` 早于 enter 派发，仍被祖先覆盖。
  做法：气泡挂在**离目标最近的那一层**；不要挂在「包着一堆子按钮」的容器上。整块区域都要
  气泡时，挂到那个区域**自己的文本节点**上（`Sidebar` 的 `.side-title` → `.side-name`），
  别挂行容器；挂了容器的代价是行内每个禁用子按钮的说明全部失效。
  反例：`Sidebar.tsx` 的 `.side-title`（⇅ 与 `+` 的祖先）—— 迁移时挂上去过，被这条打回来。
  顺带把 `memo` 那条也记准（2026-11 纠正过一次，旧写法会挡死正确做法）：
  **不能把 `tip()` 的 handler 当 props 传给** memo 组件（每次渲染新建 5 个函数对象，
  浅比较必失效）；但组件**内部**给自己的 DOM spread `{...tip()}` 是安全的 ——
  `memo` 只看父传的 props。  `HistoryRow` / `FileRow` / `DirRow` 现在都走后者：
  `title` 这个 **字符串 prop** 的 API 不变，气泡在组件内部渲染时才展开。

- **焦点切回窗口时冒出「莫名其妙」的气泡**（2026-12-08，截图里它落在窗口左上角）
  → 现象：切回窗口偶尔弹一个跟哪个元素都对不上的 tip，位置在左上角、箭头指空气。
  原因两条：① 焦点刷新 / 切标签会重建列表（`switchEpoch` 连容器都换），React 卸载元素
  **不派发 `mouseleave`**，排队中的 480ms timer 照常到点 → 拿**已卸载元素**的
  `getBoundingClientRect()`（全 0）定位；② 窗口重新激活时浏览器会补发合成鼠标事件恢复
  hover 态，配合同一次刷新换掉光标底下的 DOM，用户一动没动就弹一个。
  做法：emit 前校验 `anchorUsable()`（`isConnected` + `checkVisibility()`，隐藏子树里
  前者仍为真、矩形却全是 0）；气泡挂着期间每 250ms 复核一次并在锚点消失时自己收；
  窗口 `focus` / `visibilitychange:hidden` 也收气泡（WebView2 的 `blur` 不可靠）；
  鼠标触发的气泡要求「激活后有过真实 `pointermove`/`pointerdown`」才认。
  **别用「矩形全 0」做判据** —— jsdom 里所有元素矩形都是 0，整套单测会一起红。
  收气泡的那段复检要避开「有新气泡在排队」（`hideTip()` 会连 pending timer 一起清）。

- **「错峰循环结束」≠「最后一片落定」（v0.4.7 三段式聚集段）** → 收拢循环是
  `for (…) { 起动画; await wait(stagger) }`，循环退出时最后一片才刚起飞；
  真正的落定还要再等 `gather − stagger`。把「打包 / 淡出 / 移除副本」挂成
  `after(140, …)` 写在循环末尾，就会在最后一片**还在半空**时把它删掉 ——
  症状是「最后一两片凭空消失」，而前面的都好好的，很容易被当成时序抖动。
  做法：所有收尾都排在 `await wait(gather − stagger)` 之后，或直接用
  `await wait(gather)` 一把等齐（多等几十毫秒没人看得出来）。

- **同一个动作的「主按钮」和「caret 菜单」是两条独立代码路径**（v0.4.7 查漏）→
  症状：拉取 / 推送的**主按钮**有完整三段式动效，而同一个 caret 菜单里的
  「合并更新 / 变基更新 / 强制更新」是直接 `void store.xxx()`，一条动画都没有；
  更隐蔽的是 store 那侧返回 `Promise<void>`，动效根本无从判断「成没成」，所以
  接不上不是「忘了加一行」，而是**返回值口径就缺**。
  做法：改这一类「一个动作多个入口」的东西时，先按入口清单过一遍 ——
  主按钮 / caret 菜单项 / 弹窗里的选项 / 弹窗里的重试 / 状态栏入口。
  能共用同一个 `play()` 就共用（本次把 merge / rebase 塞进 `startPull(run, quiet)`，
  只多一个 `quiet` 开关，落的还是同一套聚集点与落点）。
  反过来，**明确不接**的入口要写进 `ai/03-decisions.md`，否则下一轮又会被当成漏做。

- **源列表要「丝滑缩短」，收缩就不能写在 CSS 里** → 高度收缩必须能**撤回**
  （提交失败时行要原位长回去给弹回的卡片当落点），所以只能走 WAAPI + `cancel()`；
  CSS 里那条 `.chg-row.is-out` 只留 `opacity` / `overflow` / `pointer-events`。
  同一个理由的反面：**推送的源行不许收缩** —— 那些提交推完仍在历史列表里，
  缩没就是谎报一次「数据少了」，那里只降不透明度。

- **「没配上游」≠「远端没有副本」**（2026-12-03，删分支弹窗实机踩到）→
  症状：本地 `feat/ime-switch` 与 `origin/feat/ime-switch` 都是 `fda1c79`，
  右键删本地分支时弹窗却写「没有远端副本 / 只在本地 / 删掉就找不回来」，还把
  「强制删除」摆成唯一出口 —— 风险被凭空放大。
  原因：判据写的是 `branch.upstream !== null`。上游是推送时 `-u` 写进 config 的
  跟踪关系，**没配只是当初没带 `-u`**；`branches.remote` 里那条同名引用一直都在。
  做法：**「配置里的意图」和「仓库里的事实」分开判**。副本要查远端列表
  （`<remote>/<name>` 精确匹配，别用 `endsWith('/'+name)`：`origin/foo/bar` 也以
  `/bar` 结尾）；上游只用来决定「能不能顺手删远端」。有上游时反过来先信上游 ——
  远端列表可能只到上次 fetch，别拿过期列表否认它。
  同一族的坑见 v0.3.9 / v0.3.14：界面替 git 编结论，一次说成「没风险」，一次说成
  「有风险」。两边的修法都是同一句：**能查的事实不要用配置推断**。

- **右键菜单里「有这个能力」不等于「有这个入口」**（同日）→ 删除远端分支的命令
  （`delete_remote_branch`）早就有，但只藏在「删本地分支」弹窗的一个勾选项里，
  右键远端分支那行反而没有删除项 —— 用户得先找到一个本地同名分支才删得掉远端。
  做法：加动作前先按「同一动作的入口清单」过一遍（右键菜单 / 弹窗 / 工具栏 / 状态栏），
  缺哪个人们自然会去找的地方就补上；补的时候按危险程度单独分组并压 `danger`。

- **私有仓库克隆报 SSL 错误 ≠ 没登录**（2026-12-08 主公实机报）→
  症状：`fatal: unable to access '…': OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0`，
  用户以为要填账号密码，反复登录也没用。
  原因：`errno 0` = 对端一个字节没回就关连接，**TLS 都没建起来**，请求根本没到认证环节；
  私有仓库只是「必须连上才判权限」，和公开仓库走同一条通道。
  另一半原因在 git 自身：**libcurl 不读 WinINET 的「系统代理」**（`Internet Settings`
  里 `ProxyEnable/ProxyServer`），浏览器能上网、git 直连就是 reset。
  做法：① 这类 stderr 统一归 `NETWORK`（含 schannel 的 `Recv failure: Connection was reset`），
  文案直说「不是账号密码的问题」；② `infra/proxy.rs` 把系统代理注入子进程环境，
  `ProxyOverride` 翻译成 `NO_PROXY`（`192.168.*` → `192.168.0.0/16`，否则内网 GitLab 会被塞进代理），
  `ProxyEnable=0`（TUN 模式）时**不注入**；环境里已有 `HTTPS_PROXY` 一律让路。
  排查手法：同一台机器用 shell 跑同参数 `git clone` 一次 —— 成功就说明凭据与 CA 都没问题。

- **`opener:allow-open-url` 不等于「能打开网页」**（2026-12-08 主公实机报「没拉起浏览器」）→
  症状：点「使用网页授权」，界面写着「浏览器已打开」，屏幕上什么也没弹。
  原因：那条 capability 只放行**命令**，`open_url` 还要过一道路径白名单（scope）。
  少了 `opener:allow-default-urls`（提供 `http://*` / `https://*` 条目）时插件直接拒掉，
  而 `openExternal` 的 catch 把它吞了 —— 界面上零反馈。
  做法：capability 里两条都要；`openExternal` 改成返回 `boolean`，调用方据此换话术
  （授权码面板在 `false` 时把地址摆到屏幕上 + 「复制链接」）。
  另一条同源教训：那句「浏览器已打开」是**先写后验**的 —— `openExternal` 是异步的，
  失败时假话已经挂在屏幕上好几帧。改成三态（`null` 打开中 / `false` 没打开 / `true` 已打开），
  没说成的事不先说。

- **Device Flow 里「先展开表单」= 一次闪烁**（同日）→
  症状：点「使用网页授权」，画面先跳到用户名 / 密码，再跳到授权码。
  原因：`startDeviceAuth` 开头调了 `openLogin()`（还会顺带跑一次凭据助手探测），
  而设备码要等网络请求回来。表单只在**申请失败退回手填**时才该展开。

- **`Edit` 写完文件，整份行尾从 LF 变成 CRLF**（2026-12-08）→
  症状：明明只改了三十来行，`git diff --stat` 却说 `SettingsModal.tsx | 2019 +++---`，
  整份文件红绿各一半，`FloatingMenu.tsx | 1130` 同样离谱。
  原因：仓库里所有文件都是 **LF**（`.gitattributes` 只把 `index.html` 钉成 `eol=lf`，
  其余靠检出保持 LF），而写文件的路径按 Windows 习惯落成了 CRLF —— `git diff`
  于是认为**每一行**都变了。真改动被 1600 多行噪音盖住，评审根本看不出来。
  判据：`git diff --numstat` 的加 / 减两个数都接近文件总行数就是它；
  `tr -cd '\r' < 文件 | wc -c` 一量就知道（HEAD 那份应该是 0）。
  做法：`sed -i 's/\r$//' <文件>` 逐份修回，再看 `git diff --stat`，数字应落到真实改动量
  （那次从 2662/1655 收敛到 1193/186）。**收口前扫一眼 diff 规模**，别把行尾噪音当产出。

- **`git log --all --date-order` 的成本与 `--max-count` 无关**（2026-12-10）→
  症状：休眠项目打开，历史加载特别慢；历史越多越慢，且改分页大小（2000 → 500）没用。
  原因：`--date-order` 在 git 内部走 `limit_list()`，必须把可达提交**全部**读出来排序，
  `--max-count` 起不到提前终止作用 —— 成本 ≈ O(仓库总提交数)。合成仓库实测（6 万提交）：
  `-n 10` 与 `-n 2000` 都是 254ms；去掉 `--date-order` 是 87ms；单分支 `git log HEAD` 85ms。
  判据：`time git log --all --date-order -n 10` 与 `-n 2000` 耗时一样，就是这条。
  做法：① 打开仓库时后台补 `.git/objects/info/commit-graph`（`git commit-graph write
  --reachable`，generation number 让它能提前收敛，同仓库 254ms → 85ms；休眠仓库通常没写过，
  活跃仓库常被 IDE / gc 顺手写）——`git/graph_cache.rs`，一天最多重写一次；
  ② 首屏页大小 500（不是 2000），滚动增量加载。

- **虚拟列表「首帧退回全量渲染」是隐藏的卡顿源**（2026-12-10）→
  症状：历史列表数据到了以后要顿一下，历史越多越明显；分页改小后仍能感觉到。
  原因：`useVirtualizer` 在渲染那一刻 `getScrollElement()` 还是 null（ref 要等 commit 后有值），
  量不到容器 → `getVirtualItems()` 为空 → 调用方为了不白屏退回 `rows.map()` **全量渲染**
  一帧（500~2000 行，每行泳道 SVG + 五列）。那一帧立刻被虚拟渲染替换，但成本已经付了。
  做法：给 `useVirtualizer` 传 `initialRect`（本项目 `useVirtualRows` 的 `initialRows`，
  历史列表传 40 行）——首帧按估算视口产出可见窗口，真实尺寸到了再修正。
  注意 `VIRTUAL_THRESHOLD` 必须**小于** `LOG_PAGE_SIZE`，否则首屏那一页根本不走虚拟。

---

## 已废弃做法（别再回头用）

- 用 `prototype/` HTML 原型当视觉基准 / 改原型同步 CSS —— 原型目录已删除，CSS 只有 `src/styles.css` 一份。
- 在子目录放第二份 `.gitignore`（曾 `app/.gitignore` 与根重复 4 条漂移）—— 只有根 `.gitignore` 一份。
- `git add -A` / `git add .` 批量暂存。
- 把 `app/` 当项目根（前端与 `src-tauri` 现直接在仓库根）。
- `.hist-scroll { scrollbar-gutter: stable }` + `fillDescWidth` 自己算列宽（已被 `useListWidth` → `--list-w` 取代）。
- `tauri-plugin-updater`（SMB 不是 http；NSIS 会换安装目录丢 `data/`）。
- Tailwind / 组件库重写样式；`width: max-content`；`.menu`/`.tool-caret`/`.tool-split` 上用 `:has()`（WebView2 版本顾虑）。
- 把标题栏仓库下拉与标签条并存（功能重叠，已合并进标签条）。
- 用 `%APPDATA%` 存业务数据、把安装目录改到别处（数据必须跟着 exe 走，mac 落 Application Support）。
- 只提交三个版本文件漏 `Cargo.lock`（`cargo build --locked` 会失败）。
