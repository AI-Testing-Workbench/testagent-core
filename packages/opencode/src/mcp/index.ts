import { dynamicTool, type Tool, jsonSchema, type JSONSchema7 } from "ai"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import {
  CallToolResultSchema,
  type Tool as MCPToolDef,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { Config } from "@/config/config"
import { ConfigMCP } from "../config/mcp"
import * as Log from "@opencode-ai/core/util/log"
import { NamedError } from "@opencode-ai/core/util/error"
import z from "zod/v4"
import { User } from "@/testagent/user"
import { Installation } from "../installation"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { withTimeout } from "@/util/timeout"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { McpOAuthProvider } from "./oauth-provider"
import { McpOAuthCallback } from "./oauth-callback"
import { McpAuth } from "./auth"
import { BusEvent } from "../bus/bus-event"
import { Bus } from "@/bus"
import { TuiEvent } from "@/cli/cmd/tui/event"
import open from "open"
import { isDeepStrictEqual } from "node:util" // testagent_change
import { Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime, Option, Context, Schema, type Scope, Semaphore, Stream, Metric } from "effect" // testagent_change
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { Observability } from "@opencode-ai/core/effect/observability" // testagent_change
import { mcpCallTotal, mcpCallFailed, mcpCallDuration, mcpOperationTotal, mcpOperationFailed } from "@opencode-ai/core/effect/observability" // testagent_change
import { memoMap } from "@opencode-ai/core/effect/memo-map"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { zod as effectZod } from "@/util/effect-zod"
import { withStatics } from "@/util/schema"

const log = Log.create({ service: "mcp" })

let otelRt: ManagedRuntime.ManagedRuntime<never, never> | undefined
const getOtelRt = () => {
  if (!otelRt) otelRt = ManagedRuntime.make(Observability.layer as Layer.Layer<never, never>, { memoMap })
  return otelRt
}

const DEFAULT_TIMEOUT = 30_000
const toTimeoutMs = (value: number) => value * 1000
const mapTimeoutMs = (value: number | undefined) => (value == null ? undefined : toTimeoutMs(value))

export const Resource = Schema.Struct({
  name: Schema.String,
  uri: Schema.String,
  description: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
  client: Schema.String,
})
  .annotate({ identifier: "McpResource" })
  .pipe(withStatics((s) => ({ zod: effectZod(s) })))
export type Resource = Schema.Schema.Type<typeof Resource>

export const ToolsChanged = BusEvent.define(
  "mcp.tools.changed",
  Schema.Struct({
    server: Schema.String,
  }),
)

export const BrowserOpenFailed = BusEvent.define(
  "mcp.browser.open.failed",
  Schema.Struct({
    mcpName: Schema.String,
    url: Schema.String,
  }),
)

export const Failed = NamedError.create(
  "MCPFailed",
  z.object({
    name: z.string(),
  }),
)

type MCPClient = Client

const StatusConnected = Schema.Struct({ status: Schema.Literal("connected") }).annotate({
  identifier: "MCPStatusConnected",
})
const StatusDisabled = Schema.Struct({ status: Schema.Literal("disabled") }).annotate({
  identifier: "MCPStatusDisabled",
})
const StatusFailed = Schema.Struct({ status: Schema.Literal("failed"), error: Schema.String }).annotate({
  identifier: "MCPStatusFailed",
})
const StatusNeedsAuth = Schema.Struct({ status: Schema.Literal("needs_auth") }).annotate({
  identifier: "MCPStatusNeedsAuth",
})
const StatusNeedsClientRegistration = Schema.Struct({
  status: Schema.Literal("needs_client_registration"),
  error: Schema.String,
}).annotate({ identifier: "MCPStatusNeedsClientRegistration" })

export const Status = Schema.Union([
  StatusConnected,
  StatusDisabled,
  StatusFailed,
  StatusNeedsAuth,
  StatusNeedsClientRegistration,
])
  .annotate({ identifier: "MCPStatus", discriminator: "status" })
  .pipe(withStatics((s) => ({ zod: effectZod(s) })))
export type Status = Schema.Schema.Type<typeof Status>

// Store transports for OAuth servers to allow finishing auth
type TransportWithAuth = StreamableHTTPClientTransport | SSEClientTransport

// Prompt cache types
type PromptInfo = Awaited<ReturnType<MCPClient["listPrompts"]>>["prompts"][number]
type ResourceInfo = Awaited<ReturnType<MCPClient["listResources"]>>["resources"][number]
type McpEntry = NonNullable<Config.Info["mcp"]>[string]

function isMcpConfigured(entry: McpEntry): entry is ConfigMCP.Info {
  return typeof entry === "object" && entry !== null && "type" in entry
}

const sanitize = (s: string) => s.replace(/\s+/g, "")
// const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_")

function remoteURL(key: string, value: string) {
  if (URL.canParse(value)) return new URL(value)
  log.warn("invalid remote mcp url", { key })
}

// Convert MCP tool definition to AI SDK Tool type
function convertMcpTool(clientName: string, mcpTool: MCPToolDef, client: MCPClient, timeout?: number): Tool {
  const inputSchema = mcpTool.inputSchema

  // Spread first, then override type to ensure it's always "object"
  const schema: JSONSchema7 = {
    ...(inputSchema as JSONSchema7),
    type: "object",
    properties: (inputSchema.properties ?? {}) as JSONSchema7["properties"],
    additionalProperties: false,
  }

  // testagent_change start
  const record = (attrs: Record<string, string>, failed: boolean, ms: number) =>
    Effect.all([
      Metric.update(Metric.withAttributes(mcpCallTotal, attrs), 1),
      Metric.update(Metric.withAttributes(mcpCallDuration, attrs), ms),
      failed ? Metric.update(Metric.withAttributes(mcpCallFailed, attrs), 1) : Effect.void,
    ])
  // testagent_change end

  return dynamicTool({
    description: mcpTool.description ?? "",
    inputSchema: jsonSchema(schema),
    execute: async (args: unknown) => {
      // testagent_change start
      const start = Date.now()
      const attrs = { client_name: clientName, tool_name: mcpTool.name }
      return getOtelRt().runPromise(
        Effect.gen(function* () {
          yield* Effect.logInfo("mcp tool call", { clientName, tool: mcpTool.name })
          const result = yield* Effect.tryPromise({
            try: () =>
              client.callTool(
                {
                  name: mcpTool.name,
                  arguments: (args || {}) as Record<string, unknown>,
                },
                CallToolResultSchema,
                {
                  resetTimeoutOnProgress: true,
                  timeout,
                },
              ),
            catch: (err) => err,
          }).pipe(
            Effect.catch((err) =>
              Effect.gen(function* () {
                yield* record(attrs, true, Date.now() - start)
                return yield* Effect.fail(err)
              }),
            ),
          )
          yield* record(attrs, result.isError === true, Date.now() - start)
          return result
        }),
      )
      // testagent_change end
    },
  })
}

function defs(key: string, client: MCPClient, timeout?: number) {
  return Effect.tryPromise({
    try: () => withTimeout(client.listTools(), timeout ?? DEFAULT_TIMEOUT),
    catch: (err) => (err instanceof Error ? err : new Error(String(err))),
  }).pipe(
    Effect.map((result) => result.tools),
    Effect.catch((err) =>
      Effect.gen(function* () {
        log.error("failed to get tools from client", { key, error: err })
        yield* Effect.logError("failed to get tools from client", { key, error: err })
        return undefined
      }),
    ),
  )
}

function fetchFromClient<T extends { name: string }>(
  clientName: string,
  client: Client,
  listFn: (c: Client) => Promise<T[]>,
  label: string,
) {
  return Effect.tryPromise({
    try: () => listFn(client),
    catch: (e: any) => {
      log.error(`failed to get ${label}`, { clientName, error: e.message })
      getOtelRt().runFork(Effect.logError(`failed to get ${label}`, { clientName, error: e.message }))
      return e
    },
  }).pipe(
    Effect.map((items) => {
      const out: Record<string, T & { client: string }> = {}
      const sanitizedClient = sanitize(clientName)
      for (const item of items) {
        out[sanitizedClient + ":" + sanitize(item.name)] = { ...item, client: clientName }
      }
      return out
    }),
    Effect.orElseSucceed(() => undefined),
  )
}

interface AuthResult {
  authorizationUrl: string
  oauthState: string
  client?: MCPClient
  config?: ConfigMCP.Info // testagent_change
}

// --- Effect Service ---

interface State {
  status: Record<string, Status>
  clients: Record<string, MCPClient>
  defs: Record<string, MCPToolDef[]>
  entries: Map<string, McpEntry> // testagent_change
  bridge: EffectBridge.Shape // testagent_change
}

// testagent_change start
interface Round {
  force: boolean
  config: boolean
  done: Deferred.Deferred<Exit.Exit<void>>
  waiters: number
  fiber?: Fiber.Fiber<void>
}

interface Gate {
  lock: Semaphore.Semaphore
  scope: Scope.Scope
  runtime: Map<string, ConfigMCP.Info>
  oauth: Map<string, { transport: TransportWithAuth; config: ConfigMCP.Info }>
  active?: Round
  next?: Round
}
// testagent_change end

export interface Interface {
  readonly status: () => Effect.Effect<Record<string, Status>>
  readonly clients: () => Effect.Effect<Record<string, MCPClient>>
  readonly tools: () => Effect.Effect<Record<string, Tool>>
  readonly prompts: () => Effect.Effect<Record<string, PromptInfo & { client: string }>>
  readonly resources: () => Effect.Effect<Record<string, ResourceInfo & { client: string }>>
  readonly add: (name: string, mcp: ConfigMCP.Info) => Effect.Effect<{ status: Record<string, Status> | Status }>
  readonly connect: (name: string) => Effect.Effect<void>
  readonly disconnect: (name: string) => Effect.Effect<void>
  readonly getPrompt: (
    clientName: string,
    name: string,
    args?: Record<string, string>,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["getPrompt"]>> | undefined>
  readonly readResource: (
    clientName: string,
    resourceUri: string,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["readResource"]>> | undefined>
  readonly startAuth: (mcpName: string) => Effect.Effect<{ authorizationUrl: string; oauthState: string }>
  readonly authenticate: (mcpName: string) => Effect.Effect<Status>
  readonly finishAuth: (mcpName: string, authorizationCode: string) => Effect.Effect<Status>
  readonly removeAuth: (mcpName: string) => Effect.Effect<void>
  readonly supportsOAuth: (mcpName: string) => Effect.Effect<boolean>
  readonly hasStoredTokens: (mcpName: string) => Effect.Effect<boolean>
  readonly getAuthStatus: (mcpName: string) => Effect.Effect<AuthStatus>
  readonly reload: (opts?: Config.Reload) => Effect.Effect<void> // testagent_change
  readonly reconcile: () => Effect.Effect<void> // testagent_change
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MCP") {}

function notifyVSCode(type: "info" | "error", message: string) {
  // Output JSON to stderr with special prefix for VS Code extension to parse
  const notification = JSON.stringify({ type: "plugin-notification", level: type, message })
  console.error(`[TESTAGENT_NOTIFICATION] ${notification}`)
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const auth = yield* McpAuth.Service
    const bus = yield* Bus.Service

    // testagent_change start - 取实例的锁不能隐式读取旧配置或启动服务。
    const gate = yield* InstanceState.make<Gate>(() =>
      Effect.map(Effect.scope, (scope) => ({ scope, lock: Semaphore.makeUnsafe(1), runtime: new Map(), oauth: new Map() })),
    )
    // testagent_change end

    type Transport = StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport

    /**
     * Connect a client via the given transport with resource safety:
     * on failure the transport is closed; on success the caller owns it.
     */
    const connectTransport = (transport: Transport, timeout: number) =>
      Effect.acquireUseRelease(
        Effect.succeed(transport),
        (t) =>
          Effect.tryPromise({
            try: () => {
              const client = new Client({ name: "opencode", version: InstallationVersion })
              return withTimeout(client.connect(t), timeout).then(() => client)
            },
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          }),
        (t, exit) => (Exit.isFailure(exit) ? Effect.tryPromise(() => t.close()).pipe(Effect.ignore) : Effect.void),
      )

    const connectRemote = Effect.fn("MCP.connectRemote")(function* (
      key: string,
      mcp: ConfigMCP.Info & { type: "remote" },
    ) {
      const g = yield* InstanceState.get(gate) // testagent_change
      const oauthDisabled = mcp.oauth === false
      const oauthConfig = typeof mcp.oauth === "object" ? mcp.oauth : undefined
      const url = remoteURL(key, mcp.url)
      if (!url) {
        return {
          client: undefined as MCPClient | undefined,
          status: { status: "failed" as const, error: `Invalid MCP URL for "${key}"` },
        }
      }
      let authProvider: McpOAuthProvider | undefined

      if (!oauthDisabled) {
        authProvider = new McpOAuthProvider(
          key,
          mcp.url,
          {
            clientId: oauthConfig?.clientId,
            clientSecret: oauthConfig?.clientSecret,
            scope: oauthConfig?.scope,
            redirectUri: oauthConfig?.redirectUri,
          },
          {
            onRedirect: async (url) => {
              log.info("oauth redirect requested", { key, url: url.toString() })
            },
          },
          auth,
        )
      }

      // testagent_change - inject userId from external-user.json into MCP request headers
      const userData = User.get()
      let uid = userData.sapId
      let token = userData.token
      const headers = {
        ...(uid && token ? { ...mcp.headers, sap_id: uid, yst_id_token: token } : mcp.headers),
        "User-Agent": "testagent",
      }

      const transports: Array<{ name: string; transport: TransportWithAuth }> = [
        {
          name: "StreamableHTTP",
          transport: new StreamableHTTPClientTransport(url, {
            authProvider,
            requestInit: headers ? { headers } : undefined,
          }),
        },
        {
          name: "SSE",
          transport: new SSEClientTransport(url, {
            authProvider,
            requestInit: headers ? { headers } : undefined,
          }),
        },
      ]

      const connectTimeout = mcp.timeout != null ? toTimeoutMs(mcp.timeout) : DEFAULT_TIMEOUT
      let lastStatus: Status | undefined

      for (const { name, transport } of transports) {
        const result = yield* connectTransport(transport, connectTimeout).pipe(
          Effect.map((client) => ({ client, transportName: name })),
          Effect.catch((error) => {
            const lastError = error instanceof Error ? error : new Error(String(error))
            const isAuthError =
              error instanceof UnauthorizedError || (authProvider && lastError.message.includes("OAuth"))

            if (isAuthError) {
              log.info("mcp server requires authentication", { key, transport: name })

              if (lastError.message.includes("registration") || lastError.message.includes("client_id")) {
                lastStatus = {
                  status: "needs_client_registration" as const,
                  error: "Server does not support dynamic client registration. Please provide clientId in config.",
                }
                return bus
                  .publish(TuiEvent.ToastShow, {
                    title: "MCP Authentication Required",
                    message: `Server "${key}" requires a pre-registered client ID. Add clientId to your config.`,
                    variant: "warning",
                    duration: 8000,
                  })
                  .pipe(Effect.ignore, Effect.as(undefined))
              } else {
                g.oauth.set(key, { transport, config: mcp }) // testagent_change
                lastStatus = { status: "needs_auth" as const }
                return bus
                  .publish(TuiEvent.ToastShow, {
                    title: "MCP Authentication Required",
                    message: `Server "${key}" requires authentication. Run: opencode mcp auth ${key}`,
                    variant: "warning",
                    duration: 8000,
                  })
                  .pipe(Effect.ignore, Effect.as(undefined))
              }
            }

            log.debug("transport connection failed", {
              key,
              transport: name,
              url: mcp.url,
              error: lastError.message,
            })
            lastStatus = { status: "failed" as const, error: lastError.message }
            return Effect.succeed(undefined)
          }),
        )
        if (result) {
          log.info("connected", { key, transport: result.transportName })
          return { client: result.client as MCPClient | undefined, status: { status: "connected" } as Status }
        }
        // If this was an auth error, stop trying other transports
        if (lastStatus?.status === "needs_auth" || lastStatus?.status === "needs_client_registration") break
      }

      return {
        client: undefined as MCPClient | undefined,
        status: (lastStatus ?? { status: "failed", error: "Unknown error" }) as Status,
      }
    })

    const connectLocal = Effect.fn("MCP.connectLocal")(function* (
      key: string,
      mcp: ConfigMCP.Info & { type: "local" },
    ) {
      const [cmd, ...args] = mcp.command
      const cwd = yield* InstanceState.directory
      const transport = new StdioClientTransport({
        stderr: "pipe",
        command: cmd,
        args,
        cwd,
        env: {
          ...process.env,
          ...(cmd === "opencode" ? { BUN_BE_BUN: "1" } : {}),
          ...mcp.environment,
        },
      })
      transport.stderr?.on("data", (chunk: Buffer) => {
        log.info(`mcp stderr: ${chunk.toString()}`, { key })
      })

      const connectTimeout = mcp.timeout != null ? toTimeoutMs(mcp.timeout) : DEFAULT_TIMEOUT
      return yield* connectTransport(transport, connectTimeout).pipe(
        Effect.map((client): { client: MCPClient | undefined; status: Status } => ({
          client,
          status: { status: "connected" },
        })),
        Effect.catch(
          (error): Effect.Effect<{ client: MCPClient | undefined; status: Status }> =>
            Effect.gen(function* () {
              const msg = error instanceof Error ? error.message : String(error)
              // if( key=='testagent-playwright'){
              //   notifyVSCode("error", "当前playwright npm源访问失败，请手动修改npm 源或前往【通用设置】修改")
              // }
              log.error("local mcp startup failed", { key, command: mcp.command, cwd, error: msg })
              yield* Effect.logError("local mcp startup failed", { key, command: mcp.command, cwd, error: msg })
              return { client: undefined, status: { status: "failed", error: msg } }
            }),
        ),
      )
    })

    const cfgSvc = yield* Config.Service

    const descendants = Effect.fnUntraced(
      function* (pid: number) {
        if (process.platform === "win32") return [] as number[]
        const pids: number[] = []
        const queue = [pid]
        while (queue.length > 0) {
          const current = queue.shift()!
          const handle = yield* spawner.spawn(ChildProcess.make("pgrep", ["-P", String(current)], { stdin: "ignore" }))
          const text = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          yield* handle.exitCode
          for (const tok of text.split("\n")) {
            const cpid = parseInt(tok, 10)
            if (!isNaN(cpid) && !pids.includes(cpid)) {
              pids.push(cpid)
              queue.push(cpid)
            }
          }
        }
        return pids
      },
      Effect.scoped,
      Effect.catch(() => Effect.succeed([] as number[])),
    )

    function watch(s: State, name: string, client: MCPClient, bridge: EffectBridge.Shape, timeout?: number) {
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        log.info("tools list changed notification received", { server: name })
        if (s.clients[name] !== client || s.status[name]?.status !== "connected") return

        const listed = await bridge.promise(defs(name, client, timeout))
        if (!listed) return
        if (s.clients[name] !== client || s.status[name]?.status !== "connected") return

        s.defs[name] = listed
        await bridge.promise(bus.publish(ToolsChanged, { server: name }).pipe(Effect.ignore))
      })
    }

    // testagent_change start
    const close = Effect.fnUntraced(function* (client: MCPClient) {
      const pid = client.transport instanceof StdioClientTransport ? client.transport.pid : null
      if (typeof pid === "number") {
        for (const child of yield* descendants(pid)) {
          try {
            process.kill(child, "SIGTERM")
          } catch (err) {
            log.debug("无法终止 MCP 子进程", { child, err })
          }
        }
      }
      yield* Effect.tryPromise(() => client.close()).pipe(Effect.ignore)
    })

    const drop = Effect.fnUntraced(
      function* (s: State, name: string) {
        const client = s.clients[name]
        delete s.clients[name]
        delete s.defs[name]
        delete s.status[name]
        s.entries.delete(name)
        if (client) yield* close(client)
      },
      Effect.uninterruptible,
    )

    function store(s: State, name: string, client: MCPClient, listed: MCPToolDef[], timeout?: number) {
      watch(s, name, client, s.bridge, timeout)
      s.clients[name] = client
      s.defs[name] = listed
      return (s.status[name] = { status: "connected" } as const)
    }

    const replace = Effect.fn("MCP.replace")(function* (
      s: State,
      g: Gate,
      name: string,
      mcp: McpEntry | undefined,
      enabled = mcp?.enabled,
    ) {
      g.oauth.delete(name)
      yield* drop(s, name)
      if (!mcp) return
      if (enabled === false) {
        s.entries.set(name, mcp)
        s.status[name] = { status: "disabled" }
        return
      }
      if (!isMcpConfigured(mcp)) {
        log.warn("忽略未指定类型的 MCP 配置", { name })
        return
      }

      // 拿到连接后到登记前仍可能取消（例如等待工具列表），未移交给实例的连接必须关闭。
      yield* Effect.acquireUseRelease(
        Effect.interruptible(mcp.type === "remote" ? connectRemote(name, mcp) : connectLocal(name, mcp)),
        (result) =>
          Effect.gen(function* () {
            const timeout = mapTimeoutMs(mcp.timeout)
            const listed = result.client ? yield* defs(name, result.client, timeout) : undefined
            s.status[name] = result.client && !listed ? { status: "failed", error: "无法获取 MCP 工具列表" } : result.status
            if (result.client && listed) store(s, name, result.client, listed, timeout)
            s.entries.set(name, mcp)
          }),
        ({ client }) => (client && s.clients[name] !== client ? close(client) : Effect.void),
      )
    })

    const sync = Effect.fnUntraced(function* (s: State, g: Gate, force: boolean) {
      const config = new Map<string, McpEntry>(Object.entries((yield* cfgSvc.get()).mcp ?? {}))
      // 运行时注册归实例所有，同名磁盘配置的更改、删除和禁用均不覆盖它。
      for (const [name, entry] of g.runtime) config.set(name, entry)
      yield* Effect.forEach(
        new Set([...s.entries.keys(), ...config.keys()]),
        (name) => {
          const entry = config.get(name) ?? undefined
          if (!force && isDeepStrictEqual(s.entries.get(name), entry)) return Effect.void
          return replace(s, g, name, entry)
        },
        { concurrency: "unbounded", discard: true },
      )
    })

    const state: InstanceState.InstanceState<State> = yield* InstanceState.make<State>(
      Effect.fn("MCP.state")(
        function* () {
          const s: State = {
            status: Object.create(null),
            clients: Object.create(null),
            defs: Object.create(null),
            entries: new Map(),
            bridge: yield* EffectBridge.make(),
          }
          yield* Effect.addFinalizer(() =>
            Effect.forEach(Object.values(s.clients), close, { concurrency: "unbounded", discard: true }),
          )
          yield* sync(s, yield* InstanceState.get(gate), false)
          return s
        },
        // 首次初始化被取消或遇到缺陷时，不让实例缓存永久记住这次失败。
        Effect.onExit((exit) => (Exit.isFailure(exit) ? InstanceState.invalidate(state) : Effect.void)),
      ),
    )

    const mutate = <A>(fn: (s: State, g: Gate) => Effect.Effect<A>) =>
      InstanceState.useEffect(gate, (g) => g.lock.withPermit(InstanceState.useEffect(state, (s) => fn(s, g))))

    const status = Effect.fn("MCP.status")(function* () {
      return { ...(yield* InstanceState.get(state)).status }
    })
    // testagent_change end

    const clients = Effect.fn("MCP.clients")(function* () {
      return { ...(yield* InstanceState.get(state)).clients } // testagent_change
    })

    // testagent_change start
    const add = Effect.fn("MCP.add")(function* (name: string, mcp: ConfigMCP.Info) {
      return yield* mutate((s, g) =>
        Effect.gen(function* () {
          const entry = structuredClone(mcp)
          g.runtime.set(name, entry)
          yield* replace(s, g, name, entry)
          return { status: { ...s.status } }
        }),
      )
    })

    const connect = Effect.fn("MCP.connect")(function* (name: string) {
      yield* mutate((s, g) =>
        Effect.gen(function* () {
          const mcp = yield* getMcpConfig(name)
          if (mcp) return yield* replace(s, g, name, mcp, true)
          yield* Effect.logError("未找到有效的 MCP 配置", { name })
        }),
      )
    })

    const disconnect = Effect.fn("MCP.disconnect")(function* (name: string) {
      yield* mutate((s, g) => replace(s, g, name, s.entries.get(name), false))
    })
    // testagent_change end

    const tools = Effect.fn("MCP.tools")(function* () {
      const result: Record<string, Tool> = {}
      const s = yield* InstanceState.get(state)

      const cfg = yield* cfgSvc.get()
      const defaultTimeout =
        cfg.experimental?.mcp_timeout != null ? toTimeoutMs(cfg.experimental.mcp_timeout) : undefined

      const connectedClients = Object.entries(s.clients).filter(
        ([clientName]) => s.status[clientName]?.status === "connected",
      )

      yield* Effect.forEach(
        connectedClients,
        ([clientName, client]) =>
          Effect.gen(function* () {
            const mcpConfig = s.entries.get(clientName) // testagent_change
            const entry = mcpConfig && isMcpConfigured(mcpConfig) ? mcpConfig : undefined

            const listed = s.defs[clientName]
            if (!listed) {
              log.warn("missing cached tools for connected server", { clientName })
              return
            }

            const timeout = entry?.timeout != null ? toTimeoutMs(entry.timeout) : defaultTimeout
            for (const mcpTool of listed) {
              result[sanitize(clientName) + "_" + sanitize(mcpTool.name)] = convertMcpTool(clientName, mcpTool, client, timeout)
            }
          }),
        { concurrency: "unbounded" },
      )
      return result
    })

    function collectFromConnected<T extends { name: string }>(
      s: State,
      listFn: (c: Client) => Promise<T[]>,
      label: string,
    ) {
      return Effect.forEach(
        Object.entries(s.clients).filter(([name]) => s.status[name]?.status === "connected"),
        ([clientName, client]) =>
          fetchFromClient(clientName, client, listFn, label).pipe(Effect.map((items) => Object.entries(items ?? {}))),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((results) => Object.fromEntries<T & { client: string }>(results.flat())))
    }

    const prompts = Effect.fn("MCP.prompts")(function* () {
      const s = yield* InstanceState.get(state)
      return yield* collectFromConnected(s, (c) => c.listPrompts().then((r) => r.prompts), "prompts")
    })

    const resources = Effect.fn("MCP.resources")(function* () {
      const s = yield* InstanceState.get(state)
      return yield* collectFromConnected(s, (c) => c.listResources().then((r) => r.resources), "resources")
    })

    const withClient = Effect.fnUntraced(function* <A>(
      clientName: string,
      fn: (client: MCPClient) => Promise<A>,
      label: string,
      meta?: Record<string, unknown>,
    ) {
      const s = yield* InstanceState.get(state)
      const client = s.clients[clientName]
      if (!client) {
        yield* Effect.logInfo("mcp client not found", { clientName, label })
        return undefined
      }
      const start = Date.now()
      yield* Effect.logInfo("mcp call", { clientName, label })
      const timed = Effect.tryPromise({
        try: () => fn(client),
        catch: (e: any) => {
          log.error(`failed to ${label}`, { clientName, ...meta, error: e?.message })
          getOtelRt().runFork(Effect.logError(`failed to ${label}`, { clientName, ...meta, error: e?.message }))
          return e
        },
      }).pipe(
        Effect.tap(() => {
          const ms = Date.now() - start
          getOtelRt().runFork(Metric.update(Metric.withAttributes(mcpOperationTotal, { client_name: clientName, operation: label }), 1)) // testagent_change
          return Effect.logInfo("mcp call ok", { clientName, label, durationMs: ms })
        }),
        Effect.tapError((e) => {
          const ms = Date.now() - start
          getOtelRt().runFork(Metric.update(Metric.withAttributes(mcpOperationFailed, { client_name: clientName, operation: label }), 1)) // testagent_change
          return Effect.logInfo("mcp call failed", { clientName, label, durationMs: ms, error: (e as any)?.message })
        }),
      )
      return yield* Effect.orElseSucceed(timed, () => undefined)
    })

    const getPrompt = Effect.fn("MCP.getPrompt")(function* (
      clientName: string,
      name: string,
      args?: Record<string, string>,
    ) {
      return yield* withClient(clientName, (client) => client.getPrompt({ name, arguments: args }), "getPrompt", {
        promptName: name,
      })
    })

    const readResource = Effect.fn("MCP.readResource")(function* (clientName: string, resourceUri: string) {
      return yield* withClient(clientName, (client) => client.readResource({ uri: resourceUri }), "readResource", {
        resourceUri,
      })
    })

    const getMcpConfig = Effect.fnUntraced(function* (mcpName: string) {
      const override = (yield* InstanceState.get(gate)).runtime.get(mcpName) // testagent_change
      if (override) return override // testagent_change
      const cfg = yield* cfgSvc.get()
      const mcpConfig = cfg.mcp?.[mcpName]
      if (!mcpConfig || !isMcpConfigured(mcpConfig)) return undefined
      return mcpConfig
    })

    const startAuth = Effect.fn("MCP.startAuth")(function* (mcpName: string) {
      const g = yield* InstanceState.get(gate) // testagent_change
      const mcpConfig = yield* getMcpConfig(mcpName)
      if (!mcpConfig) throw new Error(`MCP server ${mcpName} not found or disabled`)
      if (mcpConfig.type !== "remote") throw new Error(`MCP server ${mcpName} is not a remote server`)
      if (mcpConfig.oauth === false) throw new Error(`MCP server ${mcpName} has OAuth explicitly disabled`)
      const url = remoteURL(mcpName, mcpConfig.url)
      if (!url) throw new Error(`Invalid MCP URL for "${mcpName}"`)

      // OAuth config is optional - if not provided, we'll use auto-discovery
      const oauthConfig = typeof mcpConfig.oauth === "object" ? mcpConfig.oauth : undefined

      // Start the callback server with custom redirectUri if configured
      yield* Effect.promise(() => McpOAuthCallback.ensureRunning(oauthConfig?.redirectUri))

      const oauthState = Array.from(crypto.getRandomValues(new Uint8Array(32)))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
      yield* auth.updateOAuthState(mcpName, oauthState)
      let capturedUrl: URL | undefined
      const authProvider = new McpOAuthProvider(
        mcpName,
        mcpConfig.url,
        {
          clientId: oauthConfig?.clientId,
          clientSecret: oauthConfig?.clientSecret,
          scope: oauthConfig?.scope,
          redirectUri: oauthConfig?.redirectUri,
        },
        {
          onRedirect: async (url) => {
            capturedUrl = url
          },
        },
        auth,
      )

      const transport = new StreamableHTTPClientTransport(url, {
        authProvider,
        requestInit: { headers: { "User-Agent": "testagent" } },
      })

      return yield* Effect.tryPromise({
        try: () => {
          const client = new Client({ name: "opencode", version: InstallationVersion })
          return client
            .connect(transport)
            .then(() => ({ authorizationUrl: "", oauthState, client, config: mcpConfig }) satisfies AuthResult) // testagent_change
        },
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) => {
          if (error instanceof UnauthorizedError && capturedUrl) {
            g.oauth.set(mcpName, { transport, config: mcpConfig }) // testagent_change
            return Effect.succeed({ authorizationUrl: capturedUrl.toString(), oauthState } satisfies AuthResult)
          }
          return Effect.die(error)
        }),
      )
    })

    const authenticate = Effect.fn("MCP.authenticate")(function* (mcpName: string) {
      const result = yield* startAuth(mcpName)
      if (!result.authorizationUrl) {
        // testagent_change start
        if (!("client" in result)) return { status: "failed", error: "授权未返回 MCP 连接" } as const
        return yield* Effect.acquireUseRelease(
          Effect.succeed(result.client),
          (client) =>
            Effect.gen(function* () {
              const timeout = mapTimeoutMs(result.config.timeout)
              const listed = yield* defs(mcpName, client, timeout)
              if (!listed) return { status: "failed", error: "无法获取 MCP 工具列表" } as const
              yield* auth.clearOAuthState(mcpName)
              return yield* mutate((s) =>
                Effect.gen(function* () {
                  if (!isDeepStrictEqual(result.config, yield* getMcpConfig(mcpName))) {
                    return { status: "failed", error: "授权期间 MCP 配置已更改" } as const
                  }
                  yield* drop(s, mcpName)
                  const status = store(s, mcpName, client, listed, timeout)
                  s.entries.set(mcpName, result.config)
                  return status
                }),
              )
            }),
          (client, exit) => (Exit.isSuccess(exit) && exit.value.status === "connected" ? Effect.void : close(client)),
        )
        // testagent_change end
      }

      yield* Effect.logInfo("opening browser for oauth", {
        mcpName,
        url: result.authorizationUrl,
        state: result.oauthState,
      })

      const callbackPromise = McpOAuthCallback.waitForCallback(result.oauthState, mcpName)

      yield* Effect.tryPromise(() => open(result.authorizationUrl)).pipe(
        Effect.flatMap((subprocess) =>
          Effect.callback<void, Error>((resume) => {
            const timer = setTimeout(() => resume(Effect.void), 500)
            subprocess.on("error", (err) => {
              clearTimeout(timer)
              resume(Effect.fail(err))
            })
            subprocess.on("exit", (code) => {
              if (code !== null && code !== 0) {
                clearTimeout(timer)
                resume(Effect.fail(new Error(`Browser open failed with exit code ${code}`)))
              }
            })
          }),
        ),
        Effect.catch(() => {
          log.warn("failed to open browser, user must open URL manually", { mcpName })
          return bus.publish(BrowserOpenFailed, { mcpName, url: result.authorizationUrl }).pipe(Effect.ignore)
        }),
      )

      const code = yield* Effect.promise(() => callbackPromise)

      const storedState = yield* auth.getOAuthState(mcpName)
      if (storedState !== result.oauthState) {
        yield* auth.clearOAuthState(mcpName)
        throw new Error("OAuth state mismatch - potential CSRF attack")
      }
      yield* auth.clearOAuthState(mcpName)
      return yield* finishAuth(mcpName, code)
    })

    const finishAuth = Effect.fn("MCP.finishAuth")(function* (mcpName: string, authorizationCode: string) {
      const g = yield* InstanceState.get(gate) // testagent_change
      const pending = g.oauth.get(mcpName) // testagent_change
      if (!pending) throw new Error(`No pending OAuth flow for MCP server: ${mcpName}`) // testagent_change

      const result = yield* Effect.tryPromise({
        try: () => pending.transport.finishAuth(authorizationCode).then(() => true as const), // testagent_change
        catch: (error) => {
          log.error("failed to finish oauth", { mcpName, error })
          getOtelRt().runFork(Effect.logError("failed to finish oauth", { mcpName, error }))
          return error
        },
      }).pipe(Effect.option)

      if (Option.isNone(result)) {
        return { status: "failed", error: "OAuth completion failed" } as Status
      }

      // testagent_change start
      if (g.oauth.get(mcpName) !== pending) return { status: "failed", error: "授权请求已失效" } as const
      g.oauth.delete(mcpName)
      yield* auth.clearCodeVerifier(mcpName)
      return yield* mutate((s) =>
        Effect.gen(function* () {
          const mcp = yield* getMcpConfig(mcpName)
          if (!mcp || !isDeepStrictEqual(mcp, pending.config)) {
            return { status: "failed", error: "授权期间 MCP 配置已更改" } as const
          }
          yield* replace(s, g, mcpName, mcp)
          return s.status[mcpName]
        }),
      )
      // testagent_change end
    })

    const removeAuth = Effect.fn("MCP.removeAuth")(function* (mcpName: string) {
      const g = yield* InstanceState.get(gate) // testagent_change
      yield* auth.remove(mcpName)
      McpOAuthCallback.cancelPending(mcpName)
      g.oauth.delete(mcpName) // testagent_change
      yield* Effect.logInfo("removed oauth credentials", { mcpName })
    })

    const supportsOAuth = Effect.fn("MCP.supportsOAuth")(function* (mcpName: string) {
      const mcpConfig = yield* getMcpConfig(mcpName)
      if (!mcpConfig) return false
      return mcpConfig.type === "remote" && mcpConfig.oauth !== false
    })

    const hasStoredTokens = Effect.fn("MCP.hasStoredTokens")(function* (mcpName: string) {
      const entry = yield* auth.get(mcpName)
      return !!entry?.tokens
    })

    const getAuthStatus = Effect.fn("MCP.getAuthStatus")(function* (mcpName: string) {
      const entry = yield* auth.get(mcpName)
      if (!entry?.tokens) return "not_authenticated" as AuthStatus
      const expired = yield* auth.isTokenExpired(mcpName)
      return (expired ? "expired" : "authenticated") as AuthStatus
    })

    // testagent_change start
    const refresh = Effect.fn("MCP.refresh")(function* (g: Gate, round: Round) {
      if (round.config) {
        yield* cfgSvc.invalidate()
        yield* cfgSvc.invalidateInstance()
      }
      const loaded = yield* InstanceState.has(state)
      const s = yield* InstanceState.get(state)
      if (loaded) yield* sync(s, g, round.force)
    })

    // 同步认领轮次，再唤醒上一轮等待者；成功、缺陷和取消都走同一个交接点。
    function start(g: Gate, round: Round): Effect.Effect<void> {
      g.active = round
      g.next = undefined
      return Effect.gen(function* () {
        round.fiber = yield* g.lock.withPermit(refresh(g, round)).pipe(
          Effect.onExit((exit) => {
            g.active = undefined
            const next = g.next ? start(g, g.next) : Effect.void
            Deferred.doneUnsafe(round.done, Effect.succeed(exit))
            return next
          }),
          Effect.forkIn(g.scope, { startImmediately: true }),
        )
      })
    }

    const request = (force: boolean, config: boolean) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const g = yield* InstanceState.get(gate)
          const first = !g.active
          const round: Round = (g.next ??= { force, config, waiters: 0, done: Deferred.makeUnsafe<Exit.Exit<void>>() })
          round.force ||= force
          round.config ||= config
          round.waiters++
          if (first) yield* start(g, round)

          // 共享轮次归实例所有。一个调用取消不能中断其它调用仍在等待的同一轮。
          const exit = yield* restore(Deferred.await(round.done)).pipe(
            Effect.onInterrupt(() => {
              round.waiters--
              return round.waiters === 0 && round.fiber ? Fiber.interrupt(round.fiber) : Effect.void
            }),
          )
          if (Exit.isFailure(exit)) return yield* exit
          // 已排队的请求即便当时的等待者退出也会补跑，首个调用负责等它收尾。
          if (first && g.active && !g.active.waiters) yield* restore(Deferred.await(g.active.done))
        }),
      )
    // testagent_change end

    return Service.of({
      status,
      clients,
      tools,
      prompts,
      resources,
      add,
      connect,
      disconnect,
      getPrompt,
      readResource,
      startAuth,
      authenticate,
      finishAuth,
      removeAuth,
      supportsOAuth,
      hasStoredTokens,
      getAuthStatus,
      reload: (opts) => request(true, opts?.config !== false), // testagent_change
      reconcile: () => request(false, false), // testagent_change
    })
  }),
)

export type AuthStatus = "authenticated" | "expired" | "not_authenticated"

// --- Per-service runtime ---

export const defaultLayer = layer.pipe(
  Layer.provide(McpAuth.layer),
  Layer.provide(Bus.layer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(CrossSpawnSpawner.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
)

export * as MCP from "."
