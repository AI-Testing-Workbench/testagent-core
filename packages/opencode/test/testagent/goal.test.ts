import { expect, test } from "bun:test"
import { mkdir, readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import type { Model, UserMessage } from "@opencode-ai/sdk"
import { GoalPlugin } from "../../src/plugin/testagent-goal"
import {
  accountUsage,
  createGoal,
  getGoal,
  getGoalSync,
  reserveContinuation,
} from "../../src/plugin/testagent-goal/state"
import { tmpdir } from "../fixture/fixture"

async function fixture() {
  const previous = process.env.OPENCODE_GOAL_STATE_PATH
  const dir = await tmpdir({
    async dispose() {
      if (previous !== undefined) {
        process.env.OPENCODE_GOAL_STATE_PATH = previous
        return
      }
      delete process.env.OPENCODE_GOAL_STATE_PATH
    },
  })
  const file = join(dir.path, "goals.json")
  process.env.OPENCODE_GOAL_STATE_PATH = file
  return { ...dir, file }
}

async function chat() {
  const hooks = await GoalPlugin({} as PluginInput)
  const info: UserMessage = {
    id: "msg",
    sessionID: "chat",
    role: "user",
    time: { created: 1 },
    agent: "build",
    model: { providerID: "test", modelID: "test" },
  }
  const sessionID = info.sessionID
  const parts = [{ type: "text" as const, id: "part", messageID: info.id, sessionID, text: "hello" }]
  await hooks["experimental.chat.messages.transform"]!({}, { messages: [{ info, parts }] })
  const system = ["original"]
  const context: string[] = []
  await hooks["experimental.chat.system.transform"]!({ sessionID, model: {} as Model }, { system })
  await hooks["experimental.session.compacting"]!({ sessionID }, { context })
  return { hooks, info, system, context }
}

async function ordinary() {
  const result = await chat()
  expect(result.info.tools?.create_goal).toBe(false)
  expect(result.system).toEqual(["original"])
  expect(result.context).toEqual([])
  await result.hooks.event!({ event: { type: "session.idle", properties: { sessionID: "chat" } } })
}

test("active goals still enable tools, supply context and record usage", async () => {
  await using dir = await fixture()
  await createGoal("chat", "检查本地项目")
  const result = await chat()
  expect(result.info.tools?.create_goal).not.toBe(false)
  expect(result.system[0]).toContain("检查本地项目")
  expect(result.context[0]).toContain("检查本地项目")
  expect((await getGoal("chat"))?.tokensUsed).toBe(2)
})

test("ordinary chat and idle events leave missing or unrelated goal state untouched", async () => {
  await using dir = await fixture()
  await ordinary()
  expect(await readdir(dir.path)).toEqual([])

  const raw = '{"version":1,"goals":{"other":{"objective":"保留原目标"}}}'
  await Bun.write(dir.file, raw)
  await ordinary()
  expect(await Bun.file(dir.file).text()).toBe(raw)
})

test.each([
  ["empty", Buffer.alloc(0)],
  ["blank", Buffer.from("           \r\n")],
  ["zero-filled", Buffer.alloc(256)],
  ["truncated", Buffer.from('{"version":1,"goals":')],
  ["invalid structure", Buffer.from('{"goals":[]}')],
  ["invalid UTF-8", Buffer.from([0xff, 0xfe, 0x7b, 0x00])],
] as const)("chat tolerates %s state and the next goal saves the original bytes", async (_, raw) => {
  await using dir = await fixture()
  await Bun.write(dir.file, raw)
  await ordinary()
  expect(await getGoal("chat")).toBeNull()
  expect(getGoalSync("chat")).toBeNull()
  expect(await reserveContinuation("chat", 5, 1)).toBeNull()
  expect(await readFile(dir.file)).toEqual(raw)
  expect(await readdir(dir.path)).toEqual(["goals.json"])

  await createGoal("chat", "恢复对话")
  await accountUsage("chat", 17)
  expect(getGoalSync("chat")).toMatchObject({ objective: "恢复对话", tokensUsed: 17 })
  const copies = (await readdir(dir.path)).filter((name) => name.startsWith("goals.json.corrupt-"))
  expect(copies).toHaveLength(1)
  expect(await readFile(join(dir.path, copies[0]))).toEqual(raw)
})

test("UTF-8 BOM does not hide existing goals when another session writes", async () => {
  await using dir = await fixture()
  await Bun.write(dir.file, '\uFEFF{"version":1,"goals":{"other":{"objective":"保留原目标"}}}')
  expect(getGoalSync("other")?.objective).toBe("保留原目标")
  await createGoal("chat", "新的目标")
  expect((await getGoal("other"))?.objective).toBe("保留原目标")
  expect(await readdir(dir.path)).toEqual(["goals.json"])
})

test("unavailable storage does not block chat or falsely acknowledge an explicit goal", async () => {
  await using dir = await fixture()
  await mkdir(dir.file)
  await ordinary()
  await expect(createGoal("chat", "test")).rejects.toThrow()
})

test("independent server processes preserve each other's goals", async () => {
  await using dir = await fixture()
  const workers = ["a", "b"].map((id) =>
    Bun.spawn({
      cmd: [
        process.execPath,
        "-e",
        `import { createGoal } from "./src/plugin/testagent-goal/state"
         for (let i = 0; i < 12; i++) await createGoal("${id}" + i, "目标" + i)`,
      ],
      cwd: join(import.meta.dir, "../.."),
      env: { ...process.env, OPENCODE_GOAL_STATE_PATH: dir.file },
    }),
  )
  expect(await Promise.all(workers.map((worker) => worker.exited))).toEqual([0, 0])
  const state = await Bun.file(dir.file).json()
  expect(Object.keys(state.goals)).toHaveLength(24)
  expect(await readdir(dir.path)).toEqual(["goals.json"])
}, 20_000)
