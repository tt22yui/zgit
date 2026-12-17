/**
 * 打包 + 更新清单（移植自同系列项目的同名脚本，产物命名换成 zgit）。
 *
 * 产物按平台分两种，这也是本仓库**唯一**的两种交付形态：
 *
 *   Windows  zgit-v<ver>-win64.zip     解压即用，给人手工发
 *            zgit-v<ver>-win64.exe     自动更新的载荷（裸 exe，不打 zip）
 *            latest.json               更新清单（Windows 专属）
 *   macOS    zgit-v<ver>-mac-<arch>.dmg  拖进 Applications 即可（手动安装）
 *            zgit-v<ver>-mac-<arch>.app.tar.gz  自动更新的载荷（整个 .app 打包）
 *            latest-mac.json           更新清单（macOS 专属）
 *            `<arch>` 是 arm64 / x64 / universal（CI 出 universal：一份包两种 Mac 都能装）
 *
 * 全部产物都由 `.github/workflows/release.yml` 在打 tag 时挂到 **GitHub Release** 上：
 * 客户端读 `releases/latest/download/latest.json`（macOS 读 `latest-mac.json`）找新版本，
 * 再按清单里的 `url` 下对应载荷（见 `src-tauri/src/system/update.rs`）。这里**不再有任何
 * 投递动作** —— 以前那套「`--publish` 拷到内网共享盘」已随 SMB 通道一起移除。
 *
 * 为什么不给 Windows 出 NSIS/MSI 安装包：本程序的数据（`data/prefs.json`、WebView2 目录）
 * 跟着 exe 走，而安装器会按自己的默认目录装 —— 装到别处 = 用户打开后仓库列表是空的。
 * 所以 `tauri.windows.conf.json` 直接 `bundle.active: false`，只要 exe；zip 由本脚本现打。
 *
 * 为什么 macOS 的 dmg 由 Tauri 出、这里只改名：dmg 的挂载布局、卷标、签名都是打包器的事，
 * 自己拼一个只是徒增出错面。这里只把它复制成统一命名，便于和 win64.zip 一起发。
 *
 * Windows 载荷特意不用 zip：客户端只要能「下文件 + 比 sha256 + 改名」，
 * 省掉解压依赖，也少一层出错的地方。macOS 必须整包替换 `.app`（只换包内二进制会让
 * 代码签名失效），所以载荷是 `.app.tar.gz`，由系统自带 `tar` 解压；两份清单分开命名
 * （`latest.json` / `latest-mac.json`），互不影响老客户端。
 *
 * 入口：平时不用直接跑它 —— `npm run tauri build` 会在编译完自动调这里（见 scripts/tauri.mjs，
 * 因为 Tauri 的 targets 里没有 zip，只能靠 npm 这一层收口）。
 *
 * 用法（在仓库根目录执行）：
 *   node scripts/pack.mjs                       只生成产物
 *   node scripts/pack.mjs --notes "修了 xxx"     顺带把说明写进 latest.json
 *
 * 只用 Windows 自带的 bsdtar 出 zip（`tar.exe -a -c -f x.zip` 会按扩展名选格式），
 * 不引第三方压缩库。注意别走 PATH 上的 `tar`——Git Bash 里那个是 GNU tar，
 * 不认 `-a` + `.zip`，会静默生成一个 tar 包。
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { macArchSuffix } from './build-util.mjs';

/** 仓库根：前端 `package.json` 与 `index.html` 在根目录，Tauri 工程在 `src-tauri/`。 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tauriDir = join(root, "src-tauri");
/**
 * `tauri build --target <triple>` 的值（没带 `--target` 时为空串）。
 *
 * 由 `scripts/tauri.mjs` 从命令行解析后经 `ZGIT_BUILD_TARGET` 传进来 ——
 * 这里**不再解析一遍 argv**（npm 的 `--` 转义、`-t` 短选项、`--target=x` 三种写法
 * 只在一个地方处理，少一处就能少一处不一致）。CI 因此只需要写一处 `--target`，
 * 目录与文件名都跟着走，不会出现「命令行写了 universal、这里还去 target/release 找文件」。
 */
