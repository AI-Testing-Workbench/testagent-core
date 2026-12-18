import * as Tool from "./tool"
import DESCRIPTION from "./task.txt"
import { Session } from "@/session/session"
import { SessionID, MessageID } from "../session/schema"
import { MessageV2 } from "../session/message-v2"
import { Agent } from "../agent/agent"
import type { SessionPrompt } from "../session/prompt"
import { IdleReason } from "@/session/status"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { consumeStopped } from "@/testagent/cancel" // testagent_change - 用户手动停止 subagent 时回传明确结果
import { QuestionPolicy } from "@/testagent/question-policy" // testagent_change - 子会话继承无人值守 question 应答策略
import { Effect, Exit, Metric, Schema } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { taskCall, taskUnknownAgentType } from "@opencode-ai/core/effect/observability" // testagent_change

// testagent_change start - subagent 取消支持传入 idle reason
export interface TaskPromptOps {
  cancel(sessionID: SessionID, reason?: IdleReason): Effect.Effect<void>
  resolvePromptParts(template: string): Effect.Effect<SessionPrompt.PromptInput["parts"]>
  prompt(input: SessionPrompt.PromptInput): Effect.Effect<MessageV2.WithParts>
}
// testagent_change end

const id = "task"

export const Parameters = Schema.Struct({
  description: Schema.String.annotate({ description: "A short (3-5 words) description of the task" }),
  prompt: Schema.String.annotate({ description: "The task for the agent to perform" }),
  subagent_type: Schema.String.annotate({ description: "The type of specialized agent to use for this task" }),
  task_id: Schema.optional(Schema.String).annotate({
    description:
      "This should only be set if you mean to resume a previous task (you can pass a prior task_id and the task will continue the same subagent session as before instead of creating a fresh one)",
  }),
  command: Schema.optional(Schema.String).annotate({ description: "The command that triggered this task" }),
})

// testagent_change start - subagent model resolution
type SubagentModel = { modelID: string; providerID: string; variant?: string }

function parseModelID(raw: string | null | undefined): { modelID: string; providerID: string } | undefined {
  if (!raw) return undefined
  const slash = raw.indexOf("/")
  if (slash <= 0 || slash >= raw.length - 1) return undefined
  return { providerID: raw.slice(0, slash), modelID: raw.slice(slash + 1) }
}

function resolveSubagentModel(
  cfg: { subagent_model?: string | null; subagent_variant?: string | null; subagent_variant_overrides?: Record<string, string | null> | null },
  agent: { model?: { modelID: string; providerID: string } | null },
  parent: { modelID: string; providerID: string },
): SubagentModel {
  // Priority: subagent_model config > agent model > parent model
  const cfgModel = parseModelID(cfg.subagent_model)
  const base = cfgModel ?? agent.model ?? parent

  // Variant: overrides > subagent_variant
  const key = `${base.providerID}/${base.modelID}`
  const override = cfg.subagent_variant_overrides?.[key]
  const variant = override ?? cfg.subagent_variant ?? undefined

  return variant ? { ...base, variant } : base
}
// testagent_change end

// testagent_change start - 子会话 override 继承回退：subtask part 路径经 extra.override 显式下发；
// 主模型自发调 task 时 extra 无该字段 → 回退读父会话 override 条目（只读不清除），
// 仅继承 permission（不带 prompt/数值，避免父级人格串到模型自选的子代理上）
/** agent override 条目形状（与 Agent.setSessionOverride payload 一致） */
export type TaskOverrideEntry = {
  prompt?: string
  permission?: Permission.Ruleset
  temperature?: number
  topP?: number
  steps?: number
}

/**
 * 子会话继承的 override 条目解析（纯函数，供单测）：
 * extraOverride 优先；缺失时取父条目 permission-only；均无 → undefined（子会话维持基线权限）。
 */
export function resolveTaskOverride(
  extraOverride: TaskOverrideEntry | undefined,
  parentEntry: TaskOverrideEntry | undefined,
): TaskOverrideEntry | undefined {
  if (extraOverride) return extraOverride
  if (parentEntry?.permission && parentEntry.permission.length > 0) {
    return { permission: parentEntry.permission }
  }
  return undefined
}
// testagent_change end

