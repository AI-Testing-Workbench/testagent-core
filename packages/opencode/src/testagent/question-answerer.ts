// testagent_change - new file
/**
 * 受约束的应答依据选择
 *
 * 无人值守下 question 工具需要回答模型提出的问题。它不自己做文本匹配，而是把
 * 候选依据与问题一起交给模型，由模型在候选里选一条，或明确说没有能回答的。
 *
 * 之所以不自己做文本匹配：模型的 question / header 每次生成，措辞会漂
 * （「用例命名规范用哪种?」/「请问测试用例的文件应该怎么命名?」/「命名规范」），
 * 精确匹配注定未命中率高；而依据条目是人手写的、措辞稳定。把匹配交给语义。
 *
 * 分两层：
 * - parseVerdicts 是纯函数，只做输出解析与降级，可独立单测
 * - selectAnswer 调模型并解析，模型不可用时整体降级为 none
 *
 * 降级方向一律是 none（未命中），不是抛错 —— 判定不可用不该让流程停在工具调用上。
 */

import { generateText } from "ai"
import { mergeDeep } from "remeda"
import { Effect } from "effect"

import { Provider } from "@/provider/provider"
import { LlmHeaders } from "@/provider/llm-headers"
import type { ModelID, ProviderID } from "@/provider/schema"
import * as ProviderTransform from "@/provider/transform"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "testagent.question-answerer" })

/** 一条候选依据。id 由调用方给出并在候选集内唯一 */
export interface AnswerCandidate {
  id: string
  /** 短标签，帮助模型理解这条依据针对什么 */
  header?: string
  /** 参考问题，帮助模型理解这条依据的适用场景 */
  question?: string
  /** 给模型的答案 */
  answer: string
  /** 依据，随答案一起返回给模型并写进决策记录 */
  note?: string
}

/** 一个待回答的问题。结构上与 Question.Prompt 兼容 */
export interface AnswerQuestion {
  question: string
  header?: string
  options?: { label: string; description?: string }[]
}

/** 单个问题的判定结果 */
export type AnswerVerdict =
  | { kind: "selected"; entryId: string; reason: string }
  | { kind: "none"; reason: string }

/**
 * 一次应答决策的完整记录。
 *
 * 工具把它放进返回的 metadata，界面据此渲染「框架已代答」卡片，流程侧据此写
 * OTLP 留痕。两边是同一份数据 —— 靠这个结构做契约。
 */
export interface QuestionDecision {
  question: string
  header?: string
  options?: { label: string; description?: string }[]
  outcome: "answered" | "unanswered"
  /** 答案从哪来（question-core 统一填写；交互版历史数据可能缺席） */
  resolution?: Resolution
  /** 命中条目的答案 */
  answer?: string
  /** 最终采用的答案数组（多选题多项）；answer 是它的拼接展示 */
  labels?: string[]
  /** 命中条目的依据 */
  basis?: string
  /** 命中条目的编号 */
  entryId?: string
  /** 模型给的选择理由；未命中时是未命中的原因 */
  reason?: string
  /** 候选条目总数 */
  candidateCount?: number
}

/** 答案来源标签 —— 决策契约的一部分，所有触发面共用 */
export type Resolution = "user" | "timeout" | "yolo" | "policy" | "source" | "default"

/** 判定用的模型标识 */
export interface AnswerModel {
  providerID: ProviderID
  modelID: ModelID
}

const SYSTEM_PROMPT = `你是流程应答助手。下面给出若干条「应答依据」，以及流程提出的问题与候选项。

请为每个问题选出唯一一条能回答它的依据。

规则：
- 只能从给定的依据中选择，编号必须真实存在
- 没有任何一条依据能回答该问题时，选 NONE
- 不要输出依据之外的内容，不要编造依据
- 依据里的 answer 就是这个依据给出的答案，原样使用，不要改写

输出格式：每个问题一段，按问题顺序：
[1] SELECTED: 3
    REASON: 该依据规定测试用例命名用 snake_case，与问题一致
[2] SELECTED: NONE
    REASON: 没有任何依据说明测试环境的选择`

