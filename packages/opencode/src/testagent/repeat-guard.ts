/**
 * 流式输出重复检测（思考 / 正文共用）。
 *
 * 在已解码的文本上做，不依赖 token id。每个新 delta 只扫末尾窗口。
 * 命中后停流续跑，不截断已有内容。
 *
 * 检测层（由便宜到贵）：
 *   1a. 周期检测 p ∈ [1, 512]  — 暴力逐字符比较，O(MAX_P_EXACT × WINDOW)
 *   1b. 大周期检测 p ∈ (512, 1024] — Rabin-Karp 滚动哈希预筛，O(WINDOW)
 *       覆盖两个长段落交替循环（p ≈ 789 chars）
 *   2.  连续相同行 / 间隔高频行
 *   3.  char-split：单字符行崩溃（a\nb\nc\n 占比过高）
 *   4.  ngram-density：4-gram 高频占比（字符级，捕获非整周期重复和乱码刷屏）
 *   5.  line-prefix：每行首字符高度一致（如每行都以「课」开头，行内容各异）
 *   6.  garbled：短窗口内多种文字系统异常频繁切换
 *
 * 性能（每次 detect() 调用）：
 *   - 小周期 ≤512，文本 <1024 chars：~3 µs（不命中）/ ~1 µs（命中早退）
 *   - 大周期 >512，文本 ≥1024 chars：+~6 µs（Rabin-Karp 前缀哈希建立）
 *   - 命中时早退，更快
 *   流式 2048 chars（每 20 chars 一个 delta，102 次调用）：总计 ~0.5 ms
 *
 * 开关：默认开启；TESTAGENT_REPEAT=0 关闭。
 */

const ENABLED = process.env.TESTAGENT_REPEAT !== "0"
const WINDOW = 2048       // 只看末尾这么多字符，防 O(n²)
const MIN = 32
const MAX_P_EXACT = 512   // 暴力比较的上界
const MAX_P_HASH = 1024   // Rabin-Karp 覆盖的上界（大周期，只需 n≥2）
// Rabin-Karp 参数（双哈希，MOD² < 2^53 保证 float64 乘法精度，两个模数同时碰撞概率 ≈ 1/10¹⁶）
const RK_BASE1 = 131,  RK_MOD1 = 100_000_007
const RK_BASE2 = 137,  RK_MOD2 = 100_000_037

export type Kind = "period" | "line" | "char-split" | "ngram-density" | "line-prefix" | "garbled"

export type Hit = {
  kind: Kind
  sample: string
  period?: number
  count: number
}

const SCRIPT = [
  ["latin", /\p{Script=Latin}/u],
  ["cjk", /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u],
  ["arabic", /\p{Script=Arabic}/u],
  ["cyrillic", /\p{Script=Cyrillic}/u],
  ["greek", /\p{Script=Greek}/u],
  ["devanagari", /\p{Script=Devanagari}/u],
] as const
const GARBLED_CHUNK = 96

export function enabled() {
  return ENABLED
}

export function detect(text: string, deltaCount?: number): Hit | undefined {
  if (!ENABLED) return
  if (text.length < MIN) return
  // 大周期检测（Rabin-Karp）每 10 个 delta 触发一次，
  // 避免对每个小 delta 都建 O(len) 的前缀哈希表。
  // deltaCount 由调用方维护（ProcessorContext.repeatDelta），未传则每次都跑。
  const runHash = deltaCount === undefined || deltaCount % 10 === 0
  return cycle(text, runHash) ?? rows(text) ?? charSplit(text) ?? ngramDensity(text) ?? linePrefix(text) ?? garbled(text)
}

function cycle(text: string, runHash = true): Hit | undefined {
  const s = text.length > WINDOW ? text.slice(-WINDOW) : text

  // ── 1a. 小周期暴力检测 ──────────────────────────────────
  const maxExact = Math.min(MAX_P_EXACT, Math.floor(s.length / 2))
  for (let p = 1; p <= maxExact; p++) {
    const n = repeats(s, p)
    if (!enough(p, n)) continue
    if (!primitive(s, p)) continue
    if (s.slice(s.length - p).trim() === "") continue
    return { kind: "period", period: p, count: n, sample: s.slice(-p) }
  }

  // ── 1b. 大周期 Rabin-Karp 检测 (p ∈ (512, 1024]) ────────
  // 只在 runHash=true（每 10 个 delta 触发一次）且文本足够长时运行。
  const maxHash = Math.min(MAX_P_HASH, Math.floor(s.length / 2))
  if (runHash && maxHash > MAX_P_EXACT) {
    const hit = cycleHash(s, MAX_P_EXACT + 1, maxHash)
    if (hit && primitive(s, hit.p)) return { kind: "period", period: hit.p, count: hit.n, sample: s.slice(-hit.p) }
  }
}