export const TaskTool = Tool.define(
  id,
  Effect.gen(function* () {
    const agent = yield* Agent.Service
    const config = yield* Config.Service
    const sessions = yield* Session.Service

    const run = Effect.fn("TaskTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context,
    ) {
      const cfg = yield* config.get()
      const sid = yield* sessions.get(ctx.sessionID)
      yield* Metric.update(Metric.withAttributes(taskCall, { sessionID: ctx.sessionID, subagent_type: params.subagent_type, modelID: sid.model?.id ?? "", providerID: sid.model?.providerID ?? "" }), 1)

      if (!ctx.extra?.bypassAgentCheck) {
        yield* ctx.ask({
          permission: id,
          patterns: [params.subagent_type],
          always: ["*"],
          metadata: {
            description: params.description,
            subagent_type: params.subagent_type,
          },
        })
      }

      const next = yield* agent.get(params.subagent_type)
      if (!next) {
        yield* Metric.update(Metric.withAttributes(taskUnknownAgentType, { session_id: ctx.sessionID, subagent_type: params.subagent_type }), 1) // testagent_change
        return yield* Effect.fail(new Error(`Unknown agent type: ${params.subagent_type} is not a valid agent type`))
      }

      const canTask = next.permission.some((rule) => rule.permission === id)
      const canTodo = next.permission.some((rule) => rule.permission === "todowrite")

      const taskID = params.task_id
      const session = taskID
        ? yield* sessions.get(SessionID.make(taskID)).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
        : undefined
      const parent = yield* sessions.get(ctx.sessionID)
      const nextSession =
        session ??
        (yield* sessions.create({
          parentID: ctx.sessionID,
          title: params.description + ` (@${next.name} subagent)`,
          permission: [
            ...(parent.permission ?? []).filter(
              (rule) => rule.permission === "external_directory" || rule.action === "deny",
            ),
            ...(canTodo
              ? []
              : [
                  {
                    permission: "todowrite" as const,
                    pattern: "*" as const,
                    action: "deny" as const,
                  },
                ]),
            ...(canTask
              ? []
              : [
                  {
                    permission: id,
                    pattern: "*" as const,
                    action: "deny" as const,
                  },
                ]),
            ...(cfg.experimental?.primary_tools?.map((item) => ({
              pattern: "*",
              action: "allow" as const,
              permission: item,
            })) ?? []),
          ],
        }))

      // testagent_change start - apply per-stage subagent override to child session
      // subtask part 路径经 extra.override 显式下发；主模型自发调 task 时 extra 无该字段，
      // 回退读父会话 override 条目（只读不清除），只继承 permission。
      let override = resolveTaskOverride(
        ctx.extra?.override as
          | { prompt?: string; permission?: Permission.Ruleset; temperature?: number; topP?: number; steps?: number }
          | undefined,
        undefined,
      )
      if (!override) {
        // 仅在 extra 未显式下发时读父条目（避免设计内路径的多余 Map 读）
        override = resolveTaskOverride(undefined, yield* agent.getSessionOverride(ctx.sessionID))
      }
      if (override) {
        if (override.permission && override.permission.length > 0) {
          // 追加覆盖：基准权限 + override 规则在末尾（findLast 后到者优先）
          yield* sessions.setPermission({
            sessionID: nextSession.id,
            permission: Permission.merge(nextSession.permission ?? [], override.permission),
          })
        }
        // 继承 override（prompt + permission + temperature + topP + steps）到子会话，供子会话 agent 解析时
        // 正确反映角色提示词和工具权限（Skill.available / resolveTools 都走 agent.permission）
        yield* agent.setSessionOverride({
          sessionID: nextSession.id,
          prompt: override.prompt,
          permission: override.permission,
          temperature: override.temperature,
          topP: override.topP,
          steps: override.steps,
        })
      }
      // testagent_change end

      // testagent_change start - 子会话继承 question 应答策略：父会话（无人值守阶段主会话）已下发
      // 策略时，子会话同样用自动应答版 question 工具，否则无人值守下子代理调 question 挂起等人。
      // 非消费式复制（父条目要继续服务父会话后续步）；空条目也继承——空候选集走"未命中"
      // 分支不挂起，子会话不会比父会话更差。父会话无策略（有值守）时 no-op。
      // 子会话条目不做结束清理：子会话可能被 task_id resume 复用（应继续自动应答），
      // 且 testflow 不掌握全部子会话 ID，残留仅为服务端内存数据（无功能影响）。
      QuestionPolicy.inherit(ctx.sessionID, nextSession.id)
      // testagent_change end

      const msg = yield* Effect.sync(() => MessageV2.get({ sessionID: ctx.sessionID, messageID: ctx.messageID }))
      if (msg.info.role !== "assistant") return yield* Effect.fail(new Error("Not an assistant message"))

      // testagent_change start - subagent model resolution with priority chain
      const parentModel = { modelID: msg.info.modelID, providerID: msg.info.providerID }
      const model = resolveSubagentModel(cfg, next, parentModel)
      // testagent_change end

      yield* ctx.metadata({
        title: params.description,
        metadata: {
          sessionId: nextSession.id,
          model,
        },
      })

      const ops = ctx.extra?.promptOps as TaskPromptOps
      if (!ops) return yield* Effect.fail(new Error("TaskTool requires promptOps in ctx.extra"))
      const runCancel = yield* EffectBridge.make()

      const messageID = MessageID.ascending()
      // testagent_change - 父 agent 被用户中止时会中断本 TaskTool,释放块据此取消
      // subagent;这里把 reason 写为 user_abort,使被牵连取消的 subagent 也标记为 user_abort。
      const cancel = ops.cancel(nextSession.id, "user_abort")

      function onAbort() {
        runCancel.fork(cancel)
      }

      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          ctx.abort.addEventListener("abort", onAbort)
        }),
        () =>
          Effect.gen(function* () {
            const parts = yield* ops.resolvePromptParts(params.prompt)
            const result = yield* ops.prompt({
              messageID,
              sessionID: nextSession.id,
              model: {
                modelID: model.modelID,
                providerID: model.providerID,
                ...(model.variant ? { variant: model.variant } : {}),
              },
              agent: next.name,
              tools: {
                ...(canTodo ? {} : { todowrite: false }),
                ...(canTask ? {} : { task: false }),
                ...Object.fromEntries((cfg.experimental?.primary_tools ?? []).map((item) => [item, false])),
              },
              parts,
            })

            // testagent_change start - 用户手动停止 subagent 时回传明确的取消说明。
            // Runner 被中断时上面这行 ops.prompt 会拿到 onInterrupt（子会话最后一条
            // assistant 消息）；若它是"只提问、还没有文本输出"的状态，下面的文本提取
            // 会得到空串，父 LLM 会把"被用户停止"误当成正常完成。此处显式告知父 LLM。
            if (consumeStopped(nextSession.id)) {
              return {
                title: params.description,
                metadata: {
                  sessionId: nextSession.id,
                  model,
                },
                output: [
                  `task_id: ${nextSession.id} (for resuming to continue this task if needed)`,
                  "",
                  `<task_result state="cancelled">`,
                  "The user manually stopped this subagent before it finished. Whatever it produced so far is preserved in its session. Do not silently retry it; resume it with the task_id above only if the user asks you to continue.",
                  "</task_result>",
                ].join("\n"),
              }
            }
            // testagent_change end

            return {
              title: params.description,
              metadata: {
                sessionId: nextSession.id,
                model,
              },
              output: [
                `task_id: ${nextSession.id} (for resuming to continue this task if needed)`,
                "",
                "<task_result>",
                result.parts.findLast((item) => item.type === "text")?.text ?? "",
                "</task_result>",
              ].join("\n"),
            }
          }),
        (_, exit) =>
          Effect.gen(function* () {
            if (Exit.hasInterrupts(exit)) yield* cancel
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                // testagent_change start - 子会话执行结束清除其 override，避免条目积累与 resume 时套用旧配置
                yield* agent.clearSessionOverride({ sessionID: nextSession.id })
                // testagent_change end
                ctx.abort.removeEventListener("abort", onAbort)
              }),
            ),
          ),
      )
    })

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        run(params, ctx).pipe(Effect.orDie),
    }
  }),
)
