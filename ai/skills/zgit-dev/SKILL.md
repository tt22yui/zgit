---
name: zgit-dev
description: "ZGit 本仓库的开发约定索引（Tauri 2 IPC / 样式 / 发布流程 / 经验教训）。动 src-tauri、ipc.ts、styles.css、.github 或要发版时先读这里指向的文件。"
---

# ZGit 开发约定（入口）

真正的内容在仓库里（提交入库、团队共享）：

- **仓库约定 / 30 秒定位 / 发布流程** → `ai/01-conventions.md`
- **Tauri 2 / IPC / capabilities / 多窗口** → `ai/skills/tauri-v2/SKILL.md`
  （命令清单在 `ai/skills/tauri-v2/references/command-inventory.md`）
- **踩过的坑（换个人会再踩第二次的）** → `ai/02-lessons.md`
- **关键架构决策（为什么这么选）** → `ai/03-decisions.md`
- **样式**：集中在 `src/styles.css`，手写 CSS 变量 + 三套主题令牌，不引 Tailwind / 组件库
- **发布/更新** → `docs/05-release.md`、`.github/workflows/release.yml`
- **架构** → `docs/02-architecture.md`、`docs/archive/01-v0.3-界面重构.md`

读文件的顺序建议：先 `ai/README.md`，再按需跳对应文件。
