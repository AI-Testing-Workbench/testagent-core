import { afterAll, beforeAll, expect } from "bun:test"
import { Effect, Exit, Fiber, Latch, Layer, Queue } from "effect"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Global } from "@opencode-ai/core/global"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { Command } from "@/command"
import { Config } from "@/config/config"
import { getAdapter, listAdapters } from "@/control-plane/adapters"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { Plugin } from "@/plugin"
import { ModelID, ProviderID } from "@/provider/schema"
import type { MessageV2 } from "@/session/message-v2"
import { SessionRunState } from "@/session/run-state"
import { MessageID, SessionID } from "@/session/schema"
import { SessionStatus } from "@/session/status"
import { PluginReload } from "@/testagent/plugin-reload"
import { ToolRegistry } from "@/tool/registry"
import { provideTmpdirInstance, tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    PluginReload.defaultLayer,
    Plugin.defaultLayer,
    SessionRunState.defaultLayer,
    SessionStatus.defaultLayer,
    Command.defaultLayer,
    Config.defaultLayer,
    ToolRegistry.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
  ),
)

// npm 安装锁按目录跨服务共享，不能等同进程其他测试已启动的联网安装。
const home = await tmpdir()
const previous = Global.Path.config
const offline = process.env.npm_config_offline
beforeAll(() => {
  Global.Path.config = home.path
  process.env.npm_config_offline = "true"
})
afterAll(async () => {
  Global.Path.config = previous
  if (offline === undefined) delete process.env.npm_config_offline
  else process.env.npm_config_offline = offline
  await home[Symbol.asyncDispose]()
})

function result(): MessageV2.WithParts {
  return {
    info: {
      id: MessageID.ascending(),
      role: "user",
      sessionID: SessionID.descending(),
      agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
      time: { created: 1 },
    },
    parts: [],
  }
}

const write = (dir: string, cfg: Config.Info) =>
  Effect.promise(() =>
    Bun.write(path.join(dir, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", ...cfg })),
  ).pipe(Effect.andThen(Config.Service.use((config) => config.invalidateInstance())))

const watch = Effect.fnUntraced(function* (dir: string) {
  const events = yield* Queue.unbounded<string>()
  const handler = (event: GlobalEvent) => {
    if (event.directory !== dir) return
    if (event.payload.type === "server.instance.disposed" || event.payload.properties?.reason === "plugin-status") {
      Queue.offerUnsafe(events, event.payload.type)
    }
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => GlobalBus.on("event", handler)),
    () => Effect.sync(() => GlobalBus.off("event", handler)),
  )
  return events
})

const applied = (events: Queue.Queue<string>) =>
  Queue.take(events).pipe(
    Effect.timeout("8 seconds"),
    Effect.tap((type) => Effect.sync(() => expect(type).toBe("global.config.updated"))),
  )

it.live("运行和退避中的任务完成后，同目录多次保存只激活最后一份配置", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const plugin = yield* Plugin.Service
        const reload = yield* PluginReload.Service
        const run = yield* SessionRunState.Service
        const status = yield* SessionStatus.Service
        const tools = yield* ToolRegistry.Service
        const command = yield* Command.Service
        yield* plugin.init()
        expect(yield* tools.ids()).not.toContain("update_goal")
        expect(yield* command.get("goal")).toBeUndefined()
        const events = yield* watch(dir)

        const prompt = result()
        const shell = result()
        const started = yield* Latch.make()
        const retrying = yield* Latch.make()
        const finish = yield* Latch.make()
        const release = yield* Latch.make()
        const interrupted = Effect.die("插件重载不得中断任务")
        const a = yield* run
          .ensureRunning(
            prompt.info.sessionID,
            interrupted,
            started.open.pipe(Effect.andThen(finish.await), Effect.as(prompt)),
          )
          .pipe(Effect.forkScoped)
        const b = yield* run
          .startShell(
            shell.info.sessionID,
            interrupted,
            retrying.open.pipe(Effect.andThen(release.await), Effect.as(shell)),
          )
          .pipe(Effect.forkScoped)
        yield* started.await
        yield* retrying.await
        expect((yield* status.get(shell.info.sessionID)).type).toBe("busy")
        yield* write(dir, { langfuse: false, goal: { enabled: false }, command: { obsolete: { template: "unused" } } })
        const ticket = yield* reload.request()
        expect(yield* ticket.pipe(Effect.timeout("1 second"))).toBe(false)
        yield* status.set(prompt.info.sessionID, {
          type: "retry",
          next: Date.now() + 600_000,
          attempt: 1,
          message: "稍后重试",
        })
        yield* write(dir, { langfuse: false, goal: { enabled: true } })
        yield* reload.request()
        yield* reload.request()
        yield* release.open
        expect(yield* Fiber.join(b)).toBe(shell)
        expect((yield* status.get(prompt.info.sessionID)).type).toBe("retry")
        expect(yield* reload.settle().pipe(Effect.timeout("1 second"))).toBe(false)
        expect(yield* plugin.list()).toEqual([])

        // 处理器可能比运行任务先发布 idle；另一目录可以完成，但本目录不能据此放行。
        yield* status.set(prompt.info.sessionID, { type: "idle" })
        expect(yield* status.tryIdle(Effect.die("运行任务不得被打断"))).toBe(false)
        expect(yield* ticket.pipe(Effect.timeout("1 second"))).toBe(false)
        yield* provideTmpdirInstance(
          (other) =>
            Effect.gen(function* () {
              const notifications = yield* watch(other)
              yield* reload.request()
              yield* applied(notifications)
              expect(yield* ticket).toBe(false)
            }),
          { config: { plugin_enable: false } },
        )
        expect(Queue.sizeUnsafe(events)).toBe(0)
        expect(yield* tools.ids()).not.toContain("update_goal")

        yield* finish.open
        expect(yield* Fiber.join(a)).toBe(prompt)
        expect(yield* ticket).toBe(true)
        expect(yield* tools.ids()).toContain("update_goal")
        expect(yield* command.get("goal")).toBeDefined()
        expect(yield* command.get("obsolete")).toBeUndefined()
        yield* applied(events)
        expect(Queue.sizeUnsafe(events)).toBe(0)
      }),
    { config: { plugin_enable: false } },
  ),
)

