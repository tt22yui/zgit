/**
 * ZGit · 删块与加块的块内对齐（纯函数，v0.3.17 · 计划第 15 条）。
 *
 * 起源：`parseDiffRows` 收集到的「同一 hunk 内连续 `-` 块与 `+` 块」需要配成
 * `mod` / `del` / `add` 三种行。原实现把两边**按下标一对一 zip**（`diff.ts` 的 `flush()`），
 * 三个症状：
 * 1. 插入型改动整体错位 —— 「先插一行 import，再改三行」→ `-` 侧 3 行、`+` 侧 4 行，
 *    zip 得到 `mod, mod, mod, add`，右栏内容整体下移一格，看起来「每行都改了」；
 * 2. 多出的一侧永远沉到段尾，看不出真正的插入位置；
 * 3. 毫无关系的两块（整段重写）也被逐行配成 `mod`，暗示一一对应。
 *
 * 为什么不能换成 LCS / Myers：`flush()` 拿到的两块之间**不存在任何完全相同的行** ——
 * 只要出现过一行相同，它就会被解析成 `same` 并提前 flush，所以块内 LCS 恒为空集，
 * git 那套 xdiff 在这里没有着力点。这里要解决的是「两块已知互不相同的行，怎么配对
 * 最合理」——相似度打分 + 保序最优匹配（DP），与 Beyond Compare / WinMerge 同类做法。
 *
 * 方案全文见 `docs/12-diff-align-plan.md` 第 2 节；本文件对应它的第 1、2 步：
 * 1. 抽纯函数（内部先用原来逐字一致的 zip）→ `diff.test.ts` 一条不用改就是绿的；
 * 2. 换上「bigram Dice 打分 + 单调 DP + 两条护栏」。
 *
 * 不变量（改这里之前先确认）：`DiffRow` 四元组契约、`diffLineStats` 的 `+N −M`、
 * `groupRuns` 的分段与 `kind`、轨道几何 —— 全都只依赖「行类型 + 行号」，与配对方式无关。
 * 唯一真实的回归面是**行数可能变多**（不配对时两侧各多一行），所以有 2.5 那条兜底。
 */

/** 块内的一侧：该侧的行号 + 已去掉 `-` / `+` 前缀的文本。 */
export interface AlignLine {
  /** 该侧行号（旧侧来自 `o`，新侧来自 `n`） */
  line: number;
  /** 行文本（不含前缀字符） */
  text: string;
}

/**
 * 一对对齐结果。
 *
 * 字段名与 `DiffRow` 的 `left` / `right` 对齐，调用方映射时不用再换算方向。
 */
export type AlignPair =
  | { type: 'mod'; left: AlignLine; right: AlignLine }
  | { type: 'del'; left: AlignLine }
  | { type: 'add'; right: AlignLine };

/** 相似度阈值 τ = 0.5：低于它的两行不配对（`docs/12-diff-align-plan.md` 2.2）。 */
export const TAU = 0.5;

/**
 * DP 的块上限（格数）：`m × n > 250_000` 时整块退回 zip。
 *
 * 250k ≈ 500×500，`Int32Array` 矩阵 1 MB 以内、单块毫秒级；压缩过的 JS、生成的锁文件、
 * 整段重写的段落都可能出现几千行的块，无上限的 DP 会同时炸时间和内存
 * （5000×5000×4B ≈ 100 MB，回溯还要留整张矩阵）。
 */
export const MAX_CELLS = 250_000;

/**
 * 「整块重写」判据：不配对的行占整块超过这个比例就退回 zip。
 *
 * 与 `lib/diffRail.ts` 的 `isDense` 同一条思路、同一个数（0.6）：每个像素都在改的地方，
 * 「精确对应」没有信息量，紧凑才是有用信息。别在这里引入第二个魔数。
 */
export const REWRITE_RATIO = 0.6;

/** 打分整数化：`sim ∈ [0,1]` → `[0, 1000]`，避免浮点比较抖动。 */
const SCALE = 1000;

/**
 * 单侧 gap 的罚分。
 *
 * 取 500 是为了保证「只要达到阈值，配对就一定比两个 gap 划算」（`+500 > -1000`），
 * 不会出现「明明像却不配」；同时它低于阈值，所以不够像的配对白送也不划算。
 */