/**
 * Rabin-Karp 滑窗大周期检测。
 * 只检测 n≥2（两份相同段落），避免误报。
 * suffix[-p:] 和 suffix[-2p:-p] 相同则视为循环。
 *
 * 双哈希（两个互质小模数，MOD² < 2^53 保证 Float64 乘法精度），
 * 两个模数同时碰撞概率 ≈ 1/10¹⁶，实际不可能误报。
 */
function cycleHash(s: string, pMin: number, pMax: number): { p: number; n: number } | undefined {
  const len = s.length
  // 前缀哈希（Float64 + 小模数，MOD² < 2^53 保证乘法精度）
  const h1 = new Float64Array(len + 1)
  const pw1 = new Float64Array(len + 1)
  pw1[0] = 1
  for (let i = 0; i < len; i++) {
    h1[i + 1] = (h1[i] * RK_BASE1 + s.charCodeAt(i)) % RK_MOD1
    pw1[i + 1] = (pw1[i] * RK_BASE1) % RK_MOD1
  }
  const h2 = new Float64Array(len + 1)
  const pw2 = new Float64Array(len + 1)
  pw2[0] = 1
  for (let i = 0; i < len; i++) {
    h2[i + 1] = (h2[i] * RK_BASE2 + s.charCodeAt(i)) % RK_MOD2
    pw2[i + 1] = (pw2[i] * RK_BASE2) % RK_MOD2
  }
  const rh1 = (l: number, r: number) => ((h1[r] - h1[l] * pw1[r - l]) % RK_MOD1 + RK_MOD1) % RK_MOD1
  const rh2 = (l: number, r: number) => ((h2[r] - h2[l] * pw2[r - l]) % RK_MOD2 + RK_MOD2) % RK_MOD2

  for (let p = pMin; p <= pMax; p++) {
    if (p * 2 > len) break
    if (rh1(len - 2 * p, len - p) !== rh1(len - p, len)) continue
    if (rh2(len - 2 * p, len - p) !== rh2(len - p, len)) continue
    // 双哈希命中，精确验证
    let ok = true
    for (let i = 0; i < p; i++) {
      if (s[len - 2 * p + i] !== s[len - p + i]) { ok = false; break }
    }
    if (!ok) continue
    if (s.slice(len - p).trim() === "") continue
    // n=2 已确认，尝试找更多重复
    let n = 2
    let pos = len - 2 * p
    while (pos >= p) {
      if (rh1(pos - p, pos) !== rh1(pos, pos + p)) break
      if (rh2(pos - p, pos) !== rh2(pos, pos + p)) break
      let match = true
      for (let i = 0; i < p; i++) {
        if (s[pos - p + i] !== s[pos + i]) { match = false; break }
      }
      if (!match) break
      n++
      pos -= p
    }
    return { p, n }
  }
}

function rows(text: string): Hit | undefined {
  const s = text.length > WINDOW ? text.slice(-WINDOW) : text
  const lines = s.split("\n")
  const end = s.endsWith("\n") ? lines.length - 1 : lines.length
  if (end <= 0) return

  // A. 末尾连续相同行
  const row = lines[end - 1]
  const trimmed = row.trim()
  if (trimmed.length >= 2) {
    let n = 0
    let i = end - 1
    while (i >= 0 && lines[i] === row) { n++; i-- }
    // 短行（< 8 chars）循环更常见，门槛低一点
    const need = trimmed.length >= 40 ? 3 : trimmed.length >= 8 ? 6 : 10
    if (n >= need) return { kind: "line", period: row.length + 1, count: n, sample: row }
  }

  // B. 非连续高频行（dominant）：某个非空行出现次数占窗口非空行数 >= 40% 且绝对次数 >= 10
  // 覆盖「exit。每隔一行出现」等间隔重复场景。
  // 至少需要 25 非空行才可能同时满足两个条件（10/25 = 40%），更少行数直接跳过。
  const nonEmpty = lines.slice(0, end).filter((l) => l.trim().length > 0)
  if (nonEmpty.length >= 25) {
    const freq = new Map<string, number>()
    for (const l of nonEmpty) {
      const t = l.trim()
      // 长度 >= 2，且不是纯重复字符（---、===、... 等 markdown 分隔线）
      if (t.length >= 2 && !/^(.)\1+$/.test(t)) freq.set(t, (freq.get(t) ?? 0) + 1)
    }
    for (const [line, count] of freq) {
      if (count >= 10 && count / nonEmpty.length >= 0.4) {
        return { kind: "line", period: line.length + 1, count, sample: line }
      }
    }
  }
}

/**
 * char-split：单字符行崩溃检测。
 * 统计窗口内有多少行只含一个字符（a\nb\nc\n...），
 * 绝对数 >= 40 且占总行数 >= 30% 时触发。
 * 覆盖：模型逐字符换行输出的退化形态。
 */