/** 匹配 `[n] SELECTED: <token>` 标记 */
const STRICT_RE = /\[([^\]]*)\]\s*SELECTED:\s*(\S+)/gi
/** 宽松回退：模型没按格式输出方括号时仍能取到 token */
const LOOSE_RE = /SELECTED:\s*(\S+)/gi

/** 一个判定标记 */
interface Mark {
  /** 模型标注的问题序号（1 起）；标不出时为 NaN */
  questionNo: number
  /** 模型给出的依据 id 或 NONE */
  token: string
  /** 在原文中的位置，用于取紧随其后的 REASON */
  index: number
}

function collectMarks(text: string): Mark[] {
  const strict = [...text.matchAll(STRICT_RE)]
  if (strict.length > 0) {
    return strict.map((match) => ({
      questionNo: Number.parseInt(match[1] ?? "", 10),
      token: match[2] ?? "",
      index: match.index ?? 0,
    }))
  }
  return [...text.matchAll(LOOSE_RE)].map((match) => ({
    questionNo: Number.NaN,
    token: match[1] ?? "",
    index: match.index ?? 0,
  }))
}

function renderCandidate(candidate: AnswerCandidate): string {
  const lines: string[] = []
  if (candidate.header) lines.push(`    header: ${candidate.header}`)
  if (candidate.question) lines.push(`    question: ${candidate.question}`)
  lines.push(`    answer: ${candidate.answer}`)
  if (candidate.note) lines.push(`    note: ${candidate.note}`)
  return `[${candidate.id}]\n${lines.join("\n")}`
}

function renderQuestion(question: AnswerQuestion, index: number): string {
  const lines: string[] = [`问题 ${index + 1}：`, `question: ${question.question}`]
  if (question.header) lines.push(`header: ${question.header}`)
  if (question.options && question.options.length > 0) {
    lines.push("options：")
    for (const option of question.options) {
      lines.push(`  - label: ${option.label}${option.description ? ` | description: ${option.description}` : ""}`)
    }
  }
  return lines.join("\n")
}

export function buildUserPrompt(candidates: AnswerCandidate[], questions: AnswerQuestion[]): string {
  const blocks: string[] = ["依据："]
  for (const candidate of candidates) blocks.push(renderCandidate(candidate))
  for (const [index, question] of questions.entries()) blocks.push(renderQuestion(question, index))
  return blocks.join("\n\n")
}

/** 取标记之后紧跟的 REASON 行 */
function extractReason(text: string, from: number): string {
  const idx = text.indexOf("REASON:", from)
  if (idx === -1) return ""
  const rest = text.slice(idx + "REASON:".length)
  const nl = rest.search(/\r?\n/)
  return (nl === -1 ? rest : rest.slice(0, nl)).trim()
}

/**
 * 解析模型的判定输出，逐题独立降级。
 *
 * 降级规则（某一题失败不影响其它题）：
 * - 该题没有对应段落 → none
 * - SELECTED: NONE → none
 * - SELECTED: <id> 但 id 不在候选集内 → none
 * - 模型调用失败 → 全部 none（由 selectAnswer 处理）
 */
export function parseVerdicts(
  text: string,
  candidates: AnswerCandidate[],
  questions: AnswerQuestion[],
): AnswerVerdict[] {
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]))
  const marks = collectMarks(text)

  // 模型标注了问题序号就按序号对齐；标不出或标越界的退回按出现顺序
  const numbered = new Map<number, Mark>()
  const positional: Mark[] = []
  for (const mark of marks) {
    const usable =
      Number.isInteger(mark.questionNo) &&
      mark.questionNo >= 1 &&
      mark.questionNo <= questions.length &&
      !numbered.has(mark.questionNo)
    if (usable) numbered.set(mark.questionNo, mark)
    else positional.push(mark)
  }

  const verdicts: AnswerVerdict[] = []
  for (const [index] of questions.entries()) {
    const mark = numbered.get(index + 1) ?? positional[index]
    if (!mark) {
      verdicts.push({ kind: "none", reason: "模型未给出该问题的判定" })
      continue
    }
    const reason = extractReason(text, mark.index)
    if (mark.token.toUpperCase() === "NONE") {
      verdicts.push({ kind: "none", reason: reason || "模型判定没有可用依据" })
      continue
    }
    const candidate = byId.get(mark.token)
    if (!candidate) {
      verdicts.push({ kind: "none", reason: `模型选择的依据编号 ${mark.token} 不在候选集内` })
      continue
    }
    verdicts.push({ kind: "selected", entryId: candidate.id, reason })
  }
  return verdicts
}

