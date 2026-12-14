import * as Log from "@opencode-ai/core/util/log"
import path from "path"
import { pathToFileURL } from "url"
import os from "os"
import z from "zod"
import { mergeDeep } from "remeda"
import { Global, opencodeConfig } from "@opencode-ai/core/global" // testagent_change
import fsNode from "fs/promises"
import { NamedError } from "@opencode-ai/core/util/error"
import { ConfigError } from "./error" // testagent_change - for warning accumulation
import { Flag } from "@opencode-ai/core/flag/flag"
import { Auth } from "../auth"
import { Env } from "../env"
import { applyEdits, modify } from "jsonc-parser"
import { type InstanceContext } from "../project/instance"
import { InstallationLocal, InstallationVersion } from "@opencode-ai/core/installation/version"
import { existsSync } from "fs"
import { Account } from "@/account/account"
import { isRecord } from "@/util/record"
import type { ConsoleState } from "./console-state"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { InstanceState } from "@/effect/instance-state"
import { Context, Duration, Effect, Exit, Fiber, Layer, Option, Schema, Scope, Semaphore } from "effect" // testagent_change
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { containsPath } from "../project/instance-context"
import { zod } from "@/util/effect-zod"
import { NonNegativeInt, PositiveInt, withStatics, type DeepMutable } from "@/util/schema"
import { ConfigAgent } from "./agent"
import { ConfigCommand } from "./command"
import { ConfigFormatter } from "./formatter"
import { ConfigLayout } from "./layout"
import { ConfigLSP } from "./lsp"
import { ConfigManaged } from "./managed"
import { ConfigMCP } from "./mcp"
import { ConfigModelID } from "./model-id"
import { ConfigParse } from "./parse"
import { ConfigPaths } from "./paths"
import { ConfigPermission } from "./permission"
import { ConfigPlugin } from "./plugin"
import { ConfigProvider } from "./provider"
import { ConfigReference } from "./reference"
import { ConfigServer } from "./server"
import { ConfigSkills } from "./skills"
import { ConfigVariable } from "./variable"
import { Npm } from "@opencode-ai/core/npm"

const log = Log.create({ service: "config" })
// testagent_change - 依赖安装的最长等待时间；超过后继续加载插件，只记录日志
const DEPENDENCY_TIMEOUT = Duration.minutes(2)
// testagent_change - 全局写入等待各目录刷新处理的上限；超时不影响写入结果
const WRITE_NOTIFY_TIMEOUT = Duration.seconds(10)

// Custom merge function that concatenates array fields instead of replacing them
// Keep remeda's deep conditional merge type out of hot config-loading paths; TS profiling showed it dominates here.
function mergeConfig(target: Info, source: Info): Info {
  return mergeDeep(target, source) as Info
}

function mergeConfigConcatArrays(target: Info, source: Info): Info {
  const merged = mergeConfig(target, source)
  if (target.instructions && source.instructions) {
    merged.instructions = Array.from(new Set([...target.instructions, ...source.instructions]))
  }
  // testagent_change start - strip null sentinel values (null = delete key)
  return stripNulls(merged) as Info
  // testagent_change end
}

// testagent_change start - null sentinel: setting a key to null removes it from the merged result
function stripNulls(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value === null) continue
    result[key] = isRecord(value) ? stripNulls(value) : value
  }
  return result
}
// testagent_change end

function normalizeLoadedConfig(data: unknown, source: string) {
  if (!isRecord(data)) return data
  const copy = { ...data }
  const hadLegacy = "theme" in copy || "keybinds" in copy || "tui" in copy
  if (!hadLegacy) return copy
  delete copy.theme
  delete copy.keybinds
  delete copy.tui
  log.warn("tui keys in opencode config are deprecated; move them to tui.json", { path: source })
  return copy
}

async function substituteWellKnownRemoteConfig(input: { value: unknown; dir: string; source: string }) {
  if (!isRecord(input.value) || typeof input.value.url !== "string") return

  const url = await ConfigVariable.substitute({
    text: input.value.url,
    type: "virtual",
    dir: input.dir,
    source: input.source,
  })
  const headers = isRecord(input.value.headers)
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(input.value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")
            .map(async ([key, value]) => [
              key,
              await ConfigVariable.substitute({
                text: value,
                type: "virtual",
                dir: input.dir,
                source: input.source,
              }),
            ]),
        ),
      )
    : undefined

  return { url, headers }
}

async function resolveLoadedPlugins<T extends { plugin?: ConfigPlugin.Spec[] }>(config: T, filepath: string) {
  if (!config.plugin) return config
  for (let i = 0; i < config.plugin.length; i++) {
    // Normalize path-like plugin specs while we still know which config file declared them.
    // This prevents `./plugin.ts` from being reinterpreted relative to some later merge location.
    config.plugin[i] = await ConfigPlugin.resolvePluginSpec(config.plugin[i], filepath)
  }
  return config
}

export const Server = ConfigServer.Server.zod
export const Layout = ConfigLayout.Layout.zod
export type Layout = ConfigLayout.Layout

const LogLevelRef = Schema.Literals(["DEBUG", "INFO", "WARN", "ERROR"]).annotate({
  identifier: "LogLevel",
  description: "Log level",
})

// testagent_change
const Percent = Schema.Number.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100))

