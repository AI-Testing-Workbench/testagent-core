import { Cause, Context, Deferred, Effect, Exit, Fiber, Latch, Layer, Scope } from "effect"
import { NamedError } from "@opencode-ai/core/util/error"
import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { Command } from "@/command"
import { Config } from "@/config/config"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { Skill } from "@/skill"
import { errorMessage } from "@/util/error"

type Batch = { started: boolean; done: Deferred.Deferred<boolean>; notify?: () => void }

export class Service extends Context.Service<
  Service,
  {
    /** 只登记变更；需要同步读回的调用方在释放自己的锁后执行返回的凭证。 */
    readonly request: (full?: boolean, notify?: () => void) => Effect.Effect<Effect.Effect<boolean>>
    /** 不登记新工作，也不等待调用时已进入的配置钩子。 */
    readonly settle: () => Effect.Effect<boolean>
  }
>()("@testagent/PluginReload") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const status = yield* SessionStatus.Service
    const agent = yield* Agent.Service
    const command = yield* Command.Service
    const skill = yield* Skill.Service
    const provider = yield* Provider.Service

    const state = yield* InstanceState.make(() =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope
        const bridge = yield* EffectBridge.make()
        const pending = yield* Latch.make()
        const next: { full: boolean; batch?: Batch } = { full: false }
        yield* Effect.addFinalizer(() => (next.batch ? Deferred.interrupt(next.batch.done) : Effect.void))
        // 监听器已刷新配置。钩子生效后只清除投影，包括激活期间被并发读请求预热的缓存。
        const refresh = Effect.gen(function* () {
          const opts = { config: false }
          yield* skill.reload(opts)
          yield* agent.reload(opts)
          yield* provider.reload(opts)
          yield* command.reload(opts)
        })
        const apply = Effect.gen(function* () {
          const full = next.full
          next.full = false
          if (yield* plugin.reload(full, refresh)) return
          next.full ||= full
          pending.openUnsafe()
        }).pipe(
          Effect.tapCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void
            return Effect.gen(function* () {
              const message = `插件热重载失败：${errorMessage(Cause.squash(cause))}`
              yield* Effect.logError(message, { cause })
              yield* config.reportWarning({ path: "plugin", message })
              yield* bus.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() })
            })
          }),
        )
        const drain = (only?: Batch) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const batch = next.batch
              if (!batch || (only && only !== batch)) return
              batch.started = true
              // 激活中新到的保存与过期快照的补跑共用该批凭证，清空队列后才允许读回。
              const attempt = Effect.exit(restore(apply))
              let failure: Cause.Cause<never> | undefined
              while (pending.closeUnsafe()) {
                const exit = yield* attempt
                if (Exit.isFailure(exit)) failure = exit.cause
              }
              next.batch = undefined
              Deferred.doneUnsafe(batch.done, failure ? Effect.failCause(failure) : Effect.succeed(true))
              if (!failure && batch.notify) {
                yield* Effect.sync(batch.notify).pipe(
                  Effect.catchCause((cause) => Effect.logWarning("发送热重载完成通知失败", { cause })),
                )
              }
            }),
          )
        yield* pending.await.pipe(Effect.andThen(status.idle(drain())), Effect.forever, Effect.forkScoped)
        // 手动调用只等待实例所属的工作；取消其中一个等待者不能取消钩子或其他等待者。
        const join = Effect.fnUntraced(function* (batch: Batch, late: boolean) {
          const wait = Deferred.await(batch.done)
          if (Deferred.isDoneUnsafe(batch.done)) return yield* wait
          // 钩子可经新的 HTTP 请求重入，不能依赖纤程身份来识别对自身的等待。
          if (late) return false
          if (!batch.started) {
            const claim = yield* bridge.run(
              Effect.forkIn(status.tryIdle(drain(batch)), scope, { startImmediately: true }),
            )
            if (!(yield* Fiber.join(claim)) && !batch.started) return false
          }
          return yield* wait
        })
        return {
          request: (full: boolean, notify?: () => void) => {
            const batch: Batch = (next.batch ??= { started: false, done: Deferred.makeUnsafe<boolean>() })
            const ticket = join(batch, batch.started)
            next.full ||= full
            batch.notify ??= notify
            pending.openUnsafe()
            return ticket
          },
          settle: () => (next.batch ? join(next.batch, next.batch.started) : Effect.succeed(true)),
        }
      }),
    )

    return Service.of({
      request: Effect.fn("PluginReload.request")(function* (full = true, notify?: () => void) {
        return (yield* InstanceState.get(state)).request(full, notify)
      }),
      settle: Effect.fn("PluginReload.settle")(function* () {
        if (!(yield* InstanceState.has(state))) return true
        return yield* (yield* InstanceState.get(state)).settle()
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide([
    Config.defaultLayer,
    Bus.layer,
    Plugin.defaultLayer,
    SessionStatus.defaultLayer,
    Agent.defaultLayer,
    Command.defaultLayer,
    Skill.defaultLayer,
    Provider.defaultLayer,
  ]),
)

export * as PluginReload from "./plugin-reload"
