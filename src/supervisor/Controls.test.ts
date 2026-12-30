import { describe, expect, it } from "vitest"
import { controls, pressQueue, type ControlDeps } from "./Controls.js"

const worktree = "/wt/a"
const commit = "a".repeat(40)

const harness = (
  answers: number[],
  running: boolean,
  limit: { reason?: string } = {},
  {
    humanRest = true,
    paths = [worktree],
    failStarts = 0,
    maxDrives,
    driver = { kind: "none" },
    seen,
    handedBack,
  }: {
    humanRest?: boolean
    paths?: string[]
    failStarts?: number
    maxDrives?: number
    driver?: { kind: string }
    /** The view the snapshot shows until a refresh, when it lags behind HEAD. */
    seen?: { head: string; status: string; humanRest: boolean }
    /** The leg whose hand-back is committed. */
    handedBack?: string
  } = {},
) => {
  const starts: (readonly string[])[] = []
  const released: (readonly string[])[] = []
  const started: string[] = []
  const logs: string[] = []
  let chain: Promise<unknown> = Promise.resolve()
  const sent: number[] = []
  const argvs: (readonly string[])[] = []
  const queue = pressQueue()
  const deps = {
    worktrees: {
      list: async () => paths.map((path) => ({ path, head: commit })),
    },
    handedBack: () => handedBack,
    drivers: {
      release: (path: string, leg: string) => {
        released.push([path, leg])
        driver = { kind: "none" }
      },
      state: async () => (running ? { kind: "pane", pane: { alive: true } } : driver),
      start: async (_p: string, w: string, args: readonly string[]) => {
        if (failStarts > 0) {
          failStarts--
          throw new Error("no pane")
        }
        starts.push(args)
        started.push(w)
        return true
      },
    },
    projects: () => [
      {
        id: "p",
        name: "p",
        worktrees: paths.map((path) => {
          const view = seen ?? { head: commit, status: "needsYou", humanRest }
          return {
            path,
            head: view.head,
            status: view.status,
            ...(view.humanRest ? { humanRest: true } : {}),
          }
        }),
      },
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
    refresh: async () => {
      seen = undefined
    },
    refreshDriver: async () => undefined,
    // Counts the drives before it answers, as a real count of panes does.
    limited: async () => {
      const full = maxDrives !== undefined && started.length >= maxDrives
      await new Promise((resolve) => setTimeout(resolve, 1))
      return full ? "full" : limit.reason
    },
    serial: <T>(run: () => Promise<T>): Promise<T> => {
      const next = chain.then(run)
      chain = next.catch(() => undefined)
      return next
    },
    queue,
    log: (line: string) => logs.push(line),
    audit: { write: () => undefined },
    now: () => 0,
  } as unknown as ControlDeps
  const control = controls(deps)
  return {
    press: control.press,
    drain: control.drain,
    queue,
    starts,
    released,
    started,
    sent,
    argvs,
    logs,
  }
}

const proceed = {
  action: "proceed",
  worktree,
  commit,
  endpoint: "/t",
} as const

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

  it("lands the gate and lets go of a handed-back leg whose pane cannot be read", async () => {
    const h = harness([2, 0], false, {}, { driver: { kind: "unknown" }, handedBack: "leg-1" })
    expect(await h.press(proceed)).toEqual({ outcome: "accepted" })
    expect(h.argvs).toEqual([
      ["gtd", "drive", "proceed", commit],
      ["gtd", "land"],
    ])
    expect(h.released).toEqual([[worktree, "leg-1"]])
    expect(h.starts).toEqual([["--wait"]])
  })

  it("lands nothing while a driver that cannot be read may hold the process", async () => {
    const h = harness(Array(100).fill(2), false, {}, { driver: { kind: "unknown" } })
    expect((await h.press(proceed)).outcome).toBe("refused")
    expect(h.argvs.filter((argv) => argv[1] === "land")).toEqual([])
    expect(h.released).toEqual([])
    expect(h.starts).toEqual([])
  })

  it("keeps the pane of a running driver after an earlier leg's hand-back", async () => {
    const h = harness([2, 0], true, {}, { handedBack: "leg-1" })
    expect(await h.press(proceed)).toEqual({ outcome: "accepted" })
    expect(h.released).toEqual([])
    expect(h.starts).toEqual([])
  })

  it("lands a person's gate, then starts a driver that waits, when none runs", async () => {
    const h = harness([2, 0], false)
    expect(await h.press(proceed)).toEqual({ outcome: "accepted" })
    expect(h.argvs).toEqual([
      ["gtd", "drive", "proceed", commit],
      ["gtd", "land"],
    ])
    expect(h.starts).toEqual([["--wait"]])
  })

  it("starts nothing and queues nothing when the gate refuses to land", async () => {
    const h = harness([2, 1], false, { reason: "full" })
    expect(await h.press(proceed)).toMatchObject({ outcome: "refused" })
    expect(h.starts).toEqual([])
    expect(h.queue.entries.size).toBe(0)
  })

  it("starts an agent's step with the press when none runs, landing nothing itself", async () => {
    const h = harness([2], false, {}, { humanRest: false })
    expect(await h.press(proceed)).toEqual({ outcome: "accepted" })
    expect(h.argvs.filter((argv) => argv[1] === "land")).toEqual([])
    expect(h.starts).toEqual([["--proceed", commit]])
  })

  it("lands the gate and queues the drive while a limit holds one", async () => {
    const limit: { reason?: string } = {
      reason: "1 of 1 drives in use (limits.maxDrives)",
    }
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

  it("queues an agent's step unlanded, so the drive runs it once a slot frees", async () => {
    const limit: { reason?: string } = { reason: "full" }
    const h = harness([2], false, limit, { humanRest: false })
    expect(await h.press(proceed)).toEqual({ outcome: "accepted" })
    expect(h.argvs.filter((argv) => argv[1] === "land")).toEqual([])
    delete limit.reason
    await h.drain()
    expect(h.starts).toEqual([["--proceed", commit]])
  })

  it("lets two presses at once take one free slot only", async () => {
    const h = harness([2, 2, 0], false, {}, { paths: ["/wt/a", "/wt/b"], maxDrives: 1 })
    await Promise.all([
      h.press({ ...proceed, worktree: "/wt/a" }),
      h.press({ ...proceed, worktree: "/wt/b" }),
    ])
    expect(h.started).toHaveLength(1)
    expect(h.queue.entries.size).toBe(1)
  })

  it("keeps a queued drive whose start failed, and refuses Start now with why", async () => {
    const limit: { reason?: string } = { reason: "full" }
    const h = harness([2, 0], false, limit, { failStarts: 2 })
    await h.press(proceed)
    delete limit.reason
    await h.drain()
    expect(h.queue.entries.get(worktree)?.reason).toMatch(/no pane/)
    const outcome = await h.press({ ...proceed, now: true })
    expect(outcome).toMatchObject({
      outcome: "refused",
      message: expect.stringMatching(/no pane/),
    })
    await h.drain()
    expect(h.starts).toEqual([["--wait"]])
    expect(h.queue.entries.size).toBe(0)
  })

  it("queues a press whose start failed though a slot was free, so a drain starts it", async () => {
    const h = harness([2, 0], false, {}, { failStarts: 1 })
    expect(await h.press(proceed)).toEqual({ outcome: "accepted" })
    expect(h.queue.entries.get(worktree)?.reason).toMatch(/no pane/)
    await h.drain()
    expect(h.starts).toEqual([["--wait"]])
    expect(h.queue.entries.size).toBe(0)
  })

  it("starts the drive at once with now, whatever the limits", async () => {
    const h = harness([2], false, { reason: "full" })
    expect(await h.press({ ...proceed, now: true })).toEqual({
      outcome: "accepted",
    })
    expect(h.starts).toEqual([["--wait"]])
  })

  it("keeps a queued drive while its driver's state is unknown", async () => {
    const limit: { reason?: string } = { reason: "full" }
    const driver = { kind: "none" }
    const h = harness([2, 0], false, limit, { driver })
    await h.press(proceed)
    delete limit.reason
    driver.kind = "unknown"
    await h.drain()
    expect(h.starts).toEqual([])
    expect(h.queue.entries.size).toBe(1)
    driver.kind = "none"
    await h.drain()
    expect(h.starts).toEqual([["--wait"]])
  })

  it("starts an older queued press before a new one takes the free slot", async () => {
    const limit: { reason?: string } = { reason: "full" }
    const h = harness([2, 0, 2, 0], false, limit, { paths: ["/wt/a", "/wt/b"], maxDrives: 1 })
    await h.press({ ...proceed, worktree: "/wt/a" })
    delete limit.reason
    expect(await h.press({ ...proceed, worktree: "/wt/b" })).toEqual({ outcome: "accepted" })
    expect(h.started).toEqual(["/wt/a"])
    expect([...h.queue.entries.keys()]).toEqual(["/wt/b"])
  })

  it("starts the agent's step unlanded when the view still shows a rest landed elsewhere", async () => {
    const h = harness(
      [2],
      false,
      {},
      {
        humanRest: false,
        seen: { head: "b".repeat(40), status: "needsYou", humanRest: true },
      },
    )
    expect(await h.press(proceed)).toEqual({ outcome: "accepted" })
    expect(h.argvs.filter((argv) => argv[1] === "land")).toEqual([])
    expect(h.starts).toEqual([["--proceed", commit]])
  })
})
