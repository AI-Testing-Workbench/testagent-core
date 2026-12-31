// testagent_change - new file
/**
 * question 应答内核：全项目唯一的「这个问题怎么答」合成点。
 *
 * 三个触发面都汇聚到这里：
 * - 交互版 question（无策略 → 等用户；SDT 策略会话由 registry 换成无人值守 def，同样走这里）
 * - yolo-question 工具参数（调用级声明 timeout / defaults / source）
 * - Question.ask 的超时 racer（等待模式下的到期默认，在 ask 内部完成，core 只消费结果）
 *
 * 合成规则：
 * - 会话有策略（QuestionPolicy）或调用声明了 source → 永不等待，走 provider 链
 * - provider 未命中时仅当声明了 defaults 才按默认作答（resolution: default），
 *   无声明则软失败 —— 保持 SDT 无人值守「不盲选首选项」的既有语义
 * - 无策略 → 等待用户；声明了 timeout 则到期按 pick 默认（缺省首选项），0 = 立即默认
 *
 * 输出与 metadata 由共享 builder 统一：所有自动应答共用同一套措辞、同一张
 * 「框架已代答」卡片（metadata.autoAnswered）与同一份 QuestionDecision 留痕。
 */
import { Effect } from "effect"
import * as Log from "@opencode-ai/core/util/log"

import { Question } from "@/question"
import type { SessionID, MessageID } from "@/session/schema"
import type { ProviderID, ModelID } from "@/provider/schema"
import { QuestionPolicy, type AnswerPolicy } from "./question-policy"
import { type AnswerModel, type QuestionDecision, type Resolution } from "./question-answerer"
import { entries as entriesProvider, type Provider, type Verdict } from "./question-provider"
import { pick } from "./question-pick"

const log = Log.create({ service: "testagent.question-core" })

/** 调用级声明（yolo-question 的可选参数；会话策略携带同名字段作为会话级缺省） */
export interface Ask {
  /** 等待用户的秒数；0 = 立即按默认作答；自动路径下作为判定预算 */
  timeout?: number
  /** 每题的默认选项 label（须为合法选项，单值） */
  defaults?: ReadonlyArray<string>
  /** 命名知识源（须预先注册；未注册则明确回灌） */
  source?: string
}

export interface Input {
  sessionID: SessionID
  questions: ReadonlyArray<Question.Info>
  /** 会话当前模型（判定模型的缺省来源） */
  model?: { providerID?: ProviderID; id?: ModelID }
  ask?: Ask
  tool?: Question.Tool
  userMessageID?: MessageID
  /** 测试 / 知识源注入的来源链；缺省由策略构造（entries provider） */
  providers?: Provider[]
}

export interface Result {
  title: string
  output: string
  answers: string[][]
  metadata: { autoAnswered?: true; decisions: QuestionDecision[]; answers: string[][] }
}

/**
 * 判定用模型的优先级：策略显式 answerModel > 本会话当前模型 > 服务端 defaultModel
 * （judgeOnce 内部兜底）。缺省用会话模型是为了让判定与主会话用同一个模型 ——
 * 误选依据看起来有据可依，判定质量跟着主会话走，行为可预期。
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

// ---------------------------------------------------------------------------
// 共享 builder：交互版与自动版工具的输出由同一组函数保证一致
// ---------------------------------------------------------------------------

export function buildTitle(res: Resolution, decisions: QuestionDecision[]): string {
  if (res === "user") return `Asked ${decisions.length} question${decisions.length > 1 ? "s" : ""}`
  const unanswered = decisions.filter((d) => d.outcome === "unanswered").length
  if (unanswered === 0) return `Answered ${decisions.length} question${decisions.length === 1 ? "" : "s"} automatically`
  return `Answered ${decisions.length - unanswered}, left ${unanswered} unanswered`
}

function buildOutput(res: Resolution, decisions: QuestionDecision[]): string {
  if (res === "user") {
    const formatted = decisions
      .map((d) => `"${d.question}"="${d.labels?.length ? d.labels.join(", ") : "Unanswered"}"`)
      .join(", ")
    return `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`
  }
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
  // labels 缺席时回退 [answer]，兼容交互版历史数据形状
  return decisions.map((d) => (d.outcome === "answered" ? (d.labels ? [...d.labels] : d.answer ? [d.answer] : []) : []))
}

// ---------------------------------------------------------------------------
// 自动路径（策略 / 知识源）：判定与归一化
// ---------------------------------------------------------------------------

/** 多选题归一化：答案含逗号且各段均为合法选项、题允许多选时拆为多答案；否则原样单值 */
function normalize(answer: string, q: Question.Info): string[] {
  const parts = answer
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (parts.length > 1 && q.multiple === true && parts.every((p) => q.options.some((o) => o.label === p))) return parts
  return [answer]
}

type Judged = Verdict & { label: "policy" | "source" }

function withBudget<T>(p: Promise<T>, ms?: number): Promise<T> {
  if (ms === undefined) return p
  return new Promise<T>((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`判定超时（${ms}ms）`)), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        res(v)
      },
      (e) => {
        clearTimeout(timer)
        rej(e)
      },
    )
  })
}

