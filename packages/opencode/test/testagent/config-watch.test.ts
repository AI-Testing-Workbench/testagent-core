import { describe, expect } from "bun:test"
import { Duration, Effect, Exit, Layer, Queue, Stream } from "effect"
import path from "path"
import { ConfigWatch } from "../../src/testagent/config-watch"
import { Bus } from "../../src/bus"
import { Config } from "@/config/config"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { Agent } from "../../src/agent/agent"
import { Command } from "../../src/command"
import { Skill } from "../../src/skill"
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
    yield* bus
      .subscribe(ConfigWatch.Event.Updated)
      .pipe(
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

describe("config watch", () => {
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
            Bun.write(
              path.join(dir, ".testagent", "plugin", "hello.ts"),
              "export default async () => ({})\n",
            ),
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
          yield* write(dir, { username: "same" })
          yield* expectUpdate(q)
          yield* Effect.sleep("300 millis")
          yield* Effect.promise(() =>
            Bun.write(path.join(dir, "opencode.json"), JSON.stringify({ username: "same" })),
          )
          const evt = yield* Queue.take(q).pipe(Effect.timeout("1 seconds"), Effect.exit)
          expect(Exit.isFailure(evt)).toBe(true)
        }),
      { git: true },
    ),
  )
})