const GAP_PENALTY = 500;

/** 达到阈值的整数分（`w >= TAU_SCORE` 才允许走对角）。 */
const TAU_SCORE = TAU * SCALE;

/** 短行阈值：任一侧长度小于它时没有足够的 bigram，退化成字符集 Dice。 */
const SHORT_LINE = 4;

/** 前缀 / 后缀加成的触发长度（`docs/12-diff-align-plan.md` 2.2 第 6 条）。 */
const AFFIX_BONUS_LEN = 8;

/** 加成的分值。 */
const AFFIX_BONUS = 0.1;

/* ------------------------------------------------------------------ */
/* 行相似度                                                             */
/* ------------------------------------------------------------------ */

/**
 * 是否有「够长的公共前后缀」（前缀或后缀 ≥ `AFFIX_BONUS_LEN`）。
 *
 * 只判这一个布尔量，所以**只扫到第 8 个码元就停**，不做整行扫描 ——
 * 打分要跑 m×n 次，这里每对省下两次整行遍历（实测 22k 行样本：107ms → 96ms）。
 * 语义就是「公共前缀 ≥ 8 字符 **或** 公共后缀 ≥ 8 字符」。
 */
function hasLongAffix(a: string, b: string): boolean {
  if (Math.min(a.length, b.length) < AFFIX_BONUS_LEN) {
    return false;
  }
  let prefixSame = true;
  for (let i = 0; i < AFFIX_BONUS_LEN; i += 1) {
    if (a.charCodeAt(i) !== b.charCodeAt(i)) {
      prefixSame = false;
      break;
    }
  }
  if (prefixSame) {
    return true;
  }
  for (let i = 1; i <= AFFIX_BONUS_LEN; i += 1) {
    if (a.charCodeAt(a.length - i) !== b.charCodeAt(b.length - i)) {
      return false;
    }
  }
  return true;
}

/**
 * 把串切成 bigram 的计数表（长度 1 的串返回空表，交给短行分支处理）。
 *
 * key 是 `(前一个码元 << 16) | 后一个码元` 的整数，不是 2 字符串：
 * 这样切 bigram 时**不产生任何字符串对象**，`Map` 也只用整数哈希
 * （与「按块预计算画像」一起，把 2000 个 5×5 块的 22k 行样本从 230ms 压到 96ms）。
 * bigram 与整数是 1:1，
 * 打分结果与用字符串 key 完全一致。
 */
