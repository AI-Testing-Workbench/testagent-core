export * as ConfigWatch from "./config-watch"

import fs from "fs"
import path from "path"
import { isDeepStrictEqual } from "util"
import { Context, Deferred, Effect, Layer, Schema } from "effect"
// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper"
import type ParcelWatcher from "@parcel/watcher"
import * as Log from "@opencode-ai/core/util/log"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { Config } from "@/config/config"
import { ConfigManaged } from "@/config/managed"
import { ConfigParse } from "@/config/parse"
import { resolvePluginTarget } from "@/plugin/shared"
import { InstanceState } from "@/effect/instance-state"
import { EffectBridge } from "@/effect/bridge"
import { Agent } from "@/agent/agent"
import { Command } from "@/command"
import { Skill } from "@/skill"
import { MCP } from "@/mcp"
import { Provider } from "@/provider/provider"
import { Global, opencodeConfig } from "@opencode-ai/core/global"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Glob } from "@opencode-ai/core/util/glob"
import type { InstanceContext } from "@/project/instance"

declare const OPENCODE_LIBC: string | undefined

const log = Log.create({ service: "config-watch" })

// 编辑器保存会连续触发多个事件（先 delete 后 create 等），150ms 窗口合并成一次 reload
const WINDOW = 150
const SUBSCRIBE_TIMEOUT_MS = 10_000

// 与 ConfigPaths / loadGlobal 实际读取的配置文件名一致
const names = new Set(["opencode.json", "opencode.jsonc", "testagent.json", "testagent.jsonc", "config.json"])
const mdRoots = new Set([".opencode", ".testagent", ".claude", ".agents"])
const mdDomains: Record<string, "agent" | "command" | "skill"> = {
  agent: "agent",
  agents: "agent",
  mode: "agent",
  modes: "agent",
  command: "command",
  commands: "command",
  skill: "skill",
  skills: "skill",
}
const PARCEL_IGNORE = ["node_modules", ".git", ".DS_Store"]

export const Event = {
  Updated: BusEvent.define(
    "config.updated",
    Schema.Struct({
      directory: Schema.String,
      // 字段级变更标记,客户端据此做增量刷新(如 MCP 状态列表)
      mcp: Schema.Boolean,
      provider: Schema.Boolean,
      // plugin 字段变化时服务端不会自动 npm install,由扩展走 dispose 重建链路
      plugin: Schema.Boolean,
    }),
  ),
}

type Snap = { raw: string; mcp: unknown; provider: unknown; plugin: unknown }

const lazy = <T>(fn: () => T) => {
  const box = { hit: false, value: undefined as T | undefined }
  return () => {
    if (!box.hit) {
      box.hit = true
      box.value = fn()
    }
    return box.value
  }
}

// 与 file/watcher.ts 相同的绑定加载方式,不改动共享文件
const parcel = lazy((): typeof import("@parcel/watcher") | undefined => {
  try {
    const binding = require(
      `@parcel/watcher-${process.platform}-${process.arch}${process.platform === "linux" ? `-${OPENCODE_LIBC || "glibc"}` : ""}`,
    )
    return createWrapper(binding) as typeof import("@parcel/watcher")
  } catch (error) {
    log.error("failed to load watcher binding", { error })
    return undefined
  }
})

function backend(): "windows" | "fs-events" | "inotify" | undefined {
  if (process.platform === "win32") return "windows"
  if (process.platform === "darwin") return "fs-events"
  if (process.platform === "linux") return "inotify"
  return undefined
}

// 从 directory 向上直到 stop（含）收集所有祖先目录，与 ConfigPaths.files 的 afs.up 遍历语义一致
function chain(start: string, stop?: string, acc: string[] = []): string[] {
  acc.push(start)
  if (stop && samePath(start, stop)) return acc
  const parent = path.dirname(start)
  if (parent === start) return acc
  return chain(parent, stop, acc)
}

