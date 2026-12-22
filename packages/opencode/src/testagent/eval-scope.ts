type Rule = { permission: string; pattern: string; action: "allow" | "deny" | "ask" }

const permission = "testagent-eval-assistant"
const pattern = "session-v1"
const prefix = "testagent-evaluation_"

export const marker: Rule = { permission, pattern, action: "deny" }

export function scoped(tool: string) {
  return tool.startsWith(prefix)
}

export function marked(rules?: readonly Rule[]) {
  return rules?.some((rule) => rule.permission === permission && rule.pattern === pattern && rule.action === "deny") === true
}

export function allowed(tool: string, rules?: readonly Rule[]) {
  return !scoped(tool) || marked(rules)
}

export function check(tool: string, rules?: readonly Rule[]) {
  if (!allowed(tool, rules)) throw new Error("Evaluation tools are only available in evaluation assistant sessions")
}

export function preserve(current: readonly Rule[] | undefined, next: Rule[]) {
  const rules = next.filter((rule) => rule.permission !== permission)
  return marked(current) ? [...rules, marker] : rules
}
