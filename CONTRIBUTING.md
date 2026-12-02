# 参与贡献

感谢愿意帮 ZGit 变得更好。这里是「怎么跑起来、怎么提交」的最小说明，
**详细的仓库约定不在这里复制**——正文只有一份，见 [`ai/01-conventions.md`](ai/01-conventions.md)。

## 环境

| 依赖 | 版本 | 说明 |
|---|---|---|
| Node.js | **22.22.2+**（推荐 24 LTS） | 前端构建与测试。低于 22.22.2 装依赖会 `EBADENGINE`（`jsdom@30` 的 engines 是 `^22.22.2 \|\| ^24.15.0 \|\| >=26.0.0`） |
| Rust | stable（`rustup`） | Tauri 后端 |
| Git | 2.30+ | 应用本身靠它工作，`git --version` 需在 PATH 里跑通 |
| WebView2 | 系统自带 | Windows 10/11 已内置 |

```bash
git clone https://github.com/tt22yui/zgit.git
cd zgit
npm install
```

## 常用命令

全部在**仓库根目录**执行：

| 命令 | 作用 |
|---|---|
| `npm run tauri dev` | 开发模式：前端 HMR，改 Rust 会触发重编 |
| `npx tsc --noEmit` | 类型检查（等价 `npm run typecheck`） |
| `npx vitest run` | 前端单测全量跑一遍（等价 `npm test`） |
| `npm run build` | 前端产物（`tsc` + `vite build`），`tauri::generate_context!` 编译期要读 |
| `cargo test --manifest-path src-tauri/Cargo.toml` | Rust 单测 |

## 提交约定

- **格式**：Conventional Commits（`feat:` / `fix:` / `docs:` / `chore:` / `refactor:` / `test:` / `perf:`），
  标题一句话说清「改了什么」，正文说「为什么」。
- **范围**：一个提交只做一件事。**只 `git add` 本次实际改过的文件**，不要 `git add -A` / `git add .`。
- **风格**：变量命名、模块边界、注释密度、错误处理方式，都按 [`ai/01-conventions.md`](ai/01-conventions.md) 来；
  踩过的坑记在 [`ai/02-lessons.md`](ai/02-lessons.md)，架构取舍记在 [`ai/03-decisions.md`](ai/03-decisions.md)。
- 一次提交信息有多段时，写到临时文件再 `git commit -F <file>`，别在 `-m` 里塞换行。

## PR 前的门槛

提 PR 前请确保下面几条都在本地过了（CI 只发包、不跑测试，这几条全靠自觉）：

1. `npx tsc --noEmit` 干净，零错误；
2. `npx vitest run` 全绿；
3. 动了 Rust → `cargo test --manifest-path src-tauri/Cargo.toml` 全绿；
4. 动了界面布局或区域划分 → 同步 `assets/ui-map-changes.svg` / `assets/ui-map-history.svg` 与 `README.md` 的「界面地图」两张表；
5. `git status --porcelain` 里没有多余的无关文件。

PR 描述里请写：**改了什么、为什么这么改、怎么验证的**（贴命令与结果即可，截图更好）。
新功能建议先开 issue 对齐预期，避免做完才发现方向不一致。

动手前先看 [`README.md`](README.md) 的「原则：只为 Git 做扩展，纯本地、不收集、无账号」一节——
这个项目只给 Git 加一层界面，不接遥测、账号体系、云同步，也不把仓库内容上传到外部服务；
这类 PR 不用写完再被拒。

## 安全问题

请**不要**用公开 issue 报漏洞，走 [`SECURITY.md`](SECURITY.md) 的私下渠道。

## 许可

本项目以 [AGPL-3.0-only](LICENSE) 发布。提交 PR 即表示你同意自己的贡献按同一许可分发。
