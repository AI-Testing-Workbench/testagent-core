import { Cause, Deferred, Effect, Layer, Context, Metric, Scope } from "effect"
import * as Stream from "effect/Stream"
import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Snapshot } from "@/snapshot"
import * as Session from "./session"
import { LLM } from "./llm"
import { MessageV2 } from "./message-v2"
import { isOverflow } from "./overflow"
import { PartID } from "./schema"
import type { SessionID } from "./schema"
import { SessionRetry } from "./retry"
import { SessionStatus } from "./status"
import { SessionSummary } from "./summary"
import type { Provider } from "@/provider/provider"
import { Question } from "@/question"
import { errorMessage } from "@/util/error"
import * as Log from "@opencode-ai/core/util/log"
import * as Latency from "@/testagent/latency" // testagent_change - 链路探针
import * as SnapshotStats from "@/testagent/snapshot-stats" // testagent_change - snapshot 指标
import * as ToolGap from "@/testagent/tool-gap" // testagent_change - 工具完成→下一轮 LLM 请求间隙
import { PermissionWait } from "@/testagent/permission-wait" // testagent_change - 权限等待落盘
import { isRecord } from "@/util/record"
import { EventV2 } from "@/v2/event"
import { SessionEvent } from "@/v2/session-event"
import { Modelv2 } from "@/v2/model"
import * as DateTime from "effect/DateTime"

import {
  failExecution,
  callTotal,
  ttft,
  tokenInput,
  tokenOutput,
  tokenReasoning,
  tokenCacheRead,
  tokenCacheWrite,
  tokenTotal,
  sessionLlmDuration,
  toolToLlmTotal, // testagent_change
  modelOutputAbnormal, // testagent_change
  modelColonTerminated, // testagent_change
  modelAbnormalRecovery, // testagent_change
  modelInvalidJsonHint, // testagent_change
} from "@opencode-ai/core/effect/observability" // testagent_change

const DOOM_LOOP_THRESHOLD = 3
const log = Log.create({ service: "session.processor" })

// testagent_change start - 流式文本失控兜底上限(单位 MB),默认开启。
// 单 part 默认 16MB(模型 128k 输出约 1MB,8 倍余量),丢弃止损预算默认 256MB,
// 超过即强制结束本轮。env TESTAGENT_MAX_PART_MB / TESTAGENT_MAX_DISCARD_MB
// 可覆盖;设超大值等效于关闭。
const CAP_MB = Math.max(1, Number(process.env.TESTAGENT_MAX_PART_MB) || 16)
const MAX_TEXT_PART = CAP_MB * 1024 * 1024
const MAX_REASONING_PART = Math.max(1, Math.floor(CAP_MB / 2)) * 1024 * 1024
const DISCARD_MB = Math.max(1, Number(process.env.TESTAGENT_MAX_DISCARD_MB) || 256)
const MAX_DISCARDED = DISCARD_MB * 1024 * 1024
const TEXT_CAP_NOTE = `\n\n[输出超过 ${CAP_MB}MB 上限，已截断]`
const REASONING_CAP_NOTE = `\n\n[思考内容超过 ${Math.max(1, CAP_MB / 2)}MB 上限，已截断]`
// testagent_change end

export type Result = "compact" | "stop" | "continue" | "recovery" // testagent_change - recovery：注入用户消息后续跑（文本异常终止 / 工具 JSON 解析失败）

export type Event = LLM.Event

export interface Handle {
  readonly message: MessageV2.Assistant
  readonly recoveryText?: string // testagent_change - recovery 注入用户消息时使用的续跑文案
  readonly recoveryLabel?: string // testagent_change - 续跑折叠条标题
  readonly updateToolCall: (
    toolCallID: string,
    update: (part: MessageV2.ToolPart) => MessageV2.ToolPart,
  ) => Effect.Effect<MessageV2.ToolPart | undefined>
  readonly completeToolCall: (
    toolCallID: string,
    output: {
      title: string
      metadata: Record<string, any>
      output: string
      attachments?: MessageV2.FilePart[]
    },
  ) => Effect.Effect<void>
  readonly process: (streamInput: LLM.StreamInput) => Effect.Effect<Result>
}

type Input = {
  assistantMessage: MessageV2.Assistant
  sessionID: SessionID
  model: Provider.Model
}

export interface Interface {
  readonly create: (input: Input) => Effect.Effect<Handle>
}

type ToolCall = {
  partID: MessageV2.ToolPart["id"]
  messageID: MessageV2.ToolPart["messageID"]
  sessionID: MessageV2.ToolPart["sessionID"]
  done: Deferred.Deferred<void>
}

interface ProcessorContext extends Input {
  toolcalls: Record<string, ToolCall>
  shouldBreak: boolean
  snapshot: string | undefined
  blocked: boolean
  needsCompaction: boolean
  textCapped: boolean // testagent_change - stop-loss flag for the streaming text caps below
  discarded: number // testagent_change - bytes discarded past the streaming caps (stop-loss budget)
  lastPersistAt: number // testagent_change - crash-resilience snapshot throttle
  lastPersistLen: number // testagent_change - text length at the last snapshot
  currentText: MessageV2.TextPart | undefined
  reasoningMap: Record<string, MessageV2.ReasoningPart>
  tokenEstimates?: { system: number; messages: number; tools: number }
  streamStartTime?: number // testagent_change
  llmElapsed: number // testagent_change - 纯 LLM 请求到响应累计，不含工具/权限/问题等待
  llmActiveStart?: number // testagent_change - 当前 LLM 请求进行中的起点
  emitted: boolean // testagent_change - 本轮是否已流出可见输出（文本/推理/工具入参）
  needsRecovery: boolean // testagent_change - 需要注入用户消息后续跑
  recoveryText?: string // testagent_change - 注入用户消息续跑时使用的文案
  recoveryLabel?: string // testagent_change - 续跑折叠条标题
}

type StreamEvent = Event

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionProcessor") {}