const targetTriple = (process.env.ZGIT_BUILD_TARGET ?? "").trim();
/**
 * 产物目录。默认 `target`；带 `--target` 时 cargo 写 `target/<triple>`
 * （universal 也一样：Tauri 把两个架构 lipo 成一份后放在
 * `target/universal-apple-darwin/release`）。`binary` / `bundle/dmg` 都从这里推，
 * 所以只改这一处就够。
 *
 * **未设 `ZGIT_BUILD_TARGET` 时 `releaseDir` 仍是 `src-tauri/target/release`**，
 * 与改造前逐字节一致（Windows 永远走这条）。此处只有 macOS CI 能验证。
 */
const targetDir =
  targetTriple === "" ? join(tauriDir, "target") : join(tauriDir, "target", targetTriple);
const releaseDir = join(targetDir, "release");
/** cargo 产物名 = crate 名（`[package] name = "zgit"`），不是 productName。 */
const binary = join(releaseDir, process.platform === "win32" ? "zgit.exe" : "zgit");
/** 版本号以 tauri.conf.json 为准：打进 exe 的资源版本就是它，文件名跟着它走。 */
const { version } = JSON.parse(readFileSync(join(tauriDir, "tauri.conf.json"), "utf8"));

const isWin = process.platform === "win32";

/**
 * 产物基名。
 *
 * Windows 固定写 `win64`（只发 x64，`npm run pack` 也从来不在 arm64 上跑）；
 * macOS 则要带架构 —— arm64 与 x64 的 dmg 不能互用，名字里不写清楚，发出去必然装错。
 *
 * 架构段（`arm64` / `x64` / `universal`）的三级回落规则在 `scripts/build-util.mjs`
 * 的 `macArchSuffix` 里，那边有单测（Windows 本地跑不到 dmg 这条分支，只能靠单测钉）。
 */
const arch = macArchSuffix(process.env.ZGIT_MAC_ARCH, targetTriple, process.arch);
const name = isWin ? `zgit-v${version}-win64` : `zgit-v${version}-mac-${arch}`;

/**
 * 读某个文件里的版本号，用来做一致性校验。
 *
 * - `Cargo.toml` 只截 `[package]` 段：`[dependencies]` 下面也有 `version = "..."`，
 *   全文式正则会撞上第一个进到眼里去的那个；
 * - `package.json` 直接 JSON 解析。
 */
