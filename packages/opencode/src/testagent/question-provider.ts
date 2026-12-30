// testagent_change - new file
/**
 * 可插拔的应答来源。
 *
 * question-core 对每题拿到一个 Verdict：命中（带答案与依据）或明确未命中。
 * 第一个实现是 entries —— SDT question-answers.yaml 下发的依据条目，判定走
 * question-answerer 的受约束选择；docs / api 知识源是后续增量，实现同一接口
 * 即可接入，core 不动。
 */
import type { Question } from "@/question"
import { selectAnswer, type AnswerModel } from "./question-answerer"
import type { AnswerEntry } from "./question-policy"

/** 单题判定：命中给出答案与依据，或明确未命中 */
export type Verdict =
  | { kind: "hit"; answer: string; basis?: string; entryId?: string; reason?: string }
  | { kind: "miss"; reason?: string }

export interface Provider {
  /** 命中时决策记录的来源标签 */
  label: "policy" | "source"
  /** 候选依据条目（留痕 entryId 定位用；无条目的来源为空数组） */
  entries: AnswerEntry[]
  /** sessionID 透传给判定调用（judgeOnce 的出站头 x-session-affinity / x-opencode-session，防网关 403） */
  resolve(input: { questions: Question.Info[]; model?: AnswerModel; sessionID?: string }): Promise<Verdict[]>
}

/** 依据条目来源：selectAnswer 的薄包装，判定结果映射为 hit / miss */
export const entries = (list: AnswerEntry[]): Provider => ({
  label: "policy",
  entries: list,
  resolve: (input) =>
    selectAnswer({
      candidates: list,
      questions: input.questions.map((q) => ({
        question: q.question,
        header: q.header,
        options: q.options.map((o) => ({ label: o.label, description: o.description })),
      })),
      model: input.model,
      sessionID: input.sessionID,
    }).then((verdicts) =>
      verdicts.map((v) => {
        if (v.kind !== "selected") return { kind: "miss", reason: v.reason } as Verdict
        const entry = list.find((e) => e.id === v.entryId)
        if (!entry) return { kind: "miss", reason: `依据编号 ${v.entryId} 不在候选集内` } as Verdict
        return { kind: "hit", answer: entry.answer, basis: entry.note, entryId: entry.id, reason: v.reason }
      }),
    ),
})
