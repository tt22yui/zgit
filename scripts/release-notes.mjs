/**
 * 从 `CHANGELOG.md` 抽当前版本的段落，生成 GitHub Release 的正文（body）。
 *
 * 为什么需要它：`release.yml` 原来的 `generate_release_notes: true` 是让 GitHub 自动
 * 生成说明 —— 但那套只收录**通过 Pull Request 合并**的提交。本仓库是直接往 main 上推
 * （至今 0 个 PR），于是 v1.1.4 的 Release 正文只剩一行 `Full Changelog` 链接，看上去
 * 像「没有发布日志」。改成「CHANGELOG 怎么写，Release 就怎么显示」，一条正文只有一个来源。
 *
 * 顺带保证格式：CHANGELOG 里没记这一版时不会静默发布一条空正文，而是打出 warning 并把
 * 「本版未记条目」写进正文 —— 发布后一眼能看出来漏了。
 *
 * 用法（仓库根目录）：
 *   node scripts/release-notes.mjs                          # 版本取 package.json
 *   node scripts/release-notes.mjs --tag v1.1.4             # 指定 tag（CI 传 github.ref_name）
 *   node scripts/release-notes.mjs --out .release-notes.md  # 落盘（CI 用 body_path 读它）
 *   node scripts/release-notes.mjs --stdout                 # 只打印
 *
 * 正文尾部会自动补一条 compare 链接（上一个有 `## vX.Y.Z` 段的版本 → 本版）。
 * 仓库地址从 `git remote get-url origin` 解析，取不到就用 `--repo owner/name` 显式给；
 * 都没有则省略该行（不报错，本地没配 remote 也能跑）。
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHANGELOG = join(ROOT, "CHANGELOG.md");

const argv = process.argv.slice(2);

function flag(name) {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

const toStdout = argv.includes("--stdout");
const outPath = resolve(ROOT, flag("--out") ?? ".release-notes.md");
const repoArg = flag("--repo");

function die(message) {
  console.error(`✗ ${message}`);
  process.exit(2);
}

function warn(message) {
  console.error(`! ${message}`);
}

function readVersion() {
  const tag = flag("--tag");
  if (tag) {
    const match = /^v?(\d+\.\d+\.\d+)/.exec(tag.trim());
    return match ? match[1] : die(`--tag 不是 vX.Y.Z 形式：${tag}`);
  }
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  if (typeof pkg.version !== "string") die("package.json 里没有 version 字段");
  return pkg.version;
}

/** 按 `## ` 切段。只认 `## vX.Y.Z` 是版本段，`## 未发布` 之类照切但不参与版本匹配。 */
function splitSections(text) {
  const sections = [];
  let current = null;
  for (const line of text.split("\n")) {
    const heading = /^##\s+(.*)$/.exec(line);
    if (heading !== null) {
      const title = heading[1].trim();
      const version = /^(v\d+\.\d+\.\d+)\b/.exec(title);
      current = { title, version: version ? version[1].slice(1) : null, lines: [] };
      sections.push(current);
      continue;
    }
    if (/^#\s/.test(line)) {
      current = null; // 一级标题之后的导语不算任何段
      continue;
    }
    if (current !== null) current.lines.push(line);
  }
  return sections;
}

function repoSlug() {
  if (repoArg) return repoArg.trim();
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
    const match = /github\.com[:/]+([^/]+\/[^/.]+?)(?:\.git)?\/?$/.exec(url);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function bodyFor(version, sections) {
  const index = sections.findIndex((section) => section.version === version);
  const slug = repoSlug();

  if (index < 0) {
    warn(
      `CHANGELOG.md 里没有 \`## v${version}\` 段 —— 发布说明会是空壳。\n` +
        `  发版前把「## 未发布」改成「## v${version} — 一句话标题」再提交。`
    );
    const previous = sections.find((section) => section.version !== null);
    const tail = slug ? compareLine(slug, previous?.version, version) : "";
    return `本版（v${version}）未在 \`CHANGELOG.md\` 里记条目。${tail ? `\n\n${tail}` : ""}`;
  }

  const lines = sections[index].lines.slice();
  // 段首的独立日期行（`2026-12-02`）去掉：Release 页面标题下本来就显示发布时间，
  // 正文再顶一行日期只是噪声。
  const firstContent = lines.findIndex((line) => line.trim() !== "");
  if (firstContent >= 0 && /^\d{4}-\d{2}-\d{2}$/.test(lines[firstContent].trim())) {
    lines.splice(firstContent, 1);
  }
  const body = lines.join("\n").trim();
  // 上一个版本：往下找最近一个版本段（CHANGELOG 新到旧排列）
  const previous = sections.slice(index + 1).find((section) => section.version !== null);
  const tail = slug ? compareLine(slug, previous?.version, version) : "";
  if (tail) return body ? `${body}\n\n${tail}` : tail;
  return body;
}

function compareLine(slug, previous, version) {
  if (!previous) {
    return `**完整变更**：https://github.com/${slug}/releases/tag/v${version}`;
  }
  return `**完整变更**：[v${previous}...v${version}](https://github.com/${slug}/compare/v${previous}...v${version})`;
}

const version = readVersion();
const text = readFileSync(CHANGELOG, "utf8").replace(/\r\n/g, "\n");
const body = bodyFor(version, splitSections(text));

if (body.trim() === "") {
  warn(`v${version} 的段落是空的，Release 正文会是空白。`);
}

if (toStdout) {
  console.log(body);
  process.exit(0);
}

writeFileSync(outPath, `${body}\n`, "utf8");
console.log(`✓ 发布说明已写入 ${outPath}（v${version}，${body.length} 字符）`);