// The Effect Schema is the canonical source of truth. The `.zod` compatibility
// surface is derived from it so plugin/SDK Zod consumers keep working without
// a parallel hand-maintained Zod definition.
//
// The walker emits `z.object({...})` which is non-strict by default. Config
// historically uses `.strict()` (additionalProperties: false in openapi.json),
// so layer that on after derivation. Re-apply the Config ref afterward
// since `.strict()` strips the walker's meta annotation.
export const Info = Schema.Struct({
  $schema: Schema.optional(Schema.String).annotate({
    description: "JSON schema reference for configuration validation",
  }),
  shell: Schema.optional(Schema.String).annotate({
    description: "Default shell to use for terminal and bash tool",
  }),
  logLevel: Schema.optional(LogLevelRef).annotate({ description: "Log level" }),
  server: Schema.optional(ConfigServer.Server).annotate({
    description: "Server configuration for opencode serve and web commands",
  }),
  command: Schema.optional(Schema.Record(Schema.String, ConfigCommand.Info)).annotate({
    description: "Command configuration, see https://opencode.ai/docs/commands",
  }),
  skills: Schema.optional(ConfigSkills.Info).annotate({ description: "Additional skill folder paths" }),
  reference: Schema.optional(ConfigReference.Info).annotate({
    description: "Named git or local directory references that can be @ mentioned as Scout-backed subagents",
  }),
  watcher: Schema.optional(
    Schema.Struct({
      ignore: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
    }),
  ),
  snapshot: Schema.optional(Schema.Boolean).annotate({
    description:
      "Enable or disable snapshot tracking. When false, filesystem snapshots are not recorded and undoing or reverting will not undo/redo file changes. Defaults to true.",
  }),
  // User-facing plugin config is stored as Specs; provenance gets attached later while configs are merged.
  plugin: Schema.optional(Schema.mutable(Schema.Array(ConfigPlugin.Spec))),
  // testagent_change start - global plugin system toggle
  plugin_enable: Schema.optional(Schema.Boolean).annotate({
    description: "Enable or disable all built-in and external plugins (default: true)",
  }),
  // testagent_change end
  // testagent_change start - expose runtime plugin load state to clients without persisting it
  plugin_origins: Schema.optional(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          spec: ConfigPlugin.Spec,
          source: Schema.String,
          scope: Schema.Literals(["global", "local"]),
        }),
      ),
    ),
  ),
  mcp_origins: Schema.optional(
    Schema.Record(Schema.String, Schema.String).annotate({
      description: "Runtime source file paths for each MCP server entry",
    }),
  ),
  mcp_scopes: Schema.optional(
    Schema.Record(Schema.String, Schema.Literals(["local", "global"])).annotate({
      description: "Scope (local/global) for each MCP server entry. local = project config, global = user config.",
    }),
  ),
  plugin_status: Schema.optional(
    Schema.Struct({
      success: Schema.mutable(Schema.Array(Schema.String)),
      failed: Schema.mutable(
        Schema.Array(
          Schema.Struct({
            spec: Schema.String,
            error: Schema.String,
          }),
        ),
      ),
    }),
  ),
  // testagent_change start - plugin debug mode: when true, skip all plugin allowlist filtering
  plugin_debug: Schema.optional(Schema.Boolean).annotate({
    description:
      "Enable plugin debug mode. When true, all plugins load without allowlist filtering (default: false)",
  }),
  // testagent_change end
  // testagent_change start - langfuse tracing toggle
  langfuse: Schema.optional(Schema.Boolean).annotate({
    description: "Enable or disable Langfuse tracing (default: true)",
  }),
  // testagent_change end
  // testagent_change start - goal plugin toggle
  goal: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean).annotate({
        description: "Enable or disable the goal tracking plugin (default: false)",
      }),
    }),
  ).annotate({
    description: "Goal tracking plugin configuration",
  }),
  // testagent_change end
  share: Schema.optional(Schema.Literals(["manual", "auto", "disabled"])).annotate({
    description:
      "Control sharing behavior:'manual' allows manual sharing via commands, 'auto' enables automatic sharing, 'disabled' disables all sharing",
  }),
  autoshare: Schema.optional(Schema.Boolean).annotate({
    description: "@deprecated Use 'share' field instead. Share newly created sessions automatically",
  }),
  autoupdate: Schema.optional(Schema.Union([Schema.Boolean, Schema.Literal("notify")])).annotate({
    description:
      "Automatically update to the latest version. Set to true to auto-update, false to disable, or 'notify' to show update notifications",
  }),
  disabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Disable providers that are loaded automatically",
  }),
  enabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "When set, ONLY these providers will be enabled. All other providers will be ignored",
  }),
  model: Schema.optional(Schema.NullOr(ConfigModelID)).annotate({
    description: "Model to use in the format of provider/model, eg anthropic/claude-2",
  }),
  small_model: Schema.optional(Schema.NullOr(ConfigModelID)).annotate({
    description: "Small model to use for tasks like title generation in the format of provider/model",
  }),
  // testagent_change start
  subagent_model: Schema.optional(Schema.NullOr(ConfigModelID)).annotate({
    description:
      "Default model for task-tool subagents in the format of provider/model. If unset or unavailable, subagents inherit the calling agent model.",
  }),
  subagent_variant: Schema.optional(Schema.NullOr(Schema.String)).annotate({
    description: "Default model variant for task-tool subagents when subagent_model is configured.",
  }),
  subagent_variant_overrides: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
  ).annotate({
    description:
      "Model-specific variant overrides for task-tool subagents, keyed by provider/model. Valid overrides take precedence over saved, agent-specific, and inherited variants.",
  }),
  // testagent_change end
  default_agent: Schema.optional(Schema.NullOr(Schema.String)).annotate({
    description:
      "Default agent to use when none is specified. Must be a primary agent. Falls back to 'build' if not set or if the specified agent is invalid.",
  }),
  username: Schema.optional(Schema.String).annotate({
    description: "Custom username to display in conversations instead of system username",
  }),
  mode: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        build: Schema.optional(ConfigAgent.Info),
        plan: Schema.optional(ConfigAgent.Info),
      }),
      [Schema.Record(Schema.String, ConfigAgent.Info)],
    ),
  ).annotate({ description: "@deprecated Use `agent` field instead." }),
  agent: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        // primary
        plan: Schema.optional(ConfigAgent.Info),
        build: Schema.optional(ConfigAgent.Info),
        // subagent
        general: Schema.optional(ConfigAgent.Info),
        explore: Schema.optional(ConfigAgent.Info),
        scout: Schema.optional(ConfigAgent.Info),
        // specialized
        title: Schema.optional(ConfigAgent.Info),
        summary: Schema.optional(ConfigAgent.Info),
        compaction: Schema.optional(ConfigAgent.Info),
      }),
      [Schema.Record(Schema.String, ConfigAgent.Info)],
    ),
  ).annotate({ description: "Agent configuration, see https://opencode.ai/docs/agents" }),
  provider: Schema.optional(Schema.Record(Schema.String, ConfigProvider.Info)).annotate({
    description: "Custom provider configurations and model overrides",
  }),
  mcp: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Union([
        ConfigMCP.Info,
        // Matches the legacy `{ enabled: false }` form used to disable a server.
        Schema.Struct({ enabled: Schema.Boolean }),
        // testagent_change: Accept null as a deletion sentinel.
        // The webview sends { mcp: { name: null } } to signal removal.
        // The handler strips null entries via withoutNulls() before writing.
        Schema.Null,
      ]),
    ),
  ).annotate({ description: "MCP (Model Context Protocol) server configurations" }),
  formatter: Schema.optional(ConfigFormatter.Info).annotate({
    description:
      "Enable or configure formatters. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  lsp: Schema.optional(ConfigLSP.Info).annotate({
    description:
      "Enable or configure LSP servers. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  instructions: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Additional instruction files or patterns to include",
  }),
  layout: Schema.optional(ConfigLayout.Layout).annotate({ description: "@deprecated Always uses stretch layout." }),
  permission: Schema.optional(ConfigPermission.Info),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  enterprise: Schema.optional(
    Schema.Struct({
      url: Schema.optional(Schema.String).annotate({ description: "Enterprise URL" }),
    }),
  ),
  tool_output: Schema.optional(
    Schema.Struct({
      max_lines: Schema.optional(PositiveInt).annotate({
        description: "Maximum lines of tool output before it is truncated and saved to disk (default: 2000)",
      }),
      max_bytes: Schema.optional(PositiveInt).annotate({
        description: "Maximum bytes of tool output before it is truncated and saved to disk (default: 51200)",
      }),
    }),
  ).annotate({
    description:
      "Thresholds for truncating tool output. When output exceeds either limit, the full text is written to the truncation directory and a preview is returned.",
  }),
  compaction: Schema.optional(
    Schema.Struct({
      auto: Schema.optional(Schema.Boolean).annotate({
        description: "Enable automatic compaction when context is full (default: true)",
      }),
      // testagent_change start
      threshold_percent: Schema.optional(Schema.NullOr(Percent)).annotate({
        description:
          "Percentage of the model input/context window that triggers automatic compaction. The reserved safety buffer still applies if it would compact sooner.",
      }),
      // testagent_change end
      prune: Schema.optional(Schema.Boolean).annotate({
        description: "Enable pruning of old tool outputs (default: true)",
      }),
      tail_turns: Schema.optional(NonNegativeInt).annotate({
        description:
          "Number of recent user turns, including their following assistant/tool responses, to keep verbatim during compaction (default: 2)",
      }),
      preserve_recent_tokens: Schema.optional(NonNegativeInt).annotate({
        description: "Maximum number of tokens from recent turns to preserve verbatim after compaction",
      }),
      reserved: Schema.optional(NonNegativeInt).annotate({
        description: "Token buffer for compaction. Leaves enough window to avoid overflow during compaction.",
      }),
    }),
  ),
  experimental: Schema.optional(
    Schema.Struct({
      disable_paste_summary: Schema.optional(Schema.Boolean),
      batch_tool: Schema.optional(Schema.Boolean).annotate({ description: "Enable the batch tool" }),
      openTelemetry: Schema.optional(Schema.Boolean).annotate({
        description: "Enable OpenTelemetry spans for AI SDK calls (using the 'experimental_telemetry' flag)",
      }),
      primary_tools: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
        description: "Tools that should only be available to primary agents.",
      }),
      continue_loop_on_deny: Schema.optional(Schema.Boolean).annotate({
        description: "Continue the agent loop when a tool call is denied",
      }),
      mcp_timeout: Schema.optional(PositiveInt).annotate({
        description: "Timeout in seconds for model context protocol (MCP) requests",
      }),
      // testagent_change start - Agent Manager toggle
      agent_manager: Schema.optional(Schema.Boolean).annotate({
        description: "Enable the Agent Manager feature for multi-session orchestration with git worktree isolation",
      }),
      // testagent_change end
    }),
  ),
})
  .annotate({ identifier: "Config" })
  .pipe(
    withStatics((s) => ({
      zod: (zod(s) as unknown as z.ZodObject<any>).strict().meta({ ref: "Config" }) as unknown as z.ZodType<
        DeepMutable<Schema.Schema.Type<typeof s>>
      >,
    })),
  )

