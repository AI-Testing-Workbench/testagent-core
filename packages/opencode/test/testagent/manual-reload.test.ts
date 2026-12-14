import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { Global } from "@opencode-ai/core/global"
import type { Config } from "@/config/config"
import { withTimeout } from "@/util/timeout"
import { tmpdir } from "../fixture/fixture"
import { waitGlobalBusEventPromise } from "../server/global-bus"

const home = await tmpdir()
const previous = Global.Path.config
const offline = process.env.npm_config_offline

beforeAll(() => {
  // 私有配置目录避免等待其他测试已持有的联网依赖安装锁。
  Global.Path.config = home.path
  process.env.npm_config_offline = "true"
})

afterAll(async () => {
  Global.Path.config = previous
  if (offline === undefined) delete process.env.npm_config_offline
  else process.env.npm_config_offline = offline
  await home[Symbol.asyncDispose]()
})

const demo = `export default async () => ({
  config(cfg) { cfg.command ??= {}; cfg.command.demo = { template: "demo" } }
})`

const nested = `export default async ({ directory, serverUrl }) => {
  async function post(route) {
    const url = new URL(route, serverUrl)
    url.searchParams.set("directory", directory)
    const res = await fetch(url, { method: "POST", signal: AbortSignal.timeout(5000) })
    await Bun.write(directory + "/reply.json", JSON.stringify({ status: res.status, body: await res.json() }))
  }
  return {
    async config(cfg) {
      if (cfg.username === "reenter") await post("/command/reload")
      cfg.command ??= {}
      cfg.command.demo = { template: cfg.username ?? "demo" }
    },
    "shell.env": () => post("/mcp/reload"),
  }
}`

function project(mcp?: Config.Info["mcp"], source = demo) {
  return tmpdir({
    git: true,
    config: { plugin: ["./entry.ts"], plugin_debug: true, langfuse: false, formatter: false, lsp: false, mcp },
    async init(dir) {
      await Bun.write(path.join(dir, "entry.ts"), source)
    },
  })
}

function watcher(enabled: boolean) {
  const key = "TESTAGENT_DISABLE_CONFIG_WATCH"
  const previous = process.env[key]
  process.env[key] = String(!enabled)
  return {
    [Symbol.dispose]() {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    },
  }
}

async function api(dir: string) {
  const { Server } = await import("@/server/server")
  const host = await Server.listen({ hostname: "127.0.0.1", port: 0 })
  const request = async (route: string, method = "GET", data?: object) => {
    const url = new URL(route, host.url)
    url.searchParams.set("directory", dir)
    const res = await fetch(url, {
      method,
      ...(data && { headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
    })
    expect(res.status, `${method} ${route}: ${res.ok ? "" : await res.text()}`).toBe(200)
    return res.json()
  }
  return {
    request,
    async commands() {
      const items: { name: string }[] = await request("/command")
      return items.map((item) => item.name)
    },
    async reload(route: string) {
      expect(await request(route, "POST")).toEqual({ success: true })
    },
    [Symbol.asyncDispose]: () => host.stop(true),
  }
}

test.each(["/skill/reload", "/command/reload", "/agent/reload"])(
  "POST %s 不改文件也保留本地插件注入的命令",
  async (route) => {
    await using dir = await project()
    await using http = await api(dir.path)
    // 确认钩子已经生效，但不预热命令缓存，以免旧列表掩盖贡献丢失。
    expect(await http.request("/config")).toMatchObject({ command: { demo: { template: "demo" } } })
    await http.reload(route)
    expect(await http.commands()).toContain("demo")
  },
  30_000,
)

function remote(url: URL) {
  return { probe: { type: "remote", url: url.href, oauth: false } } satisfies Config.Info["mcp"]
}

function prompts(catalog: { name: string }, observe?: (method: string) => void | Promise<void>) {
  const starts: string[] = []
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 })
      const body = (await req.json()) as { method: string }
      if (body.method === "initialize") starts.push(catalog.name)
      await observe?.(body.method)
      const server = new McpServer({ name: "probe", version: "1" })
      server.registerTool("ping", {}, () => ({ content: [{ type: "text", text: "pong" }] }))
      server.registerPrompt(catalog.name, {}, () => ({ messages: [] }))
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
      await server.connect(transport)
      try {
        return await transport.handleRequest(req, { parsedBody: body })
      } finally {
        await server.close()
      }
    },
  })
  return { starts, url: host.url, [Symbol.asyncDispose]: () => host.stop(true) }
}