it.live("插件独占刷新期间启动的任务等待放行而不是被取消", () =>
  provideTmpdirInstance(() =>
    Effect.gen(function* () {
      const status = yield* SessionStatus.Service
      const run = yield* SessionRunState.Service
      const entered = yield* Latch.make()
      const finish = yield* Latch.make()
      const started = yield* Latch.make()
      const gate = yield* status.idle(entered.open.pipe(Effect.andThen(finish.await))).pipe(Effect.forkScoped)
      yield* entered.await
      const msg = result()
      const next = yield* run
        .ensureRunning(msg.info.sessionID, Effect.die("任务被取消"), started.open.pipe(Effect.as(msg)))
        .pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Effect.yieldNow
      expect((yield* status.get(msg.info.sessionID)).type).toBe("idle")
      expect(next.pollUnsafe()).toBeUndefined()
      yield* finish.open
      yield* Fiber.join(gate)
      yield* started.await
      expect(yield* Fiber.join(next)).toBe(msg)
    }),
  ),
)

it.instance("尝试独占在忙或重试时立即拒绝，失败与取消都释放许可", () =>
  Effect.gen(function* () {
    const status = yield* SessionStatus.Service
    const reload = yield* PluginReload.Service
    const id = SessionID.descending()
    const denied = Effect.die("被拒绝的工作不能执行")
    yield* status.set(id, { type: "busy" })
    expect(yield* status.tryIdle(denied)).toBe(false)
    expect(yield* reload.settle()).toBe(true)
    const ticket = yield* reload.request(false)
    yield* status.set(id, { type: "retry", attempt: 1, next: Date.now() + 60_000, message: "等待" })
    expect(yield* status.tryIdle(denied)).toBe(false)
    expect(yield* ticket.pipe(Effect.timeout("1 second"))).toBe(false)
    yield* status.set(id, { type: "idle" })
    expect(yield* ticket).toBe(true)

    expect(yield* status.tryIdle(Effect.fail("失败")).pipe(Effect.flip)).toBe("失败")
    const entered = yield* Latch.make()
    const writer = yield* status.tryIdle(entered.open.pipe(Effect.andThen(Effect.never))).pipe(Effect.forkScoped)
    yield* entered.await
    expect(yield* status.tryIdle(denied)).toBe(false)
    const run = yield* status.run(Effect.succeed("放行")).pipe(Effect.forkScoped({ startImmediately: true }))
    const set = yield* status.set(id, { type: "busy" }).pipe(Effect.forkScoped({ startImmediately: true }))
    expect(run.pollUnsafe()).toBeUndefined()
    expect(set.pollUnsafe()).toBeUndefined()
    yield* Fiber.interrupt(writer)
    expect(yield* Fiber.join(run)).toBe("放行")
    yield* Fiber.join(set)
    expect(yield* status.tryIdle(denied)).toBe(false)
    yield* status.set(id, { type: "idle" })
    expect(yield* status.tryIdle(Effect.void)).toBe(true)
  }),
)

