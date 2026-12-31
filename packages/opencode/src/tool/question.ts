import { Effect, Metric, Schema } from "effect"
import { resolveTraceId } from "@/plugin/langfuse/langfuse"
import * as Tool from "./tool"
import { Question } from "../question"
import { Session } from "@/session/session"
// testagent_change start - 统一应答内核（输出措辞与 metadata 与 yolo-question 同源）
import * as Core from "../testagent/question-core"
// testagent_change end
import DESCRIPTION from "./question.txt"
import { questionAsk } from "@opencode-ai/core/effect/observability"

export const Parameters = Schema.Struct({
  questions: Schema.mutable(Schema.Array(Question.Prompt)).annotate({ description: "Questions to ask" }),
})

// testagent_change start - metadata 扩展：decisions（留痕/resolution），answers 形状不变（webview 渲染器兼容）
type Metadata = Core.Result["metadata"]
// testagent_change end

export const QuestionTool = Tool.define<typeof Parameters, Metadata, Question.Service | Session.Service>(
  "question",
  Effect.gen(function* () {
    const question = yield* Question.Service
    const sessions = yield* Session.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const sid = yield* sessions.get(ctx.sessionID)
          yield* Metric.update(Metric.withAttributes(questionAsk, { sessionID: ctx.sessionID, modelID: sid.model?.id ?? "", providerID: sid.model?.providerID ?? "" }), 1)
          // testagent_change start - 经统一内核应答：用户答复路径的 title/output 与原版逐字一致，
          // metadata 增补 decisions（resolution: user）；YOLO 短路路径改用自动应答措辞（不再声称用户已答）
          const result = yield* Core.resolve(question, {
            sessionID: ctx.sessionID,
            questions: params.questions,
            tool: ctx.callID ? { messageID: ctx.messageID, callID: ctx.callID } : undefined,
            userMessageID: resolveTraceId(ctx.sessionID),
            model: { providerID: sid.model?.providerID, id: sid.model?.id },
          })
          return {
            title: result.title,
            output: result.output,
            metadata: result.metadata,
          }
          // testagent_change end
        }).pipe(Effect.orDie),
    } as Tool.DefWithoutID<typeof Parameters, Metadata>
  }),
)
