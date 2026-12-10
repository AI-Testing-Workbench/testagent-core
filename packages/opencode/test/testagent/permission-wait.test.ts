import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { PermissionWait } from "../../src/testagent/permission-wait"
import type { MessageV2 } from "../../src/session/message-v2"

const msg = () => ({ sessionID: "ses_1", time: { created: 1 } }) as MessageV2.Assistant

describe("permission-wait", () => {
  test("record adds elapsed wait after a real prompt", async () => {
    const next = msg()
    PermissionWait.begin(next.sessionID)
    await Effect.runPromise(PermissionWait.record((info) => Effect.succeed(info), next).pipe(Effect.delay(50)))
    expect(next.time.permissionWait).toBeGreaterThanOrEqual(50)
  })

  test("record skips auto-allow with no prompt", async () => {
    const next = msg()
    await Effect.runPromise(PermissionWait.record((info) => Effect.succeed(info), next))
    expect(next.time.permissionWait).toBeUndefined()
  })

  test("record skips tiny waits even after a prompt", async () => {
    const next = msg()
    PermissionWait.begin(next.sessionID)
    await Effect.runPromise(PermissionWait.record((info) => Effect.succeed(info), next))
    expect(next.time.permissionWait).toBeUndefined()
  })
})
