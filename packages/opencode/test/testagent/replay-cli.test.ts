import { describe, expect, test } from "bun:test"
import { cutoff, first, mapped, type Msg } from "../../src/testagent/replay-pick"

function msg(id: string, role: string, parts: Msg["parts"]): Msg {
  return { info: { id, role }, parts }
}

describe("replay cli", () => {
  test("first picks the first finished step with a snapshot", () => {
    const msgs = [
      msg("msg_user", "user", [{ id: "prt_u", type: "text" }]),
      msg("msg_asst", "assistant", [
        { id: "prt_skip", type: "step-start" },
        { id: "prt_skip_tool", type: "tool" },
        { id: "prt_one", type: "step-start", snapshot: "snap_1" },
        { id: "prt_tool", type: "tool" },
        { id: "prt_fin", type: "step-finish" },
        { id: "prt_two", type: "step-start", snapshot: "snap_2" },
        { id: "prt_fin2", type: "step-finish" },
      ]),
    ]
    expect(first(msgs)).toEqual({
      messageID: "msg_asst",
      partID: "prt_one",
      snapshot: "snap_1",
      index: 1,
    })
  })

  test("first skips unfinished and snapshot-less steps", () => {
    const msgs = [
      msg("msg_asst", "assistant", [
        { id: "prt_open", type: "step-start", snapshot: "snap_open" },
        { id: "prt_tool", type: "tool" },
        { id: "prt_next", type: "step-start" },
        { id: "prt_fin", type: "step-finish" },
      ]),
    ]
    expect(first(msgs)).toBeUndefined()
  })

  test("cutoff is the next message id", () => {
    const msgs = [msg("msg_a", "user", []), msg("msg_b", "assistant", []), msg("msg_c", "user", [])]
    expect(cutoff(msgs, 1)).toBe("msg_c")
    expect(cutoff(msgs, 2)).toBeUndefined()
  })

  test("mapped remaps by message and part index", () => {
    const source = [
      msg("msg_user", "user", [{ id: "prt_u", type: "text" }]),
      msg("msg_asst", "assistant", [
        { id: "prt_one", type: "step-start", snapshot: "snap_1" },
        { id: "prt_fin", type: "step-finish" },
      ]),
    ]
    const dest = [
      msg("msg_user_fork", "user", [{ id: "prt_u_fork", type: "text" }]),
      msg("msg_asst_fork", "assistant", [
        { id: "prt_one_fork", type: "step-start", snapshot: "snap_1" },
        { id: "prt_fin_fork", type: "step-finish" },
      ]),
    ]
    expect(mapped(source, dest, "msg_asst", "prt_one")).toEqual({
      messageID: "msg_asst_fork",
      partID: "prt_one_fork",
    })
  })
})
