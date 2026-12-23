// testagent_change - new file
import { describe, it, expect } from "bun:test"
import { buildAnswers, resolveJudgementModel } from "../../src/tool/question-unattended"
import { ProviderID, ModelID } from "../../src/provider/schema"
import type { AnswerPolicy } from "../../src/testagent/question-policy"
import type { QuestionDecision } from "../../src/testagent/question-answerer"

describe("tool.question-unattended.resolveJudgementModel", () => {
  const sessionModel = { providerID: ProviderID.openai, id: ModelID.make("gpt-5.2") }

  it("策略显式指定 answerModel 时优先", () => {
    const policy: AnswerPolicy = {
      answerModel: { providerID: ProviderID.anthropic, modelID: ModelID.make("claude-opus") },
    }
    const result = resolveJudgementModel(policy, sessionModel)
    expect(result?.providerID).toBe(ProviderID.anthropic)
    expect(result?.modelID).toBe(ModelID.make("claude-opus"))
  })

  it("无策略时回退到会话当前模型（不再落到服务端 defaultModel）", () => {
    const result = resolveJudgementModel(undefined, sessionModel)
    expect(result?.providerID).toBe(ProviderID.openai)
    expect(result?.modelID).toBe(ModelID.make("gpt-5.2"))
  })

  it("策略存在但未指定 answerModel 时同样回退到会话模型", () => {
    const policy: AnswerPolicy = { entries: [{ id: "1", answer: "答案" }] }
    const result = resolveJudgementModel(policy, sessionModel)
    expect(result?.providerID).toBe(ProviderID.openai)
  })

  it("策略与会话模型都缺失时返回 undefined（由 judgeOnce 内部兜底 defaultModel）", () => {
    expect(resolveJudgementModel(undefined, undefined)).toBeUndefined()
  })

  it("会话模型缺 providerID 或 id 时按无会话模型处理", () => {
    expect(resolveJudgementModel(undefined, { providerID: ProviderID.openai })).toBeUndefined()
    expect(resolveJudgementModel(undefined, { id: ModelID.make("gpt-5.2") })).toBeUndefined()
  })
})

describe("tool.question-unattended.buildAnswers", () => {
  it("命中题填 [answer]，未命中题填空数组，与上游渲染器逐题对齐", () => {
    const decisions: QuestionDecision[] = [
      { question: "Q1", outcome: "answered", answer: "snake_case", candidateCount: 3 },
      { question: "Q2", outcome: "unanswered", reason: "没有可用依据", candidateCount: 3 },
      { question: "Q3", outcome: "answered", answer: "", candidateCount: 3 },
    ]
    // 上游 metadata.answers 是 QuestionAnswer[]（string[][]）：[i] 对应第 i 题
    expect(buildAnswers(decisions)).toEqual([["snake_case"], [], []])
  })

  it("空 decisions 返回空数组", () => {
    expect(buildAnswers([])).toEqual([])
  })
})

