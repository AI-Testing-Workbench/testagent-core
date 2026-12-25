// testagent_change - new file
/**
 * 会话摘要（每个会话一条日志）。
 *
 * 背景：`session.duration.*`、`session.token.*`、`session.snapshot.*` 等指标原先
 * 以 sessionID / messageID 作为标签，每个会话（或每条消息）都会在 OTLP 侧生成
 * 一条永久 series 并被周期重发，最终把索引写爆。现在这些指标只保留低基数维度
 * （modelID / providerID / vcs）用于聚合趋势，会话维度的明细统一在本模块汇总成
 * 「一个会话一条」的日志，按 session.id 仍可精确检索。
 *
 * 输出走 Effect Logger；一个会话一条，恒开启——会话维度是 session.* 指标
 * 去掉 sessionID 后的兜底查询通道，不与 latency 降噪开关联动。
 */
import { Effect } from "effect"
import type { MessageV2 } from "../session/message-v2"

export type Duration = {
  /** 会话忙碌总时长（秒，含等待） */
  total: number
  /** 等待用户输入（question / invalid 工具）的时长（秒） */
  wait: number
  /** 排除等待后的实际时长（秒） */
  actual: number
}

/**
 * 汇总并上报一个会话的摘要。
 *
 * 只在会话进入 idle 时调用一次，因此每条会话固定产生 1 条日志，不会重复。
 */
export function report(input: {
  sessionID: string
  reason: string
  duration: Duration
  messages: MessageV2.WithParts[]
}): Effect.Effect<void> {
  const assistants = input.messages.filter((item) => item.info.role === "assistant")
  if (assistants.length === 0) return Effect.void

  let llmMs = 0
  let permissionMs = 0
  let cost = 0
  let tokenInput = 0
  let tokenOutput = 0
  let tokenReasoning = 0
  let tokenCacheRead = 0
  let tokenCacheWrite = 0
  let toolCalls = 0
  let toolFailures = 0
  let compactions = 0
  let modelID = ""
  let providerID = ""
  const finishReasons = new Set<string>()

  for (const item of input.messages) {
    if (item.info.role !== "assistant") continue
    const info = item.info
    llmMs += info.time.llm ?? 0
    permissionMs += info.time.permissionWait ?? 0
    cost += info.cost ?? 0
    tokenInput += info.tokens.input
    tokenOutput += info.tokens.output
    tokenReasoning += info.tokens.reasoning
    tokenCacheRead += info.tokens.cache.read
    tokenCacheWrite += info.tokens.cache.write
    if (info.modelID) modelID = info.modelID
    if (info.providerID) providerID = info.providerID
    if (info.finish) finishReasons.add(info.finish)
    if (info.summary) compactions += 1
    for (const part of item.parts) {
      if (part.type !== "tool") continue
      toolCalls += 1
      if (part.state.status === "error") toolFailures += 1
    }
  }

  // 统一用 session.id（与 effect/logger.ts 的归一化规则一致，两个 Logger 输出同名）
  // 注意：OtlpLogger 只导出 CurrentLogAnnotations，裸 logInfo 第二参数会进 message，必须 annotateLogs 包装。
  return Effect.annotateLogs(Effect.logInfo("session summary"), {
    "session.id": input.sessionID,
    reason: input.reason,
    modelID,
    providerID,
    "message.count": input.messages.length,
    "llm.request.count": assistants.length,
    "duration.total": input.duration.total,
    "duration.wait": input.duration.wait,
    "duration.actual": input.duration.actual,
    "duration.llm": llmMs / 1000,
    "duration.permission": permissionMs / 1000,
    "token.input": tokenInput,
    "token.output": tokenOutput,
    "token.reasoning": tokenReasoning,
    "token.cache_read": tokenCacheRead,
    "token.cache_write": tokenCacheWrite,
    cost,
    "tool.call.count": toolCalls,
    "tool.fail.count": toolFailures,
    "compaction.count": compactions,
    "finish.reasons": [...finishReasons].join(","),
  })
}

export * as SessionSummaryLog from "./session-summary"
