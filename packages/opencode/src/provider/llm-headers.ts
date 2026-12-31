// testagent_change - new file
/**
 * LLM 出站请求的共享请求头（testagent_change）
 *
 * 主会话 LLM 调用（session/llm.ts）与无人值守应答判定调用（testagent/question-answerer.ts
 * 的 judgeOnce）必须带同一形态的出站头：
 *
 * - opencode 系 provider（testagent 自家网关）：x-opencode-project/session/request/client
 * - 其它 provider：x-session-affinity（+ x-parent-session-id）
 * - 所有 provider：testagent 版号 User-Agent
 *
 * 起因：judgeOnce 此前不传任何 headers，出站只有 provider SDK 默认 UA。企业 LLM 网关
 * （LiteLLM、Cloudflare AI Gateway 等）在网关层做 UA/必带头策略时，缺头的判定请求被
 * 拦成 403 Forbidden——同一把 key、同一个模型，主会话（带头）能过、判定调用（裸头）被拒。
 * 本模块是叶子模块（只依赖 core 与 InstanceState），两条路径静态引用，保证不漂移。
 */

import { Effect } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { InstallationVersion } from "@opencode-ai/core/installation/version"

import { InstanceState } from "@/effect/instance-state"
import type { Provider } from "@/provider/provider"

export interface LlmHeadersInput {
  model: Provider.Model
  /** 缺省时省略 session 相关头（独立探针脚本场景） */
  sessionID?: string
  /** 仅主调用传（user message ID → x-opencode-request）；判定调用不传 */
  userMessageID?: string
  parentSessionID?: string
  /** 模型自带的 headers（Provider.Model.headers） */
  modelHeaders?: Record<string, string>
}

/**
 * 组装出站请求头。Effect：opencode 系 provider 需要读 InstanceState 的 project.id。
 * 运行环境要求挂 InstanceLayer（session LLM 调用与 AppRuntime 都满足）。
 */
export const build = Effect.fn("LlmHeaders.build")(function* (input: LlmHeadersInput) {
  const base: Record<string, string> = {
    ...(input.model.providerID.startsWith("opencode")
      ? {
          "x-opencode-project": (yield* InstanceState.context).project.id,
          ...(input.sessionID ? { "x-opencode-session": input.sessionID } : {}),
          ...(input.userMessageID ? { "x-opencode-request": input.userMessageID } : {}),
          "x-opencode-client": Flag.OPENCODE_CLIENT,
        }
      : {
          ...(input.sessionID ? { "x-session-affinity": input.sessionID } : {}),
          ...(input.parentSessionID ? { "x-parent-session-id": input.parentSessionID } : {}),
        }),
    "User-Agent": `testagent/${InstallationVersion}`,
    ...input.modelHeaders,
  }
  return base
})

export * as LlmHeaders from "./llm-headers"
