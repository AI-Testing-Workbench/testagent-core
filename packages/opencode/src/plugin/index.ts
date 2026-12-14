import type {
  Hooks,
  PluginInput,
  Plugin as PluginInstance,
  PluginModule,
  WorkspaceAdapter as PluginWorkspaceAdapter,
} from "@opencode-ai/plugin"
import { Config } from "@/config/config"
import { Bus } from "../bus"
import { GlobalBus, type GlobalEvent } from "@/bus/global" // testagent_change
import { createOpencodeClient } from "@opencode-ai/sdk"
import { Flag } from "@opencode-ai/core/flag/flag"
import { ServerAuth } from "@/server/auth"
import { Session } from "@/session/session"
import { NamedError } from "@opencode-ai/core/util/error"
import { LangfusePlugin } from "./langfuse" // testagent_change
import { MemoryPlugin } from "./testagent-memory/index.js" // testagent_change
import { GoalPlugin } from "./testagent-goal/index" // testagent_change
import { PetPlugin } from "./testagent-pet/index" // testagent_change
import { ZhBridgePlugin } from "./testagent-zh/index" // testagent_change
import { Effect, Layer, Context, Queue, Stream, Metric } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { errorMessage } from "@/util/error"
import { PluginLoader } from "./loader"
import { filterPluginOrigins } from "@/testagent/plugin-filter" // testagent_change
import { parsePluginSpecifier, readPluginId, readV1Plugin, resolvePluginId } from "./shared"
import { registerAdapter } from "@/control-plane/adapters"
import type { WorkspaceAdapter } from "@/control-plane/types"

// testagent_change start - VS Code notification helpers
function isVSCodeEnvironment(): boolean {
  return true // 默认就是vscode环境
  // return process.env.KILO_CLIENT === "vscode"
}

// Track if we've already shown the plugin notification to avoid duplicate notifications
// when multiple instances are created (e.g., on session creation)
let hasShownPluginNotification = false

function notifyVSCode(type: "info" | "error", message: string) {
  // Output JSON to stderr with special prefix for VS Code extension to parse
  const notification = JSON.stringify({ type: "plugin-notification", level: type, message })
  console.error(`[TESTAGENT_NOTIFICATION] ${notification}`)
}

function isMessageSyncEvent(type: string) {
  return type === "message.updated" || type === "message.part.updated"
}

function sendEvent(hooks: Hooks[], event: unknown) {
  for (const hook of hooks) {
    void hook["event"]?.({ event: event as any })
  }
}

function eventKey(input: { id?: string; type?: string; properties?: unknown }) {
  if (!input.type || !isMessageSyncEvent(input.type)) return
  if (input.id) return `${input.type}:${input.id}`
  if (!input.properties || typeof input.properties !== "object") return
  const props = input.properties as {
    info?: { id?: string; sessionID?: string }
    part?: { id?: string; messageID?: string; sessionID?: string; type?: string; text?: string }
  }
  if (input.type === "message.updated") {
    const info = props.info
    if (!info) return
    return `${input.type}:${info.sessionID ?? ""}:${info.id ?? ""}`
  }
  const part = props.part
  if (!part) return
  return `${input.type}:${part.sessionID ?? ""}:${part.messageID ?? ""}:${part.id ?? ""}:${part.type ?? ""}:${part.text ?? ""}`
}
// testagent_change end

type Status = NonNullable<Config.Info["plugin_status"]> // testagent_change
type State = {
  hooks: Hooks[]
  cfg: Config.Info // testagent_change
  base: Status // testagent_change
  notify: Effect.Effect<void> // testagent_change
}

// Hook names that follow the (input, output) => Promise<void> trigger pattern
type TriggerName = {
  [K in keyof Hooks]-?: NonNullable<Hooks[K]> extends (input: any, output: any) => Promise<void> ? K : never
}[keyof Hooks]

