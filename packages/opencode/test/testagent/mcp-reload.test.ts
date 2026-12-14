import { expect } from "bun:test"
import path from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Effect, Exit, Fiber, Layer } from "effect"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { MCP } from "@/mcp"
import { McpAuth } from "@/mcp/auth"
import { provideTmpdirInstance, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(MCP.defaultLayer, Config.defaultLayer, CrossSpawnSpawner.defaultLayer))

function serve(list?: (name: string, signal: AbortSignal) => Promise<void> | undefined) {
  return Effect.gen(function* () {
    const starts: string[] = []
    const http = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(req) {
            if (req.method !== "POST") return new Response(null, { status: 405 })
            const body = (await req.json()) as { method: string }
            const name = new URL(req.url).pathname.slice(1)
            if (body.method === "initialize") starts.push(name)
            if (body.method === "tools/list") await list?.(name, req.signal)

            const server = new McpServer({ name, version: "1" })
            server.registerTool(name, {}, () => ({ content: [{ type: "text", text: name }] }))
            const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
            await server.connect(transport)
            try {
              return await transport.handleRequest(req, { parsedBody: body })
            } finally {
              await server.close()
            }
          },
        }),
      ),
      (http) => Effect.promise(() => http.stop(true)),
    )
    return {
      starts,
      entry: (name: string) => ({ type: "remote" as const, url: new URL(name, http.url).href, oauth: false as const }),
    }
  })
}

function pause() {
  const ready = Promise.withResolvers<void>()
  const hold = Promise.withResolvers<void>()
  return {
    wait: Effect.promise(() => ready.promise).pipe(Effect.timeout("3 seconds")),
    release: hold.resolve,
    enter: (signal: AbortSignal) => {
      ready.resolve()
      if (signal.aborted) hold.resolve()
      else signal.addEventListener("abort", () => hold.resolve(), { once: true })
      return hold.promise
    },
  }
}

