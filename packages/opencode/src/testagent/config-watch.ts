export * as ConfigWatch from "./config-watch"

import fs from "fs"
import path from "path"
import { isDeepStrictEqual } from "util"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Schema, Scope, Semaphore } from "effect"
// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper"
import type ParcelWatcher from "@parcel/watcher"
import * as Log from "@opencode-ai/core/util/log"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { GlobalBus } from "@/bus/global"
import { Config } from "@/config/config"
import { ConfigManaged } from "@/config/managed"
import { ConfigParse } from "@/config/parse"
import { PluginReload } from "@/testagent/plugin-reload"
import { isRecord } from "@/util/record"
import { InstanceState } from "@/effect/instance-state"
import { EffectBridge } from "@/effect/bridge"
import { Agent } from "@/agent/agent"
import { Command } from "@/command"
import { Skill } from "@/skill"
import { MCP } from "@/mcp"
import { Provider } from "@/provider/provider"
import { SessionStatus } from "@/session/status"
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
      // 表示插件配置已变更，实际加载状态由后端另行发布。
      plugin: Schema.Boolean,
    }),
  ),
}

type Snap = string | Record<string, unknown>
const invalid = Symbol("invalid")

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
function canonical(dir: string) {
  try {
    return fs.realpathSync(dir)
  } catch {
    // 刚删除的目录或尚不可访问的目录没有 realpath，仍可用原路径定位事件。
    return path.resolve(dir)
  }
}

function keyOf(file: string) {
  const key = path.join(canonical(path.dirname(file)), path.basename(file))
  return win32 ? key.toLowerCase() : key
}

function read(file: string, json: boolean) {
  return Effect.promise(async (): Promise<Snap | undefined | typeof invalid> => {
    try {
      const text = await fs.promises.readFile(file, "utf8")
      if (!json) return text
      const info = ConfigParse.jsonc(text, file)
      if (!isRecord(info)) return invalid
      // 加载器会补写 $schema；仅比较实际设置，不把内部写入永久列入黑名单。
      delete info.$schema
      return info
    } catch (err) {
      if (isRecord(err) && (err.code === "ENOENT" || err.code === "ENOTDIR")) return undefined
      log.warn("配置源暂不可用，保留上次有效值", { file })
      return invalid
    }
  })
}