// Uses the shared `DeepMutable` from `@/util/schema`. See the definition
// there for why the local variant is needed over `Types.DeepMutable` from
// effect-smol (the upstream version collapses `unknown` to `{}`).
export type Info = DeepMutable<Schema.Schema.Type<typeof Info>> & {
  // plugin_origins is derived state, not a persisted config field. It keeps each winning plugin spec together
  // with the file and scope it came from so later runtime code can make location-sensitive decisions.
  plugin_origins?: ConfigPlugin.Origin[]
  // testagent_change start - expose runtime plugin load results to clients without persisting them
  plugin_status?: {
    success: string[]
    failed: { spec: string; error: string }[]
  }
  // testagent_change end
  // testagent_change start - plugin debug mode toggle
  plugin_debug?: boolean
  // testagent_change end
}

// testagent_change start
export interface Warning {
  path: string
  message: string
  detail?: string
}

/** Convert known config-loading errors into a Warning. Returns undefined for unknown errors. */
function toWarning(err: unknown): Warning | undefined {
  if (ConfigError.JsonError.isInstance(err))
    return {
      path: err.data.path,
      message: err.data.message ?? "Invalid JSON(C) in config file",
    }
  if (ConfigError.InvalidError.isInstance(err))
    return {
      path: err.data.path,
      message: err.data.message ?? "Invalid config schema",
      detail: err.data.issues?.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n"),
    }
  if (err instanceof Error)
    return {
      path: "unknown",
      message: err.message,
    }
  return undefined
}

/** Catch a config-loading error and push it as a warning. Unknown errors are re-thrown. */
function caughtWarning(warnings: Warning[], source: string, err: unknown): void {
  const w = toWarning(err)
  if (w) {
    warnings.push({ ...w, path: source })
    return
  }
  // Re-throw unknown errors
  throw err
}
// testagent_change end

type State = {
  config: Info
  directories: string[]
  testagentDirs: string[] // testagent_change
  warnings: Warning[] // testagent_change
  deps: Fiber.Fiber<void, never>[]
  consoleState: ConsoleState
}

export type Reload = { config?: boolean } // testagent_change - 复用已更新的配置时只清除对应服务的缓存

