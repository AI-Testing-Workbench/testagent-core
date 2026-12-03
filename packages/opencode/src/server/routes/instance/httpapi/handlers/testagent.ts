import { Agent } from "@/agent/agent"
import * as Log from "@opencode-ai/core/util/log"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi" // testagent_change
import { RootHttpApi } from "../api"
import { GlobalBus } from "@/bus/global" // testagent_change
import {
  AgentOverrideClearPayload,
  AgentOverridePayload,
  ApiEnvVarsConfigInvalidError,
  EnvVarBatchCreatePayload,
  EnvVarBatchDeletePayload,
  EnvVarBatchQueryPayload,
  EnvVarBatchUpdatePayload,
  ServerAuthResult, // testagent_change
  TestagentUserPayload,
  ZhAnswerTogglePayload, // testagent_change
  YoloGetResult, // testagent_change
  YoloSetPayload, // testagent_change
  YoloSetResult, // testagent_change
  QuestionPolicyClearPayload, // testagent_change
  QuestionPolicySetPayload, // testagent_change
  QuestionPolicySetResult, // testagent_change
} from "../groups/testagent" // testagent_change
import type { StoredToken } from "@/external-auth"
import { EnvVarsConfigInvalidError } from "@/testagent/env-vars" // testagent_change
// testagent_change start - YOLO 模式状态
import { Yolo } from "@/testagent/yolo"
// testagent_change end
// testagent_change start - 无人值守问答策略
import { QuestionPolicy } from "@/testagent/question-policy"
import { ProviderID, ModelID } from "@/provider/schema"
// testagent_change end

const log = Log.create({ service: "server" })

