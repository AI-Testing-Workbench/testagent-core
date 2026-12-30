// testagent_change - new file
/**
 * 无人值守版的 question 工具
 *
 * 与交互版共用工具名 "question"，按会话替换实现（见 tool/registry.ts 的 unattended
 * 分支）。工具名不变，skill 里「调用 question 工具」的契约不破。
 *
 * execute 只是应答内核（testagent/question-core）的薄适配：策略会话永不等待，
 * 答案与依据来自 provider；输出 / metadata / 留痕由内核的共享 builder 统一组装，
 * 与 yolo-question 工具同源。
 */
import { Effect, Schema } from "effect"

import * as Tool from "./tool"
import { Question } from "../question"
import * as Core from "../testagent/question-core"
import type { ModelID, ProviderID } from "@/provider/schema"

const DESCRIPTION = `向流程提问并取得答案。

本阶段处于无人值守状态：不会有人来回答。本工具会依据业务知识库自行检索并给出答案，
同时返回所依据的原文。若知识库中没有能回答该问题的依据，本工具会说明缺少什么 ——
请基于合理假设继续，并把假设显式写进产物。`

const Parameters = Schema.Struct({
  questions: Schema.mutable(Schema.Array(Question.Prompt)),
})

/** 与内核同源：autoAnswered 在自动路径恒为 true（交互路径不会走到本 def） */
type Metadata = Core.Result["metadata"]

export const QuestionUnattendedTool = Tool.define<typeof Parameters, Metadata, Question.Service>(
  "question",
  Effect.gen(function* () {
    const question = yield* Question.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const result = yield* Core.resolve(question, {
            sessionID: ctx.sessionID,
            questions: params.questions,
            model: ctx.extra?.model as { providerID?: ProviderID; id?: ModelID } | undefined,
          })
          return { title: result.title, output: result.output, metadata: result.metadata }
        }).pipe(Effect.orDie),
    } as Tool.DefWithoutID<typeof Parameters, Metadata>
  }),
)
