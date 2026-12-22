export type Msg = {
  info: { id: string; role: string }
  parts: Array<{ id: string; type: string; snapshot?: string }>
}

export type Node = {
  messageID: string
  partID: string
  snapshot: string
  index: number
}

export function first(msgs: Msg[]): Node | undefined {
  for (const [index, msg] of msgs.entries()) {
    if (msg.info.role !== "assistant") continue
    for (const [pos, part] of msg.parts.entries()) {
      if (part.type !== "step-start") continue
      if (!part.snapshot) continue
      const rest = msg.parts.slice(pos + 1)
      const next = rest.findIndex((item) => item.type === "step-start")
      const slice = next < 0 ? rest : rest.slice(0, next)
      if (!slice.some((item) => item.type === "step-finish")) continue
      return {
        messageID: msg.info.id,
        partID: part.id,
        snapshot: part.snapshot,
        index,
      }
    }
  }
}

export function cutoff(msgs: Msg[], index: number) {
  return msgs[index + 1]?.info.id
}

export function mapped(source: Msg[], dest: Msg[], messageID: string, partID: string) {
  const idx = source.findIndex((item) => item.info.id === messageID)
  if (idx < 0) return
  const pos = source[idx].parts.findIndex((part) => part.id === partID)
  if (pos < 0) return
  const clone = dest[idx]
  const part = clone?.parts[pos]
  if (!part) return
  return { messageID: clone.info.id, partID: part.id }
}
