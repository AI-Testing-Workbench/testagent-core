// testagent_change - new file
/**
 * 工具列表层的 yolo-question 可见性与 question 别名（纯函数，llm.resolveTools 调用）
 *
 * 信号来自**用户设置的两个入口**，不是消息级 user.tools（后者是客户端随消息带来的
 * 按请求覆盖，与设置界面无关）：
 *
 * - `config.tools` —— Experimental → Tool Toggles：true=开，false=关
 * - 生效的权限规则集（agent + session 合并后的）—— agent/模式的权限规则界面：
 *   allow/ask=开，deny=关
 *
 * 判定用**精确名显式规则**而非「最后一条生效规则」：默认规则里有通配 `"*": "allow"`，
 * 按生效规则判会把任何工具都算成开启，yolo-question 就失去了「默认关闭」。
 *
 * yolo-question 作为新工具默认关闭（两个入口都没提到 = unset = 不可见），用户显式
 * 开启后才对模型可见。
 *
 * 别名：question 被用户显式关掉（deny 后工具列表里已不存在）且 yolo-question 已开启时，
 * 把 yolo-question 以 question 之名提供并移除原名 —— 模型只看到一个工具（拿到全能力，
 * 且没有「该调哪个」的歧义），skill 里「调用 question 工具」零改动。
 *
 * 别名只在 LLM 工具列表层生效，不进 registry ids，开关界面仍如实反映用户的选择。
 */

/** 工具的显式开关状态 */
export type State = "on" | "off" | "unset"

interface Rule {
  permission: string
  pattern: string
  action: string
}

/** 读一个工具在两个用户入口下的显式状态 */
export function state(toggles: Record<string, boolean> | undefined, rules: Rule[], name: string): State {
  const t = toggles?.[name]
  if (t === true) return "on"
  if (t === false) return "off"
  const explicit = rules.filter((r) => r.permission === name)
  const rule = explicit[explicit.length - 1]
  if (!rule) return "unset"
  return rule.action === "deny" ? "off" : "on"
}

export function alias<T>(
  tools: Record<string, T>,
  opts: { yolo: State; question: State },
): Record<string, T> {
  if (opts.yolo !== "on") delete tools["yolo-question"]
  if (opts.question === "off" && tools["question"] === undefined && tools["yolo-question"] !== undefined) {
    tools["question"] = tools["yolo-question"]
    delete tools["yolo-question"]
  }
  return tools
}
