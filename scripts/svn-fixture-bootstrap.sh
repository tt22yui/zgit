#!/usr/bin/env bash
# 重建 SVN 测试夹具（tmp/svn-probe/），一条命令从零回到已知状态。
#
# 为什么需要它：`tmp/svn-probe/wc` 曾经被一条「临时证据测试」提交到了 r8，
# 于是所有「夹具是 r7 / status 5 行 / `! sub`」的前置断言与文档全部对不上号
# （QA M1 复核报告 2）。夹具是会漂的，**谁跑测试都不该依赖某个特定 revision**：
#   - 代码里的真夹具用例一律写成相对断言（`revision >= 1`、`至少一行 M`、`存在 ? 项`）；
#   - 需要「已知起点」的验证，先跑这个脚本。
#
# 用法：
#   bash scripts/svn-fixture-bootstrap.sh          # 重建（已存在会先删）
#   bash scripts/svn-fixture-bootstrap.sh --keep   # 目录已存在就跳过
#
# 产物（**脚本自己保证**的已知状态）：
#   tmp/svn-probe/repo    —— file:// 仓库（svnadmin create）
#   tmp/svn-probe/wc      —— 工作副本，relative-url = ^/trunk
#   wc/ 初始内容：a.txt / b.txt / docs/readme.md / pic.bin / to-add.txt(未版本化) / untracked.txt(未版本化)
#   wc/ 初始 status：**6 行 / 3 个文件（M）**——
#     `A empty-dir` / `? newdir` / `! sub` / `! sub\s.txt` / `? to-add.txt` / `? untracked.txt`
#     注意 `! sub` 与 `! sub\s.txt` 是**两行**（目录节点 + 子文件节点），
#     前端列表会把目录行聚合掉，所以界面上只看到 3 个文件。
#   **初始 revision 不钉死**：脚本按当时的 HEAD 加 1 提交，跑完打印实际值。
set -u

# 注意：Windows 上的 svn 要 `file:///D:/...` 这种原生路径，MSYS 的 `/d/...` 它会报
# E180001 Unable to open repository。`pwd -W` 给出原生的 `D:/...`，没有就退回 `pwd`。
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 本脚本在 scripts/（入库）；产物固定落在仓库根的 tmp/svn-probe/（`tmp/` 被 gitignore）。
# 不要把产物写到脚本旁边 —— 否则 `scripts/repo`、`scripts/wc` 会出现在 `git status` 里。
REPO_ROOT="$(cd "$HERE/.." && pwd -W 2>/dev/null || echo "$HERE/..")"
ROOT="$REPO_ROOT/tmp/svn-probe"
mkdir -p "$ROOT"
REPO="$ROOT/repo"
WC="$ROOT/wc"
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

if [ -e "$WC" ] && [ "$KEEP" = "1" ]; then
  echo "[bootstrap] 已存在，跳过（--keep）：$WC"
  exit 0
fi

echo "[bootstrap] 清理 $REPO / $WC"
rm -rf "$REPO" "$WC"

echo "[bootstrap] svnadmin create $REPO"
svnadmin create "$REPO" || exit 1

URL="file:///$REPO"
echo "[bootstrap] checkout $URL/trunk → $WC"
# trunk 目录先建出来（第一次导入一个小骨架，后续用 copy 会多一条 revision，
# 这里直接用 `svn mkdir` + checkout 两步，代价是多一个 revision，但起点干净）
svn mkdir -q -m "init: 建 trunk/branches/tags" "$URL/trunk" "$URL/branches" "$URL/tags" || exit 1
svn checkout -q "$URL/trunk" "$WC" || exit 1

cd "$WC" || exit 1

echo "[bootstrap] 造文件"
printf 'a\n'                > a.txt
printf 'b\n'                > b.txt
mkdir -p docs
printf '# readme\n'         > docs/readme.md
printf '\x00\x01\x02\x03'   > pic.bin          # 二进制样本（diff 判定用）
printf 'to add\n'           > to-add.txt       # 留成未版本化（? 项）
printf 'untracked\n'        > untracked.txt    # 留成未版本化（? 项）
mkdir -p newdir && printf 'x\n' > newdir/x.txt # 留成未版本化目录（? 项，probe 向上找根用）

svn add -q a.txt b.txt docs pic.bin || exit 1
svn propset -q svn:mime-type application/octet-stream pic.bin || exit 1
svn commit -q -m "初始提交：三个文件 + 中文名 + 二进制" || exit 1

# `sub` 造出来再删：这样它在 status 里是 `!  sub`（missing），
# 而不是 `?  sub`。probe 那条「未版本化子目录」用例要的是后者，两者不能混。
mkdir -p sub && printf 's\n' > sub/s.txt
svn add -q sub || exit 1
svn commit -q -m "加 sub/" || exit 1
# 关键：**不要** `svn delete`（那会把节点也从版本库删掉，status 就什么都不显示了）。
# 直接从磁盘删掉 = 版本化但缺失 → status 里的 `!  sub`，这正是夹具要的状态。
rm -rf sub

# `empty-dir`：A 状态（已 add 未提交）
mkdir -p empty-dir
svn add -q empty-dir || exit 1

REV="$(svn info --show-item revision .)"
echo "[bootstrap] 完成 · wc revision = $REV"
echo "[bootstrap] status："
svn status