/** 按声明顺序跑来源链：每题取首个命中；预算（毫秒）约束每一轮判定 */
async function judge(
  providers: Provider[],
  questions: Question.Info[],
  model: AnswerModel | undefined,
  sessionID: string | undefined,
  budgetMs?: number,
): Promise<Judged[]> {
  const verdicts: Judged[] = questions.map(() => ({ kind: "miss", reason: "没有可用的应答来源", label: "policy" }))
  for (const p of providers) {
    if (verdicts.every((v) => v.kind === "hit")) break
    let round: Verdict[]
    try {
      round = await withBudget(p.resolve({ questions, model, sessionID }), budgetMs)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      round = questions.map(() => ({ kind: "miss", reason: `来源 ${p.label} 判定不可用：${msg}` }))
    }
    verdicts.forEach((v, i) => {
      if (v.kind !== "hit" && round[i]?.kind === "hit") verdicts[i] = { ...round[i], label: p.label }
    })
  }
  return verdicts
}

function decided(input: Input, res: Resolution, decisions: QuestionDecision[]): Result {
  log.info("resolved", { sessionID: input.sessionID, resolution: res, answered: decisions.filter((d) => d.outcome === "answered").length })
  return {
    title: buildTitle(res, decisions),
    output: buildOutput(res, decisions),
    answers: buildAnswers(decisions),
    metadata:
      res === "user"
        ? { decisions, answers: buildAnswers(decisions) }
        : { autoAnswered: true as const, decisions, answers: buildAnswers(decisions) },
  }
}

const auto = Effect.fn("QuestionCore.auto")(function* (input: Input, policy: AnswerPolicy | undefined) {
  if (input.ask?.source !== undefined) {
    // 命名知识源须预先注册（docs / api 为后续增量）；未注册不静默，明确回灌
    log.warn("unknown source", { sessionID: input.sessionID, source: input.ask.source })
    const s = input.ask.source
    return decided(input, "source", input.questions.map((q) => miss(q, "source", `应答来源「${s}」未注册，请去掉 source 参数或改用已注册的来源`)))
  }
  const providers = input.providers ?? [entriesProvider(policy?.entries ?? [])]
  const budgetSec = input.ask?.timeout ?? policy?.timeout
  const verdicts = yield* Effect.promise(() =>
    judge(providers, [...input.questions], resolveJudgementModel(policy, input.model), input.sessionID, budgetSec !== undefined && budgetSec > 0 ? budgetSec * 1000 : undefined),
  )
  const count = providers.reduce((n, p) => n + p.entries.length, 0)
  const decisions = input.questions.map((q, i): QuestionDecision => {
    const v = verdicts[i]
    if (v.kind === "hit") {
      const labels = normalize(v.answer, q)
      return {
        question: q.question,
        header: q.header,
        options: q.options.map((o) => ({ label: o.label, description: o.description })),
        outcome: "answered",
        resolution: v.label,
        answer: labels.join(", "),
        labels,
        basis: v.basis,
        entryId: v.entryId,
        reason: v.reason,
        candidateCount: count,
      }
    }
    // 未命中：仅当声明了 defaults 才按默认作答；无声明则软失败（SDT 既有语义，不盲选首选项）
    const d = input.ask?.defaults?.[i] ?? policy?.defaults?.[i]
    if (d !== undefined && q.options.some((o) => o.label === d)) {
      return {
        question: q.question,
        header: q.header,
        options: q.options.map((o) => ({ label: o.label, description: o.description })),
        outcome: "answered",
        resolution: "default",
        answer: d,
        labels: [d],
        reason: v.reason ?? "依据未命中，按声明的默认选项作答",
        candidateCount: count,
      }
    }
    return miss(q, v.label, v.reason, count)
  })
  // overall 的 resolution 只区分 user / 非 user（决定措辞与 autoAnswered）；逐题来源在 decisions 里
  return decided(input, "policy", decisions)
})

/** 未命中决策。label 必须显式传（不设默认值：来源标签标错比漏传更隐蔽） */
function miss(q: Question.Info, label: Resolution, reason?: string, count?: number): QuestionDecision {
  return {
    question: q.question,
    header: q.header,
    options: q.options.map((o) => ({ label: o.label, description: o.description })),
    outcome: "unanswered",
    resolution: label,
    reason: reason ?? "没有能回答该问题的依据",
    candidateCount: count,
  }
}

// ---------------------------------------------------------------------------
// 等待路径：Question.ask（超时 racer 在 ask 内部），结果按 resolution 归一
// ---------------------------------------------------------------------------

const wait = Effect.fn("QuestionCore.wait")(function* (svc: Question.Interface, input: Input) {
  const { answers, resolution } = yield* svc.ask({
    sessionID: input.sessionID,
    questions: input.questions,
    tool: input.tool,
    userMessageID: input.userMessageID,
    defaults: input.ask?.defaults,
    timeoutMs: input.ask?.timeout !== undefined ? input.ask.timeout * 1000 : undefined,
  })
  const decisions = input.questions.map(
    (q, i): QuestionDecision => ({
      question: q.question,
      header: q.header,
      options: q.options.map((o) => ({ label: o.label, description: o.description })),
      outcome: answers[i]?.length ? ("answered" as const) : ("unanswered" as const),
      resolution,
      answer: answers[i]?.join(", "),
      labels: answers[i] ? [...answers[i]] : undefined,
    }),
  )
  return decided(input, resolution, decisions)
})

/**
 * 统一入口。svc 由调用方在工具 init 闭包里捕获后传入（工具 execute 的 Effect
 * 不允许携带服务上下文要求，沿用 question 工具的既有模式）。
 */
export const resolve = Effect.fn("QuestionCore.resolve")(function* (svc: Question.Interface, input: Input) {
  const policy = QuestionPolicy.get(input.sessionID)
  if (policy !== undefined || input.ask?.source !== undefined) return yield* auto(input, policy)
  return yield* wait(svc, input)
})

export * as QuestionCore from "./question-core"
