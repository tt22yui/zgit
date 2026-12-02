#!/usr/bin/env python3
"""
升版本号（默认 patch），只改「版本号字段」本身，不重排、不格式化任何文件。

仓库约定见 AGENTS.md「发布」一节。为什么不用 npm version / cargo set-version：
  - `npm version` 会顺手打 tag、跑 git 命令，跟「先看暂存区、再决定提交」的顺序打架；
  - `cargo set-version` 要装 cargo-edit；
  - 多语言项目里版本号散在 5 个文件，逐个手改容易漏，且 json 用库反序列化再写回会
    把整个文件的缩进/键顺序全变掉 —— 只做「字段级替换」才不会污染 diff。

用法：
  python bump_version.py                     # patch +1
  python bump_version.py --part minor        # 0.1.2 → 0.2.0
  python bump_version.py --part major        # 0.1.2 → 1.0.0
  python bump_version.py --to 0.2.5          # 指定版本
  python bump_version.py --dry-run           # 只报告，不落盘
  python bump_version.py --root /path/to/repo

退出码：0 成功 / 2 参数或环境问题（版本号不一致、找不到任何版本文件）
"""
from __future__ import annotations

import argparse
import io
import os
import re
import sys

SKIP_DIRS = {
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".venv",
    "venv",
    "__pycache__",
    ".workbuddy",
    ".idea",
    ".vscode",
    "vendor",
}
MAX_DEPTH = 4

SEMVER = re.compile(r"^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$")


def looks_like_version(value: str) -> bool:
    return SEMVER.match(value) is not None


def core(version: str) -> str:
    match = SEMVER.match(version)
    if match is None:
        raise ValueError(f"不是 x.y.z 形式的版本号：{version!r}")
    return ".".join(match.groups())


def bump(version: str, part: str) -> str:
    major, minor, patch = (int(part_) for part_ in core(version).split("."))
    if part == "major":
        return f"{major + 1}.0.0"
    if part == "minor":
        return f"{major}.{minor + 1}.0"
    return f"{major}.{minor}.{patch + 1}"


def find_files(root: str) -> list[str]:
    found: list[str] = []
    for current, dirnames, filenames in os.walk(root):
        depth = os.path.relpath(current, root).count(os.sep)
        if depth >= MAX_DEPTH:
            dirnames[:] = []
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".git")]
        for name in (
            "package.json",
            "package-lock.json",
            "tauri.conf.json",
            "Cargo.toml",
            "Cargo.lock",
            "pyproject.toml",
        ):
            if name in filenames:
                found.append(os.path.join(current, name))
    # 稳定顺序：外层目录优先（package.json 在 src-tauri/Cargo.toml 之前）
    found.sort(key=lambda p: (p.count(os.sep), p))
    return found


def read_version(path: str) -> str | None:
    """读出这个文件里的版本号；读不到返回 None。"""
    text = read_text(path)
    name = os.path.basename(path)

    if name in ("package.json", "tauri.conf.json"):
        match = re.search(r'"version"\s*:\s*"([^"]+)"', text)
        return match.group(1) if match else None

    if name == "package-lock.json":
        # 只认顶层的 2 空格缩进那一行：依赖项里也有 `"version"`，不能取第一处就算
        match = re.search(r'^  "version": "([^"]+)"', text, re.MULTILINE)
        return match.group(1) if match else None

    if name == "Cargo.toml":
        return read_toml_version(text, "package")

    if name == "Cargo.lock":
        return read_lock_version(path, text)

    if name == "pyproject.toml":
        return read_toml_version(text, None)

    return None


def crate_name(lock_path: str) -> str | None:
    """从同目录的 Cargo.toml 取本包名 —— Cargo.lock 里只认这个包的那一条。"""
    manifest = os.path.join(os.path.dirname(lock_path), "Cargo.toml")
    if not os.path.isfile(manifest):
        return None
    text = read_text(manifest)
    in_package = False
    for line in text.splitlines():
        header = re.match(r"^\s*\[([^\]]+)\]\s*$", line)
        if header is not None:
            in_package = header.group(1).strip() == "package"
            continue
        if not in_package:
            continue
        match = re.match(r'^\s*name\s*=\s*"([^"]+)"\s*$', line)
        if match is not None:
            return match.group(1)
    return None