function bigramCounts(text: string): Map<number, number> {
  const counts = new Map<number, number>();
  for (let i = 0; i + 1 < text.length; i += 1) {
    const gram = (text.charCodeAt(i) << 16) | text.charCodeAt(i + 1);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

/**
 * 预计算好的一行（打分用的「行画像」）。
 *
 * 为什么要预计算：DP 要把 m×n 对行都打一次分，而 bigram 计数表只与**行自己**有关。
 * 每对都重建两张 `Map` 的话，2000 个 5×5 的块（约 2.2 万行）要花 230ms；
 * 按块预计算后每行只建一次（`m + n` 张而不是 `2mn` 张），配合下面 bigram 表的整数 key，
 * 同一份样本实测 96ms（方案文档给的预算是 100ms）。
 * 打分公式一个字没变 —— 这只是把「同一行反复切 bigram」这件事去掉。
 */
interface LineProfile {
  text: string;
  /** `trim()` 后长度为 0 */
  blank: boolean;
  /** `trim()` 后的长度（判「只有一侧为空」用） */
  trimmedLength: number;
  length: number;
  /** 长度 < `SHORT_LINE` 时的字符集；否则 null */
  chars: Set<string> | null;
  /** 长度 ≥ `SHORT_LINE` 时的 bigram 计数表；否则 null */
  grams: Map<number, number> | null;
  /** bigram 总数（Dice 的分母之一） */
  gramTotal: number;
}

/** 建一行画像。 */
function profileOf(text: string): LineProfile {
  const trimmed = text.trim();
  const blank = trimmed === '';
  const short = text.length < SHORT_LINE;
  let chars: Set<string> | null = null;
  let grams: Map<number, number> | null = null;
  let gramTotal = 0;
  if (!blank) {
    if (short) {
      chars = new Set<string>([...text]);
    } else {
      grams = bigramCounts(text);
      for (const count of grams.values()) {
        gramTotal += count;
      }
    }
  }
  return {
    text,
    blank,
    trimmedLength: trimmed.length,
    length: text.length,
    chars,
    grams,
    gramTotal,
  };
}

/**
 * 两行相似度 `sim ∈ [0, 1]`（`docs/12-diff-align-plan.md` 2.2，按顺序剪枝）。
 *
 * 1. 两侧 `trim()` 后都为空 → `1`（空行配空行，修掉空行错位）；
 * 2. 只有一侧为空 → `0`；
 * 3. 长度差 `> max(8, 0.6 × 长边)` → `0`（不可能同源，省掉后面的计算）；
 * 4. 任一侧长度 `< 4` → 字符集 Dice（`旧一` / `新一` 这类短行没有 bigram）；
 * 5. 其余 → 字符 bigram Dice（`const a = 1;` vs `const a = 2;` ≈ 0.92）；
 * 6. 公共前缀或公共后缀 ≥ 8 字符 → `min(1, sim + 0.1)`（「缩进 + 长标识符一致、
 *    只有尾部不同」是代码里最常见的改动，前缀是最强信号）。
 *
 * 注意「前缀加成能救活不达阈值的配对」是刻意的：长公共前缀意味着同源。
 */
function similarityOfProfiles(a: LineProfile, b: LineProfile): number {
  if (a.blank && b.blank) {
    return 1;
  }
  if (a.blank || b.blank) {
    return 0;
  }

  const longer = Math.max(a.length, b.length);
  const shorter = Math.min(a.length, b.length);
  if (longer - shorter > Math.max(8, longer * 0.6)) {
    return 0;
  }

  let sim: number;
  if (a.chars !== null && b.chars !== null) {
    let shared = 0;
    for (const ch of a.chars) {
      if (b.chars.has(ch)) {
        shared += 1;
      }
    }
    sim = (2 * shared) / (a.chars.size + b.chars.size);
  } else if (a.grams !== null && b.grams !== null) {
    let shared = 0;
    // 遍历较小的那张表：交集大小 = Σ min(countA, countB)
    const [small, large] = a.grams.size <= b.grams.size ? [a.grams, b.grams] : [b.grams, a.grams];
    for (const [gram, count] of small) {
      const other = large.get(gram);
      if (other !== undefined) {
        shared += Math.min(count, other);
      }
    }
    sim = (2 * shared) / (a.gramTotal + b.gramTotal);
  } else {
    // 一侧短行、一侧长行：短行没有 bigram，退回字符集 Dice（与改造前同解）
    sim = mixedDice(a, b);
  }

  return hasLongAffix(a.text, b.text) ? Math.min(1, sim + AFFIX_BONUS) : sim;
}

/** 一侧走字符集、一侧走 bigram 时的兜底：都按字符集比（短行没有 bigram）。 */
function mixedDice(a: LineProfile, b: LineProfile): number {
  const left = a.chars ?? new Set<string>([...a.text]);
  const right = b.chars ?? new Set<string>([...b.text]);
  let shared = 0;
  for (const ch of left) {
    if (right.has(ch)) {
      shared += 1;
    }
  }
  return (2 * shared) / (left.size + right.size);
}

/**
 * 两行的相似度 `sim ∈ [0, 1]`（对外 API；规则见 `similarityOfProfiles`）。
 *
 * 单对调用用它；一次要比较很多对时（DP）走内部的行画像，避免重复切 bigram。
 */
export function lineSimilarity(a: string, b: string): number {
  return similarityOfProfiles(profileOf(a), profileOf(b));
}

/* ------------------------------------------------------------------ */
/* 对齐                                                                */
/* ------------------------------------------------------------------ */

/**
 * 按下标一对一 zip（改造前 `flush()` 的行为，逐字保留）。
 *
 * 现在只剩两个用途：超大块降级、整块重写兜底 —— 也就是「精确对应没有信息量时，
 * 紧凑才是信息」的那两种情况。
 */
export function zipAlign(
  deletions: readonly AlignLine[],
  additions: readonly AlignLine[],
): AlignPair[] {
  const pairs: AlignPair[] = [];
  const length = Math.max(deletions.length, additions.length);
  for (let i = 0; i < length; i += 1) {
    const left = deletions[i];
    const right = additions[i];
    if (left !== undefined && right !== undefined) {
      pairs.push({ type: 'mod', left, right });
    } else if (left !== undefined) {
      pairs.push({ type: 'del', left });
    } else if (right !== undefined) {
      pairs.push({ type: 'add', right });
    }
  }
  return pairs;
}

/** 回溯方向：对角 = 配对，上 = 旧侧独占（del），左 = 新侧独占（add）。 */
const CHOICE_DIAG = 0;
const CHOICE_UP = 1;
const CHOICE_LEFT = 2;

/**
 * 这两块是否越过 DP 的格数预算（`> MAX_CELLS`，边界值本身仍然算）。
 *
 * 单独抽出来是因为它是**唯一**一个不跑 DP 就能验证的护栏：`250_000` 与 `250_001`
 * 只差一格，用真实数据去验要把 50 万次相似度都跑一遍（一秒多），不值当。
 */
export function exceedsCellBudget(deletions: number, additions: number): boolean {
  return deletions * additions > MAX_CELLS;
}

/**
 * 单调最优对齐（保序 DP，Needleman-Wunsch 的局部变体）。
 *
 * ```
 * w[i][j]  = round(sim(D[i-1], A[j-1]) × 1000)        // < 500 视为不可配对
 * dp[i][j] = max(
 *   dp[i-1][j-1] + w[i][j]   （仅当 w ≥ 500）
 *   dp[i-1][j]   - 500        // 旧侧独占 → del
 *   dp[i][j-1]   - 500        // 新侧独占 → add
 * )
 * ```
 *
 * 同分**优先取对角**（顺序就是 diag → up → left），保持「行数相等时基本一一配对」
 * 这个 zip 原本的好性质；回溯产出 `mod / del / add`，行号按各自的游标推进。
 *
 * 返回 `null` 表示「这块钱不划算，调用方退回 zip」—— 目前只有两条护栏会这样。
 */
function dpAlign(
  deletions: readonly AlignLine[],
  additions: readonly AlignLine[],
): AlignPair[] | null {
  const m = deletions.length;
  const n = additions.length;
  if (m === 0 || n === 0) {
    // 只有一侧：没有配对可言，zip 与 DP 同解
    return null;
  }
  if (exceedsCellBudget(m, n)) {
    // 预期分支，不是异常：不污染控制台（warn 会让用户以为出错了）
    console.debug(`[zgit] 差异块过大（${m}×${n}），退回按下标配对`);
    return null;
  }

  const width = n + 1;
  const dp = new Int32Array((m + 1) * width);
  const choice = new Uint8Array((m + 1) * width);
  /** 相似度只算一次：`w` 与 DP 共用同一张表（等价于「同一对行只算一次」的缓存） */
  const weights = new Int32Array(m * n);
  /**
   * 行画像按块预计算：每行只建一次 bigram 表（`m + n` 张），
   * 不是每对建两张（`2mn` 张）。公式不变，只是去掉重复的字符串切片。
   */
  const leftProfiles = deletions.map((line) => profileOf(line.text));
  const rightProfiles = additions.map((line) => profileOf(line.text));

  for (let i = 1; i <= m; i += 1) {
    const left = leftProfiles[i - 1] as LineProfile;
    for (let j = 1; j <= n; j += 1) {
      const right = rightProfiles[j - 1] as LineProfile;
      weights[(i - 1) * n + (j - 1)] = Math.round(similarityOfProfiles(left, right) * SCALE);
    }
  }

  for (let i = 1; i <= m; i += 1) {
    dp[i * width] = -GAP_PENALTY * i;
    choice[i * width] = CHOICE_UP;
  }
  for (let j = 1; j <= n; j += 1) {
    dp[j] = -GAP_PENALTY * j;
    choice[j] = CHOICE_LEFT;
  }

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const w = weights[(i - 1) * n + (j - 1)] as number;
      let best = Number.NEGATIVE_INFINITY;
      let move = CHOICE_UP;
      if (w >= TAU_SCORE) {
        best = (dp[(i - 1) * width + (j - 1)] as number) + w;
        move = CHOICE_DIAG;
      }
      const up = (dp[(i - 1) * width + j] as number) - GAP_PENALTY;
      if (up > best) {
        best = up;
        move = CHOICE_UP;
      }
      const left = (dp[i * width + (j - 1)] as number) - GAP_PENALTY;
      if (left > best) {
        best = left;
        move = CHOICE_LEFT;
      }
      dp[i * width + j] = best;
      choice[i * width + j] = move;
    }
  }

  const reversed: AlignPair[] = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    const move = choice[i * width + j] as number;
    if (i > 0 && j > 0 && move === CHOICE_DIAG) {
      reversed.push({
        type: 'mod',
        left: deletions[i - 1] as AlignLine,
        right: additions[j - 1] as AlignLine,
      });
      i -= 1;
      j -= 1;
    } else if (i > 0 && (j === 0 || move === CHOICE_UP)) {
      reversed.push({ type: 'del', left: deletions[i - 1] as AlignLine });
      i -= 1;
    } else {
      reversed.push({ type: 'add', right: additions[j - 1] as AlignLine });
      j -= 1;
    }
  }
  reversed.reverse();
  return reversed;
}