// 对齐 ConfigAgent.load / ConfigCommand.load / ConfigPlugin.load / skill 扫描的目录模式
function domainOf(
  file: string,
  cfgDirs: string[],
  skills: Set<string>,
): "agent" | "command" | "skill" | "plugin" | undefined {
  const isPluginFile = /\.(ts|js)$/.test(file)
  if (!file.endsWith(".md") && !isPluginFile) return undefined
  const key = keyOf(file)
  const inside = (dir: string) => {
    const root = canonical(dir)
    return key.startsWith((win32 ? root.toLowerCase() : root) + path.sep)
  }
  if (path.basename(file) === "SKILL.md" && [...skills].some(inside)) return "skill"
  const under = cfgDirs.find(inside)
  const rel = under
    ? path.relative(canonical(under), key)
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

export type Target = "skill" | "command" | "agent" | "mcp"
type Apply = (target?: Target) => Effect.Effect<Effect.Effect<boolean> | undefined>

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly reload: (target: Target) => Effect.Effect<boolean>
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
    const plugins = yield* PluginReload.Service
    const status = yield* SessionStatus.Service

    const state = yield* InstanceState.make<Apply>(
      Effect.fn("ConfigWatch.state")(
        function* (ctx: InstanceContext) {
          const enabled = process.env.TESTAGENT_DISABLE_CONFIG_WATCH !== "true"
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
          const extra = new Set(yield* skillExtra())
          dirs.push(...extra)
          const cfgDirs = dirs.filter(
            (dir) =>
              mdRoots.has(path.basename(dir)) ||
              dir === Global.Path.config ||
              dir === Flag.OPENCODE_CONFIG_DIR ||
              extra.has(dir),
          )

          const sources = (dir: string) =>
            Effect.promise(() =>
              Glob.scan(
                extra.has(dir)
                  ? "**/SKILL.md"
                  : "{{agent,agents,mode,modes,command,commands,skill,skills}/**/*.md,{plugin,plugins}/*.{ts,js}}",
                {
                  cwd: dir,
                  absolute: true,
                  dot: true,
                  symlink: true,
                },
              ).catch(() => [] as string[]),
            )

          // 初始快照：watch 建立前的写入靠这里兜底，之后的写入靠事件
          for (const dir of dirs) {
            for (const name of watched) {
              const file = path.join(dir, name)
              const value = yield* read(file, true)
              if (value !== undefined && value !== invalid) seen.set(keyOf(file), value)
            }
          }
          for (const dir of cfgDirs) {
            for (const file of yield* sources(dir)) {
              const value = yield* read(file, false)
              if (value !== undefined && value !== invalid) seen.set(keyOf(file), value)
            }
          }

          const files = new Set<string>()
          const wild = new Set<string>()
          const timer = { id: undefined as ReturnType<typeof setTimeout> | undefined, closed: false, rescan: false }
          const bridge = yield* EffectBridge.make()
          const scope = yield* Scope.Scope
          // 挂载过程中的写入事件可能早于快照完成,apply 必须等 init 结束再消费,避免对比半写入的 seen
          const booted = Deferred.makeUnsafe<void>()

          const lock = Semaphore.makeUnsafe(1)
          const notify = () => {
            GlobalBus.emit("event", {
              directory: ctx.directory,
              payload: {
                type: "global.config.updated",
                properties: { directory: ctx.directory, reason: "hot-reload-complete" },
              },
            })
          }
          const update = Effect.fnUntraced(function* (target?: Target) {
            yield* Deferred.await(booted)
            const scan = !!target || timer.rescan
            timer.rescan = false
            const batch = new Map([...files].map((file) => [keyOf(file), file]))
            files.clear()
            // 删除整个目录时系统事件往往只报目录路径；按快照补入其下全部来源，删除检测不依赖逐文件事件。
            for (const hit of [...batch.keys()]) {
              const prefix = hit + path.sep
              for (const key of seen.keys()) if (key.startsWith(prefix) && !batch.has(key)) batch.set(key, key)
            }
            for (const dir of scan ? dirs : wild)
              for (const name of watched) {
                const file = path.join(dir, name)
                batch.set(keyOf(file), file)
              }
            wild.clear()
            if (scan) {
              // 手动命令不能依赖文件通知已到达；已知路径用于发现删除，重新枚举用于发现新增。
              for (const file of seen.keys()) if (!batch.has(file)) batch.set(file, file)
              for (const dir of cfgDirs) {
                for (const file of yield* sources(dir)) batch.set(keyOf(file), file)
              }
            }

            const diffs = yield* Effect.forEach(
              batch,
              Effect.fnUntraced(function* ([key, file]) {
                const isJson = watched.has(path.basename(file))
                const domain = isJson ? undefined : domainOf(file, cfgDirs, extra)
                if (!domain && !isJson) return undefined
                const next = yield* read(file, isJson)
                const prev = seen.get(key)
                if (next === invalid) return undefined
                const refs =
                  target && isJson && isRecord(next) && /\{(?:file|env):/.test(JSON.stringify(next))
                    ? yield* config.compare(file)
                    : undefined
                const before: Record<string, unknown> = refs?.before ?? (isRecord(prev) ? prev : {})
                const after: Record<string, unknown> = refs?.after ?? (isRecord(next) ? next : {})
                if (
                  isDeepStrictEqual(prev, next) &&
                  (!refs || isDeepStrictEqual({ ...before, $schema: undefined }, { ...after, $schema: undefined }))
                )
                  return undefined
                const differs = (...keys: string[]) =>
                  keys.some((field) => !isDeepStrictEqual(before[field], after[field]))
                return {
                  key,
                  next,
                  json: isJson,
                  domain,
                  mcp: differs("mcp"),
                  provider: differs("provider", "enabled_providers", "disabled_providers", "model", "small_model"),
                  plugin: differs("plugin", "plugin_enable", "plugin_debug", "goal", "langfuse"),
                  // 仅在使用它们的配置字段真的变化时才重建该域，避免改一个无关字段就重扫三份缓存。
                  agent: differs("agent", "mode"),
                  command: differs("command", "mcp", "skills", "skill"),
                  skill: differs("skills", "skill"),
                }
              }),
            )
            const changed = diffs.filter((d): d is NonNullable<typeof d> => !!d)
            const reset = changed.length > 0
            if (!reset && !target) return
            // 没有磁盘变更时保留带插件贡献的快照；有变更时也要重新发现新建的技能根目录。
            if (reset) {
              yield* config.invalidate()
              yield* config.invalidateInstance()
            }
            const jsonChanged = changed.some((d) => d.json)
            // config 变更后 skills.paths 可能新增目录,增量补挂(移除中的目录留冗余监听,无害)
            if (jsonChanged) {
              const next = yield* skillExtra()
              for (const d of next) {
                extra.add(d)
                if (dirs.includes(d)) continue
                dirs.push(d)
                cfgDirs.push(d)
                if (enabled) {
                  mount(d)
                  watchMd(d)
                }
              }
            }
            // testagent_change - 只有实际变化的域需要重建；JSON 里改的是哪个字段就只刷哪个域。
            const domainHit = (want: "agent" | "command" | "skill") =>
              target === "skill" ||
              target === want ||
              changed.some((d) => d.domain === want || (d.json && d[want]))
            const hitMcp = changed.some((d) => d.mcp)
            const hitProvider = changed.some((d) => d.provider)
            const hitPlugin = changed.some((d) => d.plugin || d.domain === "plugin")
            if (domainHit("skill")) yield* skill.reload({ config: false })
            if (domainHit("agent")) yield* agent.reload({ config: false })
            if (hitProvider) yield* provider.reload({ config: false })
            // 即使连接替换中途失败或取消，旧连接的提示词也不能留在命令列表里。
            if (target === "mcp" || hitMcp) {
              const connect = target === "mcp" ? mcp.reload({ config: false }) : mcp.reconcile()
              yield* connect.pipe(Effect.ensuring(command.reload({ config: false })))
            } else if (domainHit("command") || domainHit("skill")) {
              yield* command.reload({ config: false })
            }
            // 单纯的强制刷新不是配置变更，不反向触发订阅者再次重载。
            if (!reset) return
            // testagent_change - 插件配置没变就不要进队列：reload(false, refresh) 仍会重建
            // skill/agent/provider/command 四份缓存，等于每改一个无关字段都做一次全量刷新。
            const join = hitPlugin ? yield* plugins.request(true, target ? undefined : notify) : undefined
            for (const change of changed) {
              if (change.next === undefined) seen.delete(change.key)
              else seen.set(change.key, change.next)
            }
            yield* bus.publish(Event.Updated, {
              directory: ctx.directory,
              mcp: hitMcp,
              provider: hitProvider,
              plugin: hitPlugin,
            })
            // 非插件批次不进空闲等待队列，完成通知在这里补发；插件批次仍由调度器加载完成后发送。
            if (!hitPlugin && !target) yield* Effect.sync(notify)
            return join
          })
          const apply: Apply = (target) =>
            lock.withPermit(
              update(target).pipe(
                Effect.onExit((exit) => {
                  if (Exit.isSuccess(exit) || timer.closed) return Effect.void
                  // 调用方退出不能吞掉已领取的文件通知；只重扫磁盘，不补发手动强制重连。
                  timer.rescan = true
                  if (Cause.hasInterruptsOnly(exit.cause)) flush()
                  return Effect.void
                }),
              ),
            )
          // 同一队列和快照服务于 API 写入与文件事件；每个已加载目录独立确认，重复通知不重复重连。
          yield* config.onWrite((file) =>
            bridge
              .run(
                Effect.gen(function* () {
                  if (timer.closed) return
                  files.add(file)
                  const task = yield* Effect.forkIn(apply(), scope, { startImmediately: true })
                  yield* Fiber.join(task)
                }),
              )
              .pipe(Effect.catchCause((cause) => (timer.closed ? Effect.void : Effect.failCause(cause)))),
          )
          const flush = () => {
            if (timer.closed || timer.id) return
            timer.id = setTimeout(() => {
              timer.id = undefined
              bridge.fork(
                apply().pipe(
                  Effect.catchCause((cause) => Effect.logError("配置热重载失败", { cause })),
                  Effect.forkIn(scope),
                ),
              )
            }, WINDOW)
          }
          const hitFile = (file: string) => {
            files.add(file)
            flush()
          }

          const watchers = new Map<string, fs.FSWatcher>()
          const nested = new Map<string, () => void>()

          // md 源可能在 watch 建立前就已写入（如刚 mkdir 的 .opencode/agent/*.md），挂载时全量补扫一次
          const scanSources = (dir: string) =>
            sources(dir).pipe(
              Effect.tap((found) =>
                Effect.sync(() => {
                  const root = keyOf(dir) + path.sep
                  for (const file of seen.keys()) if (file.startsWith(root)) files.add(file)
                  for (const file of found) files.add(file)
                  if (files.size) flush()
                }),
              ),
              Effect.asVoid,
            )

          const watchMd = (dir: string) => {
            nested.get(dir)?.()
            const scan = () => bridge.fork(scanSources(dir).pipe(Effect.forkIn(scope)))
            scan()
            if (!fs.existsSync(dir)) return
            const binding: {
              sub?: ParcelWatcher.AsyncSubscription
              watcher?: fs.FSWatcher
              timer?: ReturnType<typeof setTimeout>
            } = {}
            const release = (sub: ParcelWatcher.AsyncSubscription) => {
              void sub.unsubscribe().catch((err) => log.warn("关闭配置目录监听失败", { dir, err }))
            }
            const close = () => {
              nested.delete(dir)
              clearTimeout(binding.timer)
              binding.watcher?.close()
              if (binding.sub) release(binding.sub)
            }
            nested.set(dir, close)
            const active = () => nested.get(dir) === close
            const fallback = () => {
              if (!active() || binding.watcher) return
              try {
                binding.watcher = fs
                  .watch(dir, { recursive: true }, (_, file) => {
                    if (active() && file) hitFile(path.join(dir, file))
                  })
                  .on("error", (err) => log.warn("递归配置监听失败", { dir, err }))
                scan()
              } catch (err) {
                log.warn("无法递归监听配置目录", { dir, err })
              }
            }
            const watcher = parcel()
            const be = backend()
            if (!watcher || !be) return fallback()
            binding.timer = setTimeout(fallback, SUBSCRIBE_TIMEOUT_MS)
            void Promise.resolve()
              .then(() =>
                watcher.subscribe(
                  dir,
                  (err, events) => {
                    if (!active()) return
                    if (err) return fallback()
                    for (const evt of events) hitFile(evt.path)
                  },
                  { ignore: PARCEL_IGNORE, backend: be },
                ),
              )
              .then((sub) => {
                if (!active()) return release(sub)
                clearTimeout(binding.timer)
                binding.watcher?.close()
                binding.watcher = undefined
                binding.sub = sub
                scan()
              })
              .catch((err) => {
                clearTimeout(binding.timer)
                if (!active()) return
                log.warn("配置监听订阅失败，使用系统监听", { dir, err })
                fallback()
              })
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
                // 一条目录通知可能合并了多个文件的替换，只重查该目录有限的配置候选。
                wild.add(dir)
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
            wild.add(dir)
            flush()
          }

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              timer.closed = true
              if (timer.id) clearTimeout(timer.id)
              timer.id = undefined
              for (const w of watchers.values()) w.close()
              watchers.clear()
              for (const close of nested.values()) close()
            }),
          )
          for (const dir of enabled ? dirs : []) {
            mount(dir)
            if (cfgDirs.includes(dir)) watchMd(dir)
          }
          yield* Deferred.succeed(booted, undefined)

          yield* Effect.sync(() => log.info("watching config", { directory: ctx.directory, dirs: dirs.length }))
          return apply
        },
        Effect.tapCause((cause) => Effect.sync(() => log.error("配置监听初始化失败", { cause: String(cause) }))),
      ),
    )

    return Service.of({
      init: Effect.fn("ConfigWatch.init")(function* () {
        yield* InstanceState.get(state)
      }),
      reload: Effect.fn("ConfigWatch.reload")(function* (target: Target) {
        const apply = yield* InstanceState.get(state)
        const done = { wait: plugins.settle() }
        const work = Effect.map(apply(target), (join) => {
          if (join) done.wait = join
        })
        if (target === "mcp") {
          if (!(yield* status.tryIdle(work))) return false
        } else {
          yield* work
        }
        // 插件钩子可以调用公开接口，不能持有文件锁或任务准入许可等待它们。
        return yield* done.wait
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
  Layer.provide(PluginReload.defaultLayer),
  Layer.provide(SessionStatus.defaultLayer),
)