/**
 * 发起一次判定调用，返回模型的原始输出文本。
 *
 * 单独导出是为了让探针脚本能看见模型到底输出了什么 —— 提示词质量与输出格式
 * 的稳定性只能靠真模型验证，纯函数单测覆盖不到。
 */
export async function judgeOnce(input: {
  candidates: AnswerCandidate[]
  questions: AnswerQuestion[]
  model?: AnswerModel
  /** 触发本次判定的会话 id；用于出站头的 x-session-affinity / x-opencode-session */
  sessionID?: string
}): Promise<string> {
  // 动态导入 AppRuntime，避免静态循环依赖：app-runtime → prompt → registry →
  // question-unattended → question-answerer → app-runtime
  const { AppRuntime } = await import("@/effect/app-runtime")
  return await AppRuntime.runPromise(
    Effect.gen(function* () {
      const provider = yield* Provider.Service
      const fallback = yield* provider.defaultModel()
      const target = input.model ?? { providerID: fallback.providerID, modelID: fallback.modelID }
      const model = yield* provider.getModel(target.providerID, target.modelID)
      const language = yield* provider.getLanguage(model)
      // 与主会话 LLM 调用（session/llm.ts）同一形态的出站头：网关侧 UA/必带头策略
      // 对判定请求生效时，缺头会被拦成 403。sessionID 缺省（探针脚本）时退化为裸头。
      const headers = yield* LlmHeaders.build({ model, sessionID: input.sessionID, modelHeaders: model.headers })

      const result = yield* Effect.promise(() =>
        generateText({
          model: language,
          temperature: model.capabilities.temperature ? 0 : undefined,
          providerOptions: ProviderTransform.providerOptions(
            model,
            mergeDeep(ProviderTransform.smallOptions(model), model.options),
          ),
          maxRetries: 3,
          system: SYSTEM_PROMPT,
          headers,
          messages: [{ role: "user" as const, content: buildUserPrompt(input.candidates, input.questions) }],
        }),
      )
      return result.text
    }),
  )
}

/**
 * 在候选依据里为每个问题选一条。
 *
 * 判定不可用（模型调用失败 / 输出无法解析 / 编号越界）时降级为 none，
 * 不抛错 —— 工具仍要返回一个可执行的答案，让流程继续。
 */
export async function selectAnswer(input: {
  candidates: AnswerCandidate[]
  questions: AnswerQuestion[]
  model?: AnswerModel
  /** 触发本次判定的会话 id；透传给 judgeOnce 用于出站头 */
  sessionID?: string
}): Promise<AnswerVerdict[]> {
  if (input.candidates.length === 0) {
    log.info("no candidate entries", { questions: input.questions.length })
    return input.questions.map(() => ({ kind: "none" as const, reason: "没有可用的应答依据" }))
  }
  try {
    const text = await judgeOnce(input)
    const verdicts = parseVerdicts(text, input.candidates, input.questions)
    const selected = verdicts.filter((v) => v.kind === "selected").length
    log.info("answer selected", {
      candidates: input.candidates.length,
      questions: input.questions.length,
      selected,
    })
    return verdicts
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.error("answer judgement unavailable", { error: message })
    return input.questions.map(() => ({
      kind: "none" as const,
      reason: `应答判定不可用：${message}`,
    }))
  }
}

export * as QuestionAnswerer from "./question-answerer"