/**
 * 把每一段**连续的未配对行**整理成「先 del 后 add」。
 *
 * 为什么需要这一步：DP 回溯出来的先后顺序只受最优化支配 —— 「旧侧第 2 行未配对、
 * 新侧第 2~3 行未配对」这种形状，回溯可能给出 `add, add, del`。而改造前的 zip
 * 永远是「先 del 后 add」，`git diff` 的阅读习惯也是把 `-` 摆在前。
 *
 * 只调**同一段未配对行内部**的顺序，不动配对结果、也不动每侧相对顺序，
 * 所以行号与 `+N −M` 统计都不受影响。
 */
function orderGaps(pairs: readonly AlignPair[]): AlignPair[] {
  const ordered: AlignPair[] = [];
  let index = 0;
  while (index < pairs.length) {
    const pair = pairs[index];
    if (pair === undefined) {
      break;
    }
    if (pair.type === 'mod') {
      ordered.push(pair);
      index += 1;
      continue;
    }
    const dels: AlignPair[] = [];
    const adds: AlignPair[] = [];
    while (index < pairs.length) {
      const current = pairs[index];
      if (current === undefined || current.type === 'mod') {
        break;
      }
      if (current.type === 'del') {
        dels.push(current);
      } else {
        adds.push(current);
      }
      index += 1;
    }
    ordered.push(...dels, ...adds);
  }
  return ordered;
}

