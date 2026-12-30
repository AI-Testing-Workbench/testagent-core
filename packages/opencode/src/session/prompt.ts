import path from "path"
import os from "os"
import { resolveTraceId } from "@/plugin/langfuse/langfuse"
import * as EffectZod from "@/util/effect-zod"
import { SessionID, MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import * as Log from "@opencode-ai/core/util/log"
import { SessionRevert } from "./revert"
import * as Session from "./session"
import { Agent } from "../agent/agent"
import { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "../provider/schema"
import { type Tool as AITool, tool, jsonSchema, type ToolExecutionOptions, asSchema } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { SessionCompaction } from "./compaction"
import { usable } from "./overflow"
import { Token } from "@/util/token"
import { Bus } from "../bus"
import { ProviderTransform } from "@/provider/transform"
import { SystemPrompt } from "./system"
import { Instruction } from "./instruction"
import { Plugin } from "../plugin"
import PROMPT_PLAN from "../session/prompt/plan.txt"
import BUILD_SWITCH from "../session/prompt/build-switch.txt"
import MAX_STEPS from "../session/prompt/max-steps.txt"
import { ToolRegistry } from "@/tool/registry"
import { MCP } from "../mcp"
import { LSP } from "@/lsp/lsp"
import { Flag } from "@opencode-ai/core/flag/flag"
import { userPrompt, modelDuplicateOutputConsecutive, modelDuplicateOutputInterval } from "@opencode-ai/core/effect/observability" // testagent_change
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Stream from "effect/Stream"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigMarkdown } from "@/config/markdown"
import { SessionSummary } from "./summary"
import { NamedError } from "@opencode-ai/core/util/error"
import { SessionProcessor } from "./processor"
import { Tool } from "@/tool/tool"
import { Permission } from "@/permission"
// testagent_change start - YOLO 模式
import { Yolo } from "@/testagent/yolo"
import { YoloPrompt } from "@/testagent/yolo-prompt"
import { QuestionPolicy } from "@/testagent/question-policy" // testagent_change - 无人值守问答策略
import { Duration } from "effect"

// YOLO 错误自动续跑：仅瞬态 API/未知流错误可恢复，≤3 次、2s 起指数退避；
// abort/鉴权/结构化/溢出等确定性失败不复活（交给重试层或按原逻辑终止）
const RESUMABLE = new Set(["APIError", "UnknownError"])
const RESUME_MAX = 3
const RESUME_WAIT = 2_000
// testagent_change start
import { Sheet } from "@/testagent/sheet"
import { Doc } from "@/testagent/doc"
import * as ToolGap from "@/testagent/tool-gap" // testagent_change - 工具完成→下一轮 LLM 请求间隙
import { PermissionWait } from "@/testagent/permission-wait" // testagent_change - 权限等待落盘
// testagent_change end
import { SessionStatus, type IdleReason } from "./status"
import { LLM } from "./llm"
import { Shell } from "@/shell/shell"
import { ShellID } from "@/tool/shell/id"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Truncate } from "@/tool/truncate"
import { decodeDataUrl } from "@/util/data-url"
import { Process } from "@/util/process"
import { Cause, Effect, Exit, Latch, Layer, Metric, Option, Scope, Context, Schema, Types } from "effect"
import { zod } from "@/util/effect-zod"
import { withStatics } from "@/util/schema"
import * as EffectLogger from "@opencode-ai/core/effect/logger"
import { InstanceState } from "@/effect/instance-state"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import { SessionRunState } from "./run-state"
import { EffectBridge } from "@/effect/bridge"
import { EventV2 } from "@/v2/event"
import { SessionEvent } from "@/v2/session-event"
import { Modelv2 } from "@/v2/model"
import { AgentAttachment, FileAttachment, Source } from "@/v2/session-prompt"
import * as DateTime from "effect/DateTime"
import { eq } from "@/storage/db"
import * as Database from "@/storage/db"
import { SessionTable } from "./session.sql"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

// testagent_change start - 无人值守 override 条目的消费降级判定：
// 无人值守条目（permission 含 {allow, *, *} 通配规则）在 subtask part 消费后降级保留
// permission-only（父会话汇总步/后续步仍拿得到全权限规则，prompt 不串台）；
// 其余条目（有值守，来自 agent-config 用户配置）维持一次性清除，语义不变。
// 已知边界：用户配置字面 {allow,*,*} 通配 allow 会被一并降级保留（方向更宽松、
// 仍在用户明示授权内）。
export function isUnattendedOverrideEntry(entry?: {
  permission?: { permission: string; pattern: string; action: "allow" | "deny" | "ask" }[]
}): boolean {
  return entry?.permission?.some((r) => r.action === "allow" && r.permission === "*" && r.pattern === "*") === true
}
// testagent_change end

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

const log = Log.create({ service: "session.prompt" })
const elog = EffectLogger.create({ service: "session.prompt" })

export interface Interface {
  readonly cancel: (sessionID: SessionID, reason?: IdleReason) => Effect.Effect<void>
  readonly prompt: (input: PromptInput) => Effect.Effect<MessageV2.WithParts>
  readonly loop: (input: LoopInput) => Effect.Effect<MessageV2.WithParts>
  readonly shell: (input: ShellInput) => Effect.Effect<MessageV2.WithParts>
  readonly command: (input: CommandInput) => Effect.Effect<MessageV2.WithParts>
  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
  // testagent_change start - 添加 resume 方法
  readonly resume: (input: ResumeInput) => Effect.Effect<MessageV2.WithParts>
  // testagent_change end
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPrompt") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const status = yield* SessionStatus.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const fsys = yield* AppFileSystem.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    const truncate = yield* Truncate.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const state = yield* SessionRunState.Service
    const revert = yield* SessionRevert.Service
    const summary = yield* SessionSummary.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const runner = Effect.fn("SessionPrompt.runner")(function* () {
      return yield* EffectBridge.make()
    })
    const ops = Effect.fn("SessionPrompt.ops")(function* () {
      return {
        // testagent_change - 透传 subagent 取消的 idle reason
        cancel: (sessionID: SessionID, reason?: IdleReason) => cancel(sessionID, reason),
        resolvePromptParts: (template: string) => resolvePromptParts(template),
        prompt: (input: PromptInput) => prompt(input),
      } satisfies TaskPromptOps
    })

