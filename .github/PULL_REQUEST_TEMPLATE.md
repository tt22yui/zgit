## 改动说明

<!-- 改了什么、为什么这么改。一个 PR 只做一件事；顺手改的无关内容请拆出去。 -->

## 关联 issue

<!-- 形如 Closes #12 / Refs #34；没有就写「无」。 -->

## 自查清单

- [ ] `npx tsc --noEmit` 干净，零错误
- [ ] `npx vitest run` 全绿
- [ ] 动了 Rust → `cargo test --manifest-path src-tauri/Cargo.toml` 全绿
- [ ] **只提交了本次实际改过的文件**（没有 `git add -A` / `git add .`，`git status --porcelain` 里没有无关文件）
- [ ] 提交信息是 Conventional Commits 格式（`feat:` / `fix:` / `docs:` / `chore:` / `refactor:` / `test:` / `perf:`）
- [ ] 改了界面 → **三套主题都看过**（浅色 / 深色 / 暖沙），窄窗口没被挤坏
- [ ] 改了界面布局或区域划分 → 同步 `assets/ui-map-changes.svg` / `assets/ui-map-history.svg` 与 `README.md`「界面地图」两张表
- [ ] 新增的约定 / 踩到的坑 → 已写进 `ai/01-conventions.md` 或 `ai/02-lessons.md`
- [ ] 没有在代码、注释、日志里硬编码个人信息、令牌或私有路径

## 验证方式

<!-- 贴命令与结果；界面改动贴改动前后的截图（三套主题各一张最好）。 -->