/**
 * 把两块（旧侧删除行 / 新侧新增行）对齐成 `mod` / `del` / `add` 序列。
 *
 * 两条护栏（都在 `dpAlign` 之后判，因为要看「配上了多少」）：
 * 1. `m × n > MAX_CELLS` → zip（`dpAlign` 内部直接返回 `null`）；
 * 2. 不配对行 `del + add` 占 `m + n` 的比例 `> REWRITE_RATIO` → 判为整块重写，zip。
 *    这条是产品取舍：整段重写时逐行配对会让行数几乎翻倍，而那时「精确对应」本身
 *    没有信息量，紧凑更好读。
 *
 * 已知局限（已上报，别默默改）：比例口径对**极度不平衡**的块偏严 —— `-400 行 +1 行`
 * 时未配对比例 401/402 ≈ 100%，护栏会把 DP 算出来的「那一行配得上」也一起放弃。
 * 那种形状下行数并不会翻倍（zip 与 DP 都是 401 行），所以护栏其实没有收益；
 * 真要收紧就得再加一个「行数涨幅」判据，那是第二组阈值，留给维护者定。
 */
export function alignLines(
  deletions: readonly AlignLine[],
  additions: readonly AlignLine[],
): AlignPair[] {
  const aligned = dpAlign(deletions, additions);
  if (aligned === null) {
    return zipAlign(deletions, additions);
  }

  let unpaired = 0;
  for (const pair of aligned) {
    if (pair.type !== 'mod') {
      unpaired += 1;
    }
  }
  const total = deletions.length + additions.length;
  if (total > 0 && unpaired / total > REWRITE_RATIO) {
    // 同上：预期分支，用 debug
    console.debug(`[zgit] 差异块判定为整块重写（${unpaired}/${total} 行未配对），退回按下标配对`);
    return zipAlign(deletions, additions);
  }
  return orderGaps(aligned);
}