function roots(ctx: InstanceContext) {
  const home = Global.Path.home
  const global = [
    Global.Path.config,
    opencodeConfig,
    ConfigManaged.managedConfigDir(),
    path.join(home, ".opencode"),
    path.join(home, ".testagent"),
    path.join(home, ".claude"),
    path.join(home, ".agents"),
    ...(Flag.OPENCODE_CONFIG_DIR ? [Flag.OPENCODE_CONFIG_DIR] : []),
    ...(Flag.OPENCODE_CONFIG ? [path.dirname(path.resolve(Flag.OPENCODE_CONFIG))] : []),
  ]
  const project = chain(path.resolve(ctx.directory), ctx.worktree ? path.resolve(ctx.worktree) : undefined).flatMap(
    (dir) => [dir, ...[...mdRoots].map((md) => path.join(dir, md))],
  )
  return [...new Set([...global, ...project])]
}

// Windows 大小写不敏感:git 返回 C:/..(大写盘符+正斜杠),调用方传入可能是 c:\..(小写)
// path.resolve 统一分隔符但不统一大小写,必须显式处理,否则向上遍历/缓存键都会失配
const win32 = process.platform === "win32"
const samePath = (a: string, b: string) => (win32 ? a.toLowerCase() === b.toLowerCase() : a === b)
const keyOf = (file: string) => (win32 ? file.toLowerCase() : file)

function read(file: string) {
  return Effect.promise(() => fs.promises.readFile(file, "utf8").catch(() => ""))
}

function snapOf(file: string, raw: string) {
  return Effect.try({
    try: () => {
      const info = ConfigParse.jsonc(raw, file) as { mcp?: unknown; provider?: unknown; plugin?: unknown }
      return {
        ok: true,
        mcp: info.mcp ?? {},
        provider: info.provider ?? {},
        plugin: Array.isArray(info.plugin) ? info.plugin : [],
      }
    },
    // 解析失败(保存到一半/语法错误)不能当作「字段变空」,否则会误触发 dispose 卸载插件
    catch: () => ({ ok: false, mcp: {} as unknown, provider: {} as unknown, plugin: [] as unknown }),
  })
}

// 对齐 ConfigAgent.load / ConfigCommand.load / ConfigPlugin.load / skill 扫描的目录模式
function domainOf(file: string, cfgDirs: string[]): "agent" | "command" | "skill" | "plugin" | undefined {
  const isPluginFile = /\.(ts|js)$/.test(file)
  if (!file.endsWith(".md") && !isPluginFile) return undefined
  const under = cfgDirs.find((dir) =>
    win32
      ? file.toLowerCase().startsWith(dir.toLowerCase() + path.sep)
      : file.startsWith(dir + path.sep),
  )
  const rel = under
    ? path.relative(under, file)
    : (() => {
        const segs = file.split(path.sep)
        const i = segs.findLastIndex((s) => mdRoots.has(s))
        return i >= 0 ? segs.slice(i + 1).join(path.sep) : ""
      })()
  if (!rel) return undefined
  const parts = rel.split(path.sep)
  // 本地插件:{plugin,plugins}/*.{ts,js}(与 ConfigPlugin.load 的 Glob 一致,仅一层)
  if (isPluginFile && (parts[0] === "plugin" || parts[0] === "plugins") && parts.length === 2) return "plugin"
  const domain = mdDomains[parts[0]]
  return domain && parts.length > 1 ? domain : undefined
}

export interface Interface {
  readonly init: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@testagent/ConfigWatch") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const bus = yield* Bus.Service
    const agent = yield* Agent.Service
    const command = yield* Command.Service
    const skill = yield* Skill.Service
    const mcp = yield* MCP.Service
    const provider = yield* Provider.Service