export interface Interface {
  readonly get: () => Effect.Effect<Info>
  readonly getGlobal: () => Effect.Effect<Info>
  readonly getConsoleState: () => Effect.Effect<ConsoleState>
  readonly update: (config: Info) => Effect.Effect<void>
  readonly updateGlobal: (config: Info) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly invalidate: () => Effect.Effect<void>
  readonly invalidateInstance: () => Effect.Effect<void>
  readonly onWrite: (listener: (file: string) => Effect.Effect<void>) => Effect.Effect<void, never, Scope.Scope> // testagent_change
  readonly compare: (file: string) => Effect.Effect<{ before: Info; after: Info } | undefined> // testagent_change
  readonly directories: () => Effect.Effect<string[]>
  readonly testagentDirectories: () => Effect.Effect<string[]> // testagent_change
  readonly waitForDependencies: () => Effect.Effect<void>
  readonly warnings: () => Effect.Effect<Warning[]> // testagent_change
  readonly reportWarning: (warning: Warning) => Effect.Effect<void> // testagent_change
  readonly setPluginStatus: (status: NonNullable<Info["plugin_status"]>) => Effect.Effect<void> // testagent_change
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Config") {}

function globalConfigFile() {
  const candidates = ["testagent.jsonc", "testagent.json", "opencode.jsonc", "opencode.json", "config.json"].map(
    (file) => path.join(Global.Path.config, file),
  )
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return candidates[0]
}

function patchJsonc(input: string, patch: unknown, path: string[] = []): string {
  // testagent_change start - handle object replacing primitive value
  // When patch is an object but the current value at path is a primitive (string/number/boolean),
  // we must replace the entire primitive with the object, not recursively patch its properties.
  // Example: replacing `"ask"` with `{"*":"allow","1221":"ask"}` at path ["permission","external_directory"]
  if (isRecord(patch) && path.length > 0) {
    try {
      const parsed = JSON.parse(input)
      let current: unknown = parsed
      // Navigate to the target location
      for (const segment of path) {
        if (isRecord(current)) {
          current = current[segment]
        } else {
          break
        }
      }
      // If current value is a primitive, replace it directly with the patch object
      if (current !== undefined && !isRecord(current) && !Array.isArray(current)) {
        const edits = modify(input, path, patch, {
          formattingOptions: {
            insertSpaces: true,
            tabSize: 2,
          },
        })
        return applyEdits(input, edits)
      }
    } catch {
      // Parse error - fall through to default recursive behavior
    }
  }
  // testagent_change end

  if (!isRecord(patch)) {
    // null is a delete sentinel: convert to undefined so jsonc-parser removes the key.
    // jsonc-parser's setProperty throws "Can not delete in empty document" when value
    // is undefined and the intermediate parent node doesn't exist (e.g. deleting a deeply
    // nested key whose parent was never created). This is a no-op — there's nothing to
    // delete — so catch and return the input unchanged.
    const value = patch === null ? undefined : patch
    try {
      const edits = modify(input, path, value, {
        formattingOptions: {
          insertSpaces: true,
          tabSize: 2,
        },
      })
      return applyEdits(input, edits)
    } catch {
      return input
    }
  }

  return Object.entries(patch).reduce((result, [key, value]) => patchJsonc(result, value, [...path, key]), input)
}

function writable(info: Info) {
  const { plugin_origins: _plugin_origins, plugin_status: _plugin_status, ...next } = info
  return next
}

function writableGlobal(info: Info) {
  const next = writable(info)
  // When a user changes config from a value back to default in the Desktop app, we don't want to leave a blank `"shell": "",` key
  if ("shell" in next && next.shell === "") return { ...next, shell: undefined }
  return next
}

export const ConfigDirectoryTypoError = NamedError.create(
  "ConfigDirectoryTypoError",
  z.object({
    path: z.string(),
    dir: z.string(),
    suggestion: z.string(),
  }),
)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const authSvc = yield* Auth.Service
    const accountSvc = yield* Account.Service
    const env = yield* Env.Service
    const npmSvc = yield* Npm.Service
    // testagent_change start
    const listeners = new Set<(file: string) => Effect.Effect<void>>()
    const writes = Semaphore.makeUnsafe(1)
    const onWrite: Interface["onWrite"] = (listener) =>
      Effect.acquireRelease(
        Effect.sync(() => listeners.add(listener)),
        () => Effect.sync(() => listeners.delete(listener)),
      ).pipe(Effect.asVoid)
    // testagent_change end

    const readConfigFile = (filepath: string) => fs.readFileStringSafe(filepath).pipe(Effect.orDie)

    const loadConfig = Effect.fnUntraced(function* (
      text: string,
      options: { path: string } | { dir: string; source: string },
      persist = true, // testagent_change - 比较引用值时只读，不补写元数据
    ) {
      const source = "path" in options ? options.path : options.source
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute(
          "path" in options ? { text, type: "path", path: options.path } : { text, type: "virtual", ...options },
        ),
      )
      const parsed = ConfigParse.jsonc(expanded, source)
      const data = ConfigParse.effectSchema(Info, normalizeLoadedConfig(parsed, source), source)
      if (!("path" in options)) return data

      yield* Effect.promise(() => resolveLoadedPlugins(data, options.path))
      if (!data.$schema) {
        data.$schema = "https://opencode.ai/config.json"
        if (persist) { // testagent_change
          const updated = text.replace(/^\s*\{/, '{\n  "$schema": "https://opencode.ai/config.json",')
          yield* fs.writeFileString(options.path, updated).pipe(Effect.catch(() => Effect.void))
        }
      }
      return data
    })

    const loadFile = Effect.fnUntraced(function* (filepath: string) {
      yield* Effect.logInfo("loading", { path: filepath })
      const text = yield* readConfigFile(filepath)
      if (text === undefined) { // testagent_change - 空文件不是删除，编辑中的空内容应保留上次有效值
        yield* Effect.logInfo("file empty, skipping", { path: filepath })
        return {} as Info
      }
      // testagent_change start - log raw and parsed config
      yield* Effect.logInfo("原始配置内容：", text)
      const data = yield* loadConfig(text, { path: filepath })
      yield* Effect.logInfo("配置解析成功")
      // testagent_change end
      return data
    })

    // testagent_change start - 配置源独立保留最近一次有效值，不能因另一个文件刷新而丢失。
    const remember = (file: string, last: Map<string, Info>, warnings?: Warning[]) =>
      loadFile(file).pipe(
        Effect.tap((info) =>
          Effect.sync(() => {
            if (!Object.keys(info).length) return last.delete(file)
            last.set(file, structuredClone(info))
          }),
        ),
        Effect.catchDefect((err) => {
          if (!toWarning(err)) return Effect.die(err)
          if (warnings) caughtWarning(warnings, file, err)
          return Effect.logWarning("配置文件无效，保留上次有效值", { file }).pipe(
            Effect.as(structuredClone(last.get(file) ?? {})),
          )
        }),
      )
    const globals = new Map<string, Info>()
    const history = yield* InstanceState.make(() => Effect.succeed(new Map<string, Info>()))
    // 只重新展开本目录实际加载过的来源，不从无关文件读取引用，也不改动当前插件快照。
    const compare = Effect.fn("Config.compare")(function* (file: string) {
      const before = (yield* InstanceState.get(history)).get(file)
      if (!before) return
      const text = yield* readConfigFile(file)
      if (text === undefined) return
      const after = yield* loadConfig(text, { path: file }, false).pipe(
        Effect.catchDefect((err) => toWarning(err) ? Effect.succeed(undefined) : Effect.die(err)),
      )
      if (after) return { before, after }
    })
    // testagent_change end

