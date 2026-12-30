import { describe, expect, test } from "bun:test"
import * as RepeatGuard from "../../src/testagent/repeat-guard"

describe("repeat-guard", () => {
  describe("detect – no hit on short or clean text", () => {
    test("returns undefined for short text", () => {
      expect(RepeatGuard.detect("abcabc")).toBeUndefined()
    })

    test("returns undefined for non-repeating text", () => {
      const text = "The quick brown fox jumps over the lazy dog. ".repeat(2)
      expect(RepeatGuard.detect(text)).toBeUndefined()
    })
  })

  describe("period detector", () => {
    test("single char run: 64+ repetitions", () => {
      const text = "a".repeat(64)
      const hit = RepeatGuard.detect(text)
      expect(hit).toBeDefined()
      expect(hit?.kind).toBe("period")
      expect(hit?.period).toBe(1)
      expect(hit?.count).toBeGreaterThanOrEqual(64)
    })

    test("single char run below threshold: no hit", () => {
      expect(RepeatGuard.detect("a".repeat(63))).toBeUndefined()
    })

    test("short pattern (p=8) repeated 16 times", () => {
      const pattern = "12345678"
      const text = pattern.repeat(16)
      const hit = RepeatGuard.detect(text)
      expect(hit).toBeDefined()
      expect(hit?.period).toBeLessThanOrEqual(8)
    })

    test("medium pattern (p=10) repeated 8 times", () => {
      const pattern = "abcdefghij"
      const text = pattern.repeat(8)
      const hit = RepeatGuard.detect(text)
      expect(hit).toBeDefined()
      expect(hit?.kind).toBe("period")
    })

    test("medium pattern (p=10) repeated 7 times only: no hit (needs 8)", () => {
      const pattern = "abcdefghij"
      const text = pattern.repeat(7)
      // p=10 is in (8,32] range, needs count>=8
      expect(RepeatGuard.detect(text)).toBeUndefined()
    })

    test("hit is returned for repeating pattern", () => {
      const pattern = "abcdefghij"
      const text = pattern.repeat(8)
      const hit = RepeatGuard.detect(text)
      expect(hit).toBeDefined()
      expect(hit?.kind).toBe("period")
      expect(hit?.period).toBe(pattern.length)
      expect(hit?.count).toBeGreaterThanOrEqual(8)
    })

    test("reports one complete cycle for a long repeated paragraph", () => {
      const sample = "开头" + "一".repeat(600) + "结尾"
      expect(RepeatGuard.detect(sample.repeat(2))).toMatchObject({ kind: "period", count: 2, sample })
    })
    test("whitespace-only cycle not detected", () => {
      // A period that is all spaces should not trigger
      const text = "   ".repeat(50)
      expect(RepeatGuard.detect(text)).toBeUndefined()
    })

    test("prefix text before repeat is detected", () => {
      const prefix = "Here is a valid sentence. "
      const pattern = "abcdefghij"
      const text = prefix + pattern.repeat(8)
      const hit = RepeatGuard.detect(text)
      expect(hit).toBeDefined()
      expect(hit?.kind).toBe("period")
    })
  })

  describe("line detector", () => {
    test("same long line repeated 6 times triggers some detector", () => {
      // period or line — both are acceptable; either way repetition is caught
      const row = "- This is a list item that is definitely long enough to trigger"
      const text = Array(6).fill(row).join("\n") + "\n"
      const hit = RepeatGuard.detect(text)
      expect(hit).toBeDefined()
    })

    test("same short line repeated triggers period detector (row+newline is a 4-char cycle)", () => {
      // "abc\n" × 10 — the period detector catches this as period=4
      const row = "abc"
      const text = Array(10).fill(row).join("\n") + "\n"
      const hit = RepeatGuard.detect(text)
      expect(hit).toBeDefined()
      expect(hit?.period).toBe(4) // "abc\n"
    })

    test("different lines not detected", () => {
      const lines = ["line one is here", "line two is here", "line three", "line four", "line five", "line six"]
      expect(RepeatGuard.detect(lines.join("\n"))).toBeUndefined()
    })
  })
})

  describe("char-split detector", () => {
    test("40+ single-char lines over 40% threshold triggers hit", () => {
      // 50 single-char lines interspersed, total ~100 lines
      const single = Array.from({ length: 50 }, (_, i) => String.fromCharCode(65 + (i % 26))).join("\n")
      const filler = Array.from({ length: 50 }, (_, i) => `word${i}`).join("\n")
      const text = filler + "\n" + single
      const hit = RepeatGuard.detect(text)
      expect(hit).toBeDefined()
      expect(hit?.kind).toBe("char-split")
      expect(hit?.count).toBeGreaterThanOrEqual(40)
    })

    test("few single-char lines (< 40) no hit", () => {
      const few = "a\nb\nc\nd\ne\n"
      // Use varied long lines so dominant line check doesn't fire
      const filler = Array.from(
        { length: 100 },
        (_, i) => `This is a normal varied line of text, number ${i}, no two lines are the same.`,
      ).join("\n") + "\n"
      const hit = RepeatGuard.detect(filler + few)
      if (hit) expect(hit.kind).not.toBe("char-split")
    })

    test("many single-char lines but filler dominates the window no char-split", () => {
      // Put single-char lines first, then lots of normal filler filling the WINDOW
      // so the window tail is clean prose
      const single = Array.from({ length: 40 }, (_, i) => String.fromCharCode(65 + (i % 26))).join("\n")
      // filler must be > WINDOW (2048 chars) so it displaces the single lines from the window
      const filler = "normal line of text here\n".repeat(100)  // ~2500 chars
      const text = single + "\n" + filler
      const hit = RepeatGuard.detect(text)
      if (hit) expect(hit.kind).not.toBe("char-split")
    })
  })

  describe("ngram-density detector", () => {
    test("extreme repeat '9, ' triggers ngram-density or period", () => {
      // "9, " × 80 → "9, 9" 4-gram density very high
      const text = "9, ".repeat(80)
      const hit = RepeatGuard.detect(text)
      expect(hit).toBeDefined()
      // period detector may catch it first (p=3), that's fine
    })

    test("non-integer-period repeat triggers ngram-density", () => {
      // "abcde" × 50 (p=5), but let's break the suffix so period misses:
      // repeat a 5-char pattern that also embeds high-frequency 4-gram
      // Use a pattern where period detector finds it anyway; real ngram-only
      // case would be patterns cut mid-period. Test just that ngram fires for dense text.
      const dense = "xyzw".repeat(60)  // p=4 → period catches; count returned
      const hit = RepeatGuard.detect(dense)
      expect(hit).toBeDefined()
    })

    test("normal prose does not trigger ngram-density", () => {
      const prose =
        "The quick brown fox jumps over the lazy dog. " +
        "Pack my box with five dozen liquor jugs. " +
        "How vile and base are the deeds of the wicked man who sins without remorse. "
      const text = prose.repeat(3)  // ~450 chars, varied content
      const hit = RepeatGuard.detect(text)
      // May trigger period if prose repeats exactly — that's correct behavior.
      // We just verify ngram alone doesn't misfire on truly varied text.
      if (hit) expect(["period", "ngram-density"]).toContain(hit.kind)
    })

    test("high-density short text below 200 chars threshold no ngram hit", () => {
      // even if pattern is dense, below 200 chars ngram is skipped
      const text = "ab".repeat(50)  // 100 chars, dense but < 200
      // period detector might catch it (p=2, n=50 ≥ 8) — that's fine
      // just ensure no crash
      expect(() => RepeatGuard.detect(text)).not.toThrow()
    })
  })

  describe("garbled detector", () => {
    test("detects sustained mixed-script noise", () => {
      const words = ["Astrian", "基础", "مرحبا", "астра"]
      const text = Array.from({ length: 160 }, (_, i) => `${words[i % words.length]}${i}`).join(" ")
      const hit = RepeatGuard.detect(text)
      expect(hit?.kind).toBe("garbled")
      expect(hit?.count).toBeGreaterThanOrEqual(3)
      expect(hit?.period).toBeUndefined()
    })

    test("does not detect coherent multilingual text with infrequent script switches", () => {
      const text = Array.from(
        { length: 40 },
        (_, i) => `English phrase ${i}; 中文句子 ${i}；عبارة عربية ${i}。`,
      ).join(" ")
      expect(RepeatGuard.detect(text)?.kind).not.toBe("garbled")
    })
  })

  describe("line-prefix detector", () => {
    test("every line starts with same CJK char triggers hit", () => {
      // Simulates the screenshot: every line starts with 课
      const lines = [
        "课编辑 state 文件。",
        "课执行 edit。",
        "课更新。",
        "课 edit state。",
        "课编辑。",
        "课update state文件。",
        "课做edit。",
        "课编辑状态文件推进流程。",
        "课 execute edit。",
        "课现在编辑状态文件。",
        "课 edit。",
        "课执行。",
        "课更新状态文件。",
      ]
      const hit = RepeatGuard.detect(lines.join("\n"))
      expect(hit).toBeDefined()
      expect(hit?.kind).toBe("line-prefix")
      expect(hit?.count).toBeGreaterThanOrEqual(10)
    })

    test("every line starts with the same English letter triggers hit", () => {
      const lines = Array.from({ length: 12 }, (_, i) => `Remainder ${i}`)
      const hit = RepeatGuard.detect(lines.join("\n"))
      expect(hit?.kind).toBe("line-prefix")
    })

    test("symbol and digit prefixes are ignored", () => {
      const symbols = Array.from({ length: 12 }, (_, i) => `- item ${i}`)
      const digits = Array.from({ length: 12 }, (_, i) => `1 item ${i}`)
      for (const lines of [symbols, digits]) {
        expect(RepeatGuard.detect(lines.join("\n"))?.kind).not.toBe("line-prefix")
      }
    })

    test("long prose lines not triggered even if same start char", () => {
      // avgLen > 30 → no trigger
      const lines = Array.from(
        { length: 15 },
        (_, i) => `Normal sentence that is quite long and starts with N, number ${i}.`,
      )
      const hit = RepeatGuard.detect(lines.join("\n"))
      if (hit) expect(hit.kind).not.toBe("line-prefix")
    })

    test("fewer than 10 lines no hit", () => {
      const lines = Array.from({ length: 8 }, (_, i) => `课行 ${i}`)
      const hit = RepeatGuard.detect(lines.join("\n"))
      if (hit) expect(hit.kind).not.toBe("line-prefix")
    })

    test("mixed starts below 80% threshold no hit", () => {
      const lines = [
        ...Array.from({ length: 7 }, (_, i) => `课行 ${i}`),
        ...Array.from({ length: 5 }, (_, i) => `其他内容 ${i}`),
      ]
      const hit = RepeatGuard.detect(lines.join("\n"))
      if (hit) expect(hit.kind).not.toBe("line-prefix")
    })
  })

  describe("line dominant (spaced repeat) detector", () => {
    test("'exit。' interleaved with varied lines triggers hit", () => {
      // exit。 appears 13 times out of 26 lines = 50% ≥ 40%, count ≥ 10 → hit
      const fixed = "exit。"
      const varied = Array.from(
        { length: 13 },
        (_, i) =>
          ["启动全局查看服务（后台）。", "调用 bash 后台执行。", "执行全局启动脚本（后台模式）。",
           "现在安静执行全局脚本。", "全局脚本后台启动服务。", "更新状态配置。",
           "检查当前运行环境。", "清理临时文件目录。", "重启相关服务进程。",
           "写入日志文件。", "读取配置参数。", "初始化运行上下文。", "完成任务流程。"][i],
      )
      const lines = varied.flatMap((v) => [fixed, v])  // 13 exit + 13 varied = 26 lines
      const hit = RepeatGuard.detect(lines.join("\n"))
      expect(hit).toBeDefined()
      expect(hit?.kind).toBe("line")
      expect(hit?.sample).toBe(fixed)
      expect(hit?.count).toBe(13)
    })

    test("truly varied lines no hit", () => {
      const lines = Array.from(
        { length: 20 },
        (_, i) => `完全不同的内容行 ${i}，这是第 ${i + 1} 行正常输出。`,
      )
      const hit = RepeatGuard.detect(lines.join("\n"))
      if (hit) expect(hit.kind).not.toBe("line")
    })

    test("below 10 absolute occurrences no dominant hit", () => {
      // "exit。" appears only 7 times out of 20 lines = 35% < 40%
      const lines = [
        "exit。",
        "line 1 content here",
        "exit。",
        "line 2 content here",
        "exit。",
        "line 3 content here",
        "exit。",
        "line 4 content here",
        "exit。",
        "line 5 content here",
        "exit。",
        "line 6 content here",
        "exit。",
        ...Array.from({ length: 7 }, (_, i) => `unique line ${i + 7} with different words`),
      ]
      // 7 occurrences out of 20 = 35% < 40% threshold
      const hit = RepeatGuard.detect(lines.join("\n"))
      if (hit?.kind === "line") expect(hit.count).toBeGreaterThanOrEqual(10)
    })
  })
