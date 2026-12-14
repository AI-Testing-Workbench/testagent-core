import { describe, expect } from "bun:test"
import { Duration, Effect, Exit, Layer, Queue, Stream } from "effect"
import path from "path"
import fs from "node:fs/promises"
import { ConfigWatch } from "../../src/testagent/config-watch"
import { Bus } from "../../src/bus"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { Config } from "@/config/config"
import { Global } from "@opencode-ai/core/global"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { provideInstance, provideTmpdirInstance } from "../fixture/fixture"
import { Agent } from "../../src/agent/agent"
import { Command } from "../../src/command"
import { Skill } from "../../src/skill"
import { SessionID } from "@/session/schema"
import { SessionStatus } from "@/session/status"
import { testEffect } from "../lib/effect"

const it = testEffect(
  // 同一模块级 defaultLayer 常量经 effect 全局 memoMap 去重,与 ConfigWatch 内部共享同一服务实例
  Layer.mergeAll(
    ConfigWatch.defaultLayer,
    Bus.layer,
    Config.defaultLayer,
    Agent.defaultLayer,
    Command.defaultLayer,
    Skill.defaultLayer,
    SessionStatus.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
  ),
)

type Updated = { directory: string; mcp: boolean; provider: boolean; plugin: boolean }

// 启动 ConfigWatch 并开始收集 config.updated 事件
function collect() {
  return Effect.gen(function* () {
    const bus = yield* Bus.Service
    yield* (yield* ConfigWatch.Service).init()
    const q = yield* Queue.unbounded<Updated>()
    yield* bus.subscribe(ConfigWatch.Event.Updated).pipe(
      Stream.runForEach((evt) => Queue.offer(q, evt.properties)),
      Effect.forkScoped,
    )
    return q
  })
}

const write = (dir: string, config: Record<string, unknown>) =>
  Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(config)))

const expectUpdate = (q: Queue.Dequeue<Updated, never>, timeout: Duration.Input = "5 seconds") =>
  Queue.take(q).pipe(Effect.timeout(timeout), Effect.exit)

const completions = Effect.fnUntraced(function* (dir: string) {
  const events = yield* Queue.unbounded<string>()
  const listener = (event: GlobalEvent) => {
    if (
      event.directory === dir &&
      event.payload.type === "global.config.updated" &&
      event.payload.properties?.reason === "hot-reload-complete"
    ) {
      Queue.offerUnsafe(events, event.payload.id)
    }
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => GlobalBus.on("event", listener)),
    () => Effect.sync(() => GlobalBus.off("event", listener)),
  )
  return events
})