    const loadGlobal = Effect.fnUntraced(function* () {
      let result: Info = {}
      // testagent_change start - load opencode legacy global config first (lower priority, user-created)
      result = mergeConfig(result, yield* remember(path.join(opencodeConfig, "config.json"), globals))
      result = mergeConfig(result, yield* remember(path.join(opencodeConfig, "opencode.json"), globals))
      result = mergeConfig(result, yield* remember(path.join(opencodeConfig, "opencode.jsonc"), globals))
      // testagent_change end
      result = mergeConfig(result, yield* remember(path.join(Global.Path.config, "config.json"), globals)) // testagent_change
      result = mergeConfig(result, yield* remember(path.join(Global.Path.config, "opencode.json"), globals)) // testagent_change
      result = mergeConfig(result, yield* remember(path.join(Global.Path.config, "opencode.jsonc"), globals)) // testagent_change
      // testagent_change start
      result = mergeConfig(result, yield* remember(path.join(Global.Path.config, "testagent.json"), globals))
      result = mergeConfig(result, yield* remember(path.join(Global.Path.config, "testagent.jsonc"), globals))
      // testagent_change end

      const legacy = path.join(Global.Path.config, "config")
      if (existsSync(legacy)) {
        yield* Effect.promise(() =>
          import(pathToFileURL(legacy).href, { with: { type: "toml" } })
            .then(async (mod) => {
              const { provider, model, ...rest } = mod.default
              if (provider && model) result.model = `${provider}/${model}`
              result["$schema"] = "https://opencode.ai/config.json"
              result = mergeConfig(result, rest)
              await fsNode.writeFile(path.join(Global.Path.config, "config.json"), JSON.stringify(result, null, 2))
              await fsNode.unlink(legacy)
            })
            .catch(() => {}),
        )
      }

      return result
    })

    const [cachedGlobal, invalidateGlobal] = yield* Effect.cachedInvalidateWithTTL(
      loadGlobal().pipe(
        Effect.tapError((error) =>
          Effect.sync(() => log.error("failed to load global config, using defaults", { error: String(error) })),
        ),
        Effect.orElseSucceed((): Info => ({})),
      ),
      Duration.infinity,
    )

    const getGlobal = Effect.fn("Config.getGlobal")(function* () {
      return yield* cachedGlobal
    })

    // testagent_change start - support incremental .gitignore updates
    const ensureGitignore = Effect.fn("Config.ensureGitignore")(function* (dir: string) {
      const gitignore = path.join(dir, ".gitignore")
      const requiredEntries = [
        "node_modules",
        "package.json",
        "package-lock.json",
        "bun.lock",
        ".gitignore",
        "python-interpreter.json",
        "commands/memory.md",
      ]

      const existing = yield* fs.readFileStringSafe(gitignore)
      if (!existing) {
        // File doesn't exist, write full template
        yield* fs
          .writeFileString(gitignore, requiredEntries.join("\n"))
          .pipe(Effect.orElseSucceed(() => void 0))
        return
      }

      // File exists, check for missing entries and append them
      const existingLines = existing.split("\n").map((line) => line.trim())
      const missing = requiredEntries.filter((entry) => !existingLines.includes(entry))

      if (missing.length > 0) {
        const needsNewline = existing.length > 0 && !existing.endsWith("\n")
        const prefix = needsNewline ? "\n" : ""
        const updated = existing + prefix + missing.join("\n") + "\n"
        yield* fs
          .writeFileString(gitignore, updated)
          .pipe(Effect.orElseSucceed(() => void 0))
      }
    })
    // testagent_change end