const write = (dir: string, mcp: Config.Info["mcp"]) =>
  Effect.promise(() =>
    Bun.write(path.join(dir, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", mcp })),
  )

const update = Effect.fnUntraced(function* (dir: string, entries: Config.Info["mcp"]) {
  yield* write(dir, entries)
  yield* (yield* Config.Service).invalidateInstance()
  yield* (yield* MCP.Service).reconcile()
})

it.instance(
  "差量更新只重连修改的服务，配置键顺序不影响已有连接",
  () =>
    Effect.gen(function* () {
      const dir = (yield* TestInstance).directory
      const mcp = yield* MCP.Service
      const http = yield* serve()
      yield* write(dir, { a: http.entry("a1"), b: { ...http.entry("b"), headers: { x: "1", y: "2" } } })
      const before = yield* mcp.clients()
      yield* update(dir, { b: { ...http.entry("b"), headers: { y: "2", x: "1" } }, a: http.entry("a2") })
      const after = yield* mcp.clients()
      expect(after.a).not.toBe(before.a)
      expect(before.a.transport).toBeUndefined()
      expect(after.b).toBe(before.b)
      expect(http.starts.toSorted()).toEqual(["a1", "a2", "b"])
      expect(Object.keys(yield* mcp.tools()).sort()).toEqual(["a_a2", "b_b"])
    }),
  { git: true },
)

it.instance(
  "删除和 null 移除文件服务，完整或简写的禁用仅保留状态",
  () =>
    Effect.gen(function* () {
      const dir = (yield* TestInstance).directory
      const http = yield* serve()
      const mcp = yield* MCP.Service
      yield* write(dir, { a: http.entry("a"), b: http.entry("b"), c: http.entry("c"), d: http.entry("d") })
      const before = Object.values(yield* mcp.clients())
      expect(before).toHaveLength(4)
      yield* update(dir, { b: null, c: { ...http.entry("c"), enabled: false }, d: { enabled: false } })
      expect(yield* mcp.status()).toEqual({ c: { status: "disabled" }, d: { status: "disabled" } })
      expect(yield* mcp.clients()).toEqual({})
      expect(yield* mcp.tools()).toEqual({})
      expect(before.every((client) => !client.transport)).toBe(true)
      yield* update(dir, { d: http.entry("d") })
      expect(yield* mcp.status()).toEqual({ d: { status: "connected" } })
      expect(http.starts.toSorted()).toEqual(["a", "b", "c", "d", "d"])
    }),
  { git: true },
)

it.instance(
  "运行时新增与同名覆盖在自动更新时保持原连接，手动重载按有效配置强制重连",
  () =>
    Effect.gen(function* () {
      const dir = (yield* TestInstance).directory
      const http = yield* serve()
      const mcp = yield* MCP.Service
      yield* write(dir, { a: http.entry("disk") })
      yield* mcp.add("a", http.entry("override"))
      yield* mcp.add("b", http.entry("runtime"))
      const before = yield* mcp.clients()
      for (const a of [http.entry("edited"), { enabled: false }, null]) {
        yield* update(dir, { a, b: { enabled: false } })
        const clients = yield* mcp.clients()
        expect(clients.a).toBe(before.a)
        expect(clients.b).toBe(before.b)
      }
      yield* write(dir, {})
      yield* mcp.reload()
      const after = yield* mcp.clients()
      expect(after.a).not.toBe(before.a)
      expect(after.b).not.toBe(before.b)
      expect(yield* mcp.status()).toEqual({ a: { status: "connected" }, b: { status: "connected" } })
      expect(Object.keys(yield* mcp.tools()).sort()).toEqual(["a_override", "b_runtime"])
      expect(http.starts.toSorted()).toEqual(["disk", "override", "override", "runtime", "runtime"])
    }),
  { git: true },
)

it.instance(
  "冷启动手动重载不拉起刚禁用的服务，也不会对新配置重复握手",
  () =>
    Effect.gen(function* () {
      const dir = (yield* TestInstance).directory
      const http = yield* serve()
      const mcp = yield* MCP.Service
      yield* write(dir, { a: http.entry("stale") })
      expect((yield* (yield* Config.Service).get()).mcp?.a).toEqual(http.entry("stale"))
      yield* write(dir, { a: { ...http.entry("stale"), enabled: false }, b: http.entry("fresh") })
      yield* mcp.reload()
      expect(http.starts).toEqual(["fresh"])
      expect(yield* mcp.status()).toEqual({ a: { status: "disabled" }, b: { status: "connected" } })
    }),
  { git: true },
)

it.instance(
  "同名重连尚未完成时的运行时注册等待移交，不被下一次磁盘更新覆盖",
  () =>
    Effect.gen(function* () {
      const dir = (yield* TestInstance).directory
      const blocked = pause()
      const http = yield* serve((name, signal) => (name === "slow" ? blocked.enter(signal) : undefined))
      const mcp = yield* MCP.Service
      yield* write(dir, { a: http.entry("before") })
      const before = (yield* mcp.clients()).a
      yield* write(dir, { a: http.entry("slow") })
      const reload = yield* mcp.reload().pipe(Effect.forkScoped({ startImmediately: true }))
      yield* blocked.wait
      const added = yield* mcp.add("a", http.entry("override")).pipe(Effect.forkScoped({ startImmediately: true }))
      expect(added.pollUnsafe()).toBeUndefined()
      blocked.release()
      yield* Fiber.join(reload)
      yield* Fiber.join(added)
      yield* update(dir, { a: http.entry("edited") })
      expect(before.transport).toBeUndefined()
      expect(http.starts).toEqual(["before", "slow", "override"])
      expect(Object.keys(yield* mcp.tools())).toEqual(["a_override"])
    }),
  { git: true },
)

it.instance(
  "并发的自动与手动请求合并为强制补跑，均等到该轮工具列表就绪",
  () =>
    Effect.gen(function* () {
      const a = pause()
      const b = pause()
      const pauses = [a, b]
      const http = yield* serve((_, signal) => pauses.shift()?.enter(signal))
      const mcp = yield* MCP.Service
      yield* write((yield* TestInstance).directory, { server: http.entry("probe") })
      const first = yield* mcp.reload().pipe(Effect.forkScoped({ startImmediately: true }))
      yield* a.wait
      const auto = yield* mcp.reconcile().pipe(Effect.forkScoped({ startImmediately: true }))
      const manual = yield* mcp.reload().pipe(Effect.forkScoped({ startImmediately: true }))
      expect(auto.pollUnsafe()).toBeUndefined()
      expect(manual.pollUnsafe()).toBeUndefined()
      a.release()
      yield* b.wait
      yield* Fiber.interrupt(first)
      expect(auto.pollUnsafe()).toBeUndefined()
      expect(manual.pollUnsafe()).toBeUndefined()
      yield* Fiber.interrupt(auto)
      expect(manual.pollUnsafe()).toBeUndefined()
      b.release()
      yield* Fiber.join(manual)
      expect(http.starts).toEqual(["probe", "probe"])
      expect(Object.keys(yield* mcp.tools())).toEqual(["server_probe"])
    }),
  { git: true },
)

it.instance(
  "取消正在列举工具的首次重载，已排队的调用能接手并读到新配置",
  () =>
    Effect.gen(function* () {
      const blocked = pause()
      const aborted = Promise.withResolvers<void>()
      const http = yield* serve((name, signal) => {
        if (name !== "slow") return
        signal.addEventListener("abort", () => aborted.resolve(), { once: true })
        return blocked.enter(signal)
      })
      yield* Effect.addFinalizer(() => Effect.sync(blocked.release))
      const mcp = yield* MCP.Service
      const dir = (yield* TestInstance).directory
      yield* write(dir, { a: http.entry("slow") })
      const first = yield* mcp.reload().pipe(Effect.forkScoped({ startImmediately: true }))
      yield* blocked.wait
      yield* write(dir, { a: http.entry("fast") })
      const next = yield* mcp.reload().pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Fiber.interrupt(first)
      yield* Fiber.join(next).pipe(Effect.timeout("3 seconds"))
      yield* Effect.promise(() => aborted.promise).pipe(Effect.timeout("3 seconds"))
      expect(http.starts).toEqual(["slow", "fast"])
      expect(Object.keys(yield* mcp.tools())).toEqual(["a_fast"])
    }),
  { git: true },
)

it.instance(
  "等待者取消不丢失已合并的补跑，也不阻塞其他实例",
  () =>
    Effect.gen(function* () {
      const blocked = pause()
      const once = [blocked]
      const http = yield* serve((name, signal) => (name === "first" ? once.shift()?.enter(signal) : undefined))
      const mcp = yield* MCP.Service
      yield* write((yield* TestInstance).directory, { a: http.entry("first") })
      const first = yield* mcp.reload().pipe(Effect.forkScoped({ startImmediately: true }))
      yield* blocked.wait
      const waiter = yield* mcp.reload().pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Fiber.interrupt(waiter)
      yield* provideTmpdirInstance(
        (dir) =>
          Effect.gen(function* () {
            yield* write(dir, { a: http.entry("second") })
            yield* mcp.reload().pipe(Effect.timeout("3 seconds"))
            expect(Object.keys(yield* mcp.tools())).toEqual(["a_second"])
          }),
        { git: true },
      )
      blocked.release()
      yield* Fiber.join(first)
      expect(http.starts).toEqual(["first", "second", "first"])
    }),
  { git: true },
)

it.instance(
  "配置失效出现缺陷后释放实例锁，下一次手动重载能实际重连",
  () =>
    Effect.gen(function* () {
      const cfg = yield* Config.Service
      const faults = [new Error("注入一次配置缺陷")]
      const injected = Layer.succeed(Config.Service, {
        ...cfg,
        invalidate: () =>
          Effect.suspend(() => {
            const err = faults.pop()
            return err ? Effect.die(err) : cfg.invalidate()
          }),
      })
      const http = yield* serve()
      yield* write((yield* TestInstance).directory, { a: http.entry("probe") })
      yield* MCP.Service.use((mcp) =>
        Effect.gen(function* () {
          expect(Exit.isFailure(yield* mcp.reload().pipe(Effect.exit))).toBe(true)
          expect(http.starts).toEqual([])
          yield* mcp.reload().pipe(Effect.timeout("3 seconds"))
          expect(http.starts).toEqual(["probe"])
        }),
      ).pipe(
        Effect.provide(
          Layer.fresh(MCP.layer).pipe(
            Layer.provide(McpAuth.layer),
            Layer.provide(Bus.layer),
            Layer.provide(injected),
            Layer.provide(CrossSpawnSpawner.defaultLayer),
            Layer.provide(AppFileSystem.defaultLayer),
          ),
        ),
      )
    }),
  { git: true },
)