    // testagent_change start - 透传前端传入的 idle reason
    const cancel = Effect.fn("SessionPrompt.cancel")(function* (sessionID: SessionID, reason?: IdleReason) {
      yield* elog.info("cancel", { sessionID, reason: reason ?? "completed" })
      yield* state.cancel(sessionID, reason)
    })
    // testagent_change end

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const files = ConfigMarkdown.files(template)
      const seen = new Set<string>()
      yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (match) {
          const name = match[1]
          if (seen.has(name)) return
          seen.add(name)
          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            const found = yield* agents.get(name)
            if (found) parts.push({ type: "agent", name: found.name })
            return
          }
          const stat = info.value
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
          })
        }),
        { concurrency: "unbounded", discard: true },
      )
      return parts
    })

    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: MessageV2.WithParts[]
      providerID: ProviderID
      modelID: ModelID
    }) {
      if (input.session.parentID) return
      if (!Session.isDefaultTitle(input.session.title)) return

      const real = (m: MessageV2.WithParts) =>
        m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)
      const idx = input.history.findIndex(real)
      if (idx === -1) return
      if (input.history.filter(real).length !== 1) return

      const context = input.history.slice(0, idx + 1)
      const firstUser = context[idx]
      if (!firstUser || firstUser.info.role !== "user") return
      const firstInfo = firstUser.info

      const textParts = firstUser.parts
        .filter((p) => p.type === "text" && !("synthetic" in p))
        .map((p) => ("text" in p ? p.text : ""))
        .filter(Boolean)

      if (textParts.length > 0) {
        const t = textParts.join("\n").trim().substring(0, 50)
        yield* sessions
          .setTitle({ sessionID: input.session.id, title: t })
          .pipe(Effect.catchCause((cause) => elog.error("failed to generate title", { error: Cause.squash(cause) })))
      }

      const subtasks = firstUser.parts.filter((p): p is MessageV2.SubtaskPart => p.type === "subtask")
      const onlySubtasks = subtasks.length > 0 && firstUser.parts.every((p) => p.type === "subtask")

      const ag = yield* agents.get("title")
      if (!ag) return
      const mdl = ag.model
        ? yield* provider.getModel(ag.model.providerID, ag.model.modelID)
        : ((yield* provider.getSmallModel(input.providerID)) ??
          (yield* provider.getModel(input.providerID, input.modelID)))
      const msgs = onlySubtasks
        ? [{ role: "user" as const, content: subtasks.map((p) => p.prompt).join("\n") }]
        : yield* MessageV2.toModelMessagesEffect(context, mdl)
      const text = yield* llm
        .stream({
          agent: ag,
          user: firstInfo,
          system: [],
          small: true,
          tools: {},
          model: mdl,
          sessionID: input.session.id,
          retries: 2,
          messages: [{ role: "user", content: "Generate a title for this conversation:\n" }, ...msgs],
        })
        .pipe(
          Stream.filter((e): e is Extract<LLM.Event, { type: "text-delta" }> => e.type === "text-delta"),
          Stream.map((e) => e.text),
          Stream.mkString,
          Effect.orDie,
        )
      const cleaned = text
        .replace(/<thinking>[\s\S]*?<\/thinking>\s*/g, "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (!cleaned) return
      const t = cleaned.length > 100 ? cleaned.substring(0, 97) + "..." : cleaned
      yield* sessions
        .setTitle({ sessionID: input.session.id, title: t })
        .pipe(Effect.catchCause((cause) => elog.error("failed to generate title", { error: Cause.squash(cause) })))
    })

    const insertReminders = Effect.fn("SessionPrompt.insertReminders")(function* (input: {
      messages: MessageV2.WithParts[]
      agent: Agent.Info
      session: Session.Info
    }) {
      const userMessage = input.messages.findLast((msg) => msg.info.role === "user")
      if (!userMessage) return input.messages

      if (!Flag.OPENCODE_EXPERIMENTAL_PLAN_MODE) {
        if (input.agent.name === "plan") {
          userMessage.parts.push({
            id: PartID.ascending(),
            messageID: userMessage.info.id,
            sessionID: userMessage.info.sessionID,
            type: "text",
            text: PROMPT_PLAN,
            synthetic: true,
          })
        }
        const wasPlan = input.messages.some((msg) => msg.info.role === "assistant" && msg.info.agent === "plan")
        if (wasPlan && input.agent.name === "build") {
          userMessage.parts.push({
            id: PartID.ascending(),
            messageID: userMessage.info.id,
            sessionID: userMessage.info.sessionID,
            type: "text",
            text: BUILD_SWITCH,
            synthetic: true,
          })
        }
        return input.messages
      }

      const assistantMessage = input.messages.findLast((msg) => msg.info.role === "assistant")
      if (input.agent.name !== "plan" && assistantMessage?.info.agent === "plan") {
        const ctx = yield* InstanceState.context
        const plan = Session.plan(input.session, ctx)
        if (!(yield* fsys.existsSafe(plan))) return input.messages
        const part = yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text: `${BUILD_SWITCH}\n\nA plan file exists at ${plan}. You should execute on the plan defined within it`,
          synthetic: true,
        })
        userMessage.parts.push(part)
        return input.messages
      }

      if (input.agent.name !== "plan" || assistantMessage?.info.agent === "plan") return input.messages

      const ctx = yield* InstanceState.context
      const plan = Session.plan(input.session, ctx)
      const exists = yield* fsys.existsSafe(plan)
      if (!exists) yield* fsys.ensureDir(path.dirname(plan)).pipe(Effect.catch(Effect.die))
      const part = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: userMessage.info.id,
        sessionID: userMessage.info.sessionID,
        type: "text",
        text: `<system-reminder>
Plan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits (with the exception of the plan file mentioned below), run any non-readonly tools (including changing configs or making commits), or otherwise make any changes to the system. This supersedes any other instructions you have received.

## Plan File Info:
${exists ? `A plan file already exists at ${plan}. You can read it and make incremental edits using the edit tool.` : `No plan file exists yet. You should create your plan at ${plan} using the write tool.`}
You should build your plan incrementally by writing to or editing this file. NOTE that this is the only file you are allowed to edit - other than this you are only allowed to take READ-ONLY actions.

## Plan Workflow

### Phase 1: Initial Understanding
Goal: Gain a comprehensive understanding of the user's request by reading through code and asking them questions. Critical: In this phase you should only use the explore subagent type.

1. Focus on understanding the user's request and the code associated with their request

2. **Launch up to 3 explore agents IN PARALLEL** (single message, multiple tool calls) to efficiently explore the codebase.
 - Use 1 agent when the task is isolated to known files, the user provided specific file paths, or you're making a small targeted change.
 - Use multiple agents when: the scope is uncertain, multiple areas of the codebase are involved, or you need to understand existing patterns before planning.
 - Quality over quantity - 3 agents maximum, but you should try to use the minimum number of agents necessary (usually just 1)
 - If using multiple agents: Provide each agent with a specific search focus or area to explore. Example: One agent searches for existing implementations, another explores related components, a third investigates testing patterns

3. After exploring the code, use the question tool to clarify ambiguities in the user request up front.

### Phase 2: Design
Goal: Design an implementation approach.

Launch general agent(s) to design the implementation based on the user's intent and your exploration results from Phase 1.

You can launch up to 1 agent(s) in parallel.

**Guidelines:**
- **Default**: Launch at least 1 Plan agent for most tasks - it helps validate your understanding and consider alternatives
- **Skip agents**: Only for truly trivial tasks (typo fixes, single-line changes, simple renames)

Examples of when to use multiple agents:
- The task touches multiple parts of the codebase
- It's a large refactor or architectural change
- There are many edge cases to consider
- You'd benefit from exploring different approaches

Example perspectives by task type:
- New feature: simplicity vs performance vs maintainability
- Bug fix: root cause vs workaround vs prevention
- Refactoring: minimal change vs clean architecture

In the agent prompt:
- Provide comprehensive background context from Phase 1 exploration including filenames and code path traces
- Describe requirements and constraints
- Request a detailed implementation plan

### Phase 3: Review
Goal: Review the plan(s) from Phase 2 and ensure alignment with the user's intentions.
1. Read the critical files identified by agents to deepen your understanding
2. Ensure that the plans align with the user's original request
3. Use question tool to clarify any remaining questions with the user

### Phase 4: Final Plan
Goal: Write your final plan to the plan file (the only file you can edit).
- Include only your recommended approach, not all alternatives
- Ensure that the plan file is concise enough to scan quickly, but detailed enough to execute effectively
- Include the paths of critical files to be modified
- Include a verification section describing how to test the changes end-to-end (run the code, use MCP tools, run tests)

### Phase 5: Call plan_exit tool
At the very end of your turn, once you have asked the user questions and are happy with your final plan file - you should always call plan_exit to indicate to the user that you are done planning.
This is critical - your turn should only end with either asking the user a question or calling plan_exit. Do not stop unless it's for these 2 reasons.

**Important:** Use question tool to clarify requirements/approach, use plan_exit to request plan approval. Do NOT use question tool to ask "Is this plan okay?" - that's what plan_exit does.

NOTE: At any point in time through this workflow you should feel free to ask the user questions or clarifications. Don't make large assumptions about user intent. The goal is to present a well researched plan to the user, and tie any loose ends before implementation begins.
</system-reminder>`,
        synthetic: true,
      })
      userMessage.parts.push(part)
      return input.messages
    })

    const resolveTools = Effect.fn("SessionPrompt.resolveTools")(function* (input: {
      agent: Agent.Info
      model: Provider.Model
      session: Session.Info
      tools?: Record<string, boolean>
      processor: Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">
      bypassAgentCheck: boolean
      messages: MessageV2.WithParts[]
    }) {
      using _ = log.time("resolveTools")
      const tools: Record<string, AITool> = {}
      const run = yield* runner()
      const promptOps = yield* ops()

      const context = (args: any, options: ToolExecutionOptions): Tool.Context => ({
        sessionID: input.session.id,
        abort: options.abortSignal!,
        messageID: input.processor.message.id,
        userMessageID: resolveTraceId(input.session.id),
        callID: options.toolCallId,
        extra: { model: input.model, bypassAgentCheck: input.bypassAgentCheck, promptOps },
        agent: input.agent.name,
        messages: input.messages,
        metadata: (val) =>
          input.processor.updateToolCall(options.toolCallId, (match) => {
            if (!["running", "pending"].includes(match.state.status)) return match
            return {
              ...match,
              state: {
                title: val.title,
                metadata: val.metadata,
                status: "running",
                input: args,
                time: { start: Date.now() },
              },
            }
          }),
        ask: (req) =>
          permission
            .ask({
              ...req,
              sessionID: input.session.id,
              tool: { messageID: input.processor.message.id, callID: options.toolCallId },
              userMessageID: resolveTraceId(input.session.id),
              ruleset: Permission.merge(input.agent.permission, input.session.permission ?? []),
            })
            .pipe(
              Effect.ensuring(PermissionWait.record(sessions.updateMessage, input.processor.message)),
              Effect.orDie,
            ),
      })

      for (const item of yield* registry.tools({
        modelID: ModelID.make(input.model.api.id),
        providerID: input.model.providerID,
        agent: input.agent,
        // testagent_change start - 该会话有应答策略时，question 工具换成自动应答版
        unattended: QuestionPolicy.get(input.session.id) !== undefined,
        // testagent_change end
      })) {
        const schema = ProviderTransform.schema(input.model, EffectZod.toJsonSchema(item.parameters))
        tools[item.id] = tool({
          description: item.description,
          inputSchema: jsonSchema(schema),
          execute(args, options) {
            return run.promise(
              Effect.gen(function* () {
                const ctx = context(args, options)
                yield* plugin.trigger(
                  "tool.execute.before",
                  { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID },
                  { args },
                )
                const result = yield* item.execute(args, ctx)
                const output = {
                  ...result,
                  attachments: result.attachments?.map((attachment) => ({
                    ...attachment,
                    id: PartID.ascending(),
                    sessionID: ctx.sessionID,
                    messageID: input.processor.message.id,
                  })),
                }
                yield* plugin.trigger(
                  "tool.execute.after",
                  { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID, args },
                  output,
                )
                if (options.abortSignal?.aborted) {
                  yield* input.processor.completeToolCall(options.toolCallId, output)
                }
                return output
              }),
            )
          },
        })
      }

      for (const [key, item] of Object.entries(yield* mcp.tools())) {
        const execute = item.execute
        if (!execute) continue

        const schema = yield* Effect.promise(() => Promise.resolve(asSchema(item.inputSchema).jsonSchema))
        const transformed = ProviderTransform.schema(input.model, schema)
        item.inputSchema = jsonSchema(transformed)
        item.execute = (args, opts) =>
          run.promise(
            Effect.gen(function* () {
              const ctx = context(args, opts)
              yield* plugin.trigger(
                "tool.execute.before",
                { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId },
                { args },
              )
              const result: Awaited<ReturnType<NonNullable<typeof execute>>> = yield* Effect.gen(function* () {
                yield* ctx.ask({ permission: key, metadata: {}, patterns: ["*"], always: ["*"] })
                return yield* Effect.promise(() => execute(args, opts))
              }).pipe(
                Effect.withSpan("Tool.execute", {
                  attributes: {
                    "tool.name": key,
                    "tool.call_id": opts.toolCallId,
                    "session.id": ctx.sessionID,
                    "message.id": input.processor.message.id,
                  },
                }),
              )
              yield* plugin.trigger(
                "tool.execute.after",
                { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
                result,
              )

              const textParts: string[] = []
              const attachments: Omit<MessageV2.FilePart, "id" | "sessionID" | "messageID">[] = []
              for (const contentItem of result.content) {
                if (contentItem.type === "text") textParts.push(contentItem.text)
                else if (contentItem.type === "image") {
                  attachments.push({
                    type: "file",
                    mime: contentItem.mimeType,
                    url: `data:${contentItem.mimeType};base64,${contentItem.data}`,
                  })
                } else if (contentItem.type === "resource") {
                  const { resource } = contentItem
                  if (resource.text) textParts.push(resource.text)
                  if (resource.blob) {
                    attachments.push({
                      type: "file",
                      mime: resource.mimeType ?? "application/octet-stream",
                      url: `data:${resource.mimeType ?? "application/octet-stream"};base64,${resource.blob}`,
                      filename: resource.uri,
                    })
                  }
                }
              }

              const truncated = yield* truncate.output(textParts.join("\n\n"), {}, input.agent)
              const metadata = {
                ...result.metadata,
                truncated: truncated.truncated,
                ...(truncated.truncated && { outputPath: truncated.outputPath }),
              }

              const output = {
                title: "",
                metadata,
                output: truncated.content,
                attachments: attachments.map((attachment) => ({
                  ...attachment,
                  id: PartID.ascending(),
                  sessionID: ctx.sessionID,
                  messageID: input.processor.message.id,
                })),
                content: result.content,
              }
              if (opts.abortSignal?.aborted) {
                yield* input.processor.completeToolCall(opts.toolCallId, output)
              }
              return output
            }),
          )
        tools[key] = item
      }

      return tools
    })

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: MessageV2.SubtaskPart
      model: Provider.Model
      lastUser: MessageV2.User
      sessionID: SessionID
      session: Session.Info
      msgs: MessageV2.WithParts[]
      // testagent_change start - 并发批次由 runParallelSubtasks 统一快照后下发，避免 N 个 subtask 争抢单条 Map 记录
      override?: { prompt?: string; permission?: Permission.Ruleset; temperature?: number; topP?: number; steps?: number }
      // testagent_change end
    }) {
      const { task, model, lastUser, sessionID, session, msgs, override: overrideSnapshot } = input
      const ctx = yield* InstanceState.context
      const promptOps = yield* ops()
      const { task: taskTool } = yield* registry.named()
      const taskModel = task.model ? yield* getModel(task.model.providerID, task.model.modelID, sessionID) : model
      const assistantMessage: MessageV2.Assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: Date.now() },
      })
      let part: MessageV2.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: TaskTool.id,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          time: { start: Date.now() },
        },
      })
      const taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
        command: task.command,
      }
      yield* plugin.trigger(
        "tool.execute.before",
        { tool: TaskTool.id, sessionID, callID: part.id },
        { args: taskArgs },
      )

      const taskAgent = yield* agents.get(task.agent)
      if (!taskAgent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${task.agent}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID, error: error.toObject() })
        throw error
      }

      let error: Error | undefined
      const taskAbort = new AbortController()
      // testagent_change start - resolve parent session override
      // 并发批次：override 由 runParallelSubtasks 统一读取一次并清除、经 input.override 下发到每个 subtask，
      // 避免 N 个 handleSubtask 并发争抢同一 Map 条目（只有 1 个拿到、其余静默丢失）。
      // 顺序路径（runLoop tasks.pop）：未传 override 时仍走旧的读取+一次性清除，N==1 行为不变。
      let sessionOverride = overrideSnapshot
      if (!sessionOverride) {
        sessionOverride = yield* agents.getSessionOverride(sessionID)
        if (sessionOverride) {
          // 无人值守条目（permission 含通配 allow）降级保留 permission-only，
          // 父会话后续步（汇总/自发派生）仍可用；其余条目维持原「一次性清除」语义。
          if (isUnattendedOverrideEntry(sessionOverride)) {
            yield* agents.setSessionOverride({
              sessionID,
              permission: sessionOverride.permission,
            })
          } else {
            yield* agents.clearSessionOverride({ sessionID })
          }
        }
      }
      // testagent_change end
      const result = yield* taskTool
        .execute(taskArgs, {
          agent: task.agent,
          messageID: assistantMessage.id,
          sessionID,
          abort: taskAbort.signal,
          callID: part.callID,
          extra: { bypassAgentCheck: true, promptOps, override: sessionOverride },
          messages: msgs,
          metadata: (val: { title?: string; metadata?: Record<string, any> }) =>
            Effect.gen(function* () {
              part = yield* sessions.updatePart({
                ...part,
                type: "tool",
                state: { ...part.state, ...val },
              } satisfies MessageV2.ToolPart)
            }),
          ask: (req: any) =>
            permission
              .ask({
                ...req,
                sessionID,
                userMessageID: resolveTraceId(sessionID),
                ruleset: Permission.merge(taskAgent.permission, session.permission ?? []),
              })
              .pipe(
                Effect.ensuring(PermissionWait.record(sessions.updateMessage, assistantMessage)),
                Effect.orDie,
              ),
        })
        .pipe(
          Effect.catchCause((cause) => {
            const defect = Cause.squash(cause)
            error = defect instanceof Error ? defect : new Error(String(defect))
            log.error("subtask execution failed", { error, agent: task.agent, description: task.description })
            return Effect.void
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              taskAbort.abort()
              assistantMessage.finish = "tool-calls"
              assistantMessage.time.completed = Date.now()
              yield* sessions.updateMessage(assistantMessage)
              if (part.state.status === "running") {
                yield* sessions.updatePart({
                  ...part,
                  state: {
                    status: "error",
                    error: "Cancelled",
                    time: { start: part.state.time.start, end: Date.now() },
                    metadata: part.state.metadata,
                    input: part.state.input,
                  },
                } satisfies MessageV2.ToolPart)
              }
            }),
          ),
        )

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: TaskTool.id, sessionID, callID: part.id, args: taskArgs },
        result,
      )

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Date.now()
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            title: result.title,
            metadata: result.metadata,
            output: result.output,
            attachments,
            time: { ...part.state.time, end: Date.now() },
          },
        } satisfies MessageV2.ToolPart)
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies MessageV2.ToolPart)
      }

      if (!task.command) return

      const summaryUserMsg: MessageV2.User = {
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: lastUser.agent,
        model: lastUser.model,
      }
      yield* sessions.updateMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the task tool output above and continue with your task.",
        synthetic: true,
      } satisfies MessageV2.TextPart)
    })

    const shellImpl = Effect.fn("SessionPrompt.shellImpl")(function* (input: ShellInput, ready?: Latch.Latch) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const markReady = ready ? ready.open.pipe(Effect.asVoid) : Effect.void
          const { msg, part, cwd } = yield* Effect.gen(function* () {
            const ctx = yield* InstanceState.context
            const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
            if (session.revert) {
              yield* revert.cleanup(session)
            }
            const agent = yield* agents.get(input.agent)
            if (!agent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
              yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              throw error
            }
            const model = input.model ?? agent.model ?? (yield* lastModel(input.sessionID))
            const userMsg: MessageV2.User = {
              id: input.messageID ?? MessageID.ascending(),
              sessionID: input.sessionID,
              time: { created: Date.now() },
              role: "user",
              agent: input.agent,
              model: { providerID: model.providerID, modelID: model.modelID },
            }
            yield* sessions.updateMessage(userMsg)
            const userPart: MessageV2.Part = {
              type: "text",
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: input.sessionID,
              text: "The following tool was executed by the user",
              synthetic: true,
            }
            yield* sessions.updatePart(userPart)

            const msg: MessageV2.Assistant = {
              id: MessageID.ascending(),
              sessionID: input.sessionID,
              parentID: userMsg.id,
              mode: input.agent,
              agent: input.agent,
              cost: 0,
              path: { cwd: ctx.directory, root: ctx.worktree },
              time: { created: Date.now() },
              role: "assistant",
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.modelID,
              providerID: model.providerID,
            }
            yield* sessions.updateMessage(msg)
            const callID = ulid()
            const started = Date.now()
            const part: MessageV2.ToolPart = {
              type: "tool",
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: input.sessionID,
              tool: ShellID.ToolID,
              callID: ulid(),
              state: {
                status: "running",
                time: { start: started },
                input: { command: input.command },
              },
            }
            yield* sessions.updatePart(part)
            EventV2.run(SessionEvent.Shell.Started.Sync, {
              sessionID: input.sessionID,
              timestamp: DateTime.makeUnsafe(started),
              callID,
              command: input.command,
            })
            return { msg, part, cwd: ctx.directory }
          }).pipe(Effect.ensuring(markReady))

          const cfg = yield* config.get()
          const sh = Shell.preferred(cfg.shell)
          const args = Shell.args(sh, input.command, cwd)
          let output = ""
          let aborted = false

          const finish = Effect.uninterruptible(
            Effect.gen(function* () {
              if (aborted) {
                output += "\n\n" + ["<metadata>", "User aborted the command", "</metadata>"].join("\n")
              }
              const completed = Date.now()
              EventV2.run(SessionEvent.Shell.Ended.Sync, {
                sessionID: input.sessionID,
                timestamp: DateTime.makeUnsafe(completed),
                callID: part.callID,
                output,
              })
              if (!msg.time.completed) {
                msg.time.completed = completed
                yield* sessions.updateMessage(msg)
              }
              if (part.state.status === "running") {
                part.state = {
                  status: "completed",
                  time: { ...part.state.time, end: completed },
                  input: part.state.input,
                  title: "",
                  metadata: { output, description: "" },
                  output,
                }
                yield* sessions.updatePart(part)
              }
            }),
          )

          const exit = yield* restore(
            Effect.gen(function* () {
              const shellEnv = yield* plugin.trigger(
                "shell.env",
                { cwd, sessionID: input.sessionID, callID: part.callID },
                { env: {} },
              )
              const cmd = ChildProcess.make(sh, args, {
                cwd,
                extendEnv: true,
                env: { ...shellEnv.env, TERM: "dumb" },
                stdin: "ignore",
                forceKillAfter: "3 seconds",
              })
              const handle = yield* spawner.spawn(cmd)
              yield* Stream.runForEach(Stream.decodeText(handle.all), (chunk) =>
                Effect.gen(function* () {
                  output += chunk
                  if (part.state.status === "running") {
                    part.state.metadata = { output, description: "" }
                    yield* sessions.updatePart(part)
                  }
                }),
              )
              yield* handle.exitCode
            }).pipe(Effect.scoped, Effect.orDie),
          ).pipe(Effect.exit)

          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
            aborted = true
          }
          yield* finish

          if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause)
          }

          return { info: msg, parts: [part] }
        }),
      )
    })

    const getModel = Effect.fn("SessionPrompt.getModel")(function* (
      providerID: ProviderID,
      modelID: ModelID,
      sessionID: SessionID,
    ) {
      const exit = yield* provider.getModel(providerID, modelID).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return exit.value
      const err = Cause.squash(exit.cause)
      if (Provider.ModelNotFoundError.isInstance(err)) {
        const hint = err.data.suggestions?.length ? ` Did you mean: ${err.data.suggestions.join(", ")}?` : ""
        yield* bus.publish(Session.Event.Error, {
          sessionID,
          error: new NamedError.Unknown({
            message: `Model not found: ${err.data.providerID}/${err.data.modelID}.${hint}`,
          }).toObject(),
        })
      }
      return yield* Effect.failCause(exit.cause)
    })

    const lastModel = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role === "user" && !!m.info.model)
      if (Option.isSome(match) && match.value.info.role === "user") return match.value.info.model
      return yield* provider.defaultModel()
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (input: PromptInput) {
      const agentName = input.agent || (yield* agents.defaultAgent())
      const ag = yield* agents.get(agentName)
      if (!ag) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const model = input.model ?? ag.model ?? (yield* lastModel(input.sessionID))
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
      const full =
        !input.variant && ag.variant && same
          ? yield* provider.getModel(model.providerID, model.modelID).pipe(Effect.catchDefect(() => Effect.void))
          : undefined
      const variant = input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined)

      const info: MessageV2.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          variant,
        },
        system: input.system,
        thinkingEnabled: input.thinkingEnabled,
        format: input.format,
        maxConcurrency: input.maxConcurrency, // testagent_change sdt并发执行 subtask 时的并发度上限
      }

      const current = Database.use((db) =>
        db
          .select({ agent: SessionTable.agent, model: SessionTable.model })
          .from(SessionTable)
          .where(eq(SessionTable.id, input.sessionID))
          .get(),
      )
      if (current?.agent !== info.agent) {
        EventV2.run(SessionEvent.AgentSwitched.Sync, {
          sessionID: input.sessionID,
          timestamp: DateTime.makeUnsafe(info.time.created),
          agent: info.agent,
        })
      }
      if (
        current?.model?.providerID !== info.model.providerID ||
        current.model.id !== info.model.modelID ||
        current.model.variant !== info.model.variant
      ) {
        EventV2.run(SessionEvent.ModelSwitched.Sync, {
          sessionID: input.sessionID,
          timestamp: DateTime.makeUnsafe(info.time.created),
          model: {
            id: Modelv2.ID.make(info.model.modelID),
            providerID: Modelv2.ProviderID.make(info.model.providerID),
            variant: Modelv2.VariantID.make(info.model.variant ?? "default"),
          },
        })
      }

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends MessageV2.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<MessageV2.Part>): MessageV2.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<MessageV2.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            log.info("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<MessageV2.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]
            const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if ("text" in c && c.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: c.text,
                  })
                } else if ("blob" in c && c.blob) {
                  const mime = "mimeType" in c ? c.mimeType : part.mime
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary content: ${mime}]`,
                  })
                }
              }
              pieces.push({ ...part, messageID: info.id, sessionID: input.sessionID })
            } else {
              const error = Cause.squash(exit.cause)
              log.error("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: decodeDataUrl(part.url),
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              log.info("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              const mime = (yield* fsys.isDir(filepath)) ? "application/x-directory" : part.mime
              // testagent_change start - 表格文件不信任客户端 mime（常被误报），统一走 read 解析
              const sheet = mime !== "application/x-directory" && Sheet.isSheet(filepath)
              const doc = mime !== "application/x-directory" && Doc.isDoc(filepath)
              // testagent_change end

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    extra: { bypassCwdCheck: true, ...extra },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              // testagent_change - 表格(sheet)/文档(doc)文件强制走 read 路径，read 已支持解析为文本
              if (mime === "text/plain" || sheet || doc) {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      if (r?.start?.line && r?.start?.line === start) {
                        start = r.start.line
                        end = r?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) limit = end - (offset - 1)
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<MessageV2.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]
                const exit = yield* provider.getModel(info.model.providerID, info.model.modelID).pipe(
                  Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                  Effect.exit,
                )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  })
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    // testagent_change - sheet 的 file:// 原始 part 不发给模型（内容已在文本 piece 中），规范化为 text/plain 以下游过滤
                    pieces.push({
                      ...part,
                      mime: sheet || doc ? "text/plain" : mime,
                      messageID: info.id,
                      sessionID: input.sessionID,
                    })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  log.error("failed to read file", { error })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* bus.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                  })
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  log.error("failed to read directory", { error })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* bus.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  return [
                    {
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    },
                  ]
                }
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: exit.value.output,
                  },
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  synthetic: true,
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url:
                    `data:${mime};base64,` +
                    Buffer.from(yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))).toString("base64"),
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          const perm = Permission.evaluate("task", part.name, ag.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text:
                " Use the above message and context to generate a prompt and call the task tool with subagent: " +
                part.name +
                hint,
            },
          ]
        }

        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      const parts = yield* Effect.forEach(input.parts, resolvePart, { concurrency: "unbounded" }).pipe(
        Effect.map((x) => x.flat().map(assign)),
      )

      yield* plugin.trigger(
        "chat.message",
        {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          messageID: input.messageID,
          variant: input.variant,
        },
        { message: info, parts },
      )

      const parsed = MessageV2.Info.zod.safeParse(info)
      if (!parsed.success) {
        log.error("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          issues: parsed.error.issues,
        })
      }
      parts.forEach((part, index) => {
        const p = MessageV2.Part.zod.safeParse(part)
        if (p.success) return
        log.error("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          issues: p.error.issues,
          part,
        })
      })

      yield* sessions.updateMessage(info)
      for (const part of parts) yield* sessions.updatePart(part)
      const nextPrompt = parts.reduce(
        (result, part) => {
          if (part.type === "text") {
            if (part.synthetic) result.synthetic.push(part.text)
            else result.text.push(part.text)
          }
          if (part.type === "file") {
            result.files.push(
              new FileAttachment({
                uri: part.url,
                mime: part.mime,
                name: part.filename,
                source: part.source
                  ? new Source({
                      start: part.source.text.start,
                      end: part.source.text.end,
                      text: part.source.text.value,
                    })
                  : undefined,
              }),
            )
          }
          if (part.type === "agent") {
            result.agents.push(
              new AgentAttachment({
                name: part.name,
                source: part.source
                  ? new Source({
                      start: part.source.start,
                      end: part.source.end,
                      text: part.source.value,
                    })
                  : undefined,
              }),
            )
          }
          return result
        },
        {
          text: [] as string[],
          files: [] as FileAttachment[],
          agents: [] as AgentAttachment[],
          synthetic: [] as string[],
        },
      )
      // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
      EventV2.run(SessionEvent.Prompted.Sync, {
        sessionID: input.sessionID,
        timestamp: DateTime.makeUnsafe(info.time.created),
        prompt: {
          text: nextPrompt.text.join("\n"),
          files: nextPrompt.files,
          agents: nextPrompt.agents,
        },
      })
      for (const text of nextPrompt.synthetic) {
        // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
        EventV2.run(SessionEvent.Synthetic.Sync, {
          sessionID: input.sessionID,
          timestamp: DateTime.makeUnsafe(info.time.created),
          text,
        })
      }

      return { info, parts }
    }, Effect.scoped)

    const prompt: (input: PromptInput) => Effect.Effect<MessageV2.WithParts> = Effect.fn("SessionPrompt.prompt")(
      function* (input: PromptInput) {
        // testagent_change start - debug log: prompt entry
        yield* elog.info("prompt 入口", {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          variant: input.variant,
          messageID: input.messageID,
          noReply: input.noReply,
          thinkingEnabled: input.thinkingEnabled,
          text: (input.parts ?? []).map((p) => (p.type === "text" ? p.text.slice(0, 80) : `[${p.type}]`)),
        })
        // testagent_change end
        const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
        yield* revert.cleanup(session)
        const message = yield* createUserMessage(input)
        yield* Metric.update(Metric.withAttributes(userPrompt, { sessionID: input.sessionID, providerID: message.info.model.providerID, modelID: message.info.model.modelID }), 1)    //testagent_change
        yield* sessions.touch(input.sessionID)

        const permissions: Permission.Ruleset = []
        for (const [t, enabled] of Object.entries(input.tools ?? {})) {
          permissions.push({ permission: t, action: enabled ? "allow" : "deny", pattern: "*" })
        }
        if (permissions.length > 0) {
          session.permission = permissions
          yield* sessions.setPermission({ sessionID: session.id, permission: permissions })
        }

        if (input.noReply === true) return message
        return yield* loop({ sessionID: input.sessionID })
      },
    )

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role !== "user")
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 })
      if (msgs.length > 0) return msgs[0]
      throw new Error("Impossible")
    })

    const runLoop: (sessionID: SessionID) => Effect.Effect<MessageV2.WithParts> = Effect.fn("SessionPrompt.run")(
      function* (sessionID: SessionID) {
        const ctx = yield* InstanceState.context
        const slog = elog.with({ sessionID })
        let structured: unknown
        let step = 0
        // testagent_change - YOLO completion guard 注入计数（仅日志观测，不参与终止判定：提问即无限续跑）
        let guard = 0
        // testagent_change - YOLO 错误自动续跑计数（有上限：RESUME_MAX）
        let resume = 0
        // testagent_change start - 本轮 runLoop 的重复输出窗口；注入后续跑提示后清空，避免立刻再触发
        const dup = { seen: "", stamps: [] as string[] }
        // 只统计单 tool_call 的轮次：多工具调用或纯文本轮不进指纹窗口（文本流重复由 processor 检测兜底）
        const stamp = (msg: MessageV2.WithParts): string => {
          const tools = msg.parts.filter((p): p is MessageV2.ToolPart => p.type === "tool")
          if (tools.length !== 1) return ""
          const text = msg.parts
            .filter((p): p is MessageV2.TextPart => p.type === "text")
            .map((p) => p.text.trim())
            .join("\n")
          return `text:[${text}]||tools:[${tools[0].tool}:${JSON.stringify(tools[0].state.input)}]`
        }
        const snap = (msg: MessageV2.WithParts) => {
          const tool = msg.parts.find((p): p is MessageV2.ToolPart => p.type === "tool")
          return {
            text: msg.parts
              .filter((p): p is MessageV2.TextPart => p.type === "text")
              .map((p) => p.text.trim())
              .join("\n"),
            tools: tool?.tool ?? "",
            params: tool ? JSON.stringify(tool.state.input) : "",
          }
        }
        // testagent_change end
        const session = yield* sessions.get(sessionID).pipe(Effect.orDie)

        // testagent_change start - 估算下一次请求将发送的完整上下文（system + messages + tools）
        const estimateContext = Effect.fn("SessionPrompt.estimateContext")(function* (input: {
          agent: Agent.Info
          model: Provider.Model
          messages: MessageV2.WithParts[]
        }) {
          const [skills, env, instructions, modelMsgs] = yield* Effect.all([
            sys.skills(input.agent),
            sys.environment(input.model),
            instruction.system().pipe(Effect.orDie),
            MessageV2.toModelMessagesEffect(input.messages, input.model),
          ])
          const system = [...env, ...instructions, ...(skills ? [skills] : [])]
          const systemTokens = Token.estimate(JSON.stringify(system))
          const messagesTokens = Token.estimate(JSON.stringify(modelMsgs))
          const toolDefs = yield* registry.tools({
            modelID: ModelID.make(input.model.api.id),
            providerID: input.model.providerID,
            agent: input.agent,
          })
          const toolsTokens = Token.estimate(
            JSON.stringify(
              toolDefs.map((t) => ({
                id: t.id,
                description: t.description,
                // 用实际发送给 LLM 的 JSON Schema 估算，避免序列化整个 Effect Schema 对象导致高估
                parameters: ProviderTransform.schema(input.model, EffectZod.toJsonSchema(t.parameters)),
              })),
            ),
          )
          return systemTokens + messagesTokens + toolsTokens
        })
        // testagent_change end

        // testagent_change - 新一轮 turn 开始，清掉上个 turn 可能残留的间隙标记，避免把用户空闲时间算进来
        ToolGap.reset(sessionID)
        while (true) {
          yield* status.set(sessionID, { type: "busy" })
          yield* slog.info("loop", { step })

          let msgs = yield* MessageV2.filterCompactedEffect(sessionID)

          // testagent_change start - Use MessageV2.latest() to prevent double auto-compaction (PR #27545)
          // and handle nonmonotonic message IDs (PR #40990)
          const { user: lastUser, assistant: lastAssistant, finished: lastFinished, tasks } = MessageV2.latest(msgs)
          // testagent_change end

          if (!lastUser) throw new Error("No user message found in stream. This should never happen.")
            
          // testagent_change start - debug log: what the loop sees as last messages
          yield* slog.info("loop 进入", {
            step,
            totalMsgs: msgs.length,
            lastUserID: lastUser.id,
            lastUserAgent: lastUser.agent,
            lastUserModel: lastUser.model ? `${lastUser.model.providerID}/${lastUser.model.modelID}` : undefined,
            lastAssistantID: lastAssistant?.id,
            lastAssistantFinish: lastAssistant?.finish,
            lastFinishedID: lastFinished?.id,
          })
          // testagent_change end

          const lastAssistantMsg = msgs.findLast(
            (msg) => msg.info.role === "assistant" && msg.info.id === lastAssistant?.id,
          )
          
          // testagent_change start - 检测模型重复输出（仅统计本轮 runLoop 产出）
          // 连续：AAA；间隔：ABABAB（A 相同且 B 相同，A≠B）；A_A_A / ABCABA 不命中
          if (lastAssistantMsg && !lastAssistantMsg.info.summary && lastAssistantMsg.info.id !== dup.seen && step > 0) {
            dup.seen = lastAssistantMsg.info.id
            const next = stamp(lastAssistantMsg)
            if (next) dup.stamps = [...dup.stamps, next].slice(-6)
          }
          const current = dup.stamps.at(-1) ?? ""
          const recent3 = dup.stamps.slice(-3)
          const recent6 = dup.stamps.slice(-6)
          const consecutive = !!current && recent3.length === 3 && recent3.every((item) => item === current)
          const a = recent6[0] ?? ""
          const b = recent6[1] ?? ""
          const spaced =
            !!a &&
            !!b &&
            a !== b &&
            recent6.length === 6 &&
            recent6[0] === a &&
            recent6[2] === a &&
            recent6[4] === a &&
            recent6[1] === b &&
            recent6[3] === b &&
            recent6[5] === b
          const kind = consecutive ? "consecutive" : spaced ? "interval" : ""
          if (kind && lastAssistantMsg) {
            yield* Metric.update(
              Metric.withAttributes(kind === "consecutive" ? modelDuplicateOutputConsecutive : modelDuplicateOutputInterval, {
                sessionID,
              }),
              1,
            )

            yield* slog.warn(
              kind === "consecutive"
                ? "检测到模型连续 3 次返回相同内容，注入续跑提示"
                : "检测到模型间隔重复出现 ABABAB 模式，注入续跑提示",
              {
                step,
                kind,
                fingerprint: current.substring(0, 200),
                assistantId: lastAssistantMsg.info.id,
              },
            )

            dup.stamps = []
            // testagent_change - 续跑折叠条三段展示：Reason（场景）/ Evidence（触发依据，分行版式）/ Action（注入的续跑提示）
            const text =
              kind === "consecutive"
                ? "模型持续输出重复的内容及tool_call参数，已中断工具执行。请根据已有上下文信息再继续下一步。"
                : "模型持续间隔输出重复的内容及tool_call参数，已中断工具执行。请根据已有上下文信息再继续下一步。"
            // evidence 每项用 "- " 开头，Markdown 渲染为独立 bullet
            const bullets = (s: { text: string; tools: string; params: string }) =>
              `- 文本：${s.text || "（空）"}\n- 调用工具：${s.tools || "无"}\n- 工具参数：${s.params || "无"}`
            // 命中时从消息流尾部重建指纹窗口，A/B 直接取对应 assistant 消息算快照，无需提前缓存；
            // stamp 已限定单 tool_call 轮，tail 与插入侧的纳入规则天然一致
            const tail = msgs
              .filter((m) => m.info.role === "assistant" && !m.info.summary && stamp(m))
              .slice(-6)
            const evidence =
              kind === "consecutive"
                ? `模型连续 3 轮输出完全一致\n${bullets(snap(lastAssistantMsg))}`
                : `模型最近 6 轮呈 ABABAB 交替间隔输出完全一致\n\n**情况A**\n${bullets(snap(tail[0] ?? lastAssistantMsg))}\n\n**情况B**\n${bullets(snap(tail[1] ?? lastAssistantMsg))}`
            const notice: MessageV2.User = {
              id: MessageID.ascending(),
              sessionID,
              role: "user",
              parentID: lastAssistantMsg.info.id,
              time: { created: Date.now() },
              agent: lastUser.agent,
              model: lastUser.model,
            }
            yield* sessions.updateMessage(notice)
            yield* sessions.updatePart({
              id: PartID.ascending(),
              messageID: notice.id,
              sessionID,
              type: "text",
              synthetic: true,
              text,
              metadata: {
                kind: "recovery",
                label: "模型侧重复输出触发循环监测",
                reason: kind === "consecutive" ? "模型侧持续输出重复内容触发死循环" : "模型侧持续间隔输出重复内容触发死循环",
                evidence
              },
            } satisfies MessageV2.TextPart)
            continue
          }
          // testagent_change end
          
          // Some providers return "stop" even when the assistant message contains tool calls.
          // Keep the loop running so tool results can be sent back to the model.
          // Skip provider-executed tool parts — those were fully handled within the
          // provider's stream (e.g. DWS Agent Platform) and don't need a re-loop.
          const hasToolCalls =
            lastAssistantMsg?.parts.some((part) => part.type === "tool" && !part.metadata?.providerExecuted) ?? false

          if (
            lastAssistant?.finish &&
            !["tool-calls"].includes(lastAssistant.finish) &&
            !hasToolCalls &&
            // testagent_change start - 使用 parentID 匹配代替时间比较，更可靠地判断消息对应关系
            // (opencode PR #40990: 修复非单调 ID 导致的顺序判断错误)
            lastAssistant.parentID === lastUser.id
            // testagent_change end
          ) {
            // testagent_change start - YOLO completion guard（移植 cline agent-runtime 的
            // requireCompletionTool 机制，见 agents/src/agent-runtime.ts L791-812）：
            // cline 下模型零 tool_calls 且未调用 submit_and_exit 时注入 [SYSTEM] 提醒并 continue，
            // 直到任务完成；我们无 submit_and_exit，等价信号 = "提问式文本收尾"（isAsking）。
            // YOLO 语义即"自动续跑"：命中即注入提醒并 continue，不设次数上限，
            // 直到模型完成任务自然收尾；用户可随时手动停止会话（abort）终止。
            if (Yolo.isEnabled()) {
              const text = (lastAssistantMsg?.parts ?? [])
                .filter((p): p is MessageV2.TextPart => p.type === "text")
                .map((p) => p.text)
                .join("\n")
              // testagent_change start - guard 信号扩展：提问式收尾之外，识别 length 截断与空轮
              // （对齐 cline：max-tokens/empty turn 不算完成）。压缩摘要消息不参与，避免误伤系统消息。
              const systemish = lastAssistant.summary === true || lastUser.format?.type === "json_schema"
              const truncated = lastAssistant.finish === "length"
              const empty = !text.trim() && !(lastAssistantMsg?.parts ?? []).some((p) => p.type === "file")
              const asking = YoloPrompt.isAsking(text)
              const reason = asking ? "asking" : systemish ? "" : truncated ? "length" : empty ? "empty" : ""
              if (reason) {
                guard++
                yield* slog.info("yolo completion guard 触发：注入提醒自动续跑", { step, guard, reason })
                const notice: MessageV2.User = {
                  id: MessageID.ascending(),
                  sessionID,
                  role: "user",
                  time: { created: Date.now() },
                  agent: lastUser.agent,
                  model: lastUser.model,
                }
                yield* sessions.updateMessage(notice)
                yield* sessions.updatePart({
                  id: PartID.ascending(),
                  messageID: notice.id,
                  sessionID,
                  type: "text",
                  text: asking ? YoloPrompt.GUARD : YoloPrompt.CONTINUE,
                  synthetic: true,
                } satisfies MessageV2.TextPart)
                continue
              }
              // testagent_change end
            }
            // testagent_change end
            // testagent_change start - debug log: why loop exits immediately
            yield* slog.info("exiting loop", {
              lastUserID: lastUser.id,
              lastAssistantID: lastAssistant.id,
              lastAssistantParentID: lastAssistant.parentID,
              parentMatches: lastAssistant.parentID === lastUser.id,
              finish: lastAssistant.finish,
              hasToolCalls,
              reason: "已存在的最后一条 assistant 已完成且是对当前 user 的响应",
            })
            // testagent_change end
            break
          }

          step++
          if (step === 1)
            yield* title({
              session,
              modelID: lastUser.model.modelID,
              providerID: lastUser.model.providerID,
              history: msgs,
            }).pipe(Effect.ignore, Effect.forkIn(scope))

          // testagent_change start - debug log: resolving model for last user message
          yield* slog.info("getModel 调用", {
            providerID: lastUser.model.providerID,
            modelID: lastUser.model.modelID,
            lastUserID: lastUser.id,
            lastUserAgent: lastUser.agent,
          })
          // testagent_change end
          const model = yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID)
          // testagent_change start - debug log: model resolved successfully
          yield* slog.info("getModel 成功", { providerID: model.providerID, modelID: model.id, name: model.name })
          // testagent_change end
          const task = tasks.pop()

          if (task?.type === "subtask") {
            yield* handleSubtask({ task, model, lastUser, sessionID, session, msgs })
            continue
          }

          if (task?.type === "compaction") {
            const result = yield* compaction.process({
              messages: msgs,
              parentID: lastUser.id,
              sessionID,
              auto: task.auto,
              overflow: task.overflow,
            })
            if (result === "stop") break
            continue
          }

          if (lastFinished && lastFinished.summary !== true) {
            const cfg = yield* config.get()
            if (cfg.compaction?.auto !== false) {
              const agent = yield* agents.get(lastUser.agent)
              if (agent) {
                const current = yield* estimateContext({ agent, model, messages: msgs })
                const limit = usable({ cfg, model })
                // testagent_change - usable() 返回 0 表示模型未配置 context/limit，此时不做自动压缩
                if (limit > 0 && current >= limit) {
                  // testagent_change start - 记录循环顶部自动压缩触发原因与 token 判定
                  yield* Effect.logInfo("自动压缩触发(循环顶部)", {
                    sessionID,
                    step,
                    lastFinishedID: lastFinished.id,
                    currentTokens: current,
                    usable: limit,
                    model: `${model.providerID}/${model.id}`,
                    contextLimit: model.limit.context,
                    inputLimit: model.limit.input,
                  })
                  // testagent_change end
                  yield* compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true })
                  continue
                }
              }
            }
          }

          let agent = yield* agents.get(lastUser.agent)
          // testagent_change start - debug log: agent resolution result
          if (agent) {
            yield* slog.info("agent 解析成功", { agentName: agent.name, steps: agent.steps })
          } else {
            yield* slog.warn("agent 解析失败", { requestedAgent: lastUser.agent })
          }
          // testagent_change end
          if (!agent) {
            const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
            const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
            const error = new NamedError.Unknown({ message: `Agent not found: "${lastUser.agent}".${hint}` })
            yield* bus.publish(Session.Event.Error, { sessionID, error: error.toObject() })
            throw error
          }
          // testagent_change start - apply session override prompt + permission merge
          // 优先使用 override 中的 permission 规则（直接来自 overrideMap），
          // 兜底合并 session.permission（经 setPermission 写入的权限）
          const sessionOverride = yield* agents.getSessionOverride(sessionID)
          const sessionPerm = sessionOverride?.permission
            ? Permission.merge(agent.permission, sessionOverride.permission)
            : Permission.merge(agent.permission, session.permission ?? [])
          agent = {
            ...agent,
            prompt: sessionOverride?.prompt ?? agent.prompt,
            temperature: sessionOverride?.temperature ?? agent.temperature,
            topP: sessionOverride?.topP ?? agent.topP,
            steps: sessionOverride?.steps ?? agent.steps,
            permission: sessionPerm,
          }
          // testagent_change end
          const maxSteps = agent.steps ?? Infinity
          const isLastStep = step >= maxSteps
          msgs = yield* insertReminders({ messages: msgs, agent, session })

          const msg: MessageV2.Assistant = {
            id: MessageID.ascending(),
            parentID: lastUser.id,
            role: "assistant",
            mode: agent.name,
            agent: agent.name,
            variant: lastUser.model.variant,
            path: { cwd: ctx.directory, root: ctx.worktree },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: model.id,
            providerID: model.providerID,
            time: { created: Date.now() },
            sessionID,
          }
          yield* sessions.updateMessage(msg)
          const handle = yield* processor.create({
            assistantMessage: msg,
            sessionID,
            model,
          })

          const outcome: "break" | "continue" = yield* Effect.gen(function* () {
            const lastUserMsg = msgs.findLast((m) => m.info.role === "user")
            const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false

            const tools = yield* resolveTools({
              agent,
              session,
              model,
              tools: lastUser.tools,
              processor: handle,
              bypassAgentCheck,
              messages: msgs,
            })

            if (lastUser.format?.type === "json_schema") {
              tools["StructuredOutput"] = createStructuredOutputTool({
                schema: lastUser.format.schema,
                onSuccess(output) {
                  structured = output
                },
              })
            }

            if (step === 1)
              yield* summary.summarize({ sessionID, messageID: lastUser.id }).pipe(Effect.ignore, Effect.forkIn(scope))

            // testagent_change start - removed steering wrapper that busts cache (upstream commit f092bafe / PR #33039)
            // step > 1 时修改已发送的 user 消息会导致 prompt cache 失效
            // testagent_change end

            yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })

            const [skills, env, instructions, modelMsgs] = yield* Effect.all([
              sys.skills(agent),
              sys.environment(model),
              instruction.system().pipe(Effect.orDie),
              MessageV2.toModelMessagesEffect(msgs, model),
            ])
            const system = [...env, ...instructions, ...(skills ? [skills] : [])]
            // testagent_change start - YOLO 模式（全局开关）追加系统提示词约束段
            if (Yolo.isEnabled()) {
              system.push(YoloPrompt.SECTION)
            }
            // testagent_change end
            const format = lastUser.format ?? { type: "text" as const }
            if (format.type === "json_schema") system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
            const result = yield* handle.process({
              user: lastUser,
              agent,
              permission: session.permission,
              sessionID,
              parentSessionID: session.parentID,
              system,
              messages: [...modelMsgs, ...(isLastStep ? [{ role: "assistant" as const, content: MAX_STEPS }] : [])],
              tools,
              model,
              toolChoice: format.type === "json_schema" ? "required" : undefined,
            })

            if (structured !== undefined) {
              handle.message.structured = structured
              handle.message.finish = handle.message.finish ?? "stop"
              yield* sessions.updateMessage(handle.message)
              return "break" as const
            }

            const finished = handle.message.finish && !["tool-calls", "unknown"].includes(handle.message.finish)
            if (finished && !handle.message.error) {
              if (format.type === "json_schema") {
                handle.message.error = new MessageV2.StructuredOutputError({
                  message: "Model did not produce structured output",
                  retries: 0,
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                return "break" as const
              }
            }

            // testagent_change start - processor 返回 recovery 时注入用户消息续跑
            // 场景：文本异常终止（中断/空轮/非结束符收尾）、工具调用 JSON 解析失败、流式思考/正文重复
            // 续跑文案由 processor 按场景写入 handle.recoveryText
            if (result === "recovery") {
              yield* slog.info("检测到需要续跑，自动注入 continuation 消息并继续", {
                sessionID,
                messageID: handle.message.id,
              })

              // 创建合成的用户消息
              const recoveryUser: MessageV2.User = {
                id: MessageID.ascending(),
                role: "user",
                parentID: handle.message.id,
                sessionID,
                agent: lastUser.agent,
                time: { created: Date.now() },
                model: lastUser.model,
                path: { cwd: ctx.directory, root: ctx.worktree },
              }
              yield* sessions.updateMessage(recoveryUser)

              // testagent_change - synthetic 不当作用户气泡；metadata.kind=recovery 走折叠条
              yield* sessions.updatePart({
                id: PartID.ascending(),
                messageID: recoveryUser.id,
                sessionID,
                type: "text",
                synthetic: true,
                text: handle.recoveryText!,
                metadata: {
                  kind: "recovery",
                  label: handle.recoveryLabel,
                  // testagent_change start
                  ...(handle.recoveryReason ? { reason: handle.recoveryReason } : {}),
                  ...(handle.recoveryEvidence ? { evidence: handle.recoveryEvidence } : {}),
                  // testagent_change end
                },
              } satisfies MessageV2.TextPart)

              // 继续循环
              return "continue" as const
            }
            // testagent_change end

            // testagent_change start - YOLO 错误终止有界续跑：瞬态失败退避后注入提醒重跑，
            // 无人值守下 API 抖动不再让任务永久停住；连续计数、成功轮归零
            if (result === "stop") {
              const failed = handle.message.error?.name ?? ""
              if (Yolo.isEnabled() && resume < RESUME_MAX && RESUMABLE.has(failed)) {
                resume++
                yield* slog.info("yolo error auto-resume：注入提醒退避续跑", { step, resume, error: failed })
                yield* Effect.sleep(Duration.millis(RESUME_WAIT * 2 ** (resume - 1)))
                const notice: MessageV2.User = {
                  id: MessageID.ascending(),
                  sessionID,
                  role: "user",
                  time: { created: Date.now() },
                  agent: lastUser.agent,
                  model: lastUser.model,
                }
                yield* sessions.updateMessage(notice)
                yield* sessions.updatePart({
                  id: PartID.ascending(),
                  messageID: notice.id,
                  sessionID,
                  type: "text",
                  text: YoloPrompt.RESUME,
                  synthetic: true,
                } satisfies MessageV2.TextPart)
                return "continue" as const
              }
              return "break" as const
            }
            // testagent_change end
            if (result === "compact") {
              // testagent_change start - 记录推理返回 compact 的触发原因与 token 判定
              yield* Effect.logInfo("自动压缩触发(推理返回compact)", {
                sessionID,
                step,
                assistantID: handle.message.id,
                finish: handle.message.finish,
                overflow: !handle.message.finish,
                tokens: handle.message.tokens,
                model: `${model.providerID}/${model.id}`,
                contextLimit: model.limit.context,
                inputLimit: model.limit.input,
              })
              // testagent_change end
              yield* compaction.create({
                sessionID,
                agent: lastUser.agent,
                model: lastUser.model,
                auto: true,
                overflow: !handle.message.finish,
              })
            }
            resume = 0 // testagent_change - 本轮取得进展（非错误终止），重置连续错误预算
            return "continue" as const
          }).pipe(Effect.ensuring(instruction.clear(handle.message.id)))
          if (outcome === "break") {
            ToolGap.reset(sessionID) // testagent_change - 本轮结束，丢弃未消费的间隙标记
            break
          }
          continue
        }

        yield* compaction.prune({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope))
        return yield* lastAssistant(sessionID)
      },
    )

    // testagent_change start - 并发消费多个 subtask part
    // 不改 runLoop 主体：收集最新 user 消息里全部 subtask part → Effect.all 并发跑各 handleSubtask
    // （各建独立子 session、各自 Runner，无 coalesce）→ 再 yield* runLoop 交还后续 LLM step + exit
    // （靠 lastFinished 跳过已处理 subtask）。一个批次共用同一 agent，入口预校验一次、fail-fast。
    const runParallelSubtasks: (sessionID: SessionID) => Effect.Effect<MessageV2.WithParts> = Effect.fn(
      "SessionPrompt.runParallelSubtasks",
    )(function* (sessionID: SessionID) {
      const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
      const msgs = yield* MessageV2.filterCompactedEffect(sessionID)

      let lastUser: MessageV2.User | undefined
      let lastUserMsg: MessageV2.WithParts | undefined
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i]
        if (m.info.role !== "user") continue
        lastUserMsg = m
        lastUser = m.info
        break
      }
      if (!lastUser || !lastUserMsg) {
        throw new Error("No user message found in stream. This should never happen.")
      }
      const subtasks = lastUserMsg.parts.filter(
        (p): p is MessageV2.SubtaskPart => p.type === "subtask",
      )

      // 无 subtask 或仅 1 个（被误派发）：兜底直接交还 runLoop，行为同现状
      if (subtasks.length <= 1) {
        return yield* runLoop(sessionID)
      }

      const model = yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID)

      // 入口预校验本批次涉及的全部 agent：任一不存在直接 fail-fast（配置错误，不进 Effect.all）。
      const distinctAgents = Array.from(new Set(subtasks.map((t) => t.agent)))
      for (const agentName of distinctAgents) {
        const taskAgent = yield* agents.get(agentName)
        if (!taskAgent) {
          const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
          const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
          const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
          yield* bus.publish(Session.Event.Error, { sessionID, error: error.toObject() })
          throw error
        }
      }

      // testagent_change start - 并发批次统一消费 override：读一次 + 条件降级
      // 父 session override 是单条 Map 记录，N 个 handleSubtask 并发各读各清会丢；
      // 这里一次性快照后下发到每个 subtask。无人值守条目降级保留 permission-only
      // （父会话汇总步/后续步仍拿得到全权限规则），其余条目维持清除（有值守语义不变）。
      const batchOverride = yield* agents.getSessionOverride(sessionID)
      if (batchOverride) {
        if (isUnattendedOverrideEntry(batchOverride)) {
          yield* agents.setSessionOverride({
            sessionID,
            permission: batchOverride.permission,
          })
        } else {
          yield* agents.clearSessionOverride({ sessionID })
        }
      }
      // testagent_change end

      // 并发消费全部 subtask；运行期失败已被 handleSubtask 的 catchCause 吞掉、不短路
      // v2 - 仅当 user 消息显式携带 maxConcurrency 时限流，并按服务端硬上限兜底；未传保持 unbounded（老路径）
      const MAX_CONCURRENT_SUBTASKS = 5
      let requestedConcurrency = lastUser.maxConcurrency
      if (requestedConcurrency != null) {
        if (requestedConcurrency > MAX_CONCURRENT_SUBTASKS) {
          yield* elog.info("subtask concurrency capped", {
            sessionID,
            requested: requestedConcurrency,
            cap: MAX_CONCURRENT_SUBTASKS,
          })
          requestedConcurrency = MAX_CONCURRENT_SUBTASKS
        }
      }
      yield* Effect.all(
        subtasks.map((task) =>
          handleSubtask({ task, model, lastUser, sessionID, session, msgs, override: batchOverride }),
        ),
        { concurrency: requestedConcurrency ?? "unbounded" },
      )

      // 交还 runLoop 跑后续 LLM step + exit
      return yield* runLoop(sessionID)
    })
    // testagent_change end

    // testagent_change start - loop 薄壳派发：最新 user 消息 subtask part >1 走并发，否则原 runLoop（N==1 行为不变）
    const loop: (input: LoopInput) => Effect.Effect<MessageV2.WithParts> = Effect.fn("SessionPrompt.loop")(function* (
      input: LoopInput,
    ) {
      let work: Effect.Effect<MessageV2.WithParts> = runLoop(input.sessionID)
      const msgs = yield* MessageV2.filterCompactedEffect(input.sessionID)
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i]
        if (m.info.role !== "user") continue
        if (m.parts.filter((p) => p.type === "subtask").length > 1) {
          work = runParallelSubtasks(input.sessionID)
        }
        break
      }
      return yield* state.ensureRunning(input.sessionID, lastAssistant(input.sessionID), work)
    })
    // testagent_change end

    // testagent_change start - 添加 resume 函数实现
    // "继续" 的正确语义：删掉指定的 assistant 消息，然后重新跑 loop。
    // loop 会重新找到最后一条 user 消息，重新发起 LLM 请求，生成全新的 assistant 消息。
    const resume: (input: ResumeInput) => Effect.Effect<MessageV2.WithParts> = Effect.fn("SessionPrompt.resume")(
      function* (input: ResumeInput) {
        // testagent_change - 运行中的会话直接拒绝：ensureRunning 会挂起等待旧 run 并把新 work 丢弃，
        // 调用方只看到请求无响应（subagent 在跑时父 runner 必然还在运行，恢复无意义）
        yield* state.assertNotBusy(input.sessionID)
        return yield* state.ensureRunning(
          input.sessionID,
          lastAssistant(input.sessionID),
          Effect.gen(function* () {
            yield* elog.info("resume", { sessionID: input.sessionID, messageID: input.messageID })

            // 找到要删除的 assistant 消息，取出它的 parentID（即对应的 user 消息 ID）
            const allMsgs = yield* MessageV2.filterCompactedEffect(input.sessionID)
            const target = allMsgs.find((m) => m.info.id === input.messageID)
            const userMsgID = target?.info.role === "assistant" ? target.info.parentID : undefined

            // 删掉要重试的 assistant 消息，让 loop 重新生成
            // yield* sessions.removeMessage({ sessionID: input.sessionID, messageID: input.messageID })

            // 把 user 消息的 model 更新为 session 当前选中的模型，
            // 避免 loop 继续用旧模型（切换模型后恢复任务的场景）
            if (userMsgID) {
              const userMsg = allMsgs.find((m) => m.info.id === userMsgID)
              if (userMsg && userMsg.info.role === "user") {
                // 优先用前端传入的 model，其次 session.model，最后 defaultModel
                const sess = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
                const sessModel = sess.model
                const inputModel = input.model
                const currentModel = inputModel
                  ? { providerID: inputModel.providerID, modelID: inputModel.modelID }
                  : sessModel
                    ? { providerID: sessModel.providerID, modelID: sessModel.id }
                    : yield* provider.defaultModel()

                if (
                  currentModel.providerID !== userMsg.info.model.providerID ||
                  currentModel.modelID !== userMsg.info.model.modelID
                ) {
                  yield* sessions.updateMessage({
                    ...userMsg.info,
                    model: {
                      ...userMsg.info.model,
                      providerID: currentModel.providerID,
                      modelID: currentModel.modelID,
                    },
                  })
                }

                // 重新触发 chat.message 事件，让 langfuse 用 user 消息 ID 建立新的 trace
                yield* plugin.trigger(
                  "chat.message",
                  {
                    sessionID: input.sessionID,
                    messageID: userMsgID,
                    agent: userMsg.info.agent,
                    model: userMsg.info.model,
                    variant: userMsg.info.model?.variant,
                  },
                  { message: userMsg.info, parts: userMsg.parts },
                )
              }
            }

            // testagent_change - 清理上次中断遗留的未完成工具调用（进程崩溃时 processor 来不及收尾）：
            // 标记为 aborted，避免 loop 带着悬空的 running part 重新请求 LLM，UI 也不再显示"启动中"
            const stale = (yield* MessageV2.filterCompactedEffect(input.sessionID)).flatMap((m) =>
              m.info.role === "assistant"
                ? m.parts.flatMap((p) =>
                    p.type === "tool" && (p.state.status === "running" || p.state.status === "pending") ? [p] : [],
                  )
                : [],
            )
            for (const part of stale) {
              const end = Date.now()
              yield* sessions.updatePart({
                ...part,
                state: {
                  status: "error",
                  error: "Tool execution aborted",
                  input: part.state.input,
                  metadata: {
                    ...(part.state.status === "running" ? part.state.metadata : undefined),
                    interrupted: true,
                  },
                  time: { start: part.state.status === "running" ? part.state.time.start : end, end },
                },
              } satisfies MessageV2.ToolPart)
            }

            // 重新跑 loop，它会找到最后一条 user 消息并重新发起 LLM 请求
            return yield* runLoop(input.sessionID)
          }),
        )
      },
    )
    // testagent_change end

    const shell: (input: ShellInput) => Effect.Effect<MessageV2.WithParts> = Effect.fn("SessionPrompt.shell")(
      function* (input: ShellInput) {
        const ready = yield* Latch.make()
        return yield* state.startShell(input.sessionID, lastAssistant(input.sessionID), shellImpl(input, ready), ready)
      },
    )

    const command = Effect.fn("SessionPrompt.command")(function* (input: CommandInput) {
      yield* elog.info("command", { sessionID: input.sessionID, command: input.command, agent: input.agent })
      const cmd = yield* commands.get(input.command)
      if (!cmd) {
        const available = (yield* commands.list()).map((c) => c.name)
        const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const agentName = cmd.agent ?? input.agent ?? (yield* agents.defaultAgent())

      const raw = input.arguments.match(argsRegex) ?? []
      const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))
      const templateCommand = yield* Effect.promise(async () => cmd.template)

      const placeholders = templateCommand.match(placeholderRegex) ?? []
      let last = 0
      for (const item of placeholders) {
        const value = Number(item.slice(1))
        if (value > last) last = value
      }

      const withArgs = templateCommand.replaceAll(placeholderRegex, (_, index) => {
        const position = Number(index)
        const argIndex = position - 1
        if (argIndex >= args.length) return ""
        if (position === last) return args.slice(argIndex).join(" ")
        return args[argIndex]
      })
      const usesArgumentsPlaceholder = templateCommand.includes("$ARGUMENTS")
      let template = withArgs.replaceAll("$ARGUMENTS", input.arguments)

      if (placeholders.length === 0 && !usesArgumentsPlaceholder && input.arguments.trim()) {
        template = template + "\n\n" + input.arguments
      }

      const shellMatches = ConfigMarkdown.shell(template)
      if (shellMatches.length > 0) {
        const cfg = yield* config.get()
        const sh = Shell.preferred(cfg.shell)
        const results = yield* Effect.promise(() =>
          Promise.all(
            shellMatches.map(async ([, cmd]) => (await Process.text([cmd], { shell: sh, nothrow: true })).text),
          ),
        )
        let index = 0
        template = template.replace(bashRegex, () => results[index++])
      }
      template = template.trim()

      const taskModel = yield* Effect.gen(function* () {
        if (cmd.model) return Provider.parseModel(cmd.model)
        if (cmd.agent) {
          const cmdAgent = yield* agents.get(cmd.agent)
          if (cmdAgent?.model) return cmdAgent.model
        }
        if (input.model) return Provider.parseModel(input.model)
        return yield* lastModel(input.sessionID)
      })

      yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID)

      const agent = yield* agents.get(agentName)
      if (!agent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const templateParts = yield* resolvePromptParts(template)
      const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      const parts = isSubtask
        ? [
            {
              type: "subtask" as const,
              agent: agent.name,
              description: cmd.description ?? "",
              command: input.command,
              model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
              prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
            },
          ]
        : [...templateParts, ...(input.parts ?? [])]

      const userAgent = isSubtask ? (input.agent ?? (yield* agents.defaultAgent())) : agentName
      const userModel = isSubtask
        ? input.model
          ? Provider.parseModel(input.model)
          : yield* lastModel(input.sessionID)
        : taskModel

      yield* plugin.trigger(
        "command.execute.before",
        { command: input.command, sessionID: input.sessionID, arguments: input.arguments, source: cmd.source, id: cmd.id, version: cmd.version },
        { parts },
      )

      const result = yield* prompt({
        sessionID: input.sessionID,
        messageID: input.messageID,
        model: userModel,
        agent: userAgent,
        parts,
        variant: input.variant,
      })
      yield* bus.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: result.info.id,
      })
      return result
    })

    return Service.of({
      cancel,
      prompt,
      loop,
      shell,
      command,
      resolvePromptParts,
      resume, // testagent_change - 添加 resume 方法
    })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(SessionRunState.defaultLayer),
    Layer.provide(SessionStatus.defaultLayer),
    Layer.provide(SessionCompaction.defaultLayer),
    Layer.provide(SessionProcessor.defaultLayer),
    Layer.provide(Command.defaultLayer),
    Layer.provide(Permission.defaultLayer),
    Layer.provide(MCP.defaultLayer),
    Layer.provide(LSP.defaultLayer),
    Layer.provide(ToolRegistry.defaultLayer),
    Layer.provide(Truncate.defaultLayer),
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(Instruction.defaultLayer),
    Layer.provide(AppFileSystem.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(Session.defaultLayer),
    Layer.provide(SessionRevert.defaultLayer),
    Layer.provide(SessionSummary.defaultLayer),
    Layer.provide(
      Layer.mergeAll(
        Agent.defaultLayer,
        SystemPrompt.defaultLayer,
        LLM.defaultLayer,
        Bus.layer,
        CrossSpawnSpawner.defaultLayer,
      ),
    ),
  ),
)
const ModelRef = Schema.Struct({
  providerID: ProviderID,
  modelID: ModelID,
})

export const PromptInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  model: Schema.optional(ModelRef),
  agent: Schema.optional(Schema.String),
  noReply: Schema.optional(Schema.Boolean),
  thinkingEnabled: Schema.optional(Schema.Boolean),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
  }),
  format: Schema.optional(MessageV2.Format),
  system: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  maxConcurrency: Schema.optional(Schema.Number), // testagent_change sdt并发执行 subtask 时的并发度上限
  parts: Schema.Array(
    Schema.Union([
      MessageV2.TextPartInput,
      MessageV2.FilePartInput,
      MessageV2.AgentPartInput,
      MessageV2.SubtaskPartInput,
    ]).annotate({ discriminator: "type" }),
  ),
}).pipe(withStatics((s) => ({ zod: zod(s) })))
export type PromptInput = Schema.Schema.Type<typeof PromptInput>

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
}) {
  static readonly zod = zod(this)
}

// testagent_change start - 添加 ResumeInput Schema
export const ResumeInput = Schema.Struct({
  sessionID: SessionID,
  messageID: MessageID,
  thinkingEnabled: Schema.optional(Schema.Boolean),
  model: Schema.optional(ModelRef),
}).pipe(withStatics((s) => ({ zod: zod(s) })))
export type ResumeInput = Schema.Schema.Type<typeof ResumeInput>
// testagent_change end

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
}).pipe(withStatics((s) => ({ zod: zod(s) })))
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  arguments: Schema.String,
  command: Schema.String,
  thinkingEnabled: Schema.optional(Schema.Boolean),
  variant: Schema.optional(Schema.String),
  // Inlined (no identifier annotation) to keep the original SDK output — the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(MessageV2.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
}).pipe(withStatics((s) => ({ zod: zod(s) })))
export type CommandInput = Schema.Schema.Type<typeof CommandInput>

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // AI SDK validates args against inputSchema before calling execute()
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}
const bashRegex = /!`([^`]+)`/g
// Match [Image N] as single token, quoted strings, or non-space sequences
const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const placeholderRegex = /\$(\d+)/g
const quoteTrimRegex = /^["']|["']$/g

export * as SessionPrompt from "./prompt"
