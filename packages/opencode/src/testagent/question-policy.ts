// testagent_change - new file
/**
 * question 工具的会话级应答策略
 *
 * 与 YOLO 同构的纯模块（无 Effect 依赖，任何上下文都能同步读），但按 sessionID
 * 索引而不是进程级布尔量。
 *
 * 为什么按会话：策略由流程侧在下发时按阶段设置，一个阶段一个 session，session 级
 * 即阶段级。进程级会让同一台服务器上的所有会话互相影响。
 *
 * 策略的内容是「这个会话的 question 工具该怎么应答」：有哪些可用的依据条目、
 * 判定用哪个模型。
 */

import * as Log from "@opencode-ai/core/util/log"
import type { ModelID, ProviderID } from "@/provider/schema"

const log = Log.create({ service: "testagent.question-policy" })

/** 一条应答依据。id 由下发方给出，在同一 session 的条目内唯一 */
export interface AnswerEntry {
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

export interface AnswerPolicy {
  /** 候选依据条目。已按作用域过滤 */
  entries?: AnswerEntry[]
  /** 判定用的模型，缺省用当前会话模型 */
  answerModel?: { providerID: ProviderID; modelID: ModelID }
  /** 会话级声明默认：provider 未命中时按此作答（不设则软失败，与调用级 ask.defaults 同语义） */
  defaults?: string[]
  /** 会话级判定预算（秒）：约束 provider 的检索/判定耗时 */
  timeout?: number
  /** 会话级命名知识源（须预先注册；与调用级 ask.source 同语义） */
  source?: string
}

const policies = new Map<string, AnswerPolicy>()

/** 设置某个会话的应答策略（幂等覆盖） */
export function set(sessionID: string, policy: AnswerPolicy): void {
  policies.set(sessionID, policy)
  log.info("question policy set", { sessionID, entries: policy.entries?.length ?? 0 })
}

/** 读某个会话的应答策略；没有则返回 undefined（该会话走交互模式） */
export function get(sessionID: string): AnswerPolicy | undefined {
  return policies.get(sessionID)
}

/** 清掉某个会话的应答策略（阶段结束或流程收尾时调用） */
export function clear(sessionID: string): void {
  if (policies.delete(sessionID)) log.info("question policy cleared", { sessionID })
}

/**
 * 子会话继承父会话的应答策略（非消费式复制：父条目保留，继续服务父会话后续步）。
 * 无策略时 no-op，返回 false；有策略时复制（共享引用——条目内容在阶段内不变，
 * 读方无人改写条目对象，共享无副作用）。
 */
export function inherit(parentID: string, childID: string): boolean {
  const policy = policies.get(parentID)
  if (!policy) return false
  policies.set(childID, policy)
  log.info("question policy inherited", { parentID, childID, entries: policy.entries?.length ?? 0 })
  return true
}

/** 清空全部（进程退出钩子等场景使用） */
export function reset(): void {
  policies.clear()
}

export * as QuestionPolicy from "./question-policy"