def read_lock_version(lock_path: str, text: str) -> str | None:
    """读 Cargo.lock 里本包那条的版本（别的 crate 一律不碰）。"""
    name = crate_name(lock_path)
    if name is None:
        return None
    # `\r?\n`：Cargo.lock 在 Windows 上是 CRLF（`newline=""` 读入后原样保留），
    # 只写 `\n` 会静默匹配不上 —— 表现是「升版本号时 Cargo.lock 被跳过且不报警」，
    # 之后 `cargo build --locked` 才报错
    match = re.search(
        r'^name = "' + re.escape(name) + r'"\r?\nversion = "([^"]+)"', text, re.MULTILINE
    )
    return match.group(1) if match else None


def replace_lock_version(lock_path: str, text: str, old: str, new: str) -> str:
    name = crate_name(lock_path)
    if name is None:
        return text
    pattern = re.compile(
        r'^(name = "' + re.escape(name) + r'"\r?\nversion = ")' + re.escape(old) + r'(")',
        re.MULTILINE,
    )
    return pattern.sub(lambda m: f"{m.group(1)}{new}{m.group(2)}", text, count=1)


def read_toml_version(text: str, section: str | None) -> str | None:
    """
    只在目标 section 里找 `version = "x"`。

    `[dependencies] foo = { version = "1.2.3" }` 这类不能碰，所以必须按 section 限定；
    pyproject 允许 `[project]` 或 `[tool.poetry]`，section 传 None 表示「这两个都算」。
    """
    allowed = {section} if section is not None else {"project", "tool.poetry"}
    current = ""
    for line in text.splitlines():
        header = re.match(r"^\s*\[([^\]]+)\]\s*$", line)
        if header is not None:
            current = header.group(1).strip()
            continue
        if current not in allowed:
            continue
        match = re.match(r'^\s*version\s*=\s*"([^"]+)"\s*$', line)
        if match is not None:
            return match.group(1)
    return None


def replace_package_lock_version(text: str, old: str, new: str) -> str:
    """
    `package-lock.json` 里要改**两处**：顶层 `version` 与 `packages[""].version`。

    为什么不用 json 反序列化再写回：那会把整份文件按 `json.dump` 重排（缩进、键序、
    依赖顺序），几万行的 lock 全变 = 没法审。这里只按缩进锚点替换两处。
    依赖项各自的 `"version"` 一个都不碰 —— 它们跟项目版本号无关。
    """
    # 顶层：恰好两格缩进（`packages` 里的字段至少四格）
    out = re.sub(
        r'^  "version": "' + re.escape(old) + r'"',
        f'  "version": "{new}"',
        text,
        count=1,
        flags=re.MULTILINE,
    )
    # 根包：定位 `"": {` 块之后的第一处 6 格缩进 version
    block = out.find('\n    "": {')
    if block >= 0:
        match = re.compile(r'^(      "version": ")' + re.escape(old) + r'(")', re.MULTILINE).search(
            out, block
        )
        if match is not None:
            out = out[: match.start()] + f'      "version": "{new}"' + out[match.end() :]
    return out


def replace_version(path: str, text: str, old: str, new: str) -> str:
    """只替版本号字段本身，其余一个字节都不动。"""
    name = os.path.basename(path)

    if name in ("package.json", "tauri.conf.json"):
        # 只换第一处 `"version": "<old>"`
        pattern = re.compile(r'("version"\s*:\s*")' + re.escape(old) + r'(")')
        return pattern.sub(lambda m: f"{m.group(1)}{new}{m.group(2)}", text, count=1)

    if name == "package-lock.json":
        return replace_package_lock_version(text, old, new)

    if name == "Cargo.toml":
        return replace_toml_version(text, old, new, "package")

    if name == "Cargo.lock":
        return replace_lock_version(path, text, old, new)

    if name == "pyproject.toml":
        return replace_toml_version(text, old, new, None)

    return text