export const testagentHandlers = HttpApiBuilder.group(RootHttpApi, "testagent", (handlers) =>
  Effect.gen(function* () {
    const userSet = Effect.fn("TestagentHttpApi.userSet")(function* (ctx: {
      payload: typeof TestagentUserPayload.Type
    }) {
      const { User } = yield* Effect.promise(() => import("@/testagent/user"))
      const { ExternalAuth } = yield* Effect.promise(() => import("@/external-auth"))

      const { userId, userName, sapId, token, openId, originPathId, pathName } = ctx.payload

      log.info("Setting testagent user info", { userId, userName, sapId, hasToken: !!token })
      User.set({ userId, userName, sapId, openId, originPathId, pathName, token })
      const { EnvVars } = yield* Effect.promise(() => import("@/testagent/env-vars"))
      yield* Effect.promise(() => EnvVars.syncToProcessEnv())

      if (token && userId && userName && sapId) {
        const existingToken = yield* Effect.promise(() => ExternalAuth.getToken())
        if (!existingToken) {
          log.info("Saving testagent token to local file")
          yield* Effect.promise(() => ExternalAuth.saveToken(ctx.payload as StoredToken))
        }
      }

      return true
    })

    // testagent_change start
    const mapEnvVarsError = (error: unknown) => {
      if (error instanceof EnvVarsConfigInvalidError) {
        return new ApiEnvVarsConfigInvalidError({
          name: "EnvVarsConfigInvalidError",
          data: {
            message: error.message,
            invalidEntries: error.invalidEntries,
          },
        })
      }
      return new HttpApiError.InternalServerError({})
    }

    const envVarsList = Effect.fn("TestagentHttpApi.envVarsList")(function* () {
      const { EnvVars } = yield* Effect.promise(() => import("@/testagent/env-vars"))
      return yield* Effect.tryPromise({
        try: () => EnvVars.getAll(),
        catch: mapEnvVarsError,
      })
    })

    const envVarBatchQuery = Effect.fn("TestagentHttpApi.envVarBatchQuery")(function* (ctx: {
      payload: typeof EnvVarBatchQueryPayload.Type
    }) {
      const { EnvVars } = yield* Effect.promise(() => import("@/testagent/env-vars"))
      return yield* Effect.tryPromise({
        try: () => EnvVars.query([...ctx.payload]),
        catch: mapEnvVarsError,
      })
    })
    // testagent_change end

    const customEnvVarBatchCreate = Effect.fn("TestagentHttpApi.customEnvVarBatchCreate")(function* (ctx: {
      payload: typeof EnvVarBatchCreatePayload.Type
    }) {
      const { EnvVars } = yield* Effect.promise(() => import("@/testagent/env-vars"))
      const result = yield* Effect.promise(() => EnvVars.batchCreate(ctx.payload.map(item => ({ ...item }))))
      if (result.successKeys.length > 0) {
        yield* Effect.promise(() => EnvVars.syncToProcessEnv())
        log.info("Batch create custom env vars and synced to process.env", { 
          success: result.successKeys.length, 
          failed: result.failedKeys.length 
        })
      }
      return result
    })

    const customEnvVarBatchUpdate = Effect.fn("TestagentHttpApi.customEnvVarBatchUpdate")(function* (ctx: {
      payload: typeof EnvVarBatchUpdatePayload.Type
    }) {
      const { EnvVars } = yield* Effect.promise(() => import("@/testagent/env-vars"))
      const result = yield* Effect.promise(() => EnvVars.batchUpdate(ctx.payload.map(item => ({ ...item }))))
      if (result.successKeys.length > 0) {
        yield* Effect.promise(() => EnvVars.syncToProcessEnv())
        log.info("Batch update custom env vars and synced to process.env", { 
          success: result.successKeys.length, 
          failed: result.failedKeys.length 
        })
      }
      return result
    })

    const customEnvVarBatchDelete = Effect.fn("TestagentHttpApi.customEnvVarBatchDelete")(function* (ctx: {
      payload: typeof EnvVarBatchDeletePayload.Type
    }) {
      const { EnvVars } = yield* Effect.promise(() => import("@/testagent/env-vars"))
      yield* Effect.promise(() => EnvVars.batchDelete([...ctx.payload]))
      yield* Effect.promise(() => EnvVars.syncToProcessEnv())
      log.info("Batch delete custom env vars and synced to process.env", { keys: ctx.payload.length })
      return true
    })

    // testagent_change start - 启动时补齐远程接口变量（缺失才拉取），登出时清理
    const envVarRemoteEnsure = Effect.fn("TestagentHttpApi.envVarRemoteEnsure")(function* () {
      const { EnvVars } = yield* Effect.promise(() => import("@/testagent/env-vars"))
      const result = yield* Effect.promise(() => EnvVars.ensureRemote())
      log.info("Ensured remote env vars", result)
      return result
    })

    const envVarRemoteClear = Effect.fn("TestagentHttpApi.envVarRemoteClear")(function* () {
      const { EnvVars } = yield* Effect.promise(() => import("@/testagent/env-vars"))
      yield* Effect.promise(() => EnvVars.clearRemote())
      log.info("Cleared remote env vars")
      return true
    })
    // testagent_change end

    // testagent_change start - zh-answer toggle endpoint（按钮仅运行时切换，不写环境变量）
    const zhAnswerSet = Effect.fn("TestagentHttpApi.zhAnswerSet")(function* (ctx: {
      payload: typeof ZhAnswerTogglePayload.Type
    }) {
      const enabled = ctx.payload.enabled

      // 按钮与 TESTAGENT_ZH_ANSWER_ENABLED 环境变量是两个独立的激活方式：
      // 环境变量仅在启动时生效（扩展/云端注入）；按钮只发进程级全局事件热切换，不落环境变量。
      // 注意：/testagent/* 属于 root 路由，无 per-instance 目录上下文，不能走 per-directory 的 Bus
      // （会因取不到实例上下文而失败），必须用 GlobalBus 进程级广播，插件在模块级监听 zh.answer.toggled。
      GlobalBus.emit("event", {
        payload: { type: "zh.answer.toggled", properties: { enabled } },
      })
      log.info("ZH answer toggled", { enabled })
      return true
    })
    // testagent_change end

    // testagent_change start - per-stage subagent override handlers
    const agentOverrideSet = Effect.fn("TestagentHttpApi.agentOverrideSet")(function* (ctx: {
      payload: typeof AgentOverridePayload.Type
    }) {
      const agents = yield* Agent.Service
      return yield* agents.setSessionOverride({
        sessionID: ctx.payload.sessionID,
        prompt: ctx.payload.prompt,
        permission: ctx.payload.permission as any,
        temperature: ctx.payload.temperature,
        topP: ctx.payload.topP,
        steps: ctx.payload.steps,
      })
    })

    const agentOverrideClear = Effect.fn("TestagentHttpApi.agentOverrideClear")(function* (ctx: {
      payload: typeof AgentOverrideClearPayload.Type
    }) {
      const agents = yield* Agent.Service
      yield* agents.clearSessionOverride({ sessionID: ctx.payload.sessionID })
      return true
    })
    // testagent_change end

    // testagent_change start - YOLO 模式开关 handler（全局，与 session 无关）
    const yoloSet = Effect.fn("TestagentHttpApi.yoloSet")(function* (ctx: {
      payload: typeof YoloSetPayload.Type
    }) {
      Yolo.set(ctx.payload.enabled)
      log.info("YOLO mode toggled (global)", { enabled: ctx.payload.enabled })
      const result: typeof YoloSetResult.Type = { applied: true }
      return result
    })

    const yoloGet = Effect.fn("TestagentHttpApi.yoloGet")(function* () {
      const result: typeof YoloGetResult.Type = { enabled: Yolo.isEnabled() }
      return result
    })
    // testagent_change end

    // testagent_change start - 无人值守问答策略 handler（按 session 设置/清理）
    const questionPolicySet = Effect.fn("TestagentHttpApi.questionPolicySet")(function* (ctx: {
      payload: typeof QuestionPolicySetPayload.Type
    }) {
      const { sessionID, entries, answerModel } = ctx.payload
      QuestionPolicy.set(sessionID, {
        entries: entries?.map((entry) => ({ ...entry })),
        answerModel: answerModel
          ? { providerID: ProviderID.make(answerModel.providerID), modelID: ModelID.make(answerModel.modelID) }
          : undefined,
      })
      log.info("Question policy set", { sessionID, entries: entries?.length ?? 0, hasModel: !!answerModel })
      const result: typeof QuestionPolicySetResult.Type = { applied: true }
      return result
    })

    const questionPolicyClear = Effect.fn("TestagentHttpApi.questionPolicyClear")(function* (ctx: {
      payload: typeof QuestionPolicyClearPayload.Type
    }) {
      QuestionPolicy.clear(ctx.payload.sessionID)
      log.info("Question policy cleared", { sessionID: ctx.payload.sessionID })
      return true
    })
    // testagent_change end

    // testagent_change start - web UI 分享链接所需凭据（与 extension 的 share-link.ts 算法一致）
    const serverAuth = Effect.fn("TestagentHttpApi.serverAuth")(function* () {
      const password = process.env["OPENCODE_SERVER_PASSWORD"]
      const username = process.env["OPENCODE_SERVER_USERNAME"] ?? "opencode"
      const result: typeof ServerAuthResult.Type = {
        username,
        token: password ? Buffer.from(`${username}:${password}`).toString("base64") : null,
      }
      return result
    })
    // testagent_change end

    return handlers
      .handle("serverAuth", serverAuth) // testagent_change
      .handle("userSet", userSet)
      .handle("envVarsList", envVarsList)
      .handle("envVarBatchQuery", envVarBatchQuery)
      .handle("customEnvVarBatchCreate", customEnvVarBatchCreate)
      .handle("customEnvVarBatchUpdate", customEnvVarBatchUpdate)
      .handle("customEnvVarBatchDelete", customEnvVarBatchDelete)
      .handle("envVarRemoteEnsure", envVarRemoteEnsure) // testagent_change
      .handle("envVarRemoteClear", envVarRemoteClear) // testagent_change
      .handle("zhAnswerSet", zhAnswerSet) // testagent_change
      .handle("agentOverrideSet", agentOverrideSet) // testagent_change
      .handle("agentOverrideClear", agentOverrideClear) // testagent_change
      .handle("yoloSet", yoloSet) // testagent_change
      .handle("yoloGet", yoloGet) // testagent_change
      .handle("questionPolicySet", questionPolicySet) // testagent_change
      .handle("questionPolicyClear", questionPolicyClear) // testagent_change
  }),
)
