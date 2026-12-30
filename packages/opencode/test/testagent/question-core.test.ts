// testagent_change - new file
/**
 * question 应答内核行为单测
 *
 * 覆盖：
 * - pick：声明默认优先（须合法选项）/ 缺省首选项 / 无选项空答案
 * - 等待路径：用户答复（措辞与 metadata 兼容锚）、超时到期默认、timeout: 0 立即默认
 * - 自动路径：空条目软失败（SDT 语义回归锚）、provider 命中、未命中回退声明默认、
 *   未命中且无声明默认保持软失败、多选归一化、未注册 source 回灌
 * - 工具列表别名：默认关闭 / question 关闭时以 question 之名提供 / 双开共存
 *
 * 判定走注入的 provider（实现真实接口的对象）；不触网、不调模型。
 * 等待路径用 provideTestInstance + Question.defaultLayer（与 yolo.test.ts 同骨架）。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { Question } from "../../src/question"
import { SessionID } from "../../src/session/schema"
import { QuestionPolicy } from "../../src/testagent/question-policy"
import * as Core from "../../src/testagent/question-core"
import { pick } from "../../src/testagent/question-pick"
import { alias, state } from "../../src/testagent/question-alias"
import type { Provider } from "../../src/testagent/question-provider"
import { Yolo } from "../../src/testagent/yolo"
import { provideTestInstance } from "../fixture/fixture"

const sessionID = SessionID.make("ses_question_core_test")

afterEach(() => {
  QuestionPolicy.clear(sessionID)
  Yolo.set(false)
})

function withInstance<R>(fn: () => R): Promise<R> {
  return provideTestInstance({ directory: process.cwd(), fn })
}

const q1 = {
  question: "选择方案？",
  header: "方案",
  options: [
    { label: "A", description: "a" },
    { label: "B", description: "b" },
  ],
}

const qMulti = {
  question: "覆盖哪些范围？",
  header: "范围",
  multiple: true,
  options: [
    { label: "A", description: "a" },
    { label: "B", description: "b" },
  ],
}

const qNone = { question: "路径是？", header: "路径", options: [] }

describe("question-core pick", () => {
  test("声明默认优先且须为合法选项", () => {
    expect(pick(q1 as any, 0, ["B"])).toEqual(["B"])
    expect(pick(q1 as any, 0, ["C"])).toEqual(["A"])
    expect(pick(q1 as any, 0)).toEqual(["A"])
  })
  test("无选项的题给空答案", () => {
    expect(pick(qNone as any, 0)).toEqual([])
    expect(pick(qNone as any, 0, ["x"])).toEqual([])
  })
})

describe("question-core 等待路径", () => {
  test("用户答复：resolution=user，措辞与交互版一致，无 autoAnswered", async () => {
    await withInstance(async () => {
      const got = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* Question.Service
          const fiber = yield* Core.resolve(svc, { sessionID, questions: [q1] as any }).pipe(Effect.forkScoped)
          yield* Effect.sleep("100 millis")
          const [req] = (yield* svc.list()).filter((r) => r.sessionID === sessionID)
          yield* svc.reply({ requestID: req.id, answers: [["B"]] })
          const done = yield* Effect.timeout(Fiber.await(fiber), "3 seconds")
          if (!done || !Exit.isSuccess(done)) throw new Error("fiber did not complete")
          return done.value
        }).pipe(Effect.scoped, Effect.provide(Question.defaultLayer)),
      )
      expect(got.title).toBe("Asked 1 question")
      expect(got.output).toContain(`"${q1.question}"="B"`)
      expect(got.output).toContain("User has answered your questions")
      expect(got.metadata.autoAnswered).toBeUndefined()
      expect(got.metadata.decisions[0].resolution).toBe("user")
      expect(got.metadata.answers).toEqual([["B"]])
    })
  })

  test("超时到期：按声明默认自动作答，pending 清空，resolution=timeout", async () => {
    await withInstance(async () => {
      const got = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* Question.Service
          const result = yield* Core.resolve(svc, { sessionID, questions: [q1] as any, ask: { timeout: 0.05, defaults: ["B"] } })
          const pending = (yield* svc.list()).filter((r) => r.sessionID === sessionID).length
          return { result, pending }
        }).pipe(Effect.provide(Question.defaultLayer)),
      )
      expect(got.result.answers).toEqual([["B"]])
      expect(got.result.metadata.autoAnswered).toBe(true)
      expect(got.result.metadata.decisions[0].resolution).toBe("timeout")
      expect(got.result.output).toContain("answered automatically")
      expect(got.pending).toBe(0)
    })
  })

  test("超时到期无声明默认：选首选项（推荐项）", async () => {
    await withInstance(async () => {
      const got = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* Question.Service
          return yield* Core.resolve(svc, { sessionID, questions: [q1] as any, ask: { timeout: 0.05 } })
        }).pipe(Effect.provide(Question.defaultLayer)),
      )
      expect(got.answers).toEqual([["A"]])
      expect(got.metadata.decisions[0].resolution).toBe("timeout")
    })
  })

  test("timeout: 0 立即按默认作答，不挂起", async () => {
    await withInstance(async () => {
      const got = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* Question.Service
          const start = Date.now()
          const result = yield* Core.resolve(svc, { sessionID, questions: [q1] as any, ask: { timeout: 0 } })
          return { result, elapsed: Date.now() - start, pending: (yield* svc.list()).filter((r) => r.sessionID === sessionID).length }
        }).pipe(Effect.provide(Question.defaultLayer)),
      )
      expect(got.result.answers).toEqual([["A"]])
      expect(got.result.metadata.decisions[0].resolution).toBe("timeout")
      expect(got.pending).toBe(0)
      expect(got.elapsed).toBeLessThan(200)
    })
  })
})

// ---------------------------------------------------------------------------
// 自动路径（注入 provider，不触网不调模型）
// ---------------------------------------------------------------------------

const hit = (answer: string, opts?: { basis?: string; entryId?: string }): Provider => ({
  label: "policy",
  entries: opts?.entryId ? [{ id: opts.entryId, answer }] : [],
  resolve: async ({ questions }) => questions.map(() => ({ kind: "hit", answer, basis: opts?.basis, entryId: opts?.entryId })),
})

const missAll = (reason?: string): Provider => ({
  label: "policy",
  entries: [],
  resolve: async ({ questions }) => questions.map(() => ({ kind: "miss", reason })),
})

describe("question-core 自动路径", () => {
  test("会话有策略（空条目）即不等待：未命中软失败（SDT 语义回归锚）", async () => {
    await withInstance(async () => {
      QuestionPolicy.set(sessionID, {})
      const got = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* Question.Service
          return yield* Core.resolve(svc, { sessionID, questions: [q1] as any })
        }).pipe(Effect.provide(Question.defaultLayer)),
      )
      expect(got.metadata.autoAnswered).toBe(true)
      expect(got.metadata.decisions[0].outcome).toBe("unanswered")
      expect(got.metadata.decisions[0].resolution).toBe("policy")
      expect(got.title).toBe("Answered 0, left 1 unanswered")
      expect(got.output).toContain("<no basis found>")
      expect(got.answers).toEqual([[]])
    })
  })

  test("provider 命中：resolution=policy，答案带依据与编号", async () => {
    await withInstance(async () => {
      QuestionPolicy.set(sessionID, { entries: [] })
      const got = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* Question.Service
          return yield* Core.resolve(svc, {
            sessionID,
            questions: [q1] as any,
            providers: [hit("X", { basis: "规定如此", entryId: "e1" })],
          })
        }).pipe(Effect.provide(Question.defaultLayer)),
      )
      expect(got.metadata.decisions[0].outcome).toBe("answered")
      expect(got.metadata.decisions[0].resolution).toBe("policy")
      expect(got.metadata.decisions[0].labels).toEqual(["X"])
      expect(got.metadata.decisions[0].basis).toBe("规定如此")
      expect(got.metadata.decisions[0].entryId).toBe("e1")
      expect(got.output).toContain("basis: 规定如此")
    })
  })

  test("未命中回退声明默认：resolution=default", async () => {
    await withInstance(async () => {
      QuestionPolicy.set(sessionID, { entries: [] })
      const got = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* Question.Service
          return yield* Core.resolve(svc, {
            sessionID,
            questions: [q1] as any,
            ask: { defaults: ["B"] },
            providers: [missAll("没有依据")],
          })
        }).pipe(Effect.provide(Question.defaultLayer)),
      )
      expect(got.metadata.decisions[0].outcome).toBe("answered")
      expect(got.metadata.decisions[0].resolution).toBe("default")
      expect(got.answers).toEqual([["B"]])
    })
  })

  test("未命中且无声明默认：保持软失败，不盲选首选项", async () => {
    await withInstance(async () => {
      QuestionPolicy.set(sessionID, { entries: [] })
      const got = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* Question.Service
          return yield* Core.resolve(svc, { sessionID, questions: [q1] as any, providers: [missAll("没有依据")] })
        }).pipe(Effect.provide(Question.defaultLayer)),
      )
      expect(got.metadata.decisions[0].outcome).toBe("unanswered")
      expect(got.answers).toEqual([[]])
    })
  })

  test("多选归一化：逗号分隔且全段合法且 multiple 才拆多答案；否则原样单值", async () => {
    await withInstance(async () => {
      QuestionPolicy.set(sessionID, { entries: [] })
      const got = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* Question.Service
          const multi = yield* Core.resolve(svc, {
            sessionID,
            questions: [qMulti] as any,
            providers: [hit("A, B")],
          })
          const single = yield* Core.resolve(svc, {
            sessionID,
            questions: [q1] as any,
            providers: [hit("A, B")],
          })
          return { multi, single }
        }).pipe(Effect.provide(Question.defaultLayer)),
      )
      expect(got.multi.answers).toEqual([["A", "B"]])
      expect(got.multi.metadata.decisions[0].labels).toEqual(["A", "B"])
      // 题不允许多选：整串作为单值原样返回（不拆、不拒答）
      expect(got.single.answers).toEqual([["A, B"]])
    })
  })

  test("未注册 source：明确回灌，不静默", async () => {
    await withInstance(async () => {
      const got = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* Question.Service
          return yield* Core.resolve(svc, { sessionID, questions: [q1] as any, ask: { source: "不存在的源" } })
        }).pipe(Effect.provide(Question.defaultLayer)),
      )
      expect(got.metadata.decisions[0].outcome).toBe("unanswered")
      expect(got.metadata.decisions[0].resolution).toBe("source")
      expect(got.output).toContain("未注册")
    })
  })
})

describe("question-core 工具列表别名", () => {
  const q = { kind: "q" } as const
  const y = { kind: "y" } as const

  test("state：两个用户入口的三态判定（精确名显式规则，通配规则不算）", () => {
    // Tool Toggles（config.tools）
    expect(state({ "yolo-question": true }, [], "yolo-question")).toBe("on")
    expect(state({ "yolo-question": false }, [], "yolo-question")).toBe("off")
    expect(state({}, [], "yolo-question")).toBe("unset")
    // 权限规则界面（生效规则集里的显式条目）
    expect(state(undefined, [{ permission: "yolo-question", pattern: "*", action: "allow" }], "yolo-question")).toBe("on")
    expect(state(undefined, [{ permission: "yolo-question", pattern: "*", action: "ask" }], "yolo-question")).toBe("on")
    expect(state(undefined, [{ permission: "yolo-question", pattern: "*", action: "deny" }], "yolo-question")).toBe("off")
    // 通配规则不算显式开启（默认规则里有 "*": allow，不能让它把新工具变成默认开启）
    expect(state(undefined, [{ permission: "*", pattern: "*", action: "allow" }], "yolo-question")).toBe("unset")
    // 同名多条规则时以最后一条为准
    expect(
      state(
        undefined,
        [
          { permission: "question", pattern: "*", action: "deny" },
          { permission: "question", pattern: "*", action: "allow" },
        ],
        "question",
      ),
    ).toBe("on")
    expect(state(undefined, [{ permission: "question", pattern: "*", action: "deny" }], "question")).toBe("off")
  })

  test("默认关闭：未显式开启时 yolo-question 不可见", () => {
    expect(alias({ question: q, "yolo-question": y } as any, { yolo: "unset", question: "unset" })).toEqual({ question: q })
    expect(alias({ question: q, "yolo-question": y } as any, { yolo: "off", question: "unset" })).toEqual({ question: q })
  })

  test("显式开启后 yolo-question 可见", () => {
    expect(alias({ question: q, "yolo-question": y } as any, { yolo: "on", question: "unset" })).toEqual({
      question: q,
      "yolo-question": y,
    })
  })

  test("question 被用户关闭且 yolo-question 开启：以 question 之名提供，移除原名（输入模拟过滤后的形态——question 已被 deny 剔除）", () => {
    expect(alias({ "yolo-question": y } as any, { yolo: "on", question: "off" })).toEqual({ question: y })
  })

  test("question 本就在列表里时不触发别名（不覆盖已有 question）", () => {
    expect(alias({ question: q, "yolo-question": y } as any, { yolo: "on", question: "off" })).toEqual({
      question: q,
      "yolo-question": y,
    })
  })

  test("question 未被关闭时不触发别名", () => {
    expect(alias({ question: q, "yolo-question": y } as any, { yolo: "on", question: "unset" })).toEqual({
      question: q,
      "yolo-question": y,
    })
  })
})
