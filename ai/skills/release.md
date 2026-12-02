---
name: release
description: "ZGit 的发布流程（定版）：升版本号（默认 patch +1）、只提交五个版本文件与 CHANGELOG.md、打 annotated tag vX.Y.Z，默认不推送。触发场景：发布 / 发版 / 出个版本 / release / 升版本号 / 定版。"
---

# ZGit · 发布（定版）

> **这是 AI 技能，不是用户文档。** 本文件回答「发版时敲什么、按什么顺序」；
> 用户要看的产物、回滚、签名与产物出口在 `docs/05-release.md`。两件事分开写，别混。

规则正文只有一处：**`ai/01-conventions.md` →「发布」**。这里不复制，避免两份漂移。

## 三条速记

- 版本脚本：`python scripts/bump_version.py`（`--dry-run` / `--part minor` / `--to 0.2.5`）
- 五个版本文件：`package.json`、`package-lock.json`（顶层与 `packages[""]` 两处）、
  `src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`（`zgit` 那一条）；
  外加 `CHANGELOG.md`：把「## 未发布」改成 `## vX.Y.Z — 一句话标题` + 日期，**必须在 tag 之前提交**
- 自检发布说明：`node scripts/release-notes.mjs --tag vX.Y.Z --stdout`（Release 正文就取这一段）
- tag 用 annotated，名 `vX.Y.Z`，message「`vX.Y.Z` · 一句话标题」；**默认只提交不推送**

## 边界

发布 = 定版，**不构建、不打包、不上传、不推送** —— 那些是流水线下一段。
暂存区非空就停下来问，绝不顺手把工作区改动扫进版本提交。

## 为什么是这个路径

零配置的全局触发按 `ai/skills/<名字>.md` 找仓库技能；放进子目录（`skills/release/SKILL.md`）
它就找不到，会退回那套通用兜底 —— 兜底读不到本仓库的四条硬规则与 `bump_version.py`。
**别再挪回子目录。**
