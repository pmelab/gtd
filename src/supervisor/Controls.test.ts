import { describe, expect, it } from "vitest"
import { controls, pressQueue, type ControlDeps } from "./Controls.js"

const worktree = "/wt/a"
const commit = "a".repeat(40)

const harness = (answers: number[], running: boolean, limit: { reason?: string } = {}) => {
  const starts: (readonly string[])[] = []
  const sent: number[] = []
  const argvs: (readonly string[])[] = []
  const queue = pressQueue()
  const deps = {
    worktrees: { list: async () => [{ path: worktree, head: commit }] },
    drivers: {
      state: async () => (running ? { kind: "pane", pane: { alive: true } } : { kind: "none" }),
      start: async (_p: string, _w: string, args: readonly string[]) => {
        starts.push(args)
        return true
      },
    },
    projects: () => [
      { id: "p", name: "p", worktrees: [{ path: worktree, head: commit, status: "needsYou" }] },
    ],
    discover: async () => false,
    oneShot: async (argv: readonly string[]) => {
      argvs.push(argv)
      sent.push(1)
      return { status: answers.shift() ?? 0, stdout: "", stderr: "" }
    },
    after: (_ms: number, run: () => void) => {
      run()
      return () => undefined
    },
    refreshDriver: async () => undefined,
    limited: async () => limit.reason,
    queue,
    log: () => undefined,
    audit: { write: () => undefined },
    now: () => 0,
  } as unknown as ControlDeps
  const control = controls(deps)
  return { press: control.press, drain: control.drain, queue, starts, sent, argvs }
}

const proceed = { action: "proceed", worktree, commit, endpoint: "/t" } as const

describe("controls press", () => {
  it("sends the press again while a started driver does not listen yet", async () => {
    const h = harness([2, 2, 0], true)
    expect(await h.press(proceed)).toEqual({ outcome: "accepted" })
    expect(h.sent).toHaveLength(3)
    expect(h.starts).toEqual([])
  })

  it("does not accept a press a running driver never answered", async () => {
    const h = harness(Array(100).fill(2), true)
    expect((await h.press(proceed)).outcome).toBe("refused")
  })

  it("starts a driver with the press when none runs", async () => {
    const h = harness([2], false)
    expect(await h.press(proceed)).toEqual({ outcome: "accepted" })
    expect(h.starts).toEqual([["--proceed", commit]])
  })

  it("lands the gate and queues the drive while a limit holds one", async () => {
    const limit: { reason?: string } = { reason: "1 of 1 drives in use (limits.maxDrives)" }
    const h = harness([2, 0], false, limit)
    expect(await h.press(proceed)).toEqual({ outcome: "accepted" })
    expect(h.argvs).toEqual([
      ["gtd", "drive", "proceed", commit],
      ["gtd", "land"],
    ])
    expect(h.starts).toEqual([])
    await h.drain()
    expect(h.starts).toEqual([])
    delete limit.reason
    await h.drain()
    expect(h.starts).toEqual([["--wait"]])
    expect(h.queue.entries.size).toBe(0)
  })

  it("lands once when the same press comes twice at once", async () => {
    const h = harness([2, 2, 0, 0], false, { reason: "full" })
    await Promise.all([h.press(proceed), h.press(proceed)])
    expect(h.argvs.filter((argv) => argv[1] === "land")).toHaveLength(1)
  })

  it("starts the drive at once with now, whatever the limits", async () => {
    const h = harness([2], false, { reason: "full" })
    expect(await h.press({ ...proceed, now: true })).toEqual({ outcome: "accepted" })
    expect(h.starts).toEqual([["--proceed", commit]])
  })
})
