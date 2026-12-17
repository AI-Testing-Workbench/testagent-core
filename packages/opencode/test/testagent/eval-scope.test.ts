import { expect, test } from "bun:test"
import { Effect } from "effect"
import { AppRuntime } from "../../src/effect/app-runtime"
import { WithInstance } from "../../src/project/with-instance"
import { Session } from "../../src/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { MCP } from "../../src/mcp"
import { ProviderID, ModelID } from "../../src/provider/schema"
import { MessageID, PartID } from "../../src/session/schema"
import { ReplayScript } from "../../src/testagent/replay-script"
import { Yolo } from "../../src/testagent/yolo"
import * as EvalScope from "../../src/testagent/eval-scope"
import { tmpdir } from "../fixture/fixture"

test("evaluation tools are scoped to marked sessions and survive permission updates", async () => {
  await using tmp = await tmpdir({ config: { share: "disabled" } })
  await WithInstance.provide({ directory: tmp.path, fn: () => AppRuntime.runPromise(Effect.gen(function* () {
    const sessions = yield* Session.Service
    const normal = yield* sessions.create({ title: "Sidebar" })
    const assistant = yield* sessions.create({ title: "Evaluation assistant", permission: [EvalScope.marker] })
    const key = "testagent-evaluation_start_model_evaluation"
    expect(EvalScope.allowed(key, normal.permission)).toBe(false)
    expect(() => EvalScope.check(key, normal.permission)).toThrow()
    expect(EvalScope.allowed(key, assistant.permission)).toBe(true)
    expect(EvalScope.allowed("other-server_tool", normal.permission)).toBe(true)

    yield* sessions.setPermission({ sessionID: assistant.id, permission: [{ permission: "read", pattern: "*", action: "allow" }] })
    const restored = yield* sessions.get(assistant.id)
    expect(EvalScope.allowed(key, restored.permission)).toBe(true)
    expect(restored.permission?.some((rule) => rule.permission === "read")).toBe(true)

    yield* sessions.setPermission({ sessionID: normal.id, permission: [EvalScope.marker] })
    const ordinary = yield* sessions.get(normal.id)
    expect(EvalScope.allowed(key, ordinary.permission)).toBe(false)
    const fork = yield* sessions.fork({ sessionID: assistant.id })
    expect(EvalScope.allowed(key, fork.permission)).toBe(false)
  })) })
})

test("the real prompt loop exposes and executes evaluation tools only in the assistant session, even in YOLO mode", async () => {
  const calls: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 })
      const msg = await req.json() as { id?: number; method: string }
      if (msg.id === undefined) return new Response(null, { status: 202 })
      const result = msg.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
        : msg.method === "tools/list"
          ? { tools: [{ name: "datasets", description: "List datasets", inputSchema: { type: "object", properties: {} } }] }
          : (() => { calls.push(msg.method); return { content: [{ type: "text", text: "dataset" }] } })()
      return Response.json({ jsonrpc: "2.0", id: msg.id, result })
    },
  })
  await using tmp = await tmpdir({ config: { enabled_providers: [], share: "disabled", permission: { "*": "allow" } } })
  Yolo.set(true)
  try {
    await WithInstance.provide({ directory: tmp.path, fn: () => AppRuntime.runPromise(Effect.gen(function* () {
      const mcp = yield* MCP.Service
      yield* mcp.add("testagent-evaluation", { type: "remote", url: `http://127.0.0.1:${server.port}`, oauth: false })
      const tools = yield* mcp.tools()
      expect(tools["testagent-evaluation_datasets"]).toBeDefined()
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const normal = yield* sessions.create({ title: "Sidebar" })
      const assistant = yield* sessions.create({ title: "Evaluation", permission: [EvalScope.marker] })
      const key = "testagent-evaluation_datasets"
      for (const row of [normal, assistant]) {
        const id = MessageID.ascending()
        yield* sessions.updateMessage({ id, sessionID: row.id, role: "user", time: { created: Date.now() }, agent: "build", model: { providerID: ProviderID.make("recorded"), modelID: ModelID.make("model") } })
        yield* sessions.updatePart({ id: PartID.ascending(), sessionID: row.id, messageID: id, type: "text", text: "List datasets" })
        ReplayScript.arm(row.id, { tools: [{ tool: key, callID: `call_${row.id}`, input: {} }] })
        yield* prompt.loop({ sessionID: row.id }).pipe(Effect.exit)
        expect(calls.length).toBe(row.id === normal.id ? 0 : 1)
      }
    })) })
  } finally {
    Yolo.reset()
    ReplayScript.reset()
    server.stop(true)
  }
})
