import { afterEach, describe, expect, test } from "bun:test"
import path from "path"
import fs from "fs/promises" // testagent_change
import { Server } from "../../src/server/server"
import * as Log from "@opencode-ai/core/util/log"
import { Global } from "@opencode-ai/core/global" // testagent_change
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { waitGlobalBusEventPromise } from "./global-bus"

void Log.init({ print: false })

function app() {
  return Server.Default().app
}

async function waitDisposed(directory: string) {
  await waitGlobalBusEventPromise({
    message: "timed out waiting for instance disposal",
    predicate: (event) => event.payload.type === "server.instance.disposed" && event.directory === directory,
  })
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("config HttpApi", () => {
  // testagent_change start
  test("全局补丁返回前所有打开的目录已更新，即使关闭文件监听", async () => {
    await using a = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    await using b = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const file = path.join(Global.Path.config, "testagent.jsonc")
    const before = await Bun.file(file).exists() ? await Bun.file(file).text() : undefined
    const flag = process.env.TESTAGENT_DISABLE_CONFIG_WATCH
    const get = async (directory: string) => {
      const res = await app().request("/config", { headers: { "x-opencode-directory": directory } })
      expect(res.status).toBe(200)
      return res.json()
    }
    try {
      process.env.TESTAGENT_DISABLE_CONFIG_WATCH = "true"
      await Bun.write(file, JSON.stringify({ $schema: "https://opencode.ai/config.json" }))
      for (const dir of [a.path, b.path]) expect((await get(dir)).mcp?.reloading).toBeUndefined()
      const item = { type: "local", command: ["unused"], enabled: false }
      const res = await app().request("/global/config", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mcp: { reloading: item } }),
      })
      expect(res.status).toBe(200)
      for (const dir of [a.path, b.path]) expect((await get(dir)).mcp?.reloading).toEqual(item)
    } finally {
      if (flag === undefined) delete process.env.TESTAGENT_DISABLE_CONFIG_WATCH
      else process.env.TESTAGENT_DISABLE_CONFIG_WATCH = flag
      if (before === undefined) await fs.rm(file, { force: true })
      else await fs.writeFile(file, before)
      await app().request("/global/config", { method: "PATCH", headers: { "content-type": "application/json" }, body: "{}" })
    }
  }, 30000)
  // testagent_change end

  test("serves config update through Hono bridge", async () => {
    await using tmp = await tmpdir({ config: { formatter: false, lsp: false } })
    const disposed = waitDisposed(tmp.path)

    const response = await app().request("/config", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-opencode-directory": tmp.path,
      },
      body: JSON.stringify({ username: "patched-user", formatter: false, lsp: false }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ username: "patched-user", formatter: false, lsp: false })
    await disposed
    expect(await Bun.file(path.join(tmp.path, "config.json")).json()).toMatchObject({
      username: "patched-user",
      formatter: false,
      lsp: false,
    })
  })

  test("serves config warnings endpoint", async () => {
    await using tmp = await tmpdir({ config: { formatter: false, lsp: false } })

    const response = await app().request("/config/warnings", {
      headers: {
        "x-opencode-directory": tmp.path,
      },
    })

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(Array.isArray(body)).toBe(true)
  })

  test("returns warnings for broken project config file", async () => {
    await using tmp = await tmpdir()
    // Write an invalid JSON file to trigger a config warning
    await fs.writeFile(path.join(tmp.path, "opencode.json"), "{ invalid json }")

    const response = await app().request("/config/warnings", {
      headers: {
        "x-opencode-directory": tmp.path,
      },
    })

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(Array.isArray(body)).toBe(true)
    expect(body.length).toBeGreaterThan(0)
    expect(body[0]).toMatchObject({
      path: expect.stringContaining("opencode.json"),
      message: expect.stringContaining("JSONC"),
    })
  })
})