    const state = yield* InstanceState.make(
      Effect.fn("ConfigWatch.state")(
        function* (ctx: InstanceContext) {
          if (process.env.TESTAGENT_DISABLE_CONFIG_WATCH === "true") {
            yield* Effect.sync(() => log.info("config watch disabled"))
            return
          }

          const seen = new Map<string, Snap>()
          // OPENCODE_CONFIG 可指向任意文件名,白名单需并入其 basename
          const watched = new Set(names)
          if (Flag.OPENCODE_CONFIG) watched.add(path.basename(Flag.OPENCODE_CONFIG))
          const dirs = roots(ctx)

          // config.skills.paths 自定义目录:与 skill/index.ts 相同的解析规则,同样纳入监听
          const skillExtra = Effect.fnUntraced(function* () {
            const cfg = yield* config.get()
            const out: string[] = []
            for (const item of cfg.skills?.paths ?? []) {
              const expanded = item.startsWith("~/") ? path.join(Global.Path.home, item.slice(2)) : item
              const dir = path.isAbsolute(expanded) ? expanded : path.join(ctx.directory, expanded)
              if (fs.existsSync(dir)) out.push(dir)
            }
            return out
          })
          const extra = yield* skillExtra()
          dirs.push(...extra)
          const cfgDirs = dirs.filter(
            (dir) =>
              mdRoots.has(path.basename(dir)) ||
              dir === Global.Path.config ||
              dir === Flag.OPENCODE_CONFIG_DIR ||
              extra.includes(dir),
          )

          // 初始快照：watch 建立前的写入靠这里兜底，之后的写入靠事件
          for (const dir of dirs) {
            for (const name of names) {
              const file = path.join(dir, name)
              const raw = yield* read(file)
              if (raw === "") continue
              const snap = yield* snapOf(file, raw)
              seen.set(keyOf(file), { raw, mcp: snap.mcp, provider: snap.provider, plugin: snap.plugin })
            }
          }

          const files = new Set<string>()
          const wild = new Set<string>()
          const timer = { id: undefined as ReturnType<typeof setTimeout> | undefined }
          const bridge = yield* EffectBridge.make()
          // 挂载过程中的写入事件可能早于快照完成,apply 必须等 init 结束再消费,避免对比半写入的 seen
          const booted = Deferred.makeUnsafe<void>()

          const gate = { busy: false, again: false }
          const applyInner = Effect.fnUntraced(function* () {
            yield* Deferred.await(booted)
            const hitFiles = [...files]
            const hitDirs = [...wild]
            files.clear()
            wild.clear()
            for (const f of hitFiles) files.add(f)
            for (const dir of hitDirs) for (const name of watched) files.add(path.join(dir, name))

            const diffs = yield* Effect.forEach(
              [...files],
              Effect.fnUntraced(function* (file: string) {
                const raw = yield* read(file)
                const prev = seen.get(keyOf(file))
                if (prev?.raw === raw) return undefined
                const isJson = watched.has(path.basename(file))
                const snap = isJson
                  ? yield* snapOf(file, raw)
                  : { ok: true, mcp: {} as unknown, provider: {} as unknown, plugin: [] as unknown }
                seen.set(keyOf(file), { raw, mcp: snap.mcp, provider: snap.provider, plugin: snap.plugin })
                if (!snap.ok) {
                  log.warn("config file is not valid JSONC, skip reload until fixed", { file })
                  return undefined
                }
                const domain = isJson ? undefined : domainOf(file, cfgDirs)
                // 非 JSON 且不在 md 源目录模式内 → 无关写入
                if (!domain && !isJson) return undefined
                return {
                  json: isJson,
                  domain,
                  mcp: !isDeepStrictEqual(prev?.mcp ?? {}, snap.mcp),
                  provider: !isDeepStrictEqual(prev?.provider ?? {}, snap.provider),
                  plugin: !isDeepStrictEqual(prev?.plugin ?? [], snap.plugin),
                  specs: isJson && Array.isArray(snap.plugin) ? (snap.plugin as string[]) : [],
                }
              }),
            )
            const changed = diffs.filter((d): d is NonNullable<typeof d> => !!d)
            if (!changed.length) return

            yield* Effect.sync(() => log.info("config changed on disk, hot reloading", { files: changed.length }))
            // agent/command/skill/provider.reload 内部各自做 config.invalidateInstance()，重复调用幂等
            yield* config.invalidate().pipe(Effect.catch(() => Effect.void))
            const jsonChanged = changed.some((d) => d.json)
            // config 变更后 skills.paths 可能新增目录,增量补挂(移除中的目录留冗余监听,无害)
            if (jsonChanged) {
              const next = yield* skillExtra()
              for (const d of next) {
                if (dirs.includes(d)) continue
                dirs.push(d)
                cfgDirs.push(d)
                mount(d)
                watchMd(d)
              }
            }
            const domainHit = (want: "agent" | "command" | "skill") =>
              jsonChanged || changed.some((d) => d.domain === want)
            const hitMcp = changed.some((d) => d.mcp)
            const hitProvider = changed.some((d) => d.provider)
            const hitPlugin = changed.some((d) => d.plugin || d.domain === "plugin")
            const reloads = [
              ...(domainHit("agent") ? [agent.reload] : []),
              // command 列表会投影 skills 与 mcp prompts（command/index.ts init），
              // 这三者任一变化都必须连带重建 command 缓存，否则 /slash 补全缺失
              ...(domainHit("command") || domainHit("skill") || hitMcp ? [command.reload] : []),
              ...(domainHit("skill") ? [skill.reload] : []),
              ...(hitProvider ? [provider.reload] : []),
              // 对齐 opencode:mcp 字段变化直接在 server 端重连,不依赖客户端
              ...(hitMcp ? [mcp.reload] : []),
            ]
            for (const svc of reloads) {
              yield* svc().pipe(
                Effect.catchCause((cause) =>
                  Effect.sync(() => log.warn("reload after config change failed", { cause: String(cause) })),
                ),
              )
            }
            // 方案二预装:plugin 字段变化时先在后台把 npm 包装进缓存(Npm.add 幂等),
            // 装完才发事件触发扩展 dispose→重建,重建时命中缓存仅余 import,亚秒级完成
            if (hitPlugin) {
              const specs = [...new Set(changed.flatMap((d) => d.specs))]
              yield* Effect.logInfo("preinstalling plugins", { count: specs.length })
              yield* Effect.promise(() =>
                Promise.allSettled(specs.map((spec) => resolvePluginTarget(spec))).then((results) => {
                  for (const r of results) if (r.status === "rejected") log.warn("plugin preinstall failed", { error: String(r.reason) })
                }),
              )
            }
            yield* bus.publish(Event.Updated, {
              directory: ctx.directory,
              mcp: hitMcp,
              provider: hitProvider,
              plugin: hitPlugin,
            })
          })

          // 串行化:预装 npm 包可能耗时数十秒,期间的新变更合并到下一轮,避免 apply 交错
          const apply = Effect.fnUntraced(function* () {
            if (gate.busy) {
              gate.again = true
              return
            }
            gate.busy = true
            yield* applyInner().pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  gate.busy = false
                  if (gate.again) {
                    gate.again = false
                    flush()
                  }
                }),
              ),
            )
          })
          const flush = () => {
            if (timer.id) return
            timer.id = setTimeout(() => {
              timer.id = undefined
              bridge.fork(apply())
            }, WINDOW)
          }
          const hitFile = (file: string) => {
            files.add(file)
            flush()
          }

          const watchers = new Map<string, fs.FSWatcher>()
          const subs: ParcelWatcher.AsyncSubscription[] = []

          // md 源可能在 watch 建立前就已写入（如刚 mkdir 的 .opencode/agent/*.md），挂载时全量补扫一次
          const scanSources = (dir: string) =>
            Effect.promise(() =>
              Promise.all([
                Glob.scan("{agent,agents,mode,modes,command,commands,skill,skills}/**/*.md", {
                  cwd: dir,
                  absolute: true,
                  dot: true,
                  symlink: true,
                }).catch(() => [] as string[]),
                Glob.scan("{plugin,plugins}/*.{ts,js}", {
                  cwd: dir,
                  absolute: true,
                  dot: true,
                  symlink: true,
                }).catch(() => [] as string[]),
              ]).then(([md, plugin]) => [...md, ...plugin]),
            ).pipe(
              Effect.tap((found) =>
                Effect.sync(() => {
                  for (const f of found) files.add(f)
                  if (found.length) flush()
                }),
              ),
              Effect.asVoid,
            )

          const parcelWatch = (dir: string) => {
            const w = parcel()
            const be = backend()
            if (!w || !be || !fs.existsSync(dir)) return Effect.void
            let pending: Promise<ParcelWatcher.AsyncSubscription>
            try {
              pending = w.subscribe(
                dir,
                (err, events) => {
                  if (err) return
                  for (const evt of events) {
                    if (evt.type === "create" || evt.type === "update" || evt.type === "delete") hitFile(evt.path)
                  }
                },
                { ignore: PARCEL_IGNORE, backend: be },
              )
            } catch (err) {
              log.warn("failed to subscribe", { dir, err: String(err) })
              return Effect.void
            }
            return Effect.promise(() => pending)
              .pipe(
                Effect.tap((s) => Effect.sync(() => subs.push(s))),
                Effect.timeout(`${SUBSCRIBE_TIMEOUT_MS} millis`),
                Effect.catchCause((cause) => {
                  log.warn("failed to subscribe", { dir, cause: String(cause) })
                  pending.then((s) => s.unsubscribe()).catch(() => undefined)
                  return Effect.void
                }),
                Effect.forkScoped,
              )
              .pipe(Effect.asVoid)
          }
          const parcelOn = !!parcel() && !!backend()
          const recursiveFallback = (dir: string) => {
            try {
              const watcher = fs.watch(dir, { recursive: true }, (_event: string, file: string | null) => {
                if (file) hitFile(path.join(dir, file))
              })
              watcher.on("error", (cause) => {
                log.warn("recursive watcher failed", { dir, cause })
                watchers.delete(`${dir}:r`)
              })
              watchers.set(`${dir}:r`, watcher)
            } catch (err) {
              log.debug("recursive watch unsupported", { dir, err: String(err) })
            }
          }
          const watchMd = (dir: string) => {
            bridge.fork(scanSources(dir))
            if (!parcelOn) return recursiveFallback(dir)
            bridge.fork(parcelWatch(dir))
          }

          const mount = (dir: string) => {
            watchers.get(dir)?.close()
            let watcher: fs.FSWatcher | undefined
            try {
              watcher = fs.watch(dir, (_event: string, file: string | null) => {
                // 启动后才新建/重建的 md 根目录动态补挂
                if (file && mdRoots.has(file)) {
                  const child = path.join(dir, file)
                  mount(child)
                  watchMd(child)
                }
                if (file && !watched.has(file)) return
                if (file) files.add(path.join(dir, file))
                else wild.add(dir)
                flush()
              })
            } catch (err) {
              log.debug("watch skipped", { dir, err: String(err) })
              return
            }
            watcher.on("error", (cause) => {
              log.warn("watcher failed", { dir, cause })
              watchers.delete(dir)
            })
            watchers.set(dir, watcher)
          }

          for (const dir of dirs) {
            mount(dir)
            if (cfgDirs.includes(dir)) watchMd(dir)
          }

          yield* Effect.sync(() => Deferred.doneUnsafe(booted, Effect.void))

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (timer.id) clearTimeout(timer.id)
              timer.id = undefined
              for (const w of watchers.values()) w.close()
              watchers.clear()
              for (const s of subs) void Promise.resolve(s.unsubscribe()).catch(() => undefined)
              subs.length = 0
            }),
          )

          yield* Effect.sync(() => log.info("watching config", { directory: ctx.directory, dirs: dirs.length }))
        },
        Effect.catchCause((cause) => {
          log.error("failed to init config watch", { cause: String(cause) })
          return Effect.void
        }),
      ),
    )

    return Service.of({
      init: Effect.fn("ConfigWatch.init")(function* () {
        yield* InstanceState.get(state)
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Config.defaultLayer),
  Layer.provide(Bus.layer),
  Layer.provide(Agent.defaultLayer),
  Layer.provide(Command.defaultLayer),
  Layer.provide(Skill.defaultLayer),
  Layer.provide(MCP.defaultLayer),
  Layer.provide(Provider.defaultLayer),
)
