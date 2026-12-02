#!/usr/bin/env node
/**
 * ZGit · 切标签耗时聚合（T06 手测的数据来源，纯 Node、零依赖）。
 *
 * 背景：`git_runner.rs` 对**每条** git 命令都写一行
 * `git <args> 完成：<ms>ms（退出码 <n>）`（≥500ms 记 WARN），前端在 `store.ts` 里
 * 打两条 `switch:*` 埋点（`logger.debug`）。本脚本把这两类行都读成表格 ——
 * 不引入任何图表库，输出纯 markdown，直接贴进验收记录。
 *
 * 为什么不做成 npm 依赖或前端页面：验收只需要「贴一张表」，而装一个 chart 库、
 * 加一个诊断面板，都会变成长期要维护的东西；一个 200 行的脚本可以随便改。
 *
 * 用法（在仓库根目录执行）：
 *   node scripts/perf-report.mjs                    读默认日志文件
 *   node scripts/perf-report.mjs --file D:/x/zgit.log
 *   node scripts/perf-report.mjs --since 10m        只看最近 10 分钟
 *   node scripts/perf-report.mjs --since 2026-02-01T10:00:00
 *   node scripts/perf-report.mjs --top 5            只显示累计耗时前 5 条命令
 *   node scripts/perf-report.mjs --help
 *
 * 默认日志路径按 Rust 侧 `paths.rs` 的决策顺序猜（脚本读不到 exe 同级目录是否可写，
 * 所以只能按「覆盖变量 → %APPDATA% → HOME」这个大概率的顺序找，找不到就报错让人用 --file）：
 *   1. `$ZGIT_DATA_DIR/logs/zgit.log`
 *   2. Windows: `%APPDATA%/zgit/logs/zgit.log`
 *   3. 其它: `$XDG_DATA_HOME/zgit/logs/zgit.log` 或 `~/.local/share/zgit/logs/zgit.log`
 * 便携版的日志在 `<exe 所在目录>/data/logs/zgit.log`，用 `--file` 指过去即可。
 *
 * 退出码：0 = 正常（包括「没有匹配行」），1 = 文件不存在 / 参数错误。
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** git 命令行的埋点：`git status --porcelain=v2 ... 完成：83ms（退出码 0）`。 */
const GIT_LINE = /^.*?\bgit (.+?) 完成：(\d+)ms（退出码 (-?\d+)）/u;
/** 前端切换埋点：`switch:first-frame tab=repo-a epoch=12 ms=41`。 */
const SWITCH_LINE = /switch:(first-frame|converged) tab=(\S+) (?:epoch=\d+ )?(?:probe=(\d) )?ms=(\d+)/u;
/** 日志行前缀（tauri-plugin-log 的默认格式）：`[2026-02-01][10:00:00][zgit][DEBUG] ...`。 */
const TS_LINE = /^\[(\d{4}-\d{2}-\d{2})\]\[(\d{2}:\d{2}:\d{2})\]/u;

/** 相对时间单位（`10m` / `30s` / `2h` / `1d`）→ 毫秒。 */
const RELATIVE_UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function parseArgs(argv) {
  const options = { file: null, since: null, top: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--file' || arg === '-f') {
      options.file = argv[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (arg === '--since' || arg === '-s') {
      options.since = argv[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (arg === '--top' || arg === '-t') {
      const raw = argv[index + 1] ?? '';
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`--top 需要一个正整数，收到的是「${raw}」`);
      }
      options.top = parsed;
      index += 1;
      continue;
    }
    throw new Error(`不认识的参数：${arg}（用 --help 看用法）`);
  }
  return options;
}

/** 默认日志路径（按 `paths.rs` 的决策顺序猜；找不到返回候选列表供报错时展示）。 */
function defaultLogCandidates() {
  const candidates = [];
  if (process.env['ZGIT_DATA_DIR']) {
    candidates.push(join(process.env['ZGIT_DATA_DIR'], 'logs', 'zgit.log'));
  }
  if (process.platform === 'win32' && process.env['APPDATA']) {
    candidates.push(join(process.env['APPDATA'], 'zgit', 'logs', 'zgit.log'));
  }
  if (process.env['XDG_DATA_HOME']) {
    candidates.push(join(process.env['XDG_DATA_HOME'], 'zgit', 'logs', 'zgit.log'));
  }
  candidates.push(join(homedir(), '.local', 'share', 'zgit', 'logs', 'zgit.log'));
  return candidates;
}

/**
 * `--since` → 毫秒时间戳。
 *
 * 支持两种写法：`10m` / `30s` / `2h` / `1d`（相对**现在**）与 ISO 8601。
 * 相对写法是手测时最常用的（「刚才那 10 分钟」），ISO 用于复现别人给的样本。
 *
 * ⚠️ 日志里的时间戳**没有时区**（`tauri-plugin-log` 写的是本地时间，形如
 * `[2026-02-01][10:00:15]`），所以这里也按本地时间解析。给 `--since` 传带 `Z` /
 * 带偏移的绝对时间时，比较基准是 UTC —— 本地时间不是 UTC 的话结果会差好几个小时
 * （在中国时区传 `10:00:15Z` 相当于本地 18:00:15，当天的日志会被全部过滤掉）。
 * 平时用相对写法（`10m`）就不会踩这个坑。
 */
function parseSince(raw, now = Date.now()) {
  const text = String(raw).trim();
  const relative = /^(\d+)([smhd])$/u.exec(text);
  if (relative !== null) {
    const amount = Number.parseInt(relative[1], 10);
    const unit = RELATIVE_UNITS[relative[2]];
    return now - amount * unit;
  }
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) {
    throw new Error(`--since 看不懂「${raw}」；用 10m / 30s / 2h / 1d 或 ISO 8601`);
  }
  return parsed;
}

