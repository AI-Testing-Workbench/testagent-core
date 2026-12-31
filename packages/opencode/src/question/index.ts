import { Deferred, Effect, Layer, Schema, Context } from "effect"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { InstanceState } from "@/effect/instance-state"
import { SessionID, MessageID } from "@/session/schema"
import { zod } from "@/util/effect-zod"
import * as Log from "@opencode-ai/core/util/log"
import { withStatics } from "@/util/schema"
// testagent_change start - YOLO 模式状态（进程级纯模块，无 Effect 上下文依赖）
import { Yolo } from "@/testagent/yolo"
// testagent_change end
// testagent_change start - 声明式默认选择（超时到期 / Yolo 短路共用）
import { pick } from "@/testagent/question-pick"
// testagent_change end
import { QuestionID } from "./schema"

const log = Log.create({ service: "question" })

// Schemas

export class Option extends Schema.Class<Option>("QuestionOption")({
  label: Schema.String.annotate({
    description: "Display text (1-5 words, concise)",
  }),
  description: Schema.String.annotate({
    description: "Explanation of choice",
  }),
}) {
  static readonly zod = zod(this)
}

const base = {
  question: Schema.String.annotate({
    description: "Complete question",
  }),
  header: Schema.String.annotate({
    description: "Very short label (max 30 chars)",
  }),
  options: Schema.Array(Option).annotate({
    description: "Available choices",
  }),
  multiple: Schema.optional(Schema.Boolean).annotate({
    description: "Allow selecting multiple choices",
  }),
}

export class Info extends Schema.Class<Info>("QuestionInfo")({
  ...base,
  custom: Schema.optional(Schema.Boolean).annotate({
    description: "Allow typing a custom answer (default: true)",
  }),
}) {
  static readonly zod = zod(this)
}

export class Prompt extends Schema.Class<Prompt>("QuestionPrompt")(base) {
  static readonly zod = zod(this)
}

export class Tool extends Schema.Class<Tool>("QuestionTool")({
  messageID: MessageID,
  callID: Schema.String,
}) {
  static readonly zod = zod(this)
}

export class Request extends Schema.Class<Request>("QuestionRequest")({
  id: QuestionID,
  sessionID: SessionID,
  questions: Schema.Array(Info).annotate({
    description: "Questions to ask",
  }),
  tool: Schema.optional(Tool),
  userMessageID: Schema.optional(MessageID),
}) {
  static readonly zod = zod(this)
}