it.live("目录销毁后未获准入的插件凭证不再等待", () =>
  Effect.gen(function* () {
    const reload = yield* PluginReload.Service
    const status = yield* SessionStatus.Service
    const ticket = yield* provideTmpdirInstance(() =>
      status.set(SessionID.descending(), { type: "busy" }).pipe(Effect.andThen(reload.request(false))),
    ).pipe(Effect.scoped)
    expect(Exit.hasInterrupts(yield* ticket.pipe(Effect.exit, Effect.timeout("1 second")))).toBe(true)
  }),
)

it.live("一批插件刷新异常不会报告成功或堵住后续批次", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const reload = yield* PluginReload.Service
        const err = new Error("完成通知失败")
        const notices = yield* Queue.unbounded<string>()
        const fail = (event: GlobalEvent) => {
          if (event.directory !== dir || event.payload.properties?.reason !== "plugin-status") return
          throw err
        }
        const ticket = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              Effect.sync(() => GlobalBus.on("event", fail)),
              () => Effect.sync(() => GlobalBus.off("event", fail)),
            )
            const first = yield* reload.request(true, () => Queue.offerUnsafe(notices, "first"))
            expect(Exit.hasDies(yield* Effect.exit(first))).toBe(true)
            return first
          }),
        )
        expect(Exit.hasDies(yield* Effect.exit(ticket))).toBe(true)
        expect(Queue.sizeUnsafe(notices)).toBe(0)
        const next = yield* reload.request(true, () => Queue.offerUnsafe(notices, "next"))
        expect(yield* next).toBe(true)
        expect(yield* Queue.take(notices).pipe(Effect.timeout("1 second"))).toBe("next")
      }),
    { config: { plugin_enable: false } },
  ),
)

it.live("本地入口原位修改、加载失败和禁用均更新真实钩子、注册及状态", () =>
  provideTmpdirInstance((dir) =>
    Effect.gen(function* () {
      const file = path.join(dir, "entry.ts")
      const spec = pathToFileURL(file).href
      const type = "reload-test"
      const project = (yield* InstanceState.context).project.id
      const source = (value: string) =>
        Effect.promise(() =>
          Bun.write(
            file,
            `
      export default async ({ experimental_workspace }) => {
        experimental_workspace.register(${JSON.stringify(type)}, { name: ${JSON.stringify(value)} })
        return {
          "experimental.chat.system.transform": (_, out) => out.system.push(${JSON.stringify(value)}),
          config(cfg) {
            cfg.command ??= {}
            cfg.command.contributed = { template: ${JSON.stringify(value)} }
            cfg.command.calls = { template: String(Number(cfg.command.calls?.template ?? 0) + 1) }
          },
        }
      }
    `,
          ),
        )
      yield* source("first")
      yield* write(dir, { plugin_debug: true, langfuse: false, plugin: [spec] })
      const plugin = yield* Plugin.Service
      const reload = yield* PluginReload.Service
      const config = yield* Config.Service
      const trigger = () => plugin.trigger("experimental.chat.system.transform", {}, { system: [] as string[] })
      expect(yield* reload.settle()).toBe(true)
      expect(listAdapters(project).some((a) => a.type === type)).toBe(false)
      expect((yield* config.get()).command?.calls).toBeUndefined()
      yield* plugin.init()
      expect((yield* trigger()).system).toContain("first")
      const initial = yield* plugin.list()
      expect(yield* reload.settle()).toBe(true)
      expect(yield* plugin.list()).toBe(initial)
      expect((yield* config.get()).command?.calls?.template).toBe("1")
      const events = yield* watch(dir)
      const listeners = GlobalBus.listenerCount("event")
      yield* source("second")
      yield* config.invalidateInstance()
      yield* reload.request()
      yield* applied(events)
      expect((yield* trigger()).system).toEqual(["second"])
      expect(GlobalBus.listenerCount("event")).toBe(listeners)
      expect(listAdapters(project).find((a) => a.type === type)?.name).toBe("second")
      expect((yield* config.get()).plugin_status?.success).toEqual([spec])

      const hooks = yield* plugin.list()
      const adapter = getAdapter(project, type)
      const command = yield* Command.Service
      yield* write(dir, { username: "other", plugin_debug: true, langfuse: false, plugin: [spec] })
      expect((yield* config.get()).command?.contributed).toBeUndefined()
      const replay = yield* reload.request(false)
      expect(yield* replay).toBe(true)
      expect((yield* command.get("contributed"))?.template).toBe("second")
      expect((yield* config.get()).command?.calls?.template).toBe("1")
      yield* applied(events)
      expect(yield* plugin.list()).toBe(hooks)
      expect(getAdapter(project, type)).toBe(adapter)

      yield* Effect.promise(() => Bun.write(file, 'export default async () => { throw new Error("初始化失败") }'))
      yield* config.invalidateInstance()
      yield* reload.request()
      yield* applied(events)
      expect((yield* config.get()).plugin_status).toEqual({ success: [], failed: [{ spec, error: "初始化失败" }] })
      expect(listAdapters(project).some((a) => a.type === type)).toBe(false)
      yield* write(dir, { plugin_enable: false, plugin: [spec] })
      yield* reload.request()
      yield* applied(events)
      expect(yield* plugin.list()).toEqual([])
      expect(GlobalBus.listenerCount("event")).toBe(listeners - 1)
      expect((yield* config.get()).plugin_status).toEqual({ success: [], failed: [] })
    }),
  ),
)