def replace_toml_version(text: str, old: str, new: str, section: str | None) -> str:
    allowed = {section} if section is not None else {"project", "tool.poetry"}
    out: list[str] = []
    current = ""
    done = False
    for line in text.splitlines(keepends=True):
        header = re.match(r"^\s*\[([^\]]+)\]\s*$", line)
        if header is not None:
            current = header.group(1).strip()
        elif not done and current in allowed:
            match = re.match(r'^(\s*version\s*=\s*")' + re.escape(old) + r'("\s*)$', line.rstrip("\r\n"))
            if match is not None:
                eol = line[len(line.rstrip("\r\n")):]
                line = f"{match.group(1)}{new}{match.group(2)}{eol}"
                done = True
        out.append(line)
    return "".join(out)


def read_text(path: str) -> str:
    with io.open(path, encoding="utf-8", newline="") as handle:
        return handle.read()


def write_text(path: str, text: str) -> None:
    with io.open(path, "w", encoding="utf-8", newline="") as handle:
        handle.write(text)


def main() -> int:
    parser = argparse.ArgumentParser(description="升版本号（默认 patch），只改字段本身")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--part", choices=("patch", "minor", "major"), default="patch")
    group.add_argument("--to", metavar="X.Y.Z", help="直接指定新版本号")
    parser.add_argument("--root", default=".", help="仓库根目录（默认当前目录）")
    parser.add_argument("--dry-run", action="store_true", help="只报告，不写文件")
    args = parser.parse_args()

    root = os.path.abspath(args.root)
    files = find_files(root)
    if not files:
        print(f"[bump] 在 {root} 下没找到 package.json / tauri.conf.json / Cargo.toml / pyproject.toml", file=sys.stderr)
        return 2

    entries: list[tuple[str, str]] = []
    for path in files:
        version = read_version(path)
        if version is not None and looks_like_version(version):
            entries.append((path, version))

    if not entries:
        print("[bump] 找到的文件里都没有版本号字段", file=sys.stderr)
        return 2

    CURRENT_PRIORITY = (
        "package.json",
        "package-lock.json",
        "tauri.conf.json",
        "Cargo.toml",
        "pyproject.toml",
        "Cargo.lock",
    )
    entries.sort(key=lambda item: CURRENT_PRIORITY.index(os.path.basename(item[0])) if os.path.basename(item[0]) in CURRENT_PRIORITY else 99)
    old = entries[0][1]

    # 版本号互相不一致时**不猜**：先让人决定以哪个为准，否则会把 Cargo 的版本也改错
    others = {version for _, version in entries} - {old}
    if len(others) > 0:
        print("[bump] 各文件的版本号不一致，先统一再升：", file=sys.stderr)
        for path, version in entries:
            print(f"        {os.path.relpath(path, root)}: {version}", file=sys.stderr)
        return 2

    new = args.to if args.to is not None else bump(old, args.part)
    if not looks_like_version(new):
        print(f"[bump] --to 需要 x.y.z 形式，收到 {new!r}", file=sys.stderr)
        return 2
    if core(new) == core(old):
        print(f"[bump] 新版本和旧版本一样（{old} → {new}），不做任何事", file=sys.stderr)
        return 2

    print(f"[bump] {old} → {new}" + ("（dry-run，不落盘）" if args.dry_run else ""))
    for path, version in entries:
        text = read_text(path)
        updated = replace_version(path, text, version, new)
        rel = os.path.relpath(path, root).replace("\\", "/")
        if updated == text:
            print(f"  ! {rel}: 读到了 {version} 但没替换成功（格式不认识），请手工改")
            continue
        print(f"  - {rel}: {version} → {new}")
        if not args.dry_run:
            write_text(path, updated)
    return 0


if __name__ == "__main__":
    sys.exit(main())
