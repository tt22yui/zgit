# AGENTS.md · ZGit 仓库入口

本文件是给**所有 AI 编码助手**（Claude Code / Codex / Cursor / Gemini CLI / Copilot / Windsurf…）
和人的极简入口。唯一约定与经验都在 `ai/`，这里不复制正文，避免多份漂移。

## 先读这三处

- **仓库约定**（30 秒定位 / 常用命令 / 提交约定 / 发布流程 / 改 UI 约定）→ `ai/01-conventions.md`
- **经验教训**（踩过的坑，改代码前扫相关主题）→ `ai/02-lessons.md`
- **关键决策**（为什么这么设计）→ `ai/03-decisions.md`

Tauri 2 · IPC · capabilities · 多窗口 → `ai/skills/tauri-v2/SKILL.md`（命令清单在同目录 `references/`）。
索引与版本管理规则见 `ai/README.md`。

## 三条最高危红线（其余都是「读错就做错」，只有这三条是「忘了就出事」）

1. **发布 = 定版，不是打包/上传/推送**：升版本号（默认 patch +1）→ 只提交五个版本文件 + `CHANGELOG.md` → 打 annotated tag `vX.Y.Z`。
   用户没说「推送」就**不推送**。详见 `ai/01-conventions.md`「发布」。
2. **只提交本次涉及的文件，禁止 `git add -A` / `git add .`**。
3. **暂存区有未提交内容先停下提醒**，列明细让用户决定，绝不把别的改动卷进版本提交。

> 前端与 `src-tauri/` 直接在仓库根（标准 Tauri 结构，**没有 `app/` 这一层**）。
> 提交前最低门槛：`npx tsc --noEmit` 干净 + `npx vitest run` 全绿。