/** 日志行 → 毫秒时间戳（没有前缀时返回 null，表示「无法判断时间，按不过滤处理」）。 */
function lineTimestamp(line) {
  const matched = TS_LINE.exec(line);
  if (matched === null) {
    return null;
  }
  const parsed = Date.parse(`${matched[1]}T${matched[2]}`);
  return Number.isNaN(parsed) ? null : parsed;
}

/** 百分位（线性插值）：`p=0.5` 中位数、`p=0.95` P95。空数组返回 0。 */
function percentile(values, p) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  if (sorted.length === 1) {
    return sorted[0];
  }
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) {
    return sorted[lower];
  }
  const weight = index - lower;
  return Math.round(sorted[lower] * (1 - weight) + sorted[upper] * weight);
}

function stats(values) {
  return {
    count: values.length,
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    // 不用 `Math.max(...values)`：日志动辄十几万行，展开成实参会爆栈
    max: values.reduce((best, value) => (value > best ? value : best), 0),
    total: values.reduce((sum, value) => sum + value, 0),
  };
}

/**
 * 解析日志文本 → 两类样本。
 *
 * 时间过滤的**软**语义：没有时间前缀的行（比如手工粘贴的片段、`cat` 出来的旧格式）
 * 一律保留 —— 手测时经常直接复制几行过来，因为「没有时间戳」就丢掉反而更难用。
 */
function parseLog(text, sinceMs) {
  const git = new Map(); // 子命令 → number[]
  const switchFirst = [];
  const switchConverged = [];
  let kept = 0;
  let dropped = 0;

  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === '') {
      continue;
    }
    const at = lineTimestamp(line);
    if (sinceMs !== null && at !== null && at < sinceMs) {
      dropped += 1;
      continue;
    }

    const switchMatch = SWITCH_LINE.exec(line);
    if (switchMatch !== null) {
      const ms = Number.parseInt(switchMatch[4], 10);
      if (switchMatch[1] === 'first-frame') {
        switchFirst.push(ms);
      } else {
        switchConverged.push(ms);
      }
      kept += 1;
      continue;
    }

    const gitMatch = GIT_LINE.exec(line);
    if (gitMatch !== null) {
      const sub = gitMatch[1].trim().split(/\s+/u)[0] ?? 'git';
      const ms = Number.parseInt(gitMatch[2], 10);
      const bucket = git.get(sub) ?? [];
      bucket.push(ms);
      git.set(sub, bucket);
      kept += 1;
    }
  }

  return { git, switchFirst, switchConverged, kept, dropped };
}

/** 主表：按子命令聚合，累计耗时降序。 */
function renderGitTable(git, top) {
  const rows = [...git.entries()].map(([sub, values]) => ({ sub, ...stats(values) }));
  rows.sort((left, right) => right.total - left.total);
  const shown = top === null ? rows : rows.slice(0, top);

  const lines = [
    '| 命令 | 次数 | P50 ms | P95 ms | max ms | 累计 ms |',
    '|---|---|---|---|---|---|',
    ...shown.map(
      (row) =>
        `| \`${row.sub}\` | ${row.count} | ${row.p50} | ${row.p95} | ${row.max} | ${row.total} |`,
    ),
  ];
  const totalCount = rows.reduce((sum, row) => sum + row.count, 0);
  const totalMs = rows.reduce((sum, row) => sum + row.total, 0);
  // 合计行只给「总次数 / 总耗时」：把各命令的 P50 混起来算的百分位没有意义，不给假数字
  lines.push(`| **合计** | **${totalCount}** | — | — | — | **${totalMs}** |`);
  return { lines, count: totalCount, totalMs };
}