const stall = Effect.fnUntraced(function* (during = Effect.void) {
  const bridge = yield* EffectBridge.make()
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch() {
          await bridge.promise(during)
          started.resolve()
          await finish.promise
          return new Response("ok")
        },
      }),
    ),
    (s) =>
      Effect.promise(async () => {
        finish.resolve()
        await s.stop(true)
      }),
  )
  return {
    url: server.url.href,
    started: Effect.promise(() => started.promise).pipe(Effect.timeout("5 seconds")),
    finish: finish.resolve,
  }
})

it.live("慢钩子重入不等自身，取消一个并发等待者不影响其他凭证读回命令", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const plugin = yield* Plugin.Service
        const command = yield* Command.Service
        const reload = yield* PluginReload.Service
        const inner: boolean[] = []
        const gate = yield* stall(
          reload.settle().pipe(
            Effect.tap((ok) => Effect.sync(() => inner.push(ok))),
            Effect.asVoid,
          ),
        )
        yield* plugin.init()
        const events = yield* watch(dir)
        const file = path.join(dir, "slow.ts")
        yield* Effect.promise(() =>
          Bun.write(
            file,
            `export default async () => ({
      async config(cfg) {
        await fetch(${JSON.stringify(gate.url)})
        cfg.command ??= {}
        cfg.command.late = { template: "late" }
      },
    })`,
          ),
        )
        yield* write(dir, { plugin_debug: true, langfuse: false, plugin: [pathToFileURL(file).href] })
        const ticket = yield* reload.request()
        const first = yield* ticket.pipe(Effect.forkScoped({ startImmediately: true }))
        yield* gate.started
        expect(inner).toEqual([false])
        const second = yield* ticket.pipe(Effect.forkScoped({ startImmediately: true }))
        const late = yield* reload.request(false)
        expect(yield* late.pipe(Effect.timeout("1 second"))).toBe(false)
        expect(yield* command.get("late")).toBeUndefined()
        expect(Queue.sizeUnsafe(events)).toBe(0)
        expect(first.pollUnsafe()).toBeUndefined()
        yield* Fiber.interrupt(first)
        expect(second.pollUnsafe()).toBeUndefined()
        gate.finish()
        expect(yield* Fiber.join(second)).toBe(true)
        expect((yield* command.get("late"))?.template).toBe("late")
        expect(yield* late).toBe(true)
        expect(yield* reload.settle()).toBe(true)
        yield* applied(events)
      }),
    { config: { plugin_enable: false } },
  ),
)

it.live("激活期间的新保存替代过期快照，下一任务只看到最新插件", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const gate = yield* stall()
        const file = path.join(dir, "slow.ts")
        const plugin = yield* Plugin.Service
        const reload = yield* PluginReload.Service
        const runners = yield* SessionRunState.Service
        yield* plugin.init()
        const events = yield* watch(dir)
        yield* Effect.promise(() =>
          Bun.write(
            file,
            `export default async () => ({ async config() { await fetch(${JSON.stringify(gate.url)}) } })`,
          ),
        )
        yield* write(dir, { plugin_debug: true, langfuse: false, plugin: [pathToFileURL(file).href] })
        const first = yield* reload.request()
        yield* gate.started
        const msg = result()
        const task = yield* runners
          .ensureRunning(
            msg.info.sessionID,
            Effect.die("任务被取消"),
            Effect.gen(function* () {
              expect((yield* plugin.list()).some((hook) => hook.tool?.update_goal)).toBe(true)
              return msg
            }),
          )
          .pipe(Effect.forkScoped({ startImmediately: true }))
        yield* write(dir, { plugin_enable: false })
        yield* reload.request()
        yield* write(dir, { langfuse: false, goal: { enabled: true } })
        yield* reload.request()
        const last = yield* reload.request(false)
        expect(yield* last).toBe(false)
        gate.finish()
        expect(yield* first).toBe(true)
        expect(yield* last).toBe(true)
        expect(yield* Fiber.join(task)).toBe(msg)
        yield* applied(events)
        expect(Queue.sizeUnsafe(events)).toBe(0)
      }),
    { config: { plugin_enable: false } },
  ),
)
