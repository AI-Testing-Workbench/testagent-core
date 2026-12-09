import { Effect } from "effect"
import type { MessageV2 } from "../session/message-v2"

export function record(
  update: (msg: MessageV2.Assistant) => Effect.Effect<MessageV2.Assistant>,
  msg: MessageV2.Assistant,
  start: number,
) {
  return Effect.suspend(() => {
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
