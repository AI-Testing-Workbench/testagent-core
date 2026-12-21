// testagent_change - new file
import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { fileURLToPath } from "url"

const userModule = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/testagent/user.ts")

function runUser(initial: { userId?: string; userName?: string; originPathId?: string }, cloud: boolean, next: { userId: string; userName: string }) {
  const code = `
    const { User } = await import(${JSON.stringify(userModule)})
    User.set(${JSON.stringify(next)})
    console.log(JSON.stringify(User.get()))
  `
  const directory = mkdtempSync(path.join(os.tmpdir(), "testagent-user-"))
  const env = { ...process.env, XDG_DATA_HOME: directory, TESTAGENT_CLOUD_MODE: cloud ? "1" : "0" }
  for (const key of ["TESTAGENT_USER_ID", "TESTAGENT_USER_NAME", "TESTAGENT_ORIGIN_PATH_ID"]) delete env[key]
  if (initial.userId) env.TESTAGENT_USER_ID = initial.userId
  if (initial.userName) env.TESTAGENT_USER_NAME = initial.userName
  if (initial.originPathId) env.TESTAGENT_ORIGIN_PATH_ID = initial.originPathId

  const result = Bun.spawnSync([process.execPath, "-e", code], { env, cwd: process.cwd() })
  rmSync(directory, { recursive: true, force: true })
  expect(result.exitCode).toBe(0)
  return JSON.parse(result.stdout.toString()) as { userId?: string; userName?: string }
}

describe("testagent user", () => {
  test("enforces cloud identity while allowing updates and local user changes", () => {
    expect(runUser({ userId: "cloud-user", userName: "Cloud", originPathId: "path-1" }, true, { userId: "other-user", userName: "Other" })).toMatchObject({
      userId: "cloud-user",
      userName: "Cloud",
    })
    expect(runUser({ userId: "cloud-user", userName: "Cloud", originPathId: "path-1" }, true, { userId: "cloud-user", userName: "Updated" })).toMatchObject({
      userId: "cloud-user",
      userName: "Updated",
    })
    expect(runUser({}, true, { userId: "first-user", userName: "First" })).toMatchObject({
      userId: "first-user",
      userName: "First",
    })
  })

  test.skipIf(existsSync("/etc/tscode-cloud-mode"))("local mode allows a different user", () => {
    expect(runUser({ userId: "local-user", userName: "Local", originPathId: "path-1" }, false, { userId: "other-user", userName: "Other" })).toMatchObject({
      userId: "other-user",
      userName: "Other",
    })
  })
})
// testagent_change