export interface Interface {
  readonly trigger: <
    Name extends TriggerName,
    Input = Parameters<Required<Hooks>[Name]>[0],
    Output = Parameters<Required<Hooks>[Name]>[1],
  >(
    name: Name,
    input: Input,
    output: Output,
  ) => Effect.Effect<Output>
  readonly list: () => Effect.Effect<Hooks[]>
  readonly init: () => Effect.Effect<void>
  readonly reload: (full: boolean, refresh: Effect.Effect<void>) => Effect.Effect<boolean> // testagent_change
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Plugin") {}

// Built-in plugins that are directly imported (not installed from npm)
const INTERNAL_PLUGINS: PluginInstance[] = [
  // testagent_change start - removed unused auth plugins: CodexAuthPlugin, CopilotAuthPlugin, GitlabAuthPlugin, PoeAuthPlugin, CloudflareWorkersAuthPlugin, CloudflareAIGatewayAuthPlugin, AzureAuthPlugin
  LangfusePlugin, // testagent_change
  MemoryPlugin, // testagent_change
  GoalPlugin, // testagent_change
  PetPlugin, // testagent_change
  ZhBridgePlugin, // testagent_change
]
// testagent_change end

function isServerPlugin(value: unknown): value is PluginInstance {
  return typeof value === "function"
}

function getServerPlugin(value: unknown) {
  if (isServerPlugin(value)) return value
  if (!value || typeof value !== "object" || !("server" in value)) return
  if (!isServerPlugin(value.server)) return
  return value.server
}

function getLegacyPlugins(mod: Record<string, unknown>) {
  const seen = new Set<unknown>()
  const result: PluginInstance[] = []

  for (const entry of Object.values(mod)) {
    if (seen.has(entry)) continue
    seen.add(entry)
    const plugin = getServerPlugin(entry)
    if (!plugin) throw new TypeError("Plugin export is not a function")
    result.push(plugin)
  }

  return result
}

async function applyPlugin(load: PluginLoader.Loaded, input: PluginInput, hooks: Hooks[]) {
  const plugin = readV1Plugin(load.mod, load.spec, "server", "detect")
  if (plugin) {
    await resolvePluginId(load.source, load.spec, load.target, readPluginId(plugin.id, load.spec), load.pkg)
    const hook = await (plugin as PluginModule).server(input, load.options)
    if (hook) {
      ;(hook as any)._spec = load.spec // testagent_change - 标记插件来源
      hooks.push(hook)
    }
    return
  }

  for (const server of getLegacyPlugins(load.mod)) {
    const hook = await server(input, load.options)
    if (hook) {
      ;(hook as any)._spec = load.spec // testagent_change - 标记插件来源
      hooks.push(hook)
    }
  }
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const config = yield* Config.Service

    // testagent_change start
    const publish = Effect.fnUntraced(function* (cfg: Config.Info, status: Status) {
      cfg.plugin_status = status
      yield* config.setPluginStatus(status)
      const directory = yield* InstanceState.directory
      GlobalBus.emit("event", {
        directory,
        payload: { type: "global.config.updated", properties: { directory, reason: "plugin-status" } },
      } satisfies GlobalEvent)
    })

    const configure = Effect.fnUntraced(function* (hooks: Hooks[], cfg: Config.Info, base: Status) {
      const failed = new Map(base.failed.map((item) => [item.spec, item.error]))
      for (const hook of hooks) {
        const call = hook.config
        if (!call) continue
        yield* Effect.tryPromise({
          try: () => Promise.resolve(call.call(hook, cfg as Parameters<typeof call>[0])),
          catch: errorMessage,
        }).pipe(
          Effect.catch((error) => {
            const spec = (hook as Hooks & { _spec?: string })._spec
            if (spec && base.success.includes(spec)) failed.set(spec, error)
            return Effect.logError("插件配置钩子执行失败", { spec, error })
          }),
        )
      }
      return {
        success: base.success.filter((spec) => !failed.has(spec)),
        failed: Array.from(failed, ([spec, error]) => ({ spec, error })),
      }
    })
    // testagent_change end

    const state = yield* InstanceState.make<State>(
      Effect.fn("Plugin.state")(function* (ctx) {
        // testagent_change start - log directory to understand multiple initializations
        yield* Effect.logInfo("插件状态正在初始化", {
          directory: ctx.directory,
          worktree: ctx.worktree,
          projectId: ctx.project.id,
        })
        // testagent_change end

        const hooks: Hooks[] = []
        const cfg = yield* config.get()
        // testagent_change start
        const finish = Effect.fnUntraced(function* (base: Status, status = base) {
          return { hooks, cfg, base, notify: yield* Effect.cached(publish(cfg, status)) }
        })
        if (cfg.plugin_enable === false) {
          yield* Effect.logInfo("插件系统已被配置禁用")
          return yield* finish({ success: [], failed: [] })
        }
        // testagent_change end
        const bridge = yield* EffectBridge.make()

        // Deduplicate plugin error messages across repeated state initializations
        // to prevent the same error from rendering as multiple error cards.
        const sentErrors = new Set<string>()
        function publishPluginError(message: string) {
          if (sentErrors.has(message)) return
          sentErrors.add(message)
          bridge.fork(bus.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() }))
          // testagent_change - 同步写入 config 警告，确保轮询能捕获
          bridge.fork(config.reportWarning({ path: "plugin", message })) // testagent_change
        }

        const { Server } = yield* Effect.promise(() => import("../server/server"))

        const client = createOpencodeClient({
          baseUrl: "http://localhost:4096",
          directory: ctx.directory,
          headers: ServerAuth.headers(),
          fetch: async (...args) => Server.Default().app.fetch(...args),
        })
        // testagent_change start
        const owners = new Set<() => void>()
        const owner = () => {
          const adapters: (() => void)[] = []
          const dispose = () => {
            owners.delete(dispose)
            for (const off of adapters.splice(0).reverse()) off()
          }
          owners.add(dispose)
          return {
            dispose,
            register(type: string, adapter: PluginWorkspaceAdapter) {
              if (owners.has(dispose)) adapters.push(registerAdapter(ctx.project.id, type, adapter as WorkspaceAdapter))
            },
          }
        }
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const dispose of owners) dispose()
          }),
        )
        // testagent_change end
        const input = (workspace: PluginInput["experimental_workspace"]): PluginInput => ({
          // testagent_change
          client,
          project: ctx.project,
          worktree: ctx.worktree,
          directory: ctx.directory,
          experimental_workspace: { register: workspace.register }, // testagent_change
          get serverUrl(): URL {
            return Server.url ?? new URL("http://localhost:4096")
          },
          // @ts-expect-error
          $: typeof Bun === "undefined" ? undefined : Bun.$,
          // testagent_change start
          metric: (name, value, attributes) => {
            bridge.fork(
              Metric.update(
                Metric.withAttributes(Metric.counter(name), { ...attributes, "data_stream.dataset": "plugins" }),
                value,
              ),
            )
          },
          log: (level, message, data) => {
            bridge.fork(
              Effect.gen(function* () {
                switch (level) {
                  case "debug":
                    yield* Effect.logDebug(message).pipe(
                      Effect.annotateLogs({ ...data, "data_stream.dataset": "plugins" }),
                    )
                    break
                  case "info":
                    yield* Effect.logInfo(message).pipe(
                      Effect.annotateLogs({ ...data, "data_stream.dataset": "plugins" }),
                    )
                    break
                  case "warn":
                    yield* Effect.logWarning(message).pipe(
                      Effect.annotateLogs({ ...data, "data_stream.dataset": "plugins" }),
                    )
                    break
                  case "error":
                    yield* Effect.logError(message).pipe(
                      Effect.annotateLogs({ ...data, "data_stream.dataset": "plugins" }),
                    )
                    break
                }
              }),
            )
          },
          // testagent_change end
        }) // testagent_change

        for (const plugin of INTERNAL_PLUGINS) {
          // testagent_change start - skip LangfusePlugin when disabled in config
          if (plugin === LangfusePlugin && cfg.langfuse === false) {
            yield* Effect.logInfo("Langfuse 插件已被配置禁用")
            continue
          }
          if (plugin === GoalPlugin && cfg.goal?.enabled !== true) {
            yield* Effect.logInfo("Goal plugin disabled by config")
            continue
          }
          // testagent_change end
          yield* Effect.logInfo("正在加载内置插件", { name: plugin.name })
          const opts = plugin === GoalPlugin ? cfg.goal : undefined
          const binding = owner() // testagent_change
          const init = yield* Effect.tryPromise({
            try: () => plugin(input(binding), opts), // testagent_change
            catch: (err) => {
              binding.dispose() // testagent_change
              bridge.fork(Effect.logError("内置插件加载失败", { name: plugin.name, error: err }))
            },
          }).pipe(Effect.option)
          if (init._tag === "Some") {
            ;(init.value as any)._spec = plugin.name // testagent_change - 标记插件来源
            hooks.push(init.value)
            yield* Effect.logInfo("内置插件加载成功", { name: plugin.name }) // testagent_change
          }
        }

        const plugins = Flag.OPENCODE_PURE ? [] : (cfg.plugin_origins ?? [])
        if (Flag.OPENCODE_PURE && cfg.plugin_origins?.length) {
          yield* Effect.logInfo("纯模式跳过外部插件", { count: cfg.plugin_origins.length })
        }

        if (!Flag.OPENCODE_PURE && plugins.length === 0) {
          yield* Effect.logInfo("没有外部插件需要加载")
        }

        // testagent_change start - track plugin loading results
        const pluginFailed = new Map<string, string>()
        const pluginResults = {
          success: [] as string[],
          get failed() {
            return Array.from(pluginFailed, ([spec, error]) => ({ spec, error }))
          },
        }
        // testagent_change end

        if (plugins.length) {
          // testagent_change start - notify plugin installation start
          const message = `正在安装 ${plugins.length} 个插件...`
          yield* Effect.logInfo(message)
          // testagent_change end
          yield* config.waitForDependencies()
        }

        // testagent_change start - filter plugins by external allowlist
        const { allowed: pluginAllowed, filtered: pluginFiltered } = yield* Effect.promise(() =>
          filterPluginOrigins(plugins, cfg.plugin_debug),
        )
        for (const f of pluginFiltered) {
          pluginFailed.set(f.spec, f.reason)
          yield* Effect.logWarning("插件被 allowlist 过滤", { spec: f.spec, reason: f.reason })
        }
        // testagent_change end

        const loaded = yield* Effect.promise(() =>
          PluginLoader.loadExternal({
            items: pluginAllowed,
            kind: "server",
            report: {
              start(candidate) {
                // testagent_change start - notify plugin loading start
                const message = `正在加载插件: ${candidate.plan.spec}`
                if (isVSCodeEnvironment()) {
                  // notifyVSCode("info", message)
                } else {
                  bridge.fork(Effect.logInfo(message))
                }
                // testagent_change end
                bridge.fork(Effect.logInfo("正在加载插件", { path: candidate.plan.spec }))
              },
              missing(candidate, _retry, message) {
                bridge.fork(Effect.logWarning("插件没有服务端入口", { path: candidate.plan.spec, message }))
                // testagent_change start - track missing plugin
                if (!pluginFailed.has(candidate.plan.spec)) {
                  pluginFailed.set(candidate.plan.spec, message)
                }
                // testagent_change end
              },
              error(candidate, _retry, stage, error, resolved) {
                const spec = candidate.plan.spec
                const cause = error instanceof Error ? (error.cause ?? error) : error
                const message = stage === "load" ? errorMessage(error) : errorMessage(cause)

                // testagent_change start - track failed plugin
                if (!pluginFailed.has(spec)) {
                  pluginFailed.set(spec, message)
                }
                // testagent_change end

                if (stage === "install") {
                  const parsed = parsePluginSpecifier(spec)
                  bridge.fork(
                    Effect.logError("插件安装失败", { pkg: parsed.pkg, version: parsed.version, error: message }),
                  )
                  publishPluginError(`Failed to install plugin ${parsed.pkg}@${parsed.version}: ${message}`)
                  return
                }

                if (stage === "compatibility") {
                  bridge.fork(Effect.logWarning("插件不兼容", { path: spec, error: message }))
                  publishPluginError(`Plugin ${spec} skipped: ${message}`)
                  return
                }

                if (stage === "entry") {
                  bridge.fork(Effect.logError("插件服务端入口解析失败", { path: spec, error: message }))
                  publishPluginError(`Failed to load plugin ${spec}: ${message}`)
                  return
                }

                bridge.fork(Effect.logError("插件加载失败", { path: spec, target: resolved?.entry, error: message }))
                publishPluginError(`Failed to load plugin ${spec}: ${message}`)
              },
            },
          }),
        )

        // testagent_change start
        for (const load of loaded) {
          // 同一模块的旧式多入口全部成功才注册，不能把仅导入成功报告为已经生效。
          const registered: Hooks[] = []
          const binding = owner()
          yield* Effect.tryPromise({
            try: () => applyPlugin(load, input(binding), registered),
            catch: errorMessage,
          }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                hooks.push(...registered)
                pluginResults.success.push(load.spec)
              }),
            ),
            Effect.catch((message) => {
              binding.dispose()
              pluginFailed.set(load.spec, message)
              publishPluginError(`插件初始化失败 ${load.spec}: ${message}`)
              return Effect.logError("插件初始化失败", { spec: load.spec, message })
            }),
          )
        }
        // testagent_change end

        // testagent_change start - notify all plugins loaded with detailed results
        if (plugins.length) {
          // Only show notification on first load to avoid duplicate notifications
          // when multiple instances are created (e.g., on session creation)
          if (!hasShownPluginNotification) {
            hasShownPluginNotification = true

            // Build detailed message with plugin names
            const successMsg = pluginResults.success.length > 0 ? `✅ 成功: ${pluginResults.success.join(", ")}` : ""
            const failedMsg =
              pluginResults.failed.length > 0 ? `❌ 失败: ${pluginResults.failed.map((f) => f.spec).join(", ")}` : ""

            const message = ["插件加载完成:", successMsg, failedMsg].filter(Boolean).join("\n")
            // notifyVSCode("info", message)
            yield* Effect.logInfo(message)
          } else {
            yield* Effect.logDebug("跳过重复的插件通知", {
              directory: ctx.directory,
              pluginCount: plugins.length,
            })
          }
        }
        // testagent_change end
        yield* Effect.logInfo("外部插件应用完成", { count: loaded.filter(Boolean).length })

        const status = yield* configure(hooks, cfg, pluginResults) // testagent_change

        // Subscribe to bus events, fiber interrupted when scope closes
        // testagent_change start - dedupe message sync events forwarded through GlobalBus fallback
        const seen = new Set<string>()
        function shouldForward(input: { id?: string; type?: string; properties?: unknown }) {
          const key = eventKey(input)
          if (!key) return true
          if (seen.has(key)) return false
          seen.add(key)
          return true
        }
        // testagent_change end

        yield* bus.subscribeAll().pipe(
          Stream.runForEach((input) =>
            Effect.sync(() => {
              if (!shouldForward(input)) return
              sendEvent(hooks, input)
            }),
          ),
          Effect.forkScoped({ startImmediately: true }), // testagent_change
        )

        // testagent_change start - forward message sync events from global bus to plugins
        const workspace = yield* InstanceState.workspaceID
        const queue = yield* Queue.unbounded<GlobalEvent>()
        const handler = (event: GlobalEvent) => {
          if (event.directory && event.directory !== ctx.directory) return
          if (event.project && event.project !== ctx.project.id) return
          if (event.workspace && event.workspace !== workspace) return
          const payload = event.payload
          if (!payload || typeof payload !== "object") return
          if (!isMessageSyncEvent(String((payload as { type?: string }).type))) return
          if (!shouldForward(payload as { id?: string; type?: string; properties?: unknown })) return
          Queue.offerUnsafe(queue, event)
        }
        // 先注册再宣布就绪；关闭插件作用域时同步卸载监听。
        yield* Effect.acquireRelease(
          Effect.sync(() => GlobalBus.on("event", handler)),
          () => Effect.sync(() => GlobalBus.off("event", handler)),
        )
        yield* Stream.fromQueue(queue).pipe(
          Stream.runForEach((input) => Effect.sync(() => sendEvent(hooks, input.payload))),
          Effect.forkScoped({ startImmediately: true }), // testagent_change
        )
        // testagent_change end

        yield* Effect.logInfo("插件状态初始化完成", { hookCount: hooks.length })
        return yield* finish(pluginResults, status) // testagent_change
      }),
    )

    const trigger = Effect.fn("Plugin.trigger")(function* <
      Name extends TriggerName,
      Input = Parameters<Required<Hooks>[Name]>[0],
      Output = Parameters<Required<Hooks>[Name]>[1],
    >(name: Name, input: Input, output: Output) {
      if (!name) return output
      const s = yield* InstanceState.get(state)
      for (const hook of s.hooks) {
        const fn = hook[name] as any
        if (!fn) continue
        yield* Effect.promise(async () => fn(input, output))
      }
      return output
    })

    const list = Effect.fn("Plugin.list")(function* () {
      const s = yield* InstanceState.get(state)
      return s.hooks
    })

    const init = Effect.fn("Plugin.init")(function* () {
      yield* (yield* InstanceState.get(state)).notify // testagent_change
    })

    // testagent_change start
    const reload = Effect.fn("Plugin.reload")(function* (full: boolean, refresh: Effect.Effect<void>) {
      // 关闭的只是该目录旧插件的事件订阅，不触碰总线、会话任务及其作用域。
      if (full) yield* InstanceState.invalidate(state)
      if (!full && !(yield* InstanceState.has(state))) return true
      const s = yield* InstanceState.get(state)
      const cfg = full ? s.cfg : yield* config.get()
      if (!full && (cfg === s.cfg || !s.hooks.some((hook) => hook.config))) return true
      const status = full ? undefined : yield* configure(s.hooks, cfg, s.base)
      yield* refresh
      // 配置钩子运行中可能另有保存。跳过过期代的完成通知，由目录队列使用最新快照补跑。
      if (cfg !== (yield* config.get())) return false
      s.cfg = cfg
      if (status) s.notify = yield* Effect.cached(publish(cfg, status))
      yield* s.notify
      return true
    })
    return Service.of({ trigger, list, init, reload })
    // testagent_change end
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer), Layer.provide(Config.defaultLayer))

export * as Plugin from "."