describe("config watch", () => {
  it.live("自动保存等目录空闲后按批通知，无变更或无效保存不通知", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const notices = yield* completions(dir)
          const q = yield* collect()
          const status = yield* SessionStatus.Service
          const session = SessionID.descending()
          yield* status.set(session, { type: "busy" })
          yield* write(dir, { plugin_enable: false, plugin_debug: true, username: "first" })
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          yield* status.set(session, { type: "retry", next: Date.now() + 60000, attempt: 1, message: "等待重试" })
          const latest = { plugin_enable: false, plugin_debug: false, username: "last" }
          yield* write(dir, latest)
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          expect(Queue.sizeUnsafe(notices)).toBe(0)
          yield* status.set(session, { type: "idle" })
          expect(yield* Queue.take(notices).pipe(Effect.timeout("5 seconds"))).toBeTruthy()
          expect((yield* (yield* Config.Service).get()).username).toBe("last")
          yield* write(dir, latest)
          expect(Exit.isFailure(yield* Queue.take(notices).pipe(Effect.timeout("350 millis"), Effect.exit))).toBe(true)
          yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), "{broken"))
          expect(Exit.isFailure(yield* Queue.take(notices).pipe(Effect.timeout("350 millis"), Effect.exit))).toBe(true)
        }),
      { git: true, config: { plugin_enable: false } },
    ),
  )

  it.live("关闭文件监听后一次技能命令仍能发现三种来源，重复刷新不产生配置事件", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const before = process.env.TESTAGENT_DISABLE_CONFIG_WATCH
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (before === undefined) delete process.env.TESTAGENT_DISABLE_CONFIG_WATCH
              else process.env.TESTAGENT_DISABLE_CONFIG_WATCH = before
            }),
          )
          process.env.TESTAGENT_DISABLE_CONFIG_WATCH = "true"
          const notices = yield* completions(dir)
          const q = yield* collect()
          const watch = yield* ConfigWatch.Service
          const cfg = yield* Config.Service
          const agents = yield* Agent.Service
          const commands = yield* Command.Service
          const skills = yield* Skill.Service
          expect(yield* commands.get("ship")).toBeUndefined()
          expect((yield* agents.list()).some((a) => a.name === "helper")).toBe(false)
          expect((yield* skills.all()).some((s) => s.name === "check")).toBe(false)
          yield* Effect.promise(() =>
            Promise.all([
              Bun.write(path.join(dir, ".testagent/commands/ship.md"), "---\ndescription: ship\n---\n\nship"),
              Bun.write(path.join(dir, ".opencode/agent/helper.md"), "---\ndescription: helper\n---\n\nhelp"),
              Bun.write(
                path.join(dir, ".testagent/skills/check/SKILL.md"),
                "---\nname: check\ndescription: check\n---\n\ncheck",
              ),
            ]),
          )
          expect(yield* watch.reload("skill")).toBe(true)
          expect((yield* commands.get("ship"))?.source).toBe("command")
          expect((yield* commands.get("check"))?.source).toBe("skill")
          expect((yield* agents.list()).some((a) => a.name === "helper")).toBe(true)
          expect((yield* skills.all()).some((s) => s.name === "check")).toBe(true)
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)

          const snapshot = yield* cfg.get()
          expect(yield* watch.reload("skill")).toBe(true)
          expect(yield* cfg.get()).toBe(snapshot)
          expect(Exit.isFailure(yield* expectUpdate(q, "250 millis"))).toBe(true)
          expect(Queue.sizeUnsafe(notices)).toBe(0)
        }),
      { git: true, config: { plugin_enable: false } },
    ),
  )

  it.live("强制重载会重读已使用配置的文件引用，不需要改动主配置文件", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const cfg = yield* Config.Service
          const watch = yield* ConfigWatch.Service
          yield* Effect.promise(() => Bun.write(path.join(dir, "label.txt"), "first"))
          const q = yield* collect()
          expect((yield* cfg.get()).username).toBe("first")
          yield* Effect.promise(() => Bun.write(path.join(dir, "label.txt"), "second"))
          expect(yield* watch.reload("mcp")).toBe(true)
          expect((yield* cfg.get()).username).toBe("second")
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          const unchanged = yield* cfg.get()
          expect(yield* watch.reload("mcp")).toBe(true)
          expect(yield* cfg.get()).toBe(unchanged)
          expect(Exit.isFailure(yield* expectUpdate(q, "250 millis"))).toBe(true)
        }),
      {
        git: true,
        config: { username: "{file:./label.txt}", plugin_enable: false },
      },
    ),
  )

  it.live("republishes on project config change and refreshes caches", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          const config = yield* Config.Service
          expect((yield* config.get()).username).toBe("u1")

          yield* write(dir, { $schema: "https://opencode.ai/config.json", username: "u2" })

          const evt = yield* expectUpdate(q)
          expect(Exit.isSuccess(evt)).toBe(true)
          expect((yield* config.get()).username).toBe("u2")
        }),
      { git: true, config: { username: "u1" } },
    ),
  )

  it.live("detects config file created after startup", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          yield* write(dir, { $schema: "https://opencode.ai/config.json", username: "late" })
          const evt = yield* expectUpdate(q)
          expect(Exit.isSuccess(evt)).toBe(true)
          expect((yield* (yield* Config.Service).get()).username).toBe("late")
        }),
      { git: true },
    ),
  )

  it.live("flags mcp field changes in the event", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          yield* write(dir, {
            $schema: "https://opencode.ai/config.json",
            mcp: { server_a: { type: "local", command: ["echo", "a"] } },
          })
          const first = yield* expectUpdate(q)
          expect(Exit.isSuccess(first) && first.value.mcp).toBe(true)
        }),
      { git: true, config: { username: "mcp-base" } },
    ),
  )

  it.live("keeps mcp flag false when only non-mcp fields change", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          yield* write(dir, {
            $schema: "https://opencode.ai/config.json",
            username: "other",
            mcp: { server_a: { type: "local", command: ["echo", "a"] } },
          })
          const evt = yield* expectUpdate(q)
          expect(Exit.isSuccess(evt) && evt.value.mcp).toBe(false)
        }),
      { git: true, config: { username: "x", mcp: { server_a: { type: "local", command: ["echo", "a"] } } } },
    ),
  )

  it.live("reloads agents when markdown under .opencode changes", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          const agent = yield* Agent.Service
          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir, ".opencode", "agent", "helper.md"),
              "---\ndescription: helper agent\n---\n\nBe helpful.\n",
            ),
          )
          const evt = yield* expectUpdate(q)
          expect(Exit.isSuccess(evt)).toBe(true)
          const names = yield* agent.list().pipe(Effect.map((xs) => xs.map((x) => x.name)))
          expect(names.includes("helper")).toBe(true)
        }),
      { git: true },
    ),
  )

  it.live("reloads commands when markdown under .testagent changes", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          const command = yield* Command.Service
          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir, ".testagent", "commands", "deploy.md"),
              "---\ndescription: deploy app\n---\n\nDeploy the app now.\n",
            ),
          )
          const evt = yield* expectUpdate(q)
          expect(Exit.isSuccess(evt)).toBe(true)
          const list = yield* command.list()
          expect(list.some((c) => c.name === "deploy")).toBe(true)
        }),
      { git: true },
    ),
  )

  it.live("reloads skills when SKILL.md is created after startup", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          const skill = yield* Skill.Service
          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir, ".testagent", "skills", "imagegen", "SKILL.md"),
              "---\nname: imagegen\ndescription: generate images\n---\n\nUse paint.\n",
            ),
          )
          const evt = yield* expectUpdate(q)
          expect(Exit.isSuccess(evt)).toBe(true)
          const all = yield* skill.all()
          expect(all.some((x) => x.name === "imagegen")).toBe(true)
          // skills 会投影为 slash 命令,command 列表必须同步可见
          const command = yield* Command.Service
          const cmds = yield* command.list()
          expect(cmds.some((c) => c.name === "imagegen" && c.source === "skill")).toBe(true)
        }),
      { git: true },
    ),
  )

  it.live("deleting the whole skill directory reloads and notifies completion", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          const notices = yield* completions(dir)
          const skill = yield* Skill.Service
          const parent = path.join(dir, ".testagent", "skills", "imagegen")
          yield* Effect.promise(() =>
            Bun.write(
              path.join(parent, "SKILL.md"),
              "---\nname: imagegen\ndescription: generate images\n---\n\nUse paint.\n",
            ),
          )
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          expect((yield* skill.all()).some((x) => x.name === "imagegen")).toBe(true)
          yield* Effect.promise(() => fs.rm(parent, { recursive: true, force: true }))
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          expect((yield* skill.all()).some((x) => x.name === "imagegen")).toBe(false)
          // 非插件批次完成后也必须发出 hot-reload-complete 通知
          expect(Exit.isSuccess(yield* Queue.take(notices).pipe(Effect.timeout("5 seconds"), Effect.exit))).toBe(true)
        }),
      { git: true },
    ),
  )

  it.live("flags plugin field changes in the event", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          yield* write(dir, { $schema: "https://opencode.ai/config.json", plugin: ["./plugins/local-demo.ts"] })
          const evt = yield* expectUpdate(q)
          expect(Exit.isSuccess(evt) && evt.value.plugin).toBe(true)
        }),
      { git: true, config: { username: "base" } },
    ),
  )

  it.live("flags local plugin file additions in the event", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          yield* Effect.promise(() =>
            Bun.write(path.join(dir, ".testagent", "plugin", "hello.ts"), "export default async () => ({})\n"),
          )
          const evt = yield* expectUpdate(q)
          expect(Exit.isSuccess(evt) && evt.value.plugin).toBe(true)
        }),
      { git: true },
    ),
  )

  it.live("skips fan-out while config file is invalid JSONC, resumes after fix", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          // 语法错误:不应产生事件(避免误 dispose)
          yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), '{ "plugin": [broken'))
          const bad = yield* Queue.take(q).pipe(Effect.timeout("1 seconds"), Effect.exit)
          expect(Exit.isFailure(bad)).toBe(true)
          // 修复后应正常触发
          yield* write(dir, { username: "fixed" })
          const evt = yield* expectUpdate(q)
          expect(Exit.isSuccess(evt)).toBe(true)
        }),
      { git: true, config: { username: "u1" } },
    ),
  )

  it.live("flags provider field changes in the event", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          yield* write(dir, { $schema: "https://opencode.ai/config.json", provider: { custom_x: {} } })
          const evt = yield* expectUpdate(q)
          expect(Exit.isSuccess(evt) && evt.value.provider).toBe(true)
        }),
      { git: true, config: { username: "p-base" } },
    ),
  )

  it.live("preserves runtime plugin_status across cache invalidation", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const config = yield* Config.Service
          // 走真实机制:plugin.init 注入时调用 setPluginStatus 登记
          yield* config.setPluginStatus({ success: ["@test/plugin-a"], failed: [] })
          yield* config.invalidateInstance()
          const after = yield* config.get()
          expect(after.plugin_status?.success).toEqual(["@test/plugin-a"])
          // 再次失效仍延续
          yield* config.invalidateInstance()
          expect((yield* config.get()).plugin_status?.success).toEqual(["@test/plugin-a"])
        }),
      { git: true },
    ),
  )

  it.live("还原到加载器曾写过的内容仍会刷新", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const cfg = yield* Config.Service
          yield* write(dir, { username: "before" })
          const q = yield* collect()
          const file = path.join(dir, "opencode.json")
          const before = yield* Effect.promise(() => Bun.file(file).text())
          expect(JSON.parse(before).$schema).toBeDefined()
          yield* write(dir, { ...JSON.parse(before), username: "manual" })
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          expect((yield* cfg.get()).username).toBe("manual")
          yield* Effect.promise(() => Bun.write(file, before))
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          expect((yield* cfg.get()).username).toBe("before")
        }),
      { git: true },
    ),
  )

  it.live("删除覆盖文件后回退，其他配置仍能继续更新", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const cfg = yield* Config.Service
          const q = yield* collect()
          const file = path.join(dir, "testagent.json")
          yield* Effect.promise(() => Bun.write(file, JSON.stringify({ username: "override" })))
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          expect((yield* cfg.get()).username).toBe("override")
          yield* Effect.promise(() => fs.unlink(file))
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          expect((yield* cfg.get()).username).toBe("base")
          yield* write(dir, { username: "next" })
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          expect((yield* cfg.get()).username).toBe("next")
        }),
      { git: true, config: { username: "base" } },
    ),
  )

  it.live("坏配置保留该来源的上次有效值，不阻断同批其他文件", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const cfg = yield* Config.Service
          const q = yield* collect()
          yield* Effect.promise(() => fs.writeFile(path.join(dir, "opencode.json"), "{broken"))
          yield* Effect.promise(() => Bun.write(path.join(dir, "testagent.json"), JSON.stringify({ snapshot: false })))
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          expect(yield* cfg.get()).toMatchObject({ username: "keep", snapshot: false })
          yield* write(dir, { username: "fixed" })
          expect(Exit.isSuccess(yield* expectUpdate(q))).toBe(true)
          expect((yield* cfg.get()).username).toBe("fixed")
        }),
      { git: true, config: { username: "keep" } },
    ),
  )

  it.live("全局 MCP 写入等待所有已加载目录完成，文件通知不会重复应用", () =>
    provideTmpdirInstance(
      (a) =>
        provideTmpdirInstance(
          (b) =>
            Effect.gen(function* () {
              const cfg = yield* Config.Service
              const file = path.join(Global.Path.config, "testagent.jsonc")
              const before = yield* Effect.promise(() =>
                Bun.file(file)
                  .exists()
                  .then((ok) => (ok ? Bun.file(file).text() : undefined)),
              )
              yield* Effect.addFinalizer(() =>
                Effect.promise(() =>
                  before === undefined ? fs.rm(file, { force: true }) : fs.writeFile(file, before),
                ),
              )
              const first = yield* collect().pipe(provideInstance(a))
              const second = yield* collect().pipe(provideInstance(b))
              const mcp = { review: { type: "local" as const, command: ["unused"], enabled: false } }
              yield* cfg.updateGlobal({ mcp })
              for (const dir of [a, b])
                expect((yield* cfg.get().pipe(provideInstance(dir))).mcp?.review).toEqual(mcp.review)
              for (const q of [first, second])
                expect((yield* Queue.take(q).pipe(Effect.timeout("2 seconds"))).mcp).toBe(true)
              const duplicate = yield* Queue.take(second).pipe(Effect.timeout("500 millis"), Effect.exit)
              expect(Exit.isFailure(duplicate)).toBe(true)
            }),
          { git: true },
        ),
      { git: true },
    ),
  )

  it.live("ignores unrelated file writes", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          yield* Effect.promise(() => Bun.write(path.join(dir, "random.txt"), "hello"))
          const evt = yield* Queue.take(q).pipe(Effect.timeout("1 seconds"), Effect.exit)
          expect(Exit.isFailure(evt)).toBe(true)
        }),
      { git: true, config: { username: "u1" } },
    ),
  )

  it.live("ignores rewrite with identical content", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const q = yield* collect()
          yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), '{\n  "username": "same"\n}'))
          const evt = yield* Queue.take(q).pipe(Effect.timeout("1 seconds"), Effect.exit)
          expect(Exit.isFailure(evt)).toBe(true)
        }),
      { git: true, config: { username: "same" } },
    ),
  )
})
