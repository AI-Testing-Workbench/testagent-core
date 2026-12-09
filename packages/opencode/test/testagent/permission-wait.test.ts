import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { PermissionWait } from "../../src/testagent/permission-wait"
import type { MessageV2 } from "../../src/session/message-v2"

describe("permission-wait", () => {
  test("record adds elapsed wait onto assistant time", async () => {
    const msg = { time: { created: 1 } } as MessageV2.Assistant
    await Effect.runPromise(PermissionWait.record((next) => Effect.succeed(next), msg, Date.now() - 50))
    expect(msg.time.permissionWait).toBeGreaterThanOrEqual(50)
  })

  test("record skips tiny auto-allow waits", async () => {
    const msg = { time: { created: 1 } } as MessageV2.Assistant
    await Effect.runPromise(PermissionWait.record((next) => Effect.succeed(next), msg, Date.now()))
    expect(msg.time.permissionWait).toBeUndefined()
  })
})
