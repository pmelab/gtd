import { describe, expect, it } from "vitest"
import { controls, type ControlDeps } from "./Controls.js"

const worktree = "/wt/a"
const commit = "a".repeat(40)

const harness = (answers: number[], running: boolean) => {
  const starts: (readonly string[])[] = []
  const sent: number[] = []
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
    oneShot: async () => {
      sent.push(1)
      return { status: answers.shift() ?? 0, stdout: "", stderr: "" }
    },
    after: (_ms: number, run: () => void) => {
      run()
      return () => undefined
    },
    refreshDriver: async () => undefined,
    audit: { write: () => undefined },
    now: () => 0,
  } as unknown as ControlDeps
  return { press: controls(deps).press, starts, sent }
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
})
