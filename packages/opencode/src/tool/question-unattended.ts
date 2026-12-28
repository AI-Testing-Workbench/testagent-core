// testagent_change - new file
/**
 * 无人值守版的 question 工具
 *
 * 与交互版共用工具名 "question"，按会话替换实现（见 tool/registry.ts 的 unattended
 * 分支）。工具名不变，skill 里「调用 question 工具」的契约不破。
 *
 * 与交互版的差异：
 * - 不发布 Event.Asked，不挂起等待 —— 无人应答
 * - 答案来自应答提供方（testagent/question-answerer），依据取自会话的应答策略
 * - 返回的 metadata 带 autoAnswered 与 decisions，界面据此渲染卡片，流程侧据此留痕
 *
 * 本实现自包含，不复用交互版的 Question.ask —— 后者的返回只有选中的 label，
 * 拿不到依据与理由，而这两项是决策留痕与界面渲染都需要的。
 */

import { Effect, Schema } from "effect"

import * as Tool from "./tool"
import { Question } from "../question"
import { QuestionPolicy, type AnswerPolicy } from "../testagent/question-policy"
import { selectAnswer, type AnswerModel, type QuestionDecision } from "../testagent/question-answerer"
import type { ModelID, ProviderID } from "@/provider/schema"

/**
 * 判定用模型的优先级：策略显式 answerModel > 本会话当前模型（ctx.extra.model）>
 * 服务端 defaultModel（judgeOnce 内部兜底）。
 *
 * 缺省用会话模型而非全局默认，是为了让判定与主会话用同一个模型——误选依据
 * 看起来有据可依，判定质量跟着主会话走，行为可预期。
 */
export function resolveJudgementModel(
  policy: AnswerPolicy | undefined,
  sessionModel: { providerID?: ProviderID; id?: ModelID } | undefined,
): AnswerModel | undefined {
  if (policy?.answerModel) return policy.answerModel
  if (sessionModel?.providerID && sessionModel.id) {
    return { providerID: sessionModel.providerID, modelID: sessionModel.id }
  }
  return undefined
}

const DESCRIPTION = `向流程提问并取得答案。

本阶段处于无人值守状态：不会有人来回答。本工具会依据业务知识库自行检索并给出答案，
同时返回所依据的原文。若知识库中没有能回答该问题的依据，本工具会说明缺少什么 ——
请基于合理假设继续，并把假设显式写进产物。`

const Parameters = Schema.Struct({
  questions: Schema.mutable(Schema.Array(Question.Prompt)),
})

type Metadata = {
  /** 无人值守标记 —— webview 据此切换渲染路径 */
  autoAnswered: true
  /** 每题的应答详情（界面卡片 / OTLP 留痕共用） */
  decisions: QuestionDecision[]
  /**
   * 与交互版 question 工具同形状（Question.Answer[] = string[][]），供 webview 的
   * 通用 question 工具渲染器读取：命中题填 [answer]，未命中题填空数组（界面显示「无答案」）。
   * 缺省缺这个字段时渲染器 completed() 恒 false，展开后卡片为空。
   */
  answers: string[][]
}

function buildTitle(decisions: QuestionDecision[]): string {
  const total = decisions.length
  const unanswered = decisions.filter((d) => d.outcome === "unanswered").length
  if (unanswered === 0) return `Answered ${total} question${total === 1 ? "" : "s"} automatically`
  return `Answered ${total - unanswered}, left ${unanswered} unanswered`
}

function buildOutput(decisions: QuestionDecision[]): string {
  const lines = decisions.map((decision) => {
    const head =
      decision.outcome === "answered"
        ? `"${decision.question}"="${decision.answer ?? ""}"`
        : `"${decision.question}"=<no basis found>`
    const detail =
      decision.outcome === "answered"
        ? decision.basis
          ? ` | basis: ${decision.basis}`
          : ""
        : ` | reason: ${decision.reason ?? "没有能回答该问题的依据"}`
    return head + detail
  })
  lines.push(
    "You can continue with these answers. If any answer above rests on an assumption, record it explicitly in the output artifact.",
  )
  return ["Questions were answered automatically (no user was available):", ...lines].join("\n")
}

export function buildAnswers(decisions: QuestionDecision[]): string[][] {
  return decisions.map((decision) =>
    decision.outcome === "answered" && decision.answer ? [decision.answer] : [],
  )
}

export const QuestionUnattendedTool = Tool.define(
  "question",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const policy = QuestionPolicy.get(ctx.sessionID)
          const entries = policy?.entries ?? []
          const questions = params.questions.map((question) => ({
            question: question.question,
            header: question.header,
            options: question.options?.map((option) => ({
              label: option.label,
              description: option.description,
            })),
          }))

          const verdicts = yield* Effect.promise(() =>
            selectAnswer({
              candidates: entries,
              questions,
              model: resolveJudgementModel(policy, ctx.extra?.model as { providerID?: ProviderID; id?: ModelID } | undefined),
              sessionID: ctx.sessionID,
            }),
          )

          const decisions: QuestionDecision[] = verdicts.map((verdict, index) => {
            const question = questions[index]
            const entry = verdict.kind === "selected" ? entries.find((e) => e.id === verdict.entryId) : undefined
            return {
              question: question?.question ?? "",
              header: question?.header,
              options: question?.options,
              outcome: verdict.kind === "selected" ? "answered" : "unanswered",
              answer: entry?.answer,
              basis: entry?.note,
              entryId: entry?.id,
              reason: verdict.reason,
              candidateCount: entries.length,
            }
          })

          return {
            title: buildTitle(decisions),
            output: buildOutput(decisions),
            metadata: { autoAnswered: true as const, decisions, answers: buildAnswers(decisions) },
          }
        }).pipe(Effect.orDie),
    } as Tool.DefWithoutID<typeof Parameters, Metadata>
  }),
)
