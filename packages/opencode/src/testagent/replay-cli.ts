import { Cause, Effect } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { InstanceStore } from "@/project/instance-store"
import { MessageID, PartID, SessionID } from "@/session/schema"
import * as Session from "@/session/session"
import { Worktree } from "@/worktree"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { errorMessage } from "@/util/error"
import { effectCmd, fail } from "../cli/effect-cmd"
import { UI } from "../cli/ui"
import { Yolo } from "./yolo"
import { SessionReplay } from "./session-replay"
import { cutoff, first, mapped } from "./replay-pick"

const log = Log.create({ service: "replay.cli" })

export type Result = {
  sessionID: SessionID
  forkID: SessionID
  message: string
  step: string
  worktree: string
  branch: string
}

function listen() {
  const state = {
    done: false,
    stop() {},
  }
  const promise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      finish(() => reject(new Error("timed out waiting for worktree")))
    }, 60_000)

    function finish(next: () => void) {
      if (state.done) return
      state.done = true
      clearTimeout(timer)
      GlobalBus.off("event", on)
      next()
    }

    function on(evt: GlobalEvent) {
      const type = evt.payload?.type
      if (type === Worktree.Event.Failed.type) {
        const text = evt.payload?.properties?.message
        finish(() => reject(new Error(typeof text === "string" && text ? text : "worktree failed")))
        return
      }
      if (type !== Worktree.Event.Ready.type) return
      finish(() => resolve())
    }

    state.stop = () => finish(() => undefined)
    GlobalBus.on("event", on)
  })
  return {
    promise,
    stop() {
      state.stop()
    },
  }
}

export const run = Effect.fn("ReplayCli.run")(function* (sessionID: SessionID) {
  const sessions = yield* Session.Service
  const trees = yield* Worktree.Service
  const replay = yield* SessionReplay.Service
  const store = yield* InstanceStore.Service

  const sess = yield* sessions.get(sessionID)
  if (sess.revert) return yield* Effect.fail(new Error("session is reverted, cannot replay"))

  const body = Effect.gen(function* () {
    const msgs = yield* sessions.messages({ sessionID })
    const node = first(msgs)
    if (!node) return yield* Effect.fail(new Error("session has no completed model step to replay"))

    const prev = Yolo.isEnabled()
    Yolo.set(true)

    const gate = yield* Effect.sync(() => listen())
    return yield* Effect.gen(function* () {
      const tree = yield* trees.create({ name: "replay" }).pipe(Effect.tapError(() => Effect.sync(() => gate.stop())))
      yield* Effect.promise(() => gate.promise)

      log.info("replay cli", {
        sessionID,
        messageID: node.messageID,
        partID: node.partID,
        worktree: tree.directory,
      })

      yield* replay.materialize({
        sessionID,
        snapshot: node.snapshot,
        target: tree.directory,
      })

      const next = cutoff(msgs, node.index)
      return yield* store.provide(
        { directory: tree.directory },
        Effect.gen(function* () {
          const clone = yield* sessions.fork({
            sessionID,
            messageID: next ? MessageID.make(next) : undefined,
          })
          const dest = yield* sessions.messages({ sessionID: clone.id })
          const ids = mapped(msgs, dest, node.messageID, node.partID)
          if (!ids) return yield* Effect.fail(new Error("failed to map replay step onto forked session"))
          yield* replay.replay({
            sessionID: clone.id,
            messageID: MessageID.make(ids.messageID),
            partID: PartID.make(ids.partID),
          })
          return {
            sessionID,
            forkID: clone.id,
            message: node.messageID,
            step: node.partID,
            worktree: tree.directory,
            branch: tree.branch,
          } satisfies Result
        }),
      )
    }).pipe(Effect.ensuring(Effect.sync(() => Yolo.set(prev))))
  })

  return yield* store.provide({ directory: sess.directory }, body)
})

export const ReplayCommand = effectCmd({
  command: "replay <sessionID>",
  describe: "replay the first completed model step in a new worktree",
  builder: (yargs) =>
    yargs.positional("sessionID", {
      describe: "session ID to replay",
      type: "string",
      demandOption: true,
    }),
  handler: Effect.fn("Cli.session.replay")(function* (args) {
    const out = yield* run(SessionID.make(args.sessionID)).pipe(
      Effect.catchCause((cause) => fail(errorMessage(Cause.squash(cause)))),
    )
    UI.println(UI.Style.TEXT_SUCCESS_BOLD + "Replayed first model step" + UI.Style.TEXT_NORMAL)
    UI.println(`session  ${out.sessionID}`)
    UI.println(`message  ${out.message}`)
    UI.println(`step     ${out.step}`)
    UI.println(`fork     ${out.forkID}`)
    UI.println(`worktree ${out.worktree}`)
    UI.println(`branch   ${out.branch}`)
  }),
})