/** 副表：前端两条埋点。 */
function renderSwitchTable(firstFrame, converged) {
  const rows = [
    { name: 'switch:first-frame（首帧）', ...stats(firstFrame) },
    { name: 'switch:converged（收敛）', ...stats(converged) },
  ];
  return [
    '| 埋点 | 次数 | P50 ms | P95 ms | max ms |',
    '|---|---|---|---|---|',
    ...rows.map(
      (row) => `| ${row.name} | ${row.count} | ${row.p50} | ${row.p95} | ${row.max} |`,
    ),
  ];
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`参数错误：${error.message}`);
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    console.log(
      [
        'ZGit · 切标签耗时聚合（读 zgit.log，输出 markdown 表格）',
        '',
        '用法：node scripts/perf-report.mjs [选项]',
        '',
        '选项：',
        '  -f, --file <path>     日志文件路径（默认按数据目录猜，见下）',
        '  -s, --since <time>    只看这段时间之后：10m / 30s / 2h / 1d 或 ISO 8601（按**本地时间**）',
        '  -t, --top <n>         只显示累计耗时前 n 条命令',
        '  -h, --help            显示本帮助',
        '',
        '默认日志路径（按 Rust paths.rs 的顺序猜）：',
        ...defaultLogCandidates().map((item, index) => `  ${index + 1}. ${item}`),
        '',
        '便携版日志在 <exe 所在目录>/data/logs/zgit.log —— 用 --file 指过去。',
        '日志时间戳没有时区（本地时间），所以 --since 的 ISO 也按本地时间理解；日常用 10m 这种相对写法最省事。',
        '采样口径见 docs/09 §3.0：先开 debug 日志，冷启动 → 预热 → 在 3 个已打开仓库间切 10 次（间隔 ≥500ms）。',
      ].join('\n'),
    );
    return;
  }

  let file = options.file;
  if (file === null) {
    const candidates = defaultLogCandidates();
    file = candidates.find((candidate) => existsSync(candidate)) ?? null;
    if (file === null) {
      console.error('找不到默认日志文件，试过：');
      for (const candidate of candidates) {
        console.error(`  - ${candidate}`);
      }
      console.error('用 --file <path> 指定（便携版在 <exe 目录>/data/logs/zgit.log）。');
      process.exitCode = 1;
      return;
    }
  }
  if (!existsSync(file)) {
    console.error(`日志文件不存在：${file}`);
    process.exitCode = 1;
    return;
  }

  let sinceMs = null;
  if (options.since !== null) {
    try {
      sinceMs = parseSince(options.since);
    } catch (error) {
      console.error(`参数错误：${error.message}`);
      process.exitCode = 1;
      return;
    }
  }

  const parsed = parseLog(readFileSync(file, 'utf8'), sinceMs);
  const hasGit = parsed.git.size > 0;
  const hasSwitch = parsed.switchFirst.length > 0 || parsed.switchConverged.length > 0;
  if (!hasGit && !hasSwitch) {
    console.log('没有匹配的日志行');
    return;
  }

  console.log(`# ZGit 耗时报告`);
  console.log('');
  console.log(`- 文件：\`${file}\``);
  console.log(
    options.since === null
      ? '- 过滤：无'
      : `- 过滤：since=${options.since}（丢弃 ${parsed.dropped} 行）`,
  );
  console.log(`- 匹配行：${parsed.kept}`);
  console.log('');

  if (hasGit) {
    const table = renderGitTable(parsed.git, options.top);
    console.log('## git 命令（按累计耗时降序）');
    console.log('');
    console.log(table.lines.join('\n'));
    console.log('');
    console.log(
      `一次切换的平均命令条数 ≈ ${table.count}（按上面的合计次数；多切几次再取均值才准）`,
    );
    console.log('');
  }

  if (hasSwitch) {
    console.log('## 切标签埋点（前端）');
    console.log('');
    console.log(renderSwitchTable(parsed.switchFirst, parsed.switchConverged).join('\n'));
    console.log('');
  }
}

main();