export const Answer = Schema.Array(Schema.String)
  .annotate({ identifier: "QuestionAnswer" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type Answer = Schema.Schema.Type<typeof Answer>

export class Reply extends Schema.Class<Reply>("QuestionReply")({
  answers: Schema.Array(Answer).annotate({
    description: "User answers in order of questions (each answer is an array of selected labels)",
  }),
}) {
  static readonly zod = zod(this)
}

class Replied extends Schema.Class<Replied>("QuestionReplied")({
  sessionID: SessionID,
  requestID: QuestionID,
  answers: Schema.Array(Answer),
}) {}

class Rejected extends Schema.Class<Rejected>("QuestionRejected")({
  sessionID: SessionID,
  requestID: QuestionID,
}) {}

export const Event = {
  Asked: BusEvent.define("question.asked", Request),
  Replied: BusEvent.define("question.replied", Replied),
  Rejected: BusEvent.define("question.rejected", Rejected),
}

export class RejectedError extends Schema.TaggedErrorClass<RejectedError>()("QuestionRejectedError", {}) {
  override get message() {
    return "The user dismissed this question"
  }
}

// testagent_change start - ask 返回携带答案来源；Deferred 与返回值同形 —— wake/超时写回的
// 结果与用户答复走同一个 Deferred，raceFirst 谁赢都返回写入方的完整结果（answers+resolution）
type AskOut = { answers: ReadonlyArray<Answer>; resolution: "user" | "timeout" | "yolo" }
// testagent_change end

interface PendingEntry {
  info: Request
  // testagent_change - Deferred 值类型随 AskOut 扩展
  deferred: Deferred.Deferred<AskOut, RejectedError>
}

interface State {
  pending: Map<QuestionID, PendingEntry>
}

// Service

export interface Interface {
  readonly ask: (input: {
    sessionID: SessionID
    questions: ReadonlyArray<Info>
    tool?: Tool
    userMessageID?: MessageID
    // testagent_change start - yolo-question：声明默认与超时（均为可选，缺省时行为与原版逐字一致）
    /** 每题超时/短路的默认选项 label（缺省取首选项，见 testagent/question-pick） */
    defaults?: ReadonlyArray<string>
    /** 等待毫秒数；0 = 立即按默认作答（不发布 Asked、不挂起） */
    timeoutMs?: number
    // testagent_change end
  }) => Effect.Effect<
    // testagent_change start - 返回携带答案来源（user=用户答复；timeout=到期默认；yolo=全局短路）
    { answers: ReadonlyArray<Answer>; resolution: "user" | "timeout" | "yolo" },
    RejectedError
    // testagent_change end
  >
  readonly reply: (input: { requestID: QuestionID; answers: ReadonlyArray<Answer> }) => Effect.Effect<void>
  readonly reject: (requestID: QuestionID) => Effect.Effect<void>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Question") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const state = yield* InstanceState.make<State>(
      Effect.fn("Question.state")(function* () {
        const state = {
          pending: new Map<QuestionID, PendingEntry>(),
        }

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const item of state.pending.values()) {
              yield* Deferred.fail(item.deferred, new RejectedError())
            }
            state.pending.clear()
          }),
        )

        return state
      }),
    )

    const ask = Effect.fn("Question.ask")(function* (input: {
      sessionID: SessionID
      questions: ReadonlyArray<Info>
      tool?: Tool
      userMessageID?: MessageID
      // testagent_change start - yolo-question：声明默认与超时（可选，缺省时行为与原版逐字一致）
      defaults?: ReadonlyArray<string>
      timeoutMs?: number
      // testagent_change end
    }) {
      // testagent_change start - YOLO 模式（全局开关）：用户不在场，新问题直接自动答复
      // （与 cline yolo 的 question 处理一致；工具列表过滤是第一道，这里是兜底，
      // 覆盖模型臆造调用时工具仍存在的路径，如子 agent / plugin 注入的工具；
      // 2026-12 起尊重声明默认 —— pick = defaults[i] ?? 首选项）
      if (Yolo.isEnabled()) {
        const answers = input.questions.map((q, i) => pick(q, i, input.defaults))
        log.info("yolo auto-answered", { sessionID: input.sessionID, count: input.questions.length })
        return { answers, resolution: "yolo" as const }
      }
      // testagent_change end
      // testagent_change start - 超时 0：立即按默认作答（等价单题 Yolo，不发布 Asked、不挂起）
      if (input.timeoutMs === 0) {
        const answers = input.questions.map((q, i) => pick(q, i, input.defaults))
        log.info("timeout immediate", { sessionID: input.sessionID, count: input.questions.length })
        return { answers, resolution: "timeout" as const }
      }
      // testagent_change end
      const pending = (yield* InstanceState.get(state)).pending
      const id = QuestionID.ascending()
      log.info("asking", { id, questions: input.questions.length })

      const deferred = yield* Deferred.make<AskOut, RejectedError>()
      const info = Schema.decodeUnknownSync(Request)({
        id,
        sessionID: input.sessionID,
        questions: input.questions,
        tool: input.tool,
        userMessageID: input.userMessageID,
      })
      pending.set(id, { info, deferred })
      yield* bus.publish(Event.Asked, info)

      // testagent_change start - 三路 race：settled 读 Deferred（wake/超时/用户答复写入同一形状的结果，
      // 先完成的写入方即真值来源，raceFirst 谁先赢都返回写入方的 resolution）
      const wake = Yolo.onEnabled().pipe(
        Effect.flatMap(() =>
          Effect.gen(function* () {
            if (!pending.has(id)) return yield* Deferred.await(deferred)
            const out = { answers: input.questions.map((q, i) => pick(q, i, input.defaults)), resolution: "yolo" as const }
            pending.delete(id)
            yield* Deferred.succeed(deferred, out)
            yield* bus.publish(Event.Replied, { sessionID: info.sessionID, requestID: id, answers: out.answers })
            return out
          }),
        ),
      )
      const expire =
        input.timeoutMs !== undefined && input.timeoutMs > 0
          ? Effect.sleep(input.timeoutMs).pipe(
              Effect.flatMap(() =>
                Effect.gen(function* () {
                  if (!pending.has(id)) return yield* Deferred.await(deferred)
                  const out = { answers: input.questions.map((q, i) => pick(q, i, input.defaults)), resolution: "timeout" as const }
                  pending.delete(id)
                  yield* Deferred.succeed(deferred, out)
                  yield* bus.publish(Event.Replied, { sessionID: info.sessionID, requestID: id, answers: out.answers })
                  return out
                }),
              ),
            )
          : Effect.never
      // testagent_change end
      return yield* Effect.ensuring(
        Effect.raceFirst(Deferred.await(deferred), Effect.race(wake, expire)),
        Effect.sync(() => {
          pending.delete(id)
        }),
      )
    })

    const reply = Effect.fn("Question.reply")(function* (input: {
      requestID: QuestionID
      answers: ReadonlyArray<Answer>
    }) {
      const pending = (yield* InstanceState.get(state)).pending
      const existing = pending.get(input.requestID)
      if (!existing) {
        log.warn("reply for unknown request", { requestID: input.requestID })
        return
      }
      pending.delete(input.requestID)
      log.info("replied", { requestID: input.requestID, answers: input.answers })
      yield* bus.publish(Event.Replied, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        answers: input.answers.map((a) => [...a]),
      })
      // testagent_change - Deferred 值携带答案来源；用户经 reply 路径答复
      yield* Deferred.succeed(existing.deferred, { answers: input.answers, resolution: "user" as const })
    })

    const reject = Effect.fn("Question.reject")(function* (requestID: QuestionID) {
      const pending = (yield* InstanceState.get(state)).pending
      const existing = pending.get(requestID)
      if (!existing) {
        log.warn("reject for unknown request", { requestID })
        return
      }
      pending.delete(requestID)
      log.info("rejected", { requestID })
      yield* bus.publish(Event.Rejected, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
      })
      yield* Deferred.fail(existing.deferred, new RejectedError())
    })

    const list = Effect.fn("Question.list")(function* () {
      const pending = (yield* InstanceState.get(state)).pending
      return Array.from(pending.values(), (x) => x.info)
    })

    return Service.of({ ask, reply, reject, list })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer))

export * as Question from "."
