import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect/instance-state"
import { SessionID } from "./schema"
import { zod } from "@/util/effect-zod"
import { NonNegativeInt, withStatics } from "@/util/schema"
import { Effect, Layer, Context, Schema, TxRef } from "effect" // testagent_change
import z from "zod"

export const IdleReason = Schema.Union([Schema.Literal("completed"), Schema.Literal("user_abort"), Schema.Literal("error")])
export type IdleReason = Schema.Schema.Type<typeof IdleReason>

export const Info = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("idle"),
    reason: Schema.optional(IdleReason),
  }),
  Schema.Struct({
    type: Schema.Literal("retry"),
    attempt: NonNegativeInt,
    message: Schema.String,
    action: Schema.optional(
      Schema.Struct({
        reason: Schema.String,
        provider: Schema.String,
        title: Schema.String,
        message: Schema.String,
        label: Schema.String,
        link: Schema.optional(Schema.String),
      }),
    ),
    next: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("busy"),
  }),
])
  .annotate({ identifier: "SessionStatus" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type Info = Schema.Schema.Type<typeof Info>

export const Event = {
  Status: BusEvent.define(
    "session.status",
    Schema.Struct({
      sessionID: SessionID,
      status: Info,
    }),
  ),
  // deprecated
  Idle: BusEvent.define(
    "session.idle",
    Schema.Struct({
      sessionID: SessionID,
      reason: Schema.optional(IdleReason),
    }),
  ),
}

export interface Interface {
  readonly get: (sessionID: SessionID) => Effect.Effect<Info>
  readonly list: () => Effect.Effect<Map<SessionID, Info>>
  readonly set: (sessionID: SessionID, status: Info) => Effect.Effect<void>
  // testagent_change start
  readonly run: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly idle: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** 无法立即独占该目录时返回 false，不执行工作。 */
  readonly tryIdle: <E, R>(work: Effect.Effect<void, E, R>) => Effect.Effect<boolean, E, R>
  // testagent_change end
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionStatus") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service

    // testagent_change start
    const state = yield* InstanceState.make(
      Effect.fn("SessionStatus.state")(() =>
        TxRef.make({ items: new Map<SessionID, Info>(), runs: 0, writing: false }),
      ),
    )

    // 状态事件可能早于实际任务结束；任务自身持有读许可，刷新与任务准入在同一事务中互斥。
    const guard = (exclusive: boolean) =>
      Effect.fnUntraced(function* <A, E, R>(work: Effect.Effect<A, E, R>, denied?: Effect.Effect<A, E, R>) {
        const ref = yield* InstanceState.get(state)
        const enter = Effect.gen(function* () {
          const s = yield* TxRef.get(ref)
          if (s.writing || (exclusive && (s.items.size || s.runs))) {
            if (denied) return denied
            return yield* Effect.txRetry
          }
          yield* TxRef.set(ref, exclusive ? { ...s, writing: true } : { ...s, runs: s.runs + 1 })
        }).pipe(Effect.tx)
        return yield* Effect.acquireUseRelease(
          denied ? enter : Effect.interruptible(enter),
          (skip) => skip ?? work,
          (skip) =>
            skip
              ? Effect.void
              : TxRef.update(ref, (s) => (exclusive ? { ...s, writing: false } : { ...s, runs: s.runs - 1 })),
        )
      })
    const idle = guard(true)
    // testagent_change end

    const get = Effect.fn("SessionStatus.get")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      return (yield* TxRef.get(data)).items.get(sessionID) ?? { type: "idle" as const } // testagent_change
    })

    const list = Effect.fn("SessionStatus.list")(function* () {
      return new Map((yield* TxRef.get(yield* InstanceState.get(state))).items) // testagent_change
    })

    const set = Effect.fn("SessionStatus.set")(function* (sessionID: SessionID, status: Info) {
      const data = yield* InstanceState.get(state)
      // testagent_change start
      const changed = yield* Effect.gen(function* () {
        const s = yield* TxRef.get(data)
        if (status.type !== "idle" && s.writing) return yield* Effect.txRetry
        if (status.type === "idle" && !s.items.has(sessionID)) return false
        const items = new Map(s.items)
        if (status.type === "idle") items.delete(sessionID)
        else items.set(sessionID, status)
        yield* TxRef.set(data, { ...s, items })
        return true
      }).pipe(Effect.tx)
      if (!changed) return
      // testagent_change end
      yield* bus.publish(Event.Status, { sessionID, status })
      if (status.type === "idle") {
        const reason = "reason" in status ? (status as { reason?: IdleReason }).reason : undefined
        yield* bus.publish(Event.Idle, { sessionID, reason })
      }
    })

    // testagent_change start
    return Service.of({
      get,
      list,
      set,
      run: guard(false),
      idle,
      tryIdle: (work) => idle(Effect.as(work, true), Effect.succeed(false)),
    })
    // testagent_change end
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer))

export * as SessionStatus from "./status"
