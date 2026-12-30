// testagent_change - new file
/**
 * yolo-question 工具：question 应答能力的外放（调用级声明）+ 超时默认自动选择
 *
 * 是 question 的严格超集：省略全部可选参数时行为与 question 完全一致（等用户）。
 * - timeout：等待秒数，到期未答复按 defaults（缺省首选项）自动作答，任务继续；0 = 立即默认
 * - defaults：每题默认选项 label（单值，须为合法选项）
 * - source：命名知识源（须预先注册；未注册会得到明确回灌，不静默）
 *
 * 会话有 SDT 应答策略时与 question 同行为：永不等待，走 provider 应答。
 * 输出 / metadata / 留痕与 question 共用同一套内核 builder（testagent/question-core）。
 *
 * 默认对模型不可见（llm.resolveTools 里 tools["yolo-question"] !== true 即过滤），
 * 用户经工具开关显式打开；question 被用户关闭时以 question 之名别名提供。
 */
import { Effect, Metric, Schema } from "effect"
import { resolveTraceId } from "@/plugin/langfuse/langfuse"

import * as Tool from "./tool"
import { Question } from "../question"
import { Session } from "@/session/session"
import * as Core from "../testagent/question-core"
import type { MessageID } from "@/session/schema"
import DESCRIPTION from "./yolo-question.txt"
import { questionAsk } from "@opencode-ai/core/effect/observability"

export const Parameters = Schema.Struct({
  questions: Schema.mutable(Schema.Array(Question.Prompt)).annotate({ description: "Questions to ask" }),
  timeout: Schema.optional(Schema.Number).annotate({
    description: "Seconds to wait for the user before auto-selecting the default option (0 = immediately, max 300)",
  }),
  defaults: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: "Default option label per question, used on timeout or when no answer source hits; omitted = first (recommended) option",
  }),
  source: Schema.optional(Schema.String).annotate({
    description: "Registered answer source name; must be pre-registered in config",
  }),
})

type Metadata = Core.Result["metadata"]

type Params = Schema.Schema.Type<typeof Parameters>

/** 参数校验：错误文本直接作为工具结果回灌给模型重写输入 */
function validate(params: Params): string | undefined {
  if (params.timeout !== undefined && (!Number.isFinite(params.timeout) || params.timeout < 0 || params.timeout > 300)) {
    return `Invalid timeout: ${params.timeout}. It must be a number of seconds between 0 and 300.`
  }
  if (params.defaults === undefined) return undefined
  if (params.defaults.length > params.questions.length) {
    return `There are ${params.defaults.length} defaults but only ${params.questions.length} questions.`
  }
  for (const [i, d] of params.defaults.entries()) {
    const q = params.questions[i]
    if (q === undefined) return `defaults[${i}] has no matching question.`
    if (q.options.length === 0) {
      return `defaults[${i}]: question "${q.question}" has no options, so a default is meaningless.`
    }
    if (!q.options.some((o) => o.label === d)) {
      return `defaults[${i}]: "${d}" is not an option of question "${q.question}". Options: ${q.options.map((o) => o.label).join(", ")}.`
    }
  }
  return undefined
}

export const YoloQuestionTool = Tool.define<typeof Parameters, Metadata, Question.Service | Session.Service>(
  "yolo-question",
  Effect.gen(function* () {
    const question = yield* Question.Service
    const sessions = yield* Session.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Params, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const bad = validate(params)
          if (bad !== undefined) {
            return {
              title: "Invalid yolo-question arguments",
              output: `${bad}\nPlease rewrite the tool input accordingly and call again.`,
              metadata: { decisions: [], answers: [] },
            }
          }
          const sid = yield* sessions.get(ctx.sessionID)
          yield* Metric.update(Metric.withAttributes(questionAsk, { sessionID: ctx.sessionID, modelID: sid.model?.id ?? "", providerID: sid.model?.providerID ?? "" }), 1)
          const result = yield* Core.resolve(question, {
            sessionID: ctx.sessionID,
            questions: params.questions,
            ask: { timeout: params.timeout, defaults: params.defaults, source: params.source },
            tool: ctx.callID ? { messageID: ctx.messageID, callID: ctx.callID } : undefined,
            userMessageID: resolveTraceId(ctx.sessionID) as MessageID | undefined,
            model: { providerID: sid.model?.providerID, id: sid.model?.id },
          })
          return { title: result.title, output: result.output, metadata: result.metadata }
        }).pipe(Effect.orDie),
    } as Tool.DefWithoutID<typeof Parameters, Metadata>
  }),
)