function charSplit(text: string): Hit | undefined {
  const s = text.length > WINDOW ? text.slice(-WINDOW) : text
  const lines = s.split("\n")
  if (lines.length < 40) return
  let single = 0
  for (const l of lines) {
    if (l.trim().length === 1) single++
  }
  if (single < 40 || single / lines.length < 0.3) return
  const sample = lines.map((line) => line.trim()).filter((line) => line.length === 1).slice(0, 8).join("\n")
  return { kind: "char-split", period: 1, count: single, sample }
}

/**
 * ngram-density：4-gram 高频占比检测。
 * 统计窗口内所有连续 4 字符片段，若最高频片段占总数 >= 35% 触发。
 * 覆盖：非整周期重复（周期检测漏掉）、乱码刷屏、emoji 夹杂刷屏。
 * 要求文本 >= 200 chars 才统计，避免短文本噪声。
 */
function ngramDensity(text: string): Hit | undefined {
  const s = text.length > WINDOW ? text.slice(-WINDOW) : text
  if (s.length < 200) return
  const N = 4
  const total = s.length - N + 1
  const freq = new Map<string, number>()
  for (let i = 0; i < total; i++) {
    const g = s.slice(i, i + N)
    freq.set(g, (freq.get(g) ?? 0) + 1)
  }
  let top = 0
  let gram = ""
  for (const [g, c] of freq) {
    if (c > top) { top = c; gram = g }
  }
  if (top / total < 0.35) return
  return { kind: "ngram-density", period: N, count: top, sample: gram }
}

/**
 * Detects sustained, unusually frequent switching between writing systems.
 * East Asian scripts are grouped to avoid flagging normal Japanese text.
 */
function garbled(text: string): Hit | undefined {
  const chars = Array.from(text.length > WINDOW ? text.slice(-WINDOW) : text)
  const size = GARBLED_CHUNK
  const total = Math.floor(chars.length / size)
  if (total < 3) return undefined

  let count = 0
  let offset = 0
  for (let start = 0; start + size <= chars.length; start += size) {
    const scripts = new Set<string>()
    let prev: string | undefined
    let switches = 0
    for (const ch of chars.slice(start, start + size)) {
      const current = SCRIPT.find(([, re]) => re.test(ch))?.[0]
      if (!current) continue
      scripts.add(current)
      if (prev && prev !== current) switches++
      prev = current
    }
    if (scripts.size >= 3 && switches >= 8) {
      offset = start
      count++
    }
  }
  if (count < 3 || count / total < 0.6) return undefined
  return { kind: "garbled", count, sample: chars.slice(offset, offset + size).join("") }
}

/**
 * line-prefix：每行首字符高度一致检测。
 * 覆盖：模型反复以同一个字/词开头但行内容各不相同的退化（如每行都以「课」开头）。
 * 周期/ngram/char-split 均无法捕获此场景。
 *
 * 触发条件：
 *   - 窗口内非空行 >= 10
 *   - 平均行长 <= 30 chars（排除正常段落）
 *   - 相同中文或英文字母首字符的行占比 >= 80%
 */
function linePrefix(text: string): Hit | undefined {
  const s = text.length > WINDOW ? text.slice(-WINDOW) : text
  const lines = s.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim().length > 0)
  if (lines.length < 10) return
  const avgLen = lines.reduce((sum, l) => sum + l.trim().length, 0) / lines.length
  if (avgLen > 30) return
  const freq = new Map<string, number>()
  for (const l of lines) {
    const ch = Array.from(l.trimStart())[0]
    if (ch && /^[\p{Script=Han}A-Za-z]$/u.test(ch)) freq.set(ch, (freq.get(ch) ?? 0) + 1)
  }
  for (const [sample, count] of freq) {
    if (count / lines.length >= 0.8) return { kind: "line-prefix", period: 1, count, sample }
  }
}

function repeats(s: string, p: number) {
  const n = s.length
  let count = 1
  let pos = n - p
  while (pos >= p) {
    let ok = true
    for (let i = 0; i < p; i++) {
      if (s[pos - p + i] !== s[n - p + i]) {
        ok = false
        break
      }
    }
    if (!ok) break
    count++
    pos -= p
  }
  return count
}

function primitive(s: string, p: number) {
  for (let q = 1; q < p; q++) {
    if (p % q !== 0) continue
    let match = true
    for (let i = q; i < p; i++) {
      if (s[s.length - p + i] !== s[s.length - p + i - q]) {
        match = false
        break
      }
    }
    if (match) return false
  }
  return true
}

function enough(p: number, n: number) {
  if (n < 2) return false
  if (p === 1) return n >= 64
  if (p <= 8) return n >= 16
  if (p <= 32) return n >= 8
  if (p <= 128) return n >= 3
  return n >= 3 && p * n >= 192
}
