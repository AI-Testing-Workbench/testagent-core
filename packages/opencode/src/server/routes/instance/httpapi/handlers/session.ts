import * as InstanceState from "@/effect/instance-state"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { Command } from "@/command"
import { Permission } from "@/permission"
import { PermissionID } from "@/permission/schema"
import { Question } from "@/question" // testagent_change - 停止会话时清理挂起的提问
import { SessionShare } from "@/share/session"
import { Session } from "@/session/session"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { Todo } from "@/session/todo"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { cancelTree } from "@/testagent/cancel" // testagent_change - 停止 subagent 的 tree 取消编排
import { clearPermissions, clearQuestions } from "@/testagent/requests" // testagent_change - 清理挂起的人机交互请求
import { SessionArchive } from "@/session/archive" // testagent_change
import { NotFoundError } from "@/storage/storage"
import { NamedError } from "@opencode-ai/core/util/error"
import { SessionReplay } from "@/testagent/session-replay"
import * as Log from "@opencode-ai/core/util/log" // testagent_change
import { ReplayScript } from "@/testagent/replay-script" // testagent_change
import { Cause, Effect, Option, Schema, Scope } from "effect"
import * as Stream from "effect/Stream"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder, HttpApiError, HttpApiSchema } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import {
  CommandPayload,
  DiffQuery,
  ExportQuery, // testagent_change
  ForkPayload,
  InitPayload,
  ListQuery,
  MessagesQuery,
  PermissionResponsePayload,
  PromptPayload,
  ResumePayload, // testagent_change - 添加 ResumePayload
  ReplayPayload, // testagent_change
  MaterializePayload, // testagent_change
  RevertPayload,
  ShellPayload,
  SummarizePayload,
  UpdatePayload,
} from "../groups/session"
import * as SessionError from "./session-errors"

const log = Log.create({ service: "server.session" }) // testagent_change

