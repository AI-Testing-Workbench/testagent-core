import { Effect } from "effect"
import type { MessageV2 } from "../session/message-v2"

const clocks = new Map<string, number[]>()

export function begin(sessionID: string) {
  const list = clocks.get(sessionID) ?? []
  list.push(Date.now())
  clocks.set(sessionID, list)
}

export function record(
  update: (msg: MessageV2.Assistant) => Effect.Effect<MessageV2.Assistant>,
  msg: MessageV2.Assistant,
) {
  return Effect.suspend(() => {
    const list = clocks.get(msg.sessionID)
    const start = list?.pop()
    if (!list?.length) clocks.delete(msg.sessionID)
    if (start == null) return Effect.void
    const ms = Date.now() - start
    // skip auto-allow / clock jitter; real confirmations are far longer
    if (ms < 10) return Effect.void
    msg.time.permissionWait = (msg.time.permissionWait ?? 0) + ms
    return update(msg).pipe(
      Effect.catch(() => Effect.void),
      Effect.asVoid,
    )
  })
}

export * as PermissionWait from "./permission-wait"