export const layer: Layer.Layer<
  Service,
  never,
  | Session.Service
  | Config.Service
  | Bus.Service
  | Snapshot.Service
  | Agent.Service
  | LLM.Service
  | Permission.Service
  | Plugin.Service
  | SessionSummary.Service
  | SessionStatus.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const session = yield* Session.Service
    const config = yield* Config.Service
    const bus = yield* Bus.Service
    const snapshot = yield* Snapshot.Service
    const agents = yield* Agent.Service
    const llm = yield* LLM.Service
    const permission = yield* Permission.Service
    const plugin = yield* Plugin.Service
    const summary = yield* SessionSummary.Service
    const scope = yield* Scope.Scope
    const status = yield* SessionStatus.Service

    const create = Effect.fn("SessionProcessor.create")(function* (input: Input) {
      // Pre-capture snapshot before the LLM stream starts. The AI SDK
      // may execute tools internally before emitting start-step events,
      // so capturing inside the event handler can be too late.
      // testagent_change start - snapshot 耗时统计：先登记开关状态
      const snapshotEnabled = SnapshotStats.enabled()
      if (snapshotEnabled) {
        const info = yield* snapshot.status()
        SnapshotStats.init({ sessionID: input.sessionID, enabled: info.enabled, vcs: info.vcs })
      }
      const snapshotStart = performance.now()
      const initialSnapshot = yield* snapshot.track()
      if (snapshotEnabled) {
        SnapshotStats.track({
          sessionID: input.sessionID,
          elapsed: performance.now() - snapshotStart,
          ok: initialSnapshot !== undefined,
        })
      }
      // testagent_change end
      const ctx: ProcessorContext = {
        assistantMessage: input.assistantMessage,
        sessionID: input.sessionID,
        model: input.model,
        toolcalls: {},
        shouldBreak: false,
        snapshot: initialSnapshot,
        blocked: false,
        needsCompaction: false,
        textCapped: false, // testagent_change
        discarded: 0, // testagent_change
        lastPersistAt: 0, // testagent_change
        lastPersistLen: 0, // testagent_change
        currentText: undefined,
        reasoningMap: {},
        emitted: false, // testagent_change
        needsRecovery: false, // testagent_change - 初始化恢复标记
        llmElapsed: 0, // testagent_change
      }
      // testagent_change start - LLM 计时：只累计请求到响应，工具执行/权限/问题等待期间暂停
      const pauseLlm = () => {
        if (ctx.llmActiveStart) {
          ctx.llmElapsed += Date.now() - ctx.llmActiveStart
          ctx.llmActiveStart = undefined
        }
        ctx.assistantMessage.time.llm = ctx.llmElapsed
      }
      const resumeLlm = () => {
        if (ctx.llmActiveStart) return
        ctx.llmActiveStart = Date.now()
      }
      // testagent_change end
      let aborted = false
      // testagent_change start - AI SDK may execute tools before tool-input-start
      // registers the part. Queue ctx.metadata / updateToolCall so sessionId is
      // written as soon as the part exists instead of only at completeToolCall.
      const pending: Record<string, Array<(part: MessageV2.ToolPart) => MessageV2.ToolPart>> = {}
      // testagent_change end
      const slog = log.clone().tag("session.id", input.sessionID).tag("messageID", input.assistantMessage.id)

      const parse = (e: unknown) =>
        MessageV2.fromError(e, {
          providerID: input.model.providerID,
          aborted,
        })

      const settleToolCall = Effect.fn("SessionProcessor.settleToolCall")(function* (toolCallID: string) {
        const done = ctx.toolcalls[toolCallID]?.done
        delete ctx.toolcalls[toolCallID]
        delete pending[toolCallID] // testagent_change
        if (done) yield* Deferred.succeed(done, undefined).pipe(Effect.ignore)
      })

      const readToolCall = Effect.fn("SessionProcessor.readToolCall")(function* (toolCallID: string) {
        const call = ctx.toolcalls[toolCallID]
        if (!call) return
        const part = yield* session.getPart({
          partID: call.partID,
          messageID: call.messageID,
          sessionID: call.sessionID,
        })
        if (!part || part.type !== "tool") {
          delete ctx.toolcalls[toolCallID]
          return
        }
        return { call, part }
      })

      const applyToolCall = Effect.fn("SessionProcessor.applyToolCall")(function* (
        toolCallID: string,
        call: ToolCall,
        part: MessageV2.ToolPart,
        fns: Array<(part: MessageV2.ToolPart) => MessageV2.ToolPart>,
      ) {
        const next = yield* fns.reduce(
          (acc, fn) => acc.pipe(Effect.flatMap((cur) => session.updatePart(fn(cur)))),
          Effect.succeed(part),
        )
        ctx.toolcalls[toolCallID] = {
          ...call,
          partID: next.id,
          messageID: next.messageID,
          sessionID: next.sessionID,
        }
        return next
      })

      const updateToolCall = Effect.fn("SessionProcessor.updateToolCall")(function* (
        toolCallID: string,
        update: (part: MessageV2.ToolPart) => MessageV2.ToolPart,
      ) {
        const match = yield* readToolCall(toolCallID)
        if (!match) {
          // testagent_change start
          pending[toolCallID] = [...(pending[toolCallID] ?? []), update]
          return
          // testagent_change end
        }
        // testagent_change start
        const queued = pending[toolCallID]
        delete pending[toolCallID]
        return yield* applyToolCall(toolCallID, match.call, match.part, queued ? [...queued, update] : [update])
        // testagent_change end
      })

      const completeToolCall = Effect.fn("SessionProcessor.completeToolCall")(function* (
        toolCallID: string,
        output: {
          title: string
          metadata: Record<string, any>
          output: string
          attachments?: MessageV2.FilePart[]
        },
      ) {
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status !== "running") return
        yield* session.updatePart({
          ...match.part,
          state: {
            status: "completed",
            input: match.part.state.input,
            output: output.output,
            metadata: output.metadata,
            title: output.title,
            time: { start: match.part.state.time.start, end: Date.now() },
            attachments: output.attachments,
          },
        })
        ToolGap.done(ctx.sessionID) // testagent_change - 记录工具完成时刻（并发取最晚）
        yield* settleToolCall(toolCallID)
      })

      const failToolCall = Effect.fn("SessionProcessor.failToolCall")(function* (toolCallID: string, error: unknown) {
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status !== "running") return false
        yield* session.updatePart({
          ...match.part,
          state: {
            status: "error",
            input: match.part.state.input,
            error: errorMessage(error),
            time: { start: match.part.state.time.start, end: Date.now() },
          },
        })
        ToolGap.done(ctx.sessionID) // testagent_change - 工具失败也算执行完成（并发取最晚）
        if (error instanceof Permission.RejectedError) {
          ctx.blocked = ctx.shouldBreak
        } else if (error instanceof Question.RejectedError) {
          ctx.blocked = ctx.shouldBreak
        } else {
          yield* Metric.update(
            Metric.withAttributes(failExecution, {
              sessionID: ctx.sessionID,
              modelID: input.model.id,
              providerID: input.model.providerID,
            }),
            1,
          )
        }
        yield* settleToolCall(toolCallID)
        return true
      })

      const handleEvent = Effect.fnUntraced(function* (value: StreamEvent) {
        // testagent_change - 记录本轮已产生可见输出：断流后不再整请求重试，避免重复吐字/重放工具
        if (value.type === "text-start" || value.type === "text-delta" || value.type === "reasoning-start" || value.type === "tool-input-start")
          ctx.emitted = true
        switch (value.type) {
          case "start":
            yield* status.set(ctx.sessionID, { type: "busy" })
            return

          case "reasoning-start":
            if (value.id in ctx.reasoningMap) return
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            EventV2.run(SessionEvent.Reasoning.Started.Sync, {
              sessionID: ctx.sessionID,
              reasoningID: value.id,
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            ctx.reasoningMap[value.id] = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "reasoning",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            yield* session.updatePart(ctx.reasoningMap[value.id])
            return

          case "reasoning-delta":
            if (!(value.id in ctx.reasoningMap)) return
            // testagent_change start - cap runaway reasoning text (OOM guard)
            {
              if (ctx.reasoningMap[value.id].text.length >= MAX_REASONING_PART) {
                // Same policy as text: discard overflow and let the turn finish.
                ctx.discarded += value.text.length
                if (ctx.discarded > MAX_DISCARDED) ctx.textCapped = true
                return
              }
              const space = MAX_REASONING_PART - ctx.reasoningMap[value.id].text.length
              const capped = value.text.length > space
              const chunk = capped ? value.text.slice(0, space) + REASONING_CAP_NOTE : value.text
              ctx.reasoningMap[value.id].text += chunk
              if (value.providerMetadata) ctx.reasoningMap[value.id].metadata = value.providerMetadata
              yield* session.updatePartDelta({
                sessionID: ctx.reasoningMap[value.id].sessionID,
                messageID: ctx.reasoningMap[value.id].messageID,
                partID: ctx.reasoningMap[value.id].id,
                field: "text",
                delta: chunk,
              })
              // reasoning-end finalizes the part normally; overflow is discarded.
            }
            // testagent_change end
            return

          case "reasoning-end":
            if (!(value.id in ctx.reasoningMap)) return
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            EventV2.run(SessionEvent.Reasoning.Ended.Sync, {
              sessionID: ctx.sessionID,
              reasoningID: value.id,
              text: ctx.reasoningMap[value.id].text,
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            // oxlint-disable-next-line no-self-assign -- reactivity trigger
            ctx.reasoningMap[value.id].text = ctx.reasoningMap[value.id].text
            ctx.reasoningMap[value.id].time = { ...ctx.reasoningMap[value.id].time, end: Date.now() }
            if (value.providerMetadata) ctx.reasoningMap[value.id].metadata = value.providerMetadata
            yield* session.updatePart(ctx.reasoningMap[value.id])
            delete ctx.reasoningMap[value.id]
            return

          case "tool-input-start":
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.toolName}`)
            }
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            EventV2.run(SessionEvent.Tool.Input.Started.Sync, {
              sessionID: ctx.sessionID,
              callID: value.id,
              name: value.toolName,
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            const part = yield* session.updatePart({
              id: ctx.toolcalls[value.id]?.partID ?? PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "tool",
              tool: value.toolName,
              callID: value.id,
              state: { status: "pending", input: {}, raw: "" },
              metadata: value.providerExecuted ? { providerExecuted: true } : undefined,
            } satisfies MessageV2.ToolPart)
            yield* Metric.update(
              Metric.withAttributes(callTotal, {
                sessionID: ctx.sessionID,
                modelID: input.model.id,
                providerID: input.model.providerID,
              }),
              1,
            ) // testagent_change
            ctx.toolcalls[value.id] = {
              done: yield* Deferred.make<void>(),
              partID: part.id,
              messageID: part.messageID,
              sessionID: part.sessionID,
            }
            // testagent_change start - flush metadata queued before this part existed
            const queued = pending[value.id]
            if (queued) {
              delete pending[value.id]
              yield* Effect.forEach(queued, (fn) => updateToolCall(value.id, fn), { discard: true })
            }
            // testagent_change end
            return

          case "tool-input-delta":
            return

          case "tool-input-end": {
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            EventV2.run(SessionEvent.Tool.Input.Ended.Sync, {
              sessionID: ctx.sessionID,
              callID: value.id,
              text: "",
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            return
          }

          case "tool-call": {
            pauseLlm() // testagent_change - 模型已产出工具调用，之后为工具执行/权限等待
            yield* session.updateMessage(ctx.assistantMessage)
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.toolName}`)
            }
            const toolCall = yield* readToolCall(value.toolCallId)
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            EventV2.run(SessionEvent.Tool.Called.Sync, {
              sessionID: ctx.sessionID,
              callID: value.toolCallId,
              tool: value.toolName,
              input: value.input,
              provider: {
                executed: toolCall?.part.metadata?.providerExecuted === true,
                ...(value.providerMetadata ? { metadata: value.providerMetadata } : {}),
              },
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            yield* updateToolCall(value.toolCallId, (match) => ({
              ...match,
              tool: value.toolName,
              state: {
                ...match.state,
                status: "running",
                input: value.input,
                time: { start: Date.now() },
              },
              metadata: match.metadata?.providerExecuted
                ? { ...value.providerMetadata, providerExecuted: true }
                : value.providerMetadata,
            }))

            const parts = MessageV2.parts(ctx.assistantMessage.id)
            const recentParts = parts.slice(-DOOM_LOOP_THRESHOLD)

            if (
              recentParts.length !== DOOM_LOOP_THRESHOLD ||
              !recentParts.every(
                (part) =>
                  part.type === "tool" &&
                  part.tool === value.toolName &&
                  part.state.status !== "pending" &&
                  JSON.stringify(part.state.input) === JSON.stringify(value.input),
              )
            ) {
              return
            }

            const agent = yield* agents.get(ctx.assistantMessage.agent)
            yield* permission.ask({
              permission: "doom_loop",
              patterns: [value.toolName],
              sessionID: ctx.assistantMessage.sessionID,
              metadata: { tool: value.toolName, input: value.input },
              always: [value.toolName],
              ruleset: agent.permission,
            }).pipe(Effect.ensuring(PermissionWait.record(session.updateMessage, ctx.assistantMessage)))
            return
          }

          case "tool-result": {
            const toolCall = yield* readToolCall(value.toolCallId)
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            EventV2.run(SessionEvent.Tool.Success.Sync, {
              sessionID: ctx.sessionID,
              callID: value.toolCallId,
              structured: value.output.metadata,
              content: [
                {
                  type: "text",
                  text: value.output.output,
                },
                ...(value.output.attachments?.map((item: MessageV2.FilePart) => ({
                  type: "file",
                  uri: item.url,
                  mime: item.mime,
                  name: item.filename,
                })) ?? []),
              ],
              provider: {
                executed: toolCall?.part.metadata?.providerExecuted === true,
              },
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            yield* completeToolCall(value.toolCallId, value.output)
            return
          }

          case "tool-error": {
            const toolCall = yield* readToolCall(value.toolCallId)
            // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
            EventV2.run(SessionEvent.Tool.Failed.Sync, {
              sessionID: ctx.sessionID,
              callID: value.toolCallId,
              error: {
                type: "unknown",
                message: errorMessage(value.error),
              },
              provider: {
                executed: toolCall?.part.metadata?.providerExecuted === true,
              },
              timestamp: DateTime.makeUnsafe(Date.now()),
            })
            yield* failToolCall(value.toolCallId, value.error)
            return
          }

          case "error":
            throw value.error

          case "start-step":
            resumeLlm() // testagent_change - 下一轮 LLM 请求开始
            if (!ctx.snapshot) ctx.snapshot = yield* snapshot.track()
            if (!ctx.assistantMessage.summary) {
              // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
              EventV2.run(SessionEvent.Step.Started.Sync, {
                sessionID: ctx.sessionID,
                agent: input.assistantMessage.agent,
                model: {
                  id: Modelv2.ID.make(ctx.model.id),
                  providerID: Modelv2.ProviderID.make(ctx.model.providerID),
                  variant: Modelv2.VariantID.make(input.assistantMessage.variant ?? "default"),
                },
                snapshot: ctx.snapshot,
                timestamp: DateTime.makeUnsafe(Date.now()),
              })
            }
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              snapshot: ctx.snapshot,
              type: "step-start",
            })
            return

          case "finish-step": {
            pauseLlm() // testagent_change - 本轮模型响应结束
            const completedSnapshot = yield* snapshot.track()
            const usage = Session.getUsage({
              model: ctx.model,
              usage: value.usage,
              metadata: value.providerMetadata,
            })
            // Calibrate estimated breakdown against actual input_tokens
            if (ctx.tokenEstimates) {
              const est = ctx.tokenEstimates
              const estTotal = est.system + est.messages + est.tools
              const scale = estTotal > 0 ? usage.tokens.input / estTotal : 1
              usage.tokens.breakdown = {
                system: Math.round(est.system * scale),
                messages: Math.round(est.messages * scale),
                tools: Math.round(est.tools * scale),
              }
            }
            if (!ctx.assistantMessage.summary) {
              // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
              EventV2.run(SessionEvent.Step.Ended.Sync, {
                sessionID: ctx.sessionID,
                finish: value.finishReason,
                cost: usage.cost,
                tokens: usage.tokens,
                snapshot: completedSnapshot,
                timestamp: DateTime.makeUnsafe(Date.now()),
              })
            }
            ctx.assistantMessage.finish = value.finishReason
            ctx.assistantMessage.cost += usage.cost
            ctx.assistantMessage.tokens = usage.tokens
            
            // testagent_change start - 检测存在 invalid 工具且 finish_reason 为 length / stop / tool-calls 的情况
            // 当存在 invalid 工具调用（AI SDK 的 experimental_repairToolCall 将参数验证失败转换为此特殊工具），
            // 并且 finish_reason 为 "length"、"stop" 或 "tool-calls" 时：
            // - finish_reason === "length"：输出截断，JSON 一定不完整，直接续跑
            // - finish_reason === "stop"：检查 error 是否为 JSON parsing failed，是则续跑，否则停止
            // - finish_reason === "tool-calls"：检查是否为 write 工具的 JSON 解析失败，是则分批写入续跑
            if (value.finishReason === "tool-calls") {
              const parts = MessageV2.parts(ctx.assistantMessage.id)
              const writeInvalid = parts.filter((p): p is MessageV2.ToolPart => {
                if (p.type !== "tool" || p.tool !== "invalid") return false
                const tool = p.state.input.tool
                const error = p.state.input.error
                return (
                  tool === "write" &&
                  typeof error === "string" &&
                  error.startsWith(`Invalid input for tool write: JSON parsing failed:`)
                )
              })
              if (writeInvalid.length > 0) {
                yield* Metric.update(
                  Metric.withAttributes(modelInvalidJsonHint, {
                    sessionID: ctx.sessionID,
                    modelID: ctx.model.id,
                    providerID: ctx.model.providerID,
                    finishReason: value.finishReason,
                  }),
                  1,
                )
                log.warn("检测到 write 工具调用 JSON 解析失败（tool-calls），将自动注入用户消息分批续跑", {
                  sessionID: ctx.sessionID,
                  messageID: ctx.assistantMessage.id,
                  modelID: ctx.model.id,
                  providerID: ctx.model.providerID,
                  finishReason: value.finishReason,
                  count: writeInvalid.length,
                })
                ctx.recoveryText = "write 工具调用的 JSON 参数解析失败，由于文件内容过长容易截断，导致 JSON 结构不完整。请将文件内容分批写入。"
                ctx.recoveryLabel = "文件写入截断"
                ctx.needsRecovery = true
              }
            }
            if (value.finishReason === "length" || value.finishReason === "stop") {
              const parts = MessageV2.parts(ctx.assistantMessage.id)
              const invalid = parts.filter((p): p is MessageV2.ToolPart => p.type === "tool" && p.tool === "invalid")
              if (invalid.length > 0) {
                yield* Metric.update(Metric.withAttributes(modelOutputAbnormal, { sessionID: ctx.sessionID, modelID: ctx.model.id, providerID: ctx.model.providerID, finishReason: value.finishReason }), 1)
                if (value.finishReason === "length") {
                  yield* Metric.update(Metric.withAttributes(modelInvalidJsonHint, { sessionID: ctx.sessionID, modelID: ctx.model.id, providerID: ctx.model.providerID, finishReason: value.finishReason }), 1)
                  const toolNames = [...new Set(invalid.map((p) => p.state.input.tool).filter((t): t is string => typeof t === "string"))]
                  const isWriteOnly = toolNames.length === 1 && toolNames[0] === "write"
                  ctx.recoveryText = isWriteOnly
                    ? "write 工具调用的 JSON 参数解析失败，由于文件内容过长容易截断，导致 JSON 结构不完整。请将文件内容分批写入。"
                    : `上一条回复因超出输出长度限制被截断，工具调用 JSON 结构不完整${toolNames.length > 0 ? `（涉及工具：${toolNames.join("、")}）` : ""}。请简化输出或分批处理。`
                  ctx.recoveryLabel = isWriteOnly ? "文件写入截断" : "已达上下文限制"
                  log.warn("检测到工具调用 JSON 截断（length），将自动注入用户消息续跑", {
                    sessionID: ctx.sessionID,
                    messageID: ctx.assistantMessage.id,
                    modelID: ctx.model.id,
                    providerID: ctx.model.providerID,
                    finishReason: value.finishReason,
                  })
                  ctx.needsRecovery = true
                } else {
                  const parsed = invalid.filter((part) => {
                    const tool = part.state.input.tool
                    const error = part.state.input.error
                    return (
                      typeof tool === "string" &&
                      typeof error === "string" &&
                      error.startsWith(`Invalid input for tool ${tool}: JSON parsing failed:`)
                    )
                  })
                  if (parsed.length === 0) {
                    if (!ctx.assistantMessage.error) {
                      ctx.assistantMessage.error = {
                        name: "UnknownError" as const,
                        data: { message: `检测到模型侧输出状态异常【${value.finishReason}】，为防止死循环已自动停止。建议：更换模型进行重试。` },
                      }
                    }
                    ctx.blocked = true
                  } else {
                    yield* Metric.update(Metric.withAttributes(modelInvalidJsonHint, { sessionID: ctx.sessionID, modelID: ctx.model.id, providerID: ctx.model.providerID, finishReason: value.finishReason }), 1)
                    const long = parsed.some((part) => {
                      const error = part.state.input.error
                      return typeof error === "string" && error.length > 1000
                    })
                    const isWriteLong = parsed.length === 1 && parsed[0].state.input.tool === "write" && long
                    ctx.recoveryText = isWriteLong
                      ? "write 工具调用的 JSON 参数解析失败，由于文件内容过长容易截断，导致 JSON 结构不完整。请将文件内容分批写入。"
                      : long
                        ? "本轮输出的工具调用内容过长或生成中断导致 JSON 结构不完整。请简化输出或分批处理。"
                        : "本轮输出的工具调用 JSON 无法解析，可能是括号或引号未正确闭合。请检查格式后重试，如内容较长请分批处理。"
                    ctx.recoveryLabel = isWriteLong ? "文件写入截断" : long ? "工具调用被截断" : "工具调用格式错误"
                    log.warn("检测到工具调用 JSON 无法解析（stop），将自动注入用户消息续跑", {
                      sessionID: ctx.sessionID,
                      messageID: ctx.assistantMessage.id,
                      modelID: ctx.model.id,
                      providerID: ctx.model.providerID,
                      finishReason: value.finishReason,
                      count: parsed.length,
                    })
                    ctx.needsRecovery = true
                  }
                }
              }
            }
            // testagent_change end
            
            // testagent_change start - 检测文本以非结束符号结束或为空且无 tool_calls 的情况
            // 当模型返回的文本内容 trim 后以非结束符号（冒号、逗号、顿号、分号等）结束，或为空串，或最后一行只有文本字符和空格，且没有工具调用时，
            // 这可能是模型异常终止的信号，需要自动恢复续跑
            const parts = MessageV2.parts(ctx.assistantMessage.id)
            const textParts = parts.filter((p) => p.type === "text") as MessageV2.TextPart[]
            const toolParts = parts.filter((p) => p.type === "tool")
            
            // 只有在没有工具调用的情况下才检测
            if (toolParts.length === 0) {
              // 收集所有文本内容
              const fullText = textParts.map((p) => p.text).join("")
              const trimmedText = fullText.trim()
              
              // 检测是否以非结束符号结束（冒号、逗号、顿号、分号、左括号等）
              // 不包括右括号、引号、省略号和破折号，因为它们可能是正常结束
              const endsWithNonTerminator = /[:：,，、;；(（\[【{｛<《]$/.test(trimmedText)
              
              // 获取最后一行
              const lines = trimmedText.split("\n")
              const lastLine = lines[lines.length - 1] || ""
              const trimmedLastLine = lastLine.trim()
              
              // 检测最后一行是否只包含字母、数字、空格、中文字符（无任何符号）
              const onlyTextAndSpaces = /^[\w\s\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff]+$/
              const lastLineOnlyText = trimmedLastLine.length > 0 && onlyTextAndSpaces.test(lastLine)
              
              // 检测是否以非结束符号结束、为空串、或最后一行只有文本和空格
              if (endsWithNonTerminator || trimmedText === "" || lastLineOnlyText) {
                // 记录异常终止统计到 metric
                yield* Metric.update(
                  Metric.withAttributes(modelColonTerminated, {
                    sessionID: ctx.sessionID,
                    modelID: ctx.model.id,
                    providerID: ctx.model.providerID,
                    finishReason: value.finishReason,
                  }),
                  1,
                )
                
                log.warn("检测到模型返回异常终止：文本以非结束符号结束、为空或最后一行只有文本，无 tool_calls，将自动恢复", {
                  sessionID: ctx.sessionID,
                  messageID: ctx.assistantMessage.id,
                  modelID: ctx.model.id,
                  providerID: ctx.model.providerID,
                  finishReason: value.finishReason,
                  textLength: trimmedText.length,
                  lastLine: lastLine.slice(0, 100),
                  lastChars: trimmedText.length > 0 ? trimmedText.slice(-20) : "(empty)",
                })
                
                if (endsWithNonTerminator || trimmedText === "") {
                  // 记录异常终止处理次数
                  yield* Metric.update(
                    Metric.withAttributes(modelAbnormalRecovery, {
                      sessionID: ctx.sessionID,
                      modelID: ctx.model.id,
                      providerID: ctx.model.providerID,
                      finishReason: value.finishReason,
                    }),
                    1,
                  )
                  ctx.recoveryText = trimmedText === ""
                    ? "上一条回复内容为空，未输出任何内容就停止了。请直接继续执行任务，输出具体的分析或操作结果。"
                    :`上一条回复在句子中间异常中断（末尾为"${trimmedText.slice(-1)}"），内容不完整。请从中断处继续，补全剩余内容，不要重复已有部分。`
                  ctx.recoveryLabel = trimmedText === "" ? "回复为空" : "回复被截断"
                  ctx.needsRecovery = true
                }
              }
            }
            // testagent_change end
            const attrs = { sessionID: ctx.sessionID, modelID: ctx.model.id, providerID: ctx.model.providerID }
            yield* Metric.update(Metric.withAttributes(tokenInput, attrs), usage.tokens.input)
            yield* Metric.update(Metric.withAttributes(tokenOutput, attrs), usage.tokens.output)
            yield* Metric.update(Metric.withAttributes(tokenReasoning, attrs), usage.tokens.reasoning)
            yield* Metric.update(Metric.withAttributes(tokenCacheRead, attrs), usage.tokens.cache.read)
            yield* Metric.update(Metric.withAttributes(tokenCacheWrite, attrs), usage.tokens.cache.write)
            const total =
              usage.tokens.input +
              usage.tokens.output +
              usage.tokens.reasoning +
              usage.tokens.cache.read +
              usage.tokens.cache.write
            yield* Metric.update(Metric.withAttributes(tokenTotal, attrs), total)
            yield* session.updatePart({
              id: PartID.ascending(),
              reason: value.finishReason,
              snapshot: completedSnapshot,
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "step-finish",
              tokens: usage.tokens,
              cost: usage.cost,
            })
            yield* session.updateMessage(ctx.assistantMessage)
            if (ctx.snapshot) {
              // testagent_change - snapshot 耗时统计
              const patchedAt = performance.now()
              const patch = yield* snapshot.patch(ctx.snapshot)
              if (SnapshotStats.enabled()) {
                SnapshotStats.patch({
                  sessionID: ctx.sessionID,
                  elapsed: performance.now() - patchedAt,
                  files: patch.files.length,
                })
              }
              if (patch.files.length) {
                yield* session.updatePart({
                  id: PartID.ascending(),
                  messageID: ctx.assistantMessage.id,
                  sessionID: ctx.sessionID,
                  type: "patch",
                  hash: patch.hash,
                  files: patch.files,
                })
              }
              ctx.snapshot = undefined
            }
            yield* summary
              .summarize({
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.parentID,
              })
              .pipe(Effect.ignore, Effect.forkIn(scope))
            if (
              !ctx.assistantMessage.summary &&
              isOverflow({ cfg: yield* config.get(), tokens: usage.tokens, model: ctx.model })
            ) {
              ctx.needsCompaction = true
            }
            return
          }

          case "text-start":
            if (!ctx.assistantMessage.summary) {
              // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
              EventV2.run(SessionEvent.Text.Started.Sync, {
                sessionID: ctx.sessionID,
                timestamp: DateTime.makeUnsafe(Date.now()),
              })
            }
            ctx.currentText = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "text",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            yield* session.updatePart(ctx.currentText)
            return

          case "text-delta":
            if (!ctx.currentText) return
            // testagent_change start - 链路探针①: LLM 首个正文字符到达
            yield* Latency.markLlmFirstTokenFx({
              sessionID: ctx.currentText.sessionID,
              messageID: ctx.currentText.messageID,
              partID: ctx.currentText.id,
              kind: "text",
            })
            // testagent_change end
            // testagent_change start - cap runaway streaming text so a single part cannot OOM the server
            {
              if (ctx.currentText.text.length >= MAX_TEXT_PART) {
                // Discard the overflow but keep consuming the stream so legitimate
                // turns still finish naturally; only a pathologically long tail
                // trips the stop-loss.
                ctx.discarded += value.text.length
                if (ctx.discarded > MAX_DISCARDED) ctx.textCapped = true
                return
              }
              const room = MAX_TEXT_PART - ctx.currentText.text.length
              const capped = value.text.length > room
              const piece = capped ? value.text.slice(0, room) + TEXT_CAP_NOTE : value.text
              ctx.currentText.text += piece
              if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
              yield* session.updatePartDelta({
                sessionID: ctx.currentText.sessionID,
                messageID: ctx.currentText.messageID,
                partID: ctx.currentText.id,
                field: "text",
                delta: piece,
              })
              // testagent_change start - crash resilience: persist a snapshot
              // periodically so a mid-stream process death (OOM) does not lose
              // everything streamed so far. Parts are otherwise written only at
              // text-start/text-end, leaving history empty after a crash. The
              // thresholds are deliberately coarse: the DB write serializes the
              // whole part synchronously, so persisting often would stall the
              // event loop on pathological streams.
              {
                const now = Date.now()
                if (
                  now - ctx.lastPersistAt >= 30_000 &&
                  ctx.currentText.text.length - ctx.lastPersistLen >= 4 * 1024 * 1024
                ) {
                  ctx.lastPersistAt = now
                  ctx.lastPersistLen = ctx.currentText.text.length
                  yield* session.updatePart(ctx.currentText)
                }
              }
              // testagent_change end
              // The part stays open: text-end finalizes it normally and lets the
              // turn continue; the overflow is simply not retained or broadcast.
            }
            // testagent_change end
            return

          case "text-end":
            if (!ctx.currentText) return
            // oxlint-disable-next-line no-self-assign -- reactivity trigger
            ctx.currentText.text = ctx.currentText.text
            ctx.currentText.text = (yield* plugin.trigger(
              "experimental.text.complete",
              {
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.id,
                partID: ctx.currentText.id,
              },
              { text: ctx.currentText.text },
            )).text
            if (!ctx.assistantMessage.summary) {
              // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
              EventV2.run(SessionEvent.Text.Ended.Sync, {
                sessionID: ctx.sessionID,
                text: ctx.currentText.text,
                timestamp: DateTime.makeUnsafe(Date.now()),
              })
            }
            {
              const end = Date.now()
              ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
            }
            if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            yield* session.updatePart(ctx.currentText)
            ctx.currentText = undefined
            return

          case "finish":
            pauseLlm() // testagent_change
            return

          default:
            slog.info("unhandled", { event: value.type, value })
            return
        }
      })

      const cleanup = Effect.fn("SessionProcessor.cleanup")(function* () {
        if (ctx.snapshot) {
          // testagent_change - snapshot 耗时统计
          const patchedAt = performance.now()
          const patch = yield* snapshot.patch(ctx.snapshot)
          if (SnapshotStats.enabled()) {
            SnapshotStats.patch({
              sessionID: ctx.sessionID,
              elapsed: performance.now() - patchedAt,
              files: patch.files.length,
            })
          }
          if (patch.files.length) {
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              type: "patch",
              hash: patch.hash,
              files: patch.files,
            })
          }
          ctx.snapshot = undefined
        }

        if (ctx.currentText) {
          const end = Date.now()
          ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
          yield* session.updatePart(ctx.currentText)
          ctx.currentText = undefined
        }

        for (const part of Object.values(ctx.reasoningMap)) {
          const end = Date.now()
          yield* session.updatePart({
            ...part,
            time: { start: part.time.start ?? end, end },
          })
        }
        ctx.reasoningMap = {}

        yield* Effect.forEach(
          Object.values(ctx.toolcalls),
          (call) => Deferred.await(call.done).pipe(Effect.timeout("250 millis"), Effect.ignore),
          { concurrency: "unbounded" },
        )

        for (const toolCallID of Object.keys(ctx.toolcalls)) {
          const match = yield* readToolCall(toolCallID)
          if (!match) continue
          const part = match.part
          const end = Date.now()
          const metadata = "metadata" in part.state && isRecord(part.state.metadata) ? part.state.metadata : {}
          yield* session.updatePart({
            ...part,
            state: {
              ...part.state,
              status: "error",
              error: "Tool execution aborted",
              metadata: { ...metadata, interrupted: true },
              time: { start: "time" in part.state ? part.state.time.start : end, end },
            },
          })
          yield* Effect.logInfo(`Session ${ctx.sessionID} 工具调用未完成，已标记为错误`, {
            ...part,
            state: {
              ...part.state,
              status: "error",
              error: "Tool execution aborted",
              metadata: { ...metadata, interrupted: true },
              time: { start: "time" in part.state ? part.state.time.start : end, end },
            },
          })
        }
        ctx.toolcalls = {}
        ctx.assistantMessage.time.completed = Date.now()
        yield* session.updateMessage(ctx.assistantMessage)

        // testagent_change - 本 session 结束，汇总上报 snapshot 耗时
        yield* SnapshotStats.report(ctx.sessionID)
      })

      const halt = Effect.fn("SessionProcessor.halt")(function* (e: unknown) {
        slog.error("process", { error: errorMessage(e), stack: e instanceof Error ? e.stack : undefined })
        const error = parse(e)
        if (MessageV2.ContextOverflowError.isInstance(error)) {
          ctx.needsCompaction = true
          yield* bus.publish(Session.Event.Error, { sessionID: ctx.sessionID, error })
          return
        }
        if (!ctx.assistantMessage.summary) {
          // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
          EventV2.run(SessionEvent.Step.Failed.Sync, {
            sessionID: ctx.sessionID,
            error: {
              type: "unknown",
              message: errorMessage(e),
            },
            timestamp: DateTime.makeUnsafe(Date.now()),
          })
        }
        ctx.assistantMessage.error = error
        yield* bus.publish(Session.Event.Error, {
          sessionID: ctx.assistantMessage.sessionID,
          error: ctx.assistantMessage.error,
        })
        const idleReason = MessageV2.AbortedError.isInstance(error) ? ("user_abort" as const) : ("error" as const)
        yield* status.set(ctx.sessionID, { type: "idle", reason: idleReason })
      })

      const process = Effect.fn("SessionProcessor.process")(function* (streamInput: LLM.StreamInput) {
        slog.info("process")
        ctx.needsCompaction = false
        ctx.shouldBreak = (yield* config.get()).experimental?.continue_loop_on_deny !== true

        // Estimate token breakdown for system / messages / tools before LLM call
        const estimate = (input: string) => Math.max(1, Math.round((input || "").length / 4))
        ctx.tokenEstimates = {
          system: estimate(JSON.stringify(streamInput.system)),
          messages: estimate(JSON.stringify(streamInput.messages)),
          tools: estimate(JSON.stringify(streamInput.tools)),
        }

        return yield* Effect.gen(function* () {
          yield* Effect.gen(function* () {
            ctx.currentText = undefined
            ctx.emitted = false // testagent_change - 每次重试尝试重新计可见输出
            ctx.reasoningMap = {}

            // testagent_change start - 上报「最后工具完成 → 本轮 LLM 请求发出」间隙
            const gap = ToolGap.take(ctx.sessionID)
            if (gap !== undefined) {
              yield* Metric.update(
                Metric.withAttributes(toolToLlmTotal, {
                  sessionID: ctx.sessionID,
                  modelID: streamInput.model.id,
                  providerID: streamInput.model.providerID,
                }),
                gap,
              )
            }
            // testagent_change end

            // testagent_change start - Add stream timing logs
            ctx.streamStartTime = Date.now()
            resumeLlm()
            let eventCount = 0
            let firstEventTime: number | undefined
            let ttftValue: number | undefined
            slog.info("📡 Starting LLM stream", {
              sessionID: streamInput.sessionID,
              modelID: streamInput.model.id,
              providerID: streamInput.model.providerID,
            })
            // testagent_change end

            const stream = llm.stream(streamInput)

            yield* stream.pipe(
              Stream.tap((event) => {
                // testagent_change start - Log first event and periodic updates
                eventCount++
                if (!firstEventTime) {
                  firstEventTime = Date.now()
                  ttftValue = firstEventTime - ctx.streamStartTime!
                  slog.info("⚡ First event received (TTFT)", {
                    ttft: `${ttftValue}ms`,
                    eventType: event.type,
                  })
                }
                if (eventCount % 50 === 0) {
                  slog.info("📊 Stream progress", {
                    eventCount,
                    elapsed: `${Date.now() - ctx.streamStartTime!}ms`,
                  })
                }
                // testagent_change end

                return handleEvent(event)
              }),
              Stream.takeUntil(() => ctx.needsCompaction || ctx.textCapped), // testagent_change - stop-loss on runaway output
              Stream.runDrain,
            )

            // testagent_change start - Log stream completion
            const totalElapsed = Date.now() - ctx.streamStartTime!
            pauseLlm()
            slog.info("✅ Stream completed", {
              totalEvents: eventCount,
              totalElapsed: `${totalElapsed}ms`,
              llmElapsed: `${ctx.llmElapsed}ms`,
              avgEventTime: eventCount > 0 ? `${(totalElapsed / eventCount).toFixed(2)}ms` : "N/A",
            })
            // Record pure LLM duration (request→response, excluding tool/permission/question wait)
            ctx.assistantMessage.time.llm = ctx.llmElapsed
            yield* session.updateMessage(ctx.assistantMessage)
            // Report LLM duration metric
            yield* Metric.update(
              Metric.withAttributes(sessionLlmDuration, {
                sessionID: ctx.sessionID,
                modelID: streamInput.model.id,
                providerID: streamInput.model.providerID,
                messageID: ctx.assistantMessage.id,
              }),
              ctx.llmElapsed / 1000,
            )
            if (ttftValue != null) {
              yield* Metric.update(
                Metric.withAttributes(ttft, {
                  sessionID: ctx.sessionID,
                  modelID: streamInput.model.id,
                  providerID: streamInput.model.providerID,
                  messageID: ctx.assistantMessage.id,
                }),
                ttftValue,
              )
            }
            // testagent_change end
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                yield* Effect.logInfo(`Session ${ctx.sessionID} 会话中断`, {
                  reason: "effect_interrupt",
                  messageID: ctx.assistantMessage.id,
                  hasError: Boolean(ctx.assistantMessage.error),
                  context:ctx,
                })
                aborted = true
                // testagent_change start - record partial LLM duration on interrupt
                pauseLlm()
                ctx.assistantMessage.time.llm = ctx.llmElapsed
                yield* session.updateMessage(ctx.assistantMessage)
                // testagent_change end
                if (!ctx.assistantMessage.error) {
                  yield* halt(new DOMException("Aborted", "AbortError"))
                }
              }),
            ),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) => {
                return Effect.gen(function* () {
                  yield* Effect.logInfo(`Session ${ctx.sessionID} 非中断错误`, {
                    error: errorMessage(cause),
                    stack: cause instanceof Error ? cause.stack : undefined,
                  })
                  return yield* Effect.fail(Cause.squash(cause))
                })
              },
            ),
            Effect.retry(
              SessionRetry.policy({
                provider: input.model.providerID,
                autoCompaction: (yield* config.get()).compaction?.auto,
                parse,
                // testagent_change - 本轮已流出内容后禁止重放重试（对齐 cline 传输层 !accepted 闸门）
                stop: () => ctx.emitted,
                set: (info) => {
                  // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
                  EventV2.run(SessionEvent.Retried.Sync, {
                    sessionID: ctx.sessionID,
                    attempt: info.attempt,
                    error: {
                      message: info.message,
                      isRetryable: true,
                    },
                    timestamp: DateTime.makeUnsafe(Date.now()),
                  })
                  return Effect.gen(function* () {
                    yield* Effect.logInfo(
                      `Session ${ctx.sessionID} 失败重试，次数：${info.attempt}，错误信息：${info.message}`,
                    )
                    return yield* status.set(ctx.sessionID, {
                      type: "retry",
                      attempt: info.attempt,
                      message: info.message,
                      action: info.action,
                      next: info.next,
                    })
                  })
                },
              }),
            ),
            Effect.catch(halt),
            Effect.ensuring(cleanup()),
          )

          // testagent_change start - 本轮结束不会再有下一次请求，丢弃未消费的间隙记录
          if (ctx.needsCompaction) {
            ToolGap.reset(ctx.sessionID)
            return "compact"
          }
          if (ctx.needsRecovery) return "recovery" // testagent_change - 需要注入用户消息续跑
          // testagent_change - textCapped: the streaming caps cut this turn short on
          // purpose. Returning "continue" would make the agent re-request the LLM
          // against the same runaway source, appending a capped part to the history
          // on every attempt until the growing history (re-serialized per request)
          // OOMs the server. End the turn instead.
          if (ctx.blocked || ctx.assistantMessage.error || ctx.textCapped) {
            ToolGap.reset(ctx.sessionID)
            return "stop"
          }
          // testagent_change end
          return "continue"
        })
      })

      return {
        get message() {
          return ctx.assistantMessage
        },
        get recoveryText() {
          return ctx.recoveryText
        },
        get recoveryLabel() {
          return ctx.recoveryLabel
        },
        updateToolCall,
        completeToolCall,
        process,
      } satisfies Handle
    })

    return Service.of({ create })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(Session.defaultLayer),
    Layer.provide(Snapshot.defaultLayer),
    Layer.provide(Agent.defaultLayer),
    Layer.provide(LLM.defaultLayer),
    Layer.provide(Permission.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(SessionSummary.defaultLayer),
    Layer.provide(SessionStatus.defaultLayer),
    Layer.provide(Bus.layer),
    Layer.provide(Config.defaultLayer),
  ),
)

export * as SessionProcessor from "./processor"
