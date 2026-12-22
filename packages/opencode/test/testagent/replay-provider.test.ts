import { afterEach, expect, test } from "bun:test"
import { Cause, Effect, Stream } from "effect"
import { tool } from "ai"
import z from "zod"
import path from "path"
import { AppRuntime } from "../../src/effect/app-runtime"
import { WithInstance } from "../../src/project/with-instance"
import { Session } from "../../src/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { LLM } from "../../src/session/llm"
import { Provider } from "../../src/provider/provider"
import { ProviderID, ModelID } from "../../src/provider/schema"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { ReplayScript } from "../../src/testagent/replay-script"
import { tmpdir } from "../fixture/fixture"

const pid = ProviderID.make("missing-recorded-provider")
const mid = ModelID.make("removed-recorded-model")
const model: Provider.Model = {
  id: mid, providerID: pid, name: "Recorded model",
  api: { id: mid, npm: "@ai-sdk/openai-compatible", url: "http://127.0.0.1:9" },
  capabilities: {
    temperature: false, reasoning: true, attachment: true, toolcall: true, interleaved: false,
    input: { text: true, audio: true, image: true, video: true, pdf: true },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
  },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 0, output: 0 }, status: "active", options: {}, headers: {}, release_date: "",
}

afterEach(() => ReplayScript.reset())

test("recorded LLM output executes a tool without initializing a missing provider SDK", async () => {
  await using tmp = await tmpdir({ config: { enabled_providers: [], share: "disabled" } })
  await WithInstance.provide({ directory: tmp.path, fn: () => AppRuntime.runPromise(Effect.gen(function* () {
    const llm = yield* LLM.Service
    const sid = SessionID.make("ses_recorded_provider")
    const calls: string[] = []
    ReplayScript.arm(sid, { text: "recorded output", tools: [{ tool: "probe", callID: "recorded_call", input: { value: "executed" } }] })
    const input: LLM.StreamInput = {
      sessionID: sid, model,
      user: { id: MessageID.make("msg_recorded_user"), sessionID: sid, role: "user", time: { created: 1 },
              agent: "build", model: { providerID: pid, modelID: mid } },
      agent: { name: "build", mode: "primary", options: {}, permission: [{ permission: "*", pattern: "*", action: "allow" }] },
      system: [], messages: [{ role: "user", content: "original input" }],
      tools: { probe: tool({ inputSchema: z.object({ value: z.string() }), execute: async (args) => {
        calls.push(args.value)
        return "tool executed"
      } }) },
    }
    const auxiliary = yield* llm.stream({ ...input, small: true, agent: { ...input.agent, name: "title" } }).pipe(Stream.runCollect)
    expect(auxiliary.some((part) => part.type === "tool-result")).toBe(false)
    expect(ReplayScript.pending(sid)).toBe(true)
    expect(calls).toEqual([])
    const events = yield* llm.stream(input).pipe(Stream.runCollect)
    expect(calls).toEqual(["executed"])
    expect(events.some((part) => part.type === "tool-result")).toBe(true)
  })) })
})

test("agent loop replays the recorded read with no original model configuration", async () => {
  await using tmp = await tmpdir({
    git: true, config: { enabled_providers: [], share: "disabled", permission: { "*": "allow" } },
    init: async (dir) => { await Bun.write(path.join(dir, "recorded.txt"), "recorded file content") },
  })
  await WithInstance.provide({ directory: tmp.path, fn: () => AppRuntime.runPromise(Effect.gen(function* () {
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const provider = yield* Provider.Service
    const before = yield* provider.getModel(pid, mid).pipe(Effect.exit)
    expect(before._tag).toBe("Failure")
    const session = yield* sessions.create({ title: "Recorded replay" })
    const id = MessageID.ascending()
    yield* sessions.updateMessage({ id, sessionID: session.id, role: "user", time: { created: Date.now() },
                                   agent: "build", model: { providerID: pid, modelID: mid } })
    yield* sessions.updatePart({ id: PartID.ascending(), sessionID: session.id, messageID: id, type: "text", text: "read the original file" })
    ReplayScript.arm(session.id, { tools: [{ tool: "read", callID: "call_recorded_read", input: { filePath: path.join(tmp.path, "recorded.txt") } }] })
    const result = yield* prompt.loop({ sessionID: session.id })
    const read = result.parts.find((part) => part.type === "tool" && part.tool === "read")
    expect(read?.type).toBe("tool")
    if (read?.type !== "tool" || read.state.status !== "completed") throw new Error("recorded read did not complete")
    expect(read.state.output).toContain("recorded file content")
    expect(result.info.role).toBe("assistant")
    const source = yield* sessions.messages({ sessionID: session.id })
    expect(source[0].info.role === "user" && source[0].info.model).toEqual({ providerID: pid, modelID: mid })
  })) })
})

test("live execution still rejects a missing provider model", async () => {
  await using tmp = await tmpdir({ config: { enabled_providers: [], share: "disabled" } })
  await WithInstance.provide({ directory: tmp.path, fn: () => AppRuntime.runPromise(Effect.gen(function* () {
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const session = yield* sessions.create({ title: "Live model validation" })
    const id = MessageID.ascending()
    yield* sessions.updateMessage({ id, sessionID: session.id, role: "user", time: { created: Date.now() },
                                   agent: "build", model: { providerID: pid, modelID: mid } })
    yield* sessions.updatePart({ id: PartID.ascending(), sessionID: session.id, messageID: id, type: "text", text: "live execution" })
    const result = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.exit)
    expect(result._tag).toBe("Failure")
    if (result._tag !== "Failure") throw new Error("missing real model was accepted")
    expect(Provider.ModelNotFoundError.isInstance(Cause.squash(result.cause))).toBe(true)
  })) })
})