export const sessionHandlers = HttpApiBuilder.group(InstanceHttpApi, "session", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const shareSvc = yield* SessionShare.Service
    const promptSvc = yield* SessionPrompt.Service
    const revertSvc = yield* SessionRevert.Service
    const compactSvc = yield* SessionCompaction.Service
    const runState = yield* SessionRunState.Service
    const agentSvc = yield* Agent.Service
    const permissionSvc = yield* Permission.Service
    const questionSvc = yield* Question.Service // testagent_change - 停止会话时清理挂起的提问
    const statusSvc = yield* SessionStatus.Service
    const todoSvc = yield* Todo.Service
    const summary = yield* SessionSummary.Service
    const replaySvc = yield* SessionReplay.Service
    const bus = yield* Bus.Service
    const scope = yield* Scope.Scope

    const list = Effect.fn("SessionHttpApi.list")(function* (ctx: { query: typeof ListQuery.Type }) {
      return yield* session.list({
        directory: ctx.query.scope === "project" ? undefined : ctx.query.directory,
        scope: ctx.query.scope,
        path: ctx.query.path,
        roots: ctx.query.roots,
        start: ctx.query.start,
        search: ctx.query.search,
        limit: ctx.query.limit,
      })
    })

    const status = Effect.fn("SessionHttpApi.status")(function* () {
      return Object.fromEntries(yield* statusSvc.list())
    })

    const get = Effect.fn("SessionHttpApi.get")(function* (ctx: { params: { sessionID: SessionID } }) {
      return yield* SessionError.mapStorageNotFound(session.get(ctx.params.sessionID))
    })

    // testagent_change start - share archive operations and map fork validation errors at the HTTP boundary
    const exportArchive = Effect.fn("SessionHttpApi.exportArchive")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof ExportQuery.Type
    }) {
      return yield* SessionError.mapStorageNotFound(
        SessionArchive.exportSession({
          session,
          sessionID: ctx.params.sessionID,
          sanitize: ctx.query.sanitize,
        }),
      )
    })

    const importArchive = Effect.fn("SessionHttpApi.importArchive")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SessionArchive.Archive.Type
    }) {
      if (ctx.params.sessionID !== ctx.payload.info.id) return yield* new HttpApiError.BadRequest({})
      const instance = yield* InstanceState.context
      const sessionID = yield* SessionArchive.importSession({
        archive: ctx.payload,
        projectID: instance.project.id,
      })
      return {
        sourceSessionID: ctx.params.sessionID,
        sessionID,
        forked: false,
      }
    })

    const importForkArchive = Effect.fn("SessionHttpApi.importForkArchive")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SessionArchive.Archive.Type
    }) {
      if (ctx.params.sessionID !== ctx.payload.info.id) return yield* new HttpApiError.BadRequest({})
      return yield* SessionArchive.forkSession({ archive: ctx.payload }).pipe(
        Effect.catchTag("SessionArchive.InvalidForkArchiveError", () => Effect.fail(new HttpApiError.BadRequest({}))),
      )
    })
    // testagent_change end

    const children = Effect.fn("SessionHttpApi.children")(function* (ctx: { params: { sessionID: SessionID } }) {
      return yield* session.children(ctx.params.sessionID)
    })

    const todo = Effect.fn("SessionHttpApi.todo")(function* (ctx: { params: { sessionID: SessionID } }) {
      return yield* todoSvc.get(ctx.params.sessionID)
    })

    const diff = Effect.fn("SessionHttpApi.diff")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof DiffQuery.Type
    }) {
      return yield* summary.diff({ sessionID: ctx.params.sessionID, messageID: ctx.query.messageID })
    })

    const messages = Effect.fn("SessionHttpApi.messages")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof MessagesQuery.Type
    }) {
      // testagent_change start - diagnose history session message loading
      const inst = yield* InstanceState.context
      const workspace = yield* InstanceState.workspaceID
      log.info("messages requested", {
        sessionID: ctx.params.sessionID,
        directory: inst.directory,
        workspaceID: workspace,
        limit: ctx.query.limit,
        before: ctx.query.before,
      })
      // testagent_change end
      if (ctx.query.before && ctx.query.limit === undefined) return yield* new HttpApiError.BadRequest({})
      if (ctx.query.before) {
        const before = ctx.query.before
        yield* Effect.try({
          try: () => MessageV2.cursor.decode(before),
          catch: () => new HttpApiError.BadRequest({}),
        })
      }
      const current = yield* SessionError.mapStorageNotFound(session.get(ctx.params.sessionID))
      // testagent_change start - diagnose history session message loading
      log.info("messages session found", {
        sessionID: ctx.params.sessionID,
        requestDirectory: inst.directory,
        sessionDirectory: current.directory,
        sessionPath: current.path,
        sessionWorkspaceID: current.workspaceID,
      })
      // testagent_change end
      if (ctx.query.limit === undefined || ctx.query.limit === 0) {
        const items = yield* session.messages({ sessionID: ctx.params.sessionID })
        // testagent_change start - diagnose history session message loading
        log.info("messages loaded full", {
          sessionID: ctx.params.sessionID,
          count: items.length,
        })
        // testagent_change end
        // testagent_change - return stored history as-is; old sessions can contain legacy part shapes
        return HttpServerResponse.jsonUnsafe(items)
      }

      const page = MessageV2.page({
        sessionID: ctx.params.sessionID,
        limit: ctx.query.limit,
        before: ctx.query.before,
      })
      // testagent_change start - diagnose history session message loading
      log.info("messages loaded page", {
        sessionID: ctx.params.sessionID,
        count: page.items.length,
        cursor: page.cursor,
      })
      // testagent_change end
      if (!page.cursor) {
        // testagent_change - return stored history as-is; old sessions can contain legacy part shapes
        return HttpServerResponse.jsonUnsafe(page.items)
      }

      const request = yield* HttpServerRequest.HttpServerRequest
      // toURL() honors the Host + x-forwarded-proto headers, so the Link
      // header echoes the real origin instead of a hard-coded localhost.
      const url = Option.getOrElse(HttpServerRequest.toURL(request), () => new URL(request.url, "http://localhost"))
      url.searchParams.set("limit", ctx.query.limit.toString())
      url.searchParams.set("before", page.cursor)
      return HttpServerResponse.jsonUnsafe(page.items, {
        headers: {
          "Access-Control-Expose-Headers": "Link, X-Next-Cursor",
          Link: `<${url.toString()}>; rel="next"`,
          "X-Next-Cursor": page.cursor,
        },
      })
    })

    const message = Effect.fn("SessionHttpApi.message")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      return yield* SessionError.mapStorageNotFound(
        Effect.try({
          try: () => MessageV2.get({ sessionID: ctx.params.sessionID, messageID: ctx.params.messageID }),
          catch: (error) => error,
        }).pipe(Effect.catch((error) => (NotFoundError.isInstance(error) ? Effect.fail(error) : Effect.die(error)))),
      )
    })

    const create = Effect.fn("SessionHttpApi.create")(function* (ctx: { payload?: Session.CreateInput }) {
      return yield* shareSvc.create(ctx.payload)
    })

    const createRaw = Effect.fn("SessionHttpApi.createRaw")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* create({})

      const json = yield* Effect.try({
        try: () => JSON.parse(body) as unknown,
        catch: () => new HttpApiError.BadRequest({}),
      })
      const payload = yield* Schema.decodeUnknownEffect(Session.CreateInput)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      return yield* create({ payload })
    })

    const remove = Effect.fn("SessionHttpApi.remove")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* SessionError.mapStorageNotFound(session.remove(ctx.params.sessionID))
      return true
    })

    const update = Effect.fn("SessionHttpApi.update")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof UpdatePayload.Type
    }) {
      const current = yield* SessionError.mapStorageNotFound(session.get(ctx.params.sessionID))
      if (ctx.payload.title !== undefined) {
        yield* session.setTitle({ sessionID: ctx.params.sessionID, title: ctx.payload.title })
      }
      if (ctx.payload.permission !== undefined) {
        yield* session.setPermission({
          sessionID: ctx.params.sessionID,
          permission: Permission.merge(current.permission ?? [], ctx.payload.permission),
        })
      }
      if (ctx.payload.time?.archived !== undefined) {
        yield* session.setArchived({ sessionID: ctx.params.sessionID, time: ctx.payload.time.archived })
      }
      return yield* SessionError.mapStorageNotFound(session.get(ctx.params.sessionID))
    })

    const fork = Effect.fn("SessionHttpApi.fork")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ForkPayload.Type
    }) {
      return yield* SessionError.mapStorageNotFound(
        session.fork({ sessionID: ctx.params.sessionID, messageID: ctx.payload.messageID }),
      )
    })

    // testagent_change start - 接收前端传来的 idle reason 与取消范围（含停止 subagent 的 tree 模式）
    const abort = Effect.fn("SessionHttpApi.abort")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: { reason?: "completed" | "user_abort" | "error"; scope?: "session" | "tree" }
    }) {
      yield* Effect.logInfo("session abort request", {
        sessionID: ctx.params.sessionID,
        reason: ctx.payload.reason ?? "completed",
        scope: ctx.payload.scope ?? "session",
      })
      yield* cancelTree({
        sessionID: ctx.params.sessionID,
        scope: ctx.payload.scope,
        reason: ctx.payload.reason,
        sessions: session,
        cancel: (id, reason) => promptSvc.cancel(id, reason),
        // 先清理挂起的 question / permission（会广播 rejected/replied 事件，前端据此关闭弹窗），
        // 再取消 Runner，否则 Runner 中断会静默删除 pending 且不广播事件，弹窗残留。
        clearRequests: (id) =>
          Effect.all([clearQuestions(questionSvc, id), clearPermissions(permissionSvc, id)], { discard: true }),
      })
      return true
    })
    // testagent_change end

    const init = Effect.fn("SessionHttpApi.init")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof InitPayload.Type
    }) {
      yield* promptSvc.command({
        sessionID: ctx.params.sessionID,
        messageID: ctx.payload.messageID,
        model: `${ctx.payload.providerID}/${ctx.payload.modelID}`,
        command: Command.Default.INIT,
        arguments: "",
      })
      return true
    })

    // share/unshare errors aren't all client-induced — storage and network
    // failures from SessionShare are real possibilities. Map to a typed 500
    // (matches the legacy Hono path which routed any failure through
    // ErrorMiddleware → NamedError.Unknown 500) instead of blanket-mapping
    // every failure to a 400 BadRequest.
    const share = Effect.fn("SessionHttpApi.share")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* shareSvc.share(ctx.params.sessionID).pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* SessionError.mapStorageNotFound(session.get(ctx.params.sessionID))
    })

    const unshare = Effect.fn("SessionHttpApi.unshare")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* shareSvc
        .unshare(ctx.params.sessionID)
        .pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* SessionError.mapStorageNotFound(session.get(ctx.params.sessionID))
    })

    const summarize = Effect.fn("SessionHttpApi.summarize")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SummarizePayload.Type
    }) {
      yield* revertSvc.cleanup(yield* SessionError.mapStorageNotFound(session.get(ctx.params.sessionID)))
      const messages = yield* session.messages({ sessionID: ctx.params.sessionID })
      const defaultAgent = yield* agentSvc.defaultAgent()
      const currentAgent = messages.findLast((message) => message.info.role === "user")?.info.agent ?? defaultAgent

      yield* compactSvc.create({
        sessionID: ctx.params.sessionID,
        agent: currentAgent,
        model: {
          providerID: ctx.payload.providerID,
          modelID: ctx.payload.modelID,
        },
        auto: ctx.payload.auto ?? false,
      })
      yield* promptSvc.loop({ sessionID: ctx.params.sessionID })
      return true
    })

    const prompt = Effect.fn("SessionHttpApi.prompt")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      const instance = yield* InstanceState.context
      const workspace = yield* InstanceState.workspaceID
      return HttpServerResponse.stream(
        Stream.fromEffect(
          promptSvc
            .prompt({
              ...ctx.payload,
              sessionID: ctx.params.sessionID,
            })
            .pipe(Effect.provideService(InstanceRef, instance), Effect.provideService(WorkspaceRef, workspace)),
        ).pipe(
          Stream.map((message) => JSON.stringify(message)),
          Stream.encodeText,
        ),
        { contentType: "application/json" },
      )
    })

    const promptAsync = Effect.fn("SessionHttpApi.promptAsync")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      yield* promptSvc.prompt({ ...ctx.payload, sessionID: ctx.params.sessionID }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.logError("prompt_async failed", { sessionID: ctx.params.sessionID, cause })
            yield* bus.publish(Session.Event.Error, {
              sessionID: ctx.params.sessionID,
              error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
            })
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      return HttpApiSchema.NoContent.make()
    })

    const command = Effect.fn("SessionHttpApi.command")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof CommandPayload.Type
    }) {
      return yield* promptSvc.command({ ...ctx.payload, sessionID: ctx.params.sessionID })
    })

    const shell = Effect.fn("SessionHttpApi.shell")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ShellPayload.Type
    }) {
      return yield* promptSvc.shell({ ...ctx.payload, sessionID: ctx.params.sessionID })
    })

    const revert = Effect.fn("SessionHttpApi.revert")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof RevertPayload.Type
    }) {
      return yield* revertSvc.revert({ sessionID: ctx.params.sessionID, ...ctx.payload })
    })

    const unrevert = Effect.fn("SessionHttpApi.unrevert")(function* (ctx: { params: { sessionID: SessionID } }) {
      return yield* revertSvc.unrevert({ sessionID: ctx.params.sessionID })
    })

    // testagent_change start - 添加 resume handler
    const resume = Effect.fn("SessionHttpApi.resume")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ResumePayload.Type
    }) {
      return yield* promptSvc.resume({ sessionID: ctx.params.sessionID, ...ctx.payload })
    })
    const replay = Effect.fn("SessionHttpApi.replay")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ReplayPayload.Type
    }) {
      if (ctx.payload.mode === "live") {
        log.info("live replay", { sessionID: ctx.params.sessionID })
        return yield* promptSvc.loop({ sessionID: ctx.params.sessionID })
      }
      if (ctx.payload.mode === "loop") {
        const first = ctx.payload.scripts ?? (ctx.payload.script ? [ctx.payload.script] : [])
        if (first.length === 0) throw new Error("loop replay requires a script")
        const extra = (ctx.payload.turns ?? []).filter((turn) => turn.scripts.length > 0 && turn.parts.length > 0)
        ReplayScript.arm(ctx.params.sessionID, first)
        log.info("loop replay", { sessionID: ctx.params.sessionID, steps: first.length, turns: extra.length })
        return yield* Effect.gen(function* () {
          const head = yield* promptSvc.loop({ sessionID: ctx.params.sessionID })
          const tail = yield* Effect.forEach(
            extra,
            (turn) =>
              Effect.gen(function* () {
                ReplayScript.arm(ctx.params.sessionID, turn.scripts)
                return yield* promptSvc.prompt({
                  sessionID: ctx.params.sessionID,
                  parts: turn.parts,
                  agent: turn.agent,
                  model: turn.model,
                })
              }),
            { concurrency: 1 },
          )
          return tail.length > 0 ? tail[tail.length - 1] : head
        }).pipe(Effect.ensuring(Effect.sync(() => ReplayScript.clear(ctx.params.sessionID))))
      }
      return yield* replaySvc.replay({
        sessionID: ctx.params.sessionID,
        messageID: ctx.payload.messageID,
        partID: ctx.payload.partID,
      })
    })
    const materialize = Effect.fn("SessionHttpApi.materialize")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof MaterializePayload.Type
    }) {
      yield* replaySvc.materialize({ sessionID: ctx.params.sessionID, ...ctx.payload })
      return true
    })
    // testagent_change end

    // testagent_change start - 添加 clearContext handler
    const clearContext = Effect.fn("SessionHttpApi.clearContext")(function* (ctx: {
      params: { sessionID: SessionID }
    }) {
      yield* compactSvc.clearContext({ sessionID: ctx.params.sessionID })
      return true
    })
    // testagent_change end
    // testagent_change start - 添加 contextExtract handler（投影后的轻量活跃上下文，主+一层子 agent 分块，供 testflow 行为分析）
    const contextExtract = Effect.fn("SessionHttpApi.contextExtract")(function* (ctx: {
      params: { sessionID: SessionID }
      query: { reasoning?: boolean }
    }) {
      const includeReasoning = ctx.query.reasoning === true
      // 投影函数：messages → entries（主/子 agent 共用同一规则；onlyQuestion=true 时仅保留 question，丢弃 user/assistant 文本）
      const project = (messages: any[], onlyQuestion = false) => {
        const entries: Array<{
          role: "user" | "assistant"
          type: "text" | "reasoning" | "question"
          text?: string
          state?: { questions: unknown[]; answers: string[][] }
        }> = []
        for (const msg of messages) {
          const role = msg.info.role
          for (const part of msg.parts) {
            if (part.type === "text") {
              if (!onlyQuestion && part.text.trim().length > 0) entries.push({ role, type: "text", text: part.text })
            } else if (includeReasoning && part.type === "reasoning") {
              if (!onlyQuestion && part.text.trim().length > 0) entries.push({ role, type: "reasoning", text: part.text })
            } else if (part.type === "tool" && part.tool === "question" && part.state.status === "completed") {
              const st = part.state
              entries.push({
                role,
                type: "question",
                state: {
                  questions: st.input.questions ?? [],
                  answers: st.metadata.answers ?? [],
                },
              })
            }
          }
        }
        return entries
      }
      // 主代理上下文
      const mainMessages = yield* MessageV2.filterCompactedEffect(ctx.params.sessionID)
      const blocks: Array<{
        scope: "main" | "subagent"
        sessionID?: string
        agent?: string
        title?: string
        entries: ReturnType<typeof project>
      }> = [{ scope: "main", entries: project(mainMessages) }]
      // 一层直接子 agent（不递归；分段追加，便于行为分析子 agent 区分归属）
      const kids = yield* session.children(ctx.params.sessionID)
      for (const kid of kids) {
        const kidMessages = yield* MessageV2.filterCompactedEffect(kid.id)
        blocks.push({
          scope: "subagent",
          sessionID: kid.id,
          agent: kid.agent ?? undefined,
          title: kid.title,
          entries: project(kidMessages, true), // 子代理只要 question 部分，不要 user/assistant 文本
        })
      }
      return blocks
    })
    // testagent_change end

    const permissionRespond = Effect.fn("SessionHttpApi.permissionRespond")(function* (ctx: {
      params: { permissionID: PermissionID }
      payload: typeof PermissionResponsePayload.Type
    }) {
      yield* permissionSvc.reply({ requestID: ctx.params.permissionID, reply: ctx.payload.response })
      return true
    })

    const deleteMessage = Effect.fn("SessionHttpApi.deleteMessage")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      yield* runState.assertNotBusy(ctx.params.sessionID)
      yield* session.removeMessage(ctx.params)
      return true
    })

    const deletePart = Effect.fn("SessionHttpApi.deletePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
    }) {
      yield* session.removePart(ctx.params)
      return true
    })

    const updatePart = Effect.fn("SessionHttpApi.updatePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
      payload: typeof MessageV2.Part.Type
    }) {
      const payload = ctx.payload as MessageV2.Part
      if (
        payload.id !== ctx.params.partID ||
        payload.messageID !== ctx.params.messageID ||
        payload.sessionID !== ctx.params.sessionID
      ) {
        throw new Error(
          `Part mismatch: body.id='${payload.id}' vs partID='${ctx.params.partID}', body.messageID='${payload.messageID}' vs messageID='${ctx.params.messageID}', body.sessionID='${payload.sessionID}' vs sessionID='${ctx.params.sessionID}'`,
        )
      }
      return yield* session.updatePart(payload)
    })

    return handlers
      .handle("list", list)
      .handle("status", status)
      .handle("get", get)
      .handle("exportArchive", exportArchive) // testagent_change
      .handle("importArchive", importArchive) // testagent_change
      .handle("importForkArchive", importForkArchive) // testagent_change
      .handle("children", children)
      .handle("todo", todo)
      .handle("diff", diff)
      .handle("messages", messages)
      .handle("message", message)
      .handleRaw("create", createRaw)
      .handle("remove", remove)
      .handle("update", update)
      .handle("fork", fork)
      .handle("abort", abort)
      .handle("init", init)
      .handle("share", share)
      .handle("unshare", unshare)
      .handle("summarize", summarize)
      .handle("prompt", prompt)
      .handle("promptAsync", promptAsync)
      .handle("command", command)
      .handle("shell", shell)
      .handle("revert", revert)
      .handle("unrevert", unrevert)
      .handle("resume", resume) // testagent_change - 添加 resume handler
      .handle("replay", replay) // testagent_change
      .handle("materialize", materialize) // testagent_change
      .handle("clearContext", clearContext) // testagent_change - 添加 clearContext handler
      .handle("contextExtract", contextExtract) // testagent_change - 添加 contextExtract handler
      .handle("permissionRespond", permissionRespond)
      .handle("deleteMessage", deleteMessage)
      .handle("deletePart", deletePart)
      .handle("updatePart", updatePart)
  }),
)