test("POST /mcp/reload 返回后首次读取就替换提示词命令，且保留插件命令", async () => {
  const catalog = { name: "before" }
  await using mcp = prompts(catalog)
  await using dir = await project(remote(mcp.url))
  await using http = await api(dir.path)
  const before = await http.commands()
  expect(before).toContain("probe:before")
  expect(before).toContain("demo")

  // 只替换远端目录，不碰配置文件，也不发送列表变更通知。
  catalog.name = "after"
  await http.reload("/mcp/reload")
  const after = await http.commands()
  expect(after).toContain("probe:after")
  expect(after).not.toContain("probe:before")
  expect(after).toContain("demo")
  expect(mcp.starts).toEqual(["before", "after"])
}, 30_000)

test("手动 MCP 重连期间保存新配置，收敛后可见最新服务与磁盘命令", async () => {
  using watch = watcher(true)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const catalog = { name: "before" }
  await using first = prompts(catalog, (method) => {
    if (catalog.name !== "manual" || method !== "tools/list") return
    entered.resolve()
    return release.promise
  })
  await using last = prompts({ name: "latest" })
  await using dir = await project(remote(first.url))
  await using http = await api(dir.path)
  expect(await http.commands()).toContain("probe:before")
  const file = Bun.file(path.join(dir.path, "opencode.json"))
  const cfg = { ...(await file.json()), mcp: remote(last.url), command: { saved: { template: "latest" } } }

  const save = async () => {
    await withTimeout(entered.promise, 8_000, "手动重连未进入工具列举阶段")
    await Promise.all([
      waitGlobalBusEventPromise({
        message: "未收到该项目保存 MCP 配置的确认",
        predicate: (e) => e.directory === dir.path && e.payload.type === "config.updated" && e.payload.properties.mcp,
      }),
      Bun.write(file, JSON.stringify(cfg)).finally(release.resolve),
    ])
  }
  catalog.name = "manual"
  await Promise.all([http.reload("/mcp/reload"), save()]).finally(release.resolve)
  const after = await http.commands()
  expect(after).toContain("saved")
  expect(after.filter((name) => name.startsWith("probe:"))).toEqual(["probe:latest"])
}, 30_000)

test("真实会话的插件直调 /mcp/reload 返回忙，不重连且不打断任务", async () => {
  await using mcp = prompts({ name: "before" })
  await using dir = await project(remote(mcp.url), nested)
  await using http = await api(dir.path)
  expect(await http.commands()).toContain("probe:before")
  const session = await http.request("/session", "POST")
  try {
    const [, result] = await Promise.all([
      waitGlobalBusEventPromise({
        message: "会话未进入忙状态",
        predicate: (e) =>
          e.directory === dir.path &&
          e.payload.type === "session.status" &&
          e.payload.properties.sessionID === session.id &&
          e.payload.properties.status.type === "busy",
      }),
      http.request(`/session/${session.id}/shell`, "POST", {
        agent: "build",
        model: { providerID: "local", modelID: "unused" },
        command: "echo active",
      }),
    ])
    expect(result.parts[0].state).toMatchObject({ status: "completed", output: expect.stringContaining("active") })
    expect(await Bun.file(path.join(dir.path, "reply.json")).json()).toEqual({ status: 200, body: { success: false } })
    expect(mcp.starts).toEqual(["before"])
  } finally {
    await http.request(`/session/${session.id}`, "DELETE")
  }
}, 30_000)

test("手动更新配置时钩子回调本目录重载不等自身，外层成功后可读新贡献", async () => {
  using watch = watcher(false)
  await using dir = await project(undefined, nested)
  await using http = await api(dir.path)
  expect(await http.commands()).toContain("demo")
  const file = Bun.file(path.join(dir.path, "opencode.json"))
  // plugin_debug 属于插件相关字段，触发插件重载后钩子才有机会回调本目录重载。
  await Bun.write(file, JSON.stringify({ ...(await file.json()), username: "reenter", plugin_debug: false }))

  await http.reload("/skill/reload")
  expect(await http.request("/command")).toContainEqual(expect.objectContaining({ name: "demo", template: "reenter" }))
  expect(await Bun.file(path.join(dir.path, "reply.json")).json()).toEqual({ status: 200, body: { success: false } })
}, 30_000)