function readCargoVersion() {
  const text = readFileSync(join(tauriDir, "Cargo.toml"), "utf8");
  const section = text.match(/\[package\]([\s\S]*?)(?:\n\[|$)/);
  return section?.[1].match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
}

function readPkgVersion() {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
}

/**
 * 版本号对不上就别打包了。
 *
 * exe 里嵌的版本号来自 `Cargo.toml`（编译期 `env!("CARGO_PKG_VERSION")`，
 * 也就是自动更新判断「要不要更新」时用的当前版本），而清单里的 `version` 和
 * 打包元数据来自 `tauri.conf.json`。两者不一致时客户端会「装上了 0.1.9 却仍显示
 * 0.1.8」，于是每次启动都提示更新 —— 死循环，而且从界面上完全看不出是谁的错。
 */
const cargoVersion = readCargoVersion();
const pkgVersion = readPkgVersion();
const mismatch = [
  cargoVersion !== version ? `Cargo.toml = ${cargoVersion ?? "读不到"}` : null,
  pkgVersion !== version ? `package.json = ${pkgVersion ?? "读不到"}` : null,
].filter(Boolean);

if (mismatch.length > 0) {
  console.error(
    `✗ 版本号不一致：tauri.conf.json = ${version}，${mismatch.join("，")}\n` +
      "  exe 里嵌的是 Cargo.toml 的值，清单里写的是 tauri.conf.json 的值。\n" +
      "  对不上会导致客户端装完仍显示旧版本、反复提示更新。\n" +
      "  用 release 技能统一改版本号，别手改单个文件。"
  );
  process.exit(1);
}

/**
 * 更新通道所在仓库（`owner/repo`）。**和 `src-tauri/src/system/update.rs` 的 `UPDATE_REPO` 必须一致**——
 * 客户端按那个常量去 `releases/latest/download/latest.json` 取清单，这里的用途是把清单里的
 * 载荷地址拼成同一个仓库的 Release 下载链接。
 */
const UPDATE_REPO = "tt22yui/zgit";

/** 载荷的绝对地址：`.../releases/download/v<ver>/<exe>`，tag 与版本号同形。 */
const payloadUrl = (fileName) =>
  `https://github.com/${UPDATE_REPO}/releases/download/v${version}/${fileName}`;

const argv = process.argv.slice(2);
if (argv.includes("--publish")) {
  console.error(
    "✗ `--publish`（投递到内网共享盘）已经移除。\n" +
      "  自动更新改走 GitHub Releases：产物由 .github/workflows/release.yml 在打 tag 时挂上去。\n" +
      "  流程：npm run pack → 提交 → 打 tag vX.Y.Z → 推 tag。"
  );
  process.exit(1);
}
const notesAt = argv.indexOf("--notes");
const notes = notesAt >= 0 ? argv[notesAt + 1] ?? "" : "";

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const payload = join(releaseDir, `${name}.exe`);
const localManifest = join(releaseDir, "latest.json");
/** macOS 的清单文件名。**必须和 `update.rs` 的 `manifest_file_name(true)` 一致**。 */
const localMacManifest = join(releaseDir, "latest-mac.json");

// ---------- 以下只产出产物：zip / dmg / 裸 exe / 清单 ----------

if (!existsSync(binary)) {
  console.error(
    `✗ 找不到 ${binary}。\n` +
      "  先构建：npm run tauri build，或者一步到位：npm run pack"
  );
  process.exit(1);
}

/**
 * macOS：把 Tauri 打出来的 dmg 复制成统一命名。
 *
 * 打包器给的是 `zgit_0.2.0_aarch64.dmg` —— 带产品名、空格风格不一，跟
 * `zgit-v0.2.0-win64.zip` 摆在一起像两个项目的东西。复制而不是改名，
 * 是为了保留打包器自己的产物（排查问题时那份才是原始证据）。
 *
 * universal 构建同样只出 1 个 dmg，只是文件名里的架构段变成 `universal`
 * （`zgit_0.2.2_universal.dmg`）—— 下面的「恰好 1 个」断言语义不变。
 */
function packMac() {
  const dmgDir = join(releaseDir, "bundle", "dmg");
  if (!existsSync(dmgDir)) {
    console.error(
      `✗ 没有 ${dmgDir}。\n` +
        "  tauri.conf.json 的 bundle.targets 是 [\"dmg\"]，检查是不是被 tauri.macos.conf.json 覆盖了，\n" +
        "  或者打包阶段被 --no-bundle / bundle.active=false 跳过了。"
    );
    process.exit(1);
  }
  const found = readdirSync(dmgDir).filter((file) => file.endsWith(".dmg"));
  if (found.length !== 1) {
    console.error(
      `✗ ${dmgDir} 下应当正好有 1 个 .dmg，实际 ${found.length} 个：${found.join(", ") || "无"}\n` +
        `  先删掉上次的残留再打包：rm -rf ${dmgDir}`
    );
    process.exit(1);
  }
  const source = join(dmgDir, found[0]);
  const out = join(releaseDir, `${name}.dmg`);
  if (existsSync(out)) {
    unlinkSync(out);
  }
  copyFileSync(source, out);
  console.log(`✓ ${out}`);
  console.log(`  来自 ${found[0]}（${mb(statSync(out).size)}）`);

  // 自动更新载荷：把 Tauri 打出来的 .app 整包打成 tar.gz。
  // 不换包内单个二进制：.app 带代码签名（hardenedRuntime）与资源，只改一个文件会让签名
  // 失效、macOS 会拒绝启动。tar 保留权限、符号链接与扩展属性，客户端用系统 tar 解压。
  const macosDir = join(releaseDir, "bundle", "macos");
  const apps = existsSync(macosDir)
    ? readdirSync(macosDir).filter((file) => file.endsWith(".app"))
    : [];
  if (apps.length !== 1) {
    console.error(
      `✗ ${macosDir} 下应当正好有 1 个 .app，实际 ${apps.length} 个：${apps.join(", ") || "无"}\n` +
        "  bundle.targets 是 [\"dmg\"] 时 Tauri 也会生成 bundle/macos/<app>.app；找不到说明打包输出变了。"
    );
    process.exit(1);
  }
  const appName = apps[0];
  const archiveName = `${name}.app.tar.gz`;
  const archive = join(releaseDir, archiveName);
  if (existsSync(archive)) {
    unlinkSync(archive);
  }
  execFileSync("/usr/bin/tar", ["-czf", archive, "-C", macosDir, appName], { stdio: "inherit" });
  const bytes = readFileSync(archive);
  const manifest = {
    version,
    url: payloadUrl(archiveName),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    notes,
    pub_date: new Date().toISOString(),
  };
  writeFileSync(localMacManifest, JSON.stringify(manifest, null, 2) + "\n");

  console.log(`✓ ${archiveName}（更新载荷 ${mb(bytes.length)}，含 ${appName}）`);
  console.log(`✓ latest-mac.json  v${version}  sha256 ${manifest.sha256.slice(0, 12)}…`);
  console.log(`  下一步：提交并打 tag v${version}，推 tag 后 CI 会把 dmg / tar.gz / 清单挂到 GitHub Release`);
}

function packWindows() {
  const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  const bin = existsSync(tar) ? tar : "tar";

  const out = join(releaseDir, `${name}.zip`);
  if (existsSync(out)) {
    try {
      unlinkSync(out);
    } catch {
      console.error(`✗ 旧产物删不掉，可能正被资源管理器/压缩软件占着：${out}`);
      process.exit(1);
    }
  }

  // 套一层同名目录：解压出来是一个文件夹，而不是把 zgit.exe 直接撒进下载目录
  const stage = join(releaseDir, ".pack", name);
  rmSync(join(releaseDir, ".pack"), { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  cpSync(binary, join(stage, "zgit.exe"));

  execFileSync(bin, ["-a", "-c", "-f", out, "-C", join(releaseDir, ".pack"), name], {
    stdio: "inherit",
  });
  rmSync(join(releaseDir, ".pack"), { recursive: true, force: true });

  // 更新载荷：裸 exe，和 zip 并列（两者都会被 CI 挂到 Release）
  copyFileSync(binary, payload);

  // 清单落在本地，由 CI 作为 Release 资产上传；客户端读的就是它
  const bytes = readFileSync(binary);
  const manifest = {
    version,
    url: payloadUrl(`${name}.exe`),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    notes,
    pub_date: new Date().toISOString(),
  };
  writeFileSync(localManifest, JSON.stringify(manifest, null, 2) + "\n");

  const built = statSync(binary).mtime;
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${pad(built.getMonth() + 1)}-${pad(built.getDate())} ${pad(built.getHours())}:${pad(
    built.getMinutes()
  )}`;

  console.log(`✓ ${out}`);
  console.log(
    `  zgit.exe ${mb(statSync(binary).size)}（构建于 ${stamp}）` +
      ` → zip ${mb(statSync(out).size)}`
  );
  console.log(`✓ ${name}.exe（更新载荷 ${mb(bytes.length)}）`);
  console.log(`✓ latest.json  v${version}  sha256 ${manifest.sha256.slice(0, 12)}…`);
  console.log(`  下一步：提交并打 tag v${version}，推 tag 后 CI 会把这三样挂到 GitHub Release`);
}

if (isWin) {
  packWindows();
} else if (process.platform === "darwin") {
  packMac();
} else {
  console.error(`✗ 不支持的平台：${process.platform}（本仓库只发 Windows x64 与 macOS）`);
  process.exit(1);
}