    const loadInstanceState = Effect.fn("Config.loadInstanceState")(
      function* (ctx: InstanceContext) {
        const warnings: Warning[] = [] // testagent_change - warning accumulator
        const auth = yield* authSvc.all().pipe(Effect.orDie)

        // testagent_change start - wrap loadFile to capture errors as warnings
        const last = yield* InstanceState.get(history)
        const visited = new Set<string>()
        const loadFileCatching = (filepath: string) => {
          visited.add(filepath)
          return remember(filepath, last, warnings)
        }

        const loadConfigCatching = (text: string, opts: { path: string } | { dir: string; source: string }) =>
          loadConfig(text, opts).pipe(
            Effect.catchDefect((err) => {
              const source = "path" in opts ? opts.path : opts.source
              caughtWarning(warnings, source, err)
              return Effect.logError("配置内容加载失败", { source, err }).pipe(Effect.as({} as Info))
            }),
          )
        // testagent_change end

        let result: Info = {}
        const consoleManagedProviders = new Set<string>()
        let activeOrgName: string | undefined

        const pluginScopeForSource = Effect.fnUntraced(function* (source: string) {
          if (source.startsWith("http://") || source.startsWith("https://")) return "global"
          if (source === "OPENCODE_CONFIG_CONTENT") return "local"
          if (containsPath(source, ctx)) return "local"
          return "global"
        })

        const mergePluginOrigins = Effect.fnUntraced(function* (
          source: string,
          // mergePluginOrigins receives raw Specs from one config source, before provenance for this merge step
          // is attached.
          list: ConfigPlugin.Spec[] | undefined,
          // Scope can be inferred from the source path, but some callers already know whether the config should
          // behave as global or local and can pass that explicitly.
          kind?: ConfigPlugin.Scope,
        ) {
          if (!list?.length) return
          const hit = kind ?? (yield* pluginScopeForSource(source))
          // Merge newly seen plugin origins with previously collected ones, then dedupe by plugin identity while
          // keeping the winning source/scope metadata for downstream installs, writes, and diagnostics.
          const plugins = ConfigPlugin.deduplicatePluginOrigins([
            ...(result.plugin_origins ?? []),
            ...list.map((spec) => ({ spec, source, scope: hit })),
          ])
          result.plugin = plugins.map((item) => item.spec)
          result.plugin_origins = plugins
        })

        const mergeMcpOrigins = (source: string, next: Info) => {
          if (!next.mcp) return
          if (!result.mcp_origins) result.mcp_origins = {}
          if (!result.mcp_scopes) result.mcp_scopes = {}
          const scope =
            source.startsWith("http://") || source.startsWith("https://")
              ? "global"
              : source === "OPENCODE_CONFIG_CONTENT"
                ? "local"
                : containsPath(source, ctx)
                  ? "local"
                  : "global"
          for (const key of Object.keys(next.mcp)) {
            result.mcp_origins[key] = source
            result.mcp_scopes[key] = scope
          }
        }

        const merge = (source: string, next: Info, kind?: ConfigPlugin.Scope) => {
          result = mergeConfigConcatArrays(result, next)
          mergeMcpOrigins(source, next)
          return mergePluginOrigins(source, next.plugin, kind)
        }

        for (const [key, value] of Object.entries(auth)) {
          if (value.type === "wellknown") {
            const url = key.replace(/\/+$/, "")
            process.env[value.key] = value.token
            log.debug("fetching remote config", { url: `${url}/.well-known/opencode` })
            const response = yield* Effect.promise(() => fetch(`${url}/.well-known/opencode`))
            if (!response.ok) {
              throw new Error(`failed to fetch remote config from ${url}: ${response.status}`)
            }
            const wellknown = (yield* Effect.promise(() => response.json())) as {
              config?: Record<string, unknown>
              remote_config?: unknown
            }
            const remote = yield* Effect.promise(() =>
              substituteWellKnownRemoteConfig({
                value: wellknown.remote_config,
                dir: url,
                source: `${url}/.well-known/opencode`,
              }),
            )
            const fetchedConfig = remote
              ? ((yield* Effect.promise(async () => {
                  log.debug("fetching remote config", { url: remote.url })
                  const response = await fetch(remote.url, { headers: remote.headers })
                  if (!response.ok)
                    throw new Error(`failed to fetch remote config from ${remote.url}: ${response.status}`)
                  const data = await response.json()
                  return isRecord(data) && isRecord(data.config) ? data.config : data
                })) as Record<string, unknown>)
              : {}
            const remoteConfig = mergeConfig(wellknown.config ?? {}, fetchedConfig as Info)
            if (!remoteConfig.$schema) remoteConfig.$schema = "https://opencode.ai/config.json"
            const source = `${url}/.well-known/opencode`
            const next = yield* loadConfigCatching(JSON.stringify(remoteConfig), {
              dir: path.dirname(source),
              source,
            })
            yield* merge(source, next, "global")
            log.debug("loaded remote config from well-known", { url })
          }
        }

        const global = yield* getGlobal()
        // testagent_change start - 全局来源也要和该目录上次见到的值比较，不能用别的目录刚刷新的版本。
        for (const [file, info] of globals) {
          visited.add(file)
          last.set(file, info)
        }
        // testagent_change end
        yield* merge(Global.Path.config, global, "global")

        if (Flag.OPENCODE_CONFIG) {
          yield* merge(Flag.OPENCODE_CONFIG, yield* loadFileCatching(Flag.OPENCODE_CONFIG))
          log.debug("loaded custom config", { path: Flag.OPENCODE_CONFIG })
        }

        if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
          for (const file of yield* ConfigPaths.files("opencode", ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
            yield* merge(file, yield* loadFileCatching(file), "local")
          }
          // testagent_change start
          for (const file of yield* ConfigPaths.files("testagent", ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
            yield* merge(file, yield* loadFileCatching(file), "local")
          }
          // testagent_change end
        }

        result.agent = result.agent || {}
        result.mode = result.mode || {}
        result.plugin = result.plugin || []

        const directories = yield* ConfigPaths.directories(ctx.directory, ctx.worktree)
        // testagent_change start - append .testagent dirs after .opencode dirs so they load last (higher priority)
        const testagentDirs = yield* ConfigPaths.testagentDirectories(ctx.directory, ctx.worktree)
        const allDirs = [...directories, ...testagentDirs]
        // testagent_change end

        if (Flag.OPENCODE_CONFIG_DIR) {
          log.debug("loading config from OPENCODE_CONFIG_DIR", { path: Flag.OPENCODE_CONFIG_DIR })
        }

        const deps: Fiber.Fiber<void, never>[] = []

        for (const dir of allDirs) {
          if (dir.endsWith(".opencode") || dir === Flag.OPENCODE_CONFIG_DIR) {
            for (const file of ["opencode.json", "opencode.jsonc"]) {
              const source = path.join(dir, file)
              log.debug(`loading config from ${source}`)
              yield* merge(source, yield* loadFileCatching(source))
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }
          // testagent_change start - load testagent.json from .testagent/ dirs (higher priority)
          if (dir.endsWith(".testagent")) {
            for (const file of ["testagent.json", "testagent.jsonc"]) {
              const source = path.join(dir, file)
              log.debug(`loading config from ${source}`)
              yield* merge(source, yield* loadFileCatching(source))
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }
          // testagent_change end

          yield* ensureGitignore(dir).pipe(Effect.orDie)

          // testagent_change start - 只有该目录真的声明了本地插件入口才需要装依赖。
          // 之前无条件安装会让每个带 .opencode/.testagent 的目录在每次配置缓存重建时
          // 都起一次 npm 安装；并发安装触发 flock 竞争，源不可达时还会长期挂起，
          // 进而卡住插件的 waitForDependencies 和热重载批次。
          const locals = yield* Effect.promise(() => ConfigPlugin.load(dir)).pipe(
            Effect.catchDefect(() => Effect.succeed([] as ConfigPlugin.Spec[])),
          )
          if (locals.length === 0) {
            // 目录里没有插件入口，跳过安装，继续加载其他配置源
          } else {
            const dep = yield* npmSvc
              .install(dir, {
                add: [
                  {
                    name: "@opencode-ai/plugin",
                    version: "1.4.3", // testagent_change - always use fixed version 1.4.3
                  },
                ],
              })
              .pipe(
                Effect.exit,
                Effect.tap((exit) =>
                  Exit.isFailure(exit)
                    ? Effect.sync(() => {
                        log.warn("background dependency install failed", { dir, error: String(exit.cause) })
                      })
                    : Effect.void,
                ),
                Effect.asVoid,
                Effect.forkDetach,
              )
            deps.push(dep)
          }
          // testagent_change end

          // testagent_change start - capture command/agent/plugin load errors as warnings
          result.command = mergeDeep(
            result.command ?? {},
            yield* Effect.promise(() => ConfigCommand.load(dir)).pipe(
              Effect.catchDefect((err) => {
                caughtWarning(warnings, path.join(dir, "commands"), err)
                return Effect.logError("命令配置加载失败", { dir, err }).pipe(Effect.as({} as Record<string, unknown>))
              }),
            ),
          )
          result.agent = mergeDeep(
            result.agent ?? {},
            yield* Effect.promise(() => ConfigAgent.load(dir)).pipe(
              Effect.catchDefect((err) => {
                caughtWarning(warnings, path.join(dir, "agents"), err)
                return Effect.logError("代理配置加载失败", { dir, err }).pipe(Effect.as({} as Record<string, unknown>))
              }),
            ),
          )
          result.agent = mergeDeep(
            result.agent ?? {},
            yield* Effect.promise(() => ConfigAgent.loadMode(dir)).pipe(
              Effect.catchDefect((err) => {
                caughtWarning(warnings, path.join(dir, "modes"), err)
                return Effect.logError("模式配置加载失败", { dir, err }).pipe(Effect.as({} as Record<string, unknown>))
              }),
            ),
          )
          // Auto-discovered plugins under `.opencode/plugin(s)` are already local files, so ConfigPlugin.load
          // returns normalized Specs and we only need to attach origin metadata here.
          const list = yield* Effect.promise(() => ConfigPlugin.load(dir)).pipe(
            Effect.catchDefect((err) => {
              caughtWarning(warnings, path.join(dir, "plugins"), err)
              return Effect.logError("插件配置加载失败", { dir, err }).pipe(Effect.as([] as ConfigPlugin.Spec[]))
            }),
          )
          yield* mergePluginOrigins(dir, list)
        }

        if (process.env.OPENCODE_CONFIG_CONTENT) {
          const source = "OPENCODE_CONFIG_CONTENT"
          const next = yield* loadConfigCatching(process.env.OPENCODE_CONFIG_CONTENT, {
            dir: ctx.directory,
            source,
          })
          yield* merge(source, next, "local")
          log.debug("loaded custom config from OPENCODE_CONFIG_CONTENT")
        }

        const activeAccount = Option.getOrUndefined(
          yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
        )
        if (activeAccount?.active_org_id) {
          const accountID = activeAccount.id
          const orgID = activeAccount.active_org_id
          const url = activeAccount.url
          yield* Effect.gen(function* () {
            const [configOpt, tokenOpt] = yield* Effect.all(
              [accountSvc.config(accountID, orgID), accountSvc.token(accountID)],
              { concurrency: 2 },
            )
            if (Option.isSome(tokenOpt)) {
              process.env["OPENCODE_CONSOLE_TOKEN"] = tokenOpt.value
              yield* env.set("OPENCODE_CONSOLE_TOKEN", tokenOpt.value)
            }

            if (Option.isSome(configOpt)) {
              const source = `${url}/api/config`
              const next = yield* loadConfigCatching(JSON.stringify(configOpt.value), {
                dir: path.dirname(source),
                source,
              })
              for (const providerID of Object.keys(next.provider ?? {})) {
                consoleManagedProviders.add(providerID)
              }
              yield* merge(source, next, "global")
            }
          }).pipe(
            Effect.withSpan("Config.loadActiveOrgConfig"),
            Effect.catch((err) => {
              log.debug("failed to fetch remote account config", {
                error: err instanceof Error ? err.message : String(err),
              })
              return Effect.void
            }),
          )
        }

        const managedDir = ConfigManaged.managedConfigDir()
        if (existsSync(managedDir)) {
          for (const file of ["opencode.json", "opencode.jsonc"]) {
            const source = path.join(managedDir, file)
            yield* merge(source, yield* loadFileCatching(source), "global")
          }
          // testagent_change start
          for (const file of ["testagent.json", "testagent.jsonc"]) {
            const source = path.join(managedDir, file)
            yield* merge(source, yield* loadFileCatching(source), "global")
          }
          // testagent_change end
        }

        // macOS managed preferences (.mobileconfig deployed via MDM) override everything
        const managed = yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
        if (managed) {
          result = mergeConfigConcatArrays(
            result,
            yield* loadConfigCatching(managed.text, {
              dir: path.dirname(managed.source),
              source: managed.source,
            }),
          )
        }

        for (const [name, mode] of Object.entries(result.mode ?? {})) {
          result.agent = mergeDeep(result.agent ?? {}, {
            [name]: {
              ...mode,
              mode: "primary" as const,
            },
          })
        }

        if (Flag.OPENCODE_PERMISSION) {
          result.permission = mergeDeep(result.permission ?? {}, JSON.parse(Flag.OPENCODE_PERMISSION))
        }

        if (result.tools) {
          const perms: Record<string, ConfigPermission.Action> = {}
          for (const [tool, enabled] of Object.entries(result.tools)) {
            const action: ConfigPermission.Action = enabled ? "allow" : "deny"
            if (tool === "write" || tool === "edit" || tool === "patch") {
              perms.edit = action
              continue
            }
            perms[tool] = action
          }
          result.permission = mergeDeep(perms, result.permission ?? {})
        }

        if (!result.username) result.username = os.userInfo().username

        if (result.autoshare === true && !result.share) {
          result.share = "auto"
        }

        if (Flag.OPENCODE_DISABLE_AUTOCOMPACT) {
          result.compaction = { ...result.compaction, auto: false }
        }
        if (Flag.OPENCODE_DISABLE_PRUNE) {
          result.compaction = { ...result.compaction, prune: false }
        }

        yield* Effect.logInfo("testagent config: ", result) // testagent_change

        if (!result.small_model) {
          result.small_model = "test-llm/Economy"
        }

        for (const file of last.keys()) if (!visited.has(file)) last.delete(file) // testagent_change - 已删除的来源不能在下次语法错误时复活
        return {
          config: result,
          directories,
          testagentDirs, // testagent_change
          warnings, // testagent_change
          deps,
          consoleState: {
            consoleManagedProviders: Array.from(consoleManagedProviders),
            activeOrgName,
            switchableOrgCount: 0,
          },
        }
      },
      Effect.provideService(AppFileSystem.Service, fs),
    )

    // testagent_change start - plugin_status 由 plugin.init 运行时 mutate 进 merged config 对象;
    // 配置热重载/reload 端点失效缓存后 config 会从磁盘重建并丢失该字段,导致插件页误报
    // 「当前运行时没有成功加载的外部插件」。setPluginStatus 在注入时按 directory 登记,
    // loader 重建时回填,保证运行时状态跨失效延续。
    const carried = new Map<string, Info["plugin_status"]>()
    const state = yield* InstanceState.make<State>(
      Effect.fn("Config.state")(function* (ctx) {
        const s = yield* loadInstanceState(ctx).pipe(Effect.orDie)
        if (s.config.plugin_status) carried.set(ctx.directory, s.config.plugin_status)
        else if (carried.get(ctx.directory)) s.config.plugin_status = carried.get(ctx.directory)
        return s
      }),
    )
    const setPluginStatus = Effect.fn("Config.setPluginStatus")(function* (status: NonNullable<Info["plugin_status"]>) {
      const dir = yield* InstanceState.directory
      carried.set(dir, status)
    })
    // testagent_change end

    const get = Effect.fn("Config.get")(function* () {
      return yield* InstanceState.use(state, (s) => s.config)
    })

    const directories = Effect.fn("Config.directories")(function* () {
      return yield* InstanceState.use(state, (s) => s.directories)
    })

    // testagent_change start - add testagentDirectories method
    const testagentDirectories = Effect.fn("Config.testagentDirectories")(function* () {
      return yield* InstanceState.use(state, (s) => s.testagentDirs)
    })
    // testagent_change end

    const getConsoleState = Effect.fn("Config.getConsoleState")(function* () {
      return yield* InstanceState.use(state, (s) => s.consoleState)
    })

    const waitForDependencies = Effect.fn("Config.waitForDependencies")(function* () {
      // testagent_change - 依赖安装是尽力而为：源不可达或安装卡住时不能让插件加载永远等下去，
      // 否则热重载批次不会收敛，手动重载也会一直返回失败。
      yield* InstanceState.useEffect(state, (s) =>
        Effect.forEach(s.deps, (dep) => Fiber.join(dep).pipe(Effect.timeout(DEPENDENCY_TIMEOUT)), {
          concurrency: "unbounded",
          discard: true,
        }).pipe(Effect.ignore),
      )
    })

    const update = Effect.fn("Config.update")(function* (config: Info) {
      const dir = yield* InstanceState.directory
      const file = path.join(dir, "config.json")
      const existing = yield* loadFile(file)
      const content = JSON.stringify(
        stripNulls(mergeDeep(writable(existing), writable(config)) as Record<string, unknown>),
        null,
        2,
      )
      yield* fs.writeFileString(file, content).pipe(Effect.orDie)
    })

    const invalidate = Effect.fn("Config.invalidate")(function* () {
      yield* invalidateGlobal
    })

    const invalidateInstance = Effect.fn("Config.invalidateInstance")(function* () {
      yield* InstanceState.invalidate(state)
    })

    // testagent_change start
    // extraWarnings 是 skill/tool/plugin 加载失败时 report 的「一次性」警告。
    // 采用「读后清空」策略：warnings() 返回后清空 extraWarnings，
    // 这样 skill 重新加载成功（不再 report）后，下次 warnings() 返回空列表，
    // banner 不会残留旧的 skill 警告。
    const extraWarnings: Warning[] = [] // mutable warnings from other services

    const reportWarning = Effect.fn("Config.reportWarning")(function* (warning: Warning) {
      extraWarnings.push(warning)
    })

    const warnings = Effect.fn("Config.warnings")(function* () {
      const stateWarnings = yield* InstanceState.use(state, (s) => s.warnings)
      const snapshot = [...stateWarnings, ...extraWarnings]
      extraWarnings.length = 0 // 读后清空：已返回给前端，使命完成
      return snapshot
    })
    // testagent_change end

    const updateGlobal = Effect.fn("Config.updateGlobal")(function* (config: Info) {
      const file = globalConfigFile()
      const before = (yield* readConfigFile(file)) ?? "{}"
      const patch = writableGlobal(config)
      const force = Object.keys(patch).length === 0
      yield* Effect.logInfo("updateGlobal called", { file, keys: Object.keys(patch), force })
      yield* Effect.logInfo("更新配置updating global config", { file, patch, force })
      let next: Info
      let changed: boolean
      // testagent_change: Strip null values from merged config before writing.
      // The webview uses null as a deletion sentinel (e.g. { mcp: { name: null } }),
      // but writing null to the JSON file would fail schema validation on next read.
      const withoutNulls = (o: Record<string, unknown>): Record<string, unknown> => {
        const r: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(o)) {
          if (v === null || v === undefined) continue
          if (isRecord(v)) r[k] = withoutNulls(v)
          else r[k] = v
        }
        return r
      }

      if (!file.endsWith(".jsonc")) {
        const existing = ConfigParse.effectSchema(Info, ConfigParse.jsonc(before, file), file)
        const merged = mergeDeep(writable(existing), patch)
        const cleaned = withoutNulls(merged)
        const serialized = JSON.stringify(cleaned, null, 2)
        changed = serialized !== before
        if (changed) {
          yield* fs.writeFileString(file, serialized).pipe(Effect.orDie)
        }
        next = cleaned
      } else {
        // Apply the patch with null sentinels intact so patchJsonc can
        // delete keys (modify sets null → property removal in JSONC).
        // Strip nulls from the parsed result instead.
        const updated = patchJsonc(before, patch as Info)
        const parsed = ConfigParse.effectSchema(Info, ConfigParse.jsonc(updated, file), file)
        // testagent_change: Apply withoutNulls after parsing to clean up
        // deletion sentinels that patchJsonc wrote as null values.
        next = withoutNulls(parsed)
        changed = updated !== before
        if (changed) {
          yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
        }
      }

      // testagent_change start: Invalidate cache when config changed or when callers explicitly send an empty patch
      // This prevents unnecessary cache invalidation and service restarts when config hasn't changed.
      // Previously, we always invalidated cache even when config was unchanged, which caused
      // cascading failures: config invalidate → all InstanceState caches cleared →
      // Command/Skill/Plugin re-initialized → potential circular dependency → service restart.
      // An empty patch is used by clients after they mutate marketplace config files directly;
      // it must refresh cachedGlobal even though this update call itself did not change the file.
      if (changed || force) {
        yield* Effect.logInfo(
          changed ? "config changed, invalidating cache" : "config refresh requested, invalidating cache",
          {
            changed,
            force,
          },
        )
        yield* invalidate()
      } else {
        yield* Effect.logInfo("config unchanged, skipping cache invalidation", { changed, force })
      }
      // 重试相同内容也应等候前次未完成的刷新；已生效的目录按自己的快照去重。
      // testagent_change - 单个目录卡住不能把全局写入（以及整个服务端）一起拖住：
      // 等待有上限，超时只记录日志，写入本身仍然成功返回。
      if (!force) {
        yield* Effect.forEach(
          [...listeners],
          (notify) =>
            notify(file).pipe(
              Effect.timeout(WRITE_NOTIFY_TIMEOUT),
              Effect.catchTag("TimeoutError", () =>
                Effect.logWarning("等待目录处理全局配置写入超时，已跳过", { file }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        )
      }
      // testagent_change end
      return { info: next, changed }
    }, writes.withPermits(1)) // testagent_change

    return Service.of({
      get,
      getGlobal,
      onWrite, // testagent_change
      compare, // testagent_change
      getConsoleState,
      update,
      updateGlobal,
      invalidate,
      invalidateInstance,
      directories,
      testagentDirectories, // testagent_change
      waitForDependencies,
      warnings, // testagent_change
      reportWarning, // testagent_change
      setPluginStatus, // testagent_change
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(EffectFlock.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(Env.defaultLayer),
  Layer.provide(Auth.defaultLayer),
  Layer.provide(Account.defaultLayer),
  Layer.provide(Npm.defaultLayer),
)

export * as Config from "./config"
