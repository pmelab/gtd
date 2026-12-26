import { describe, expect, it } from "vitest"
import { existsSync, readFileSync } from "node:fs"
import type { ExecResult } from "../workspace/index.js"
import type { Drivers } from "./Drivers.js"
import type { ProjectView, WorktreeView } from "./Scan.js"
import { signalCommand, signals, timeoutMs } from "./Signals.js"

const waiting = (over: Partial<WorktreeView> = {}): WorktreeView =>
  ({
    path: "/w/feat",
    branch: "feat",
    head: "abc",
    main: false,
    gate: "/g",
    status: "waiting",
    label: "pr",
    signal: { kinds: ["review", "person"], timeout: "1h" },
    ...over,
  }) as WorktreeView

const setup = (view: WorktreeView, held?: string, committedAt = 0, now = 0, limited?: string) => {
  const runs: string[][] = []
  const started: string[] = []
  const logged: string[] = []
  const limit = { reason: limited }
  const polled: string[] = []
  const pause = { reason: held }
  const reply = {
    status: 0,
    stdout: "gtd signal: written to .gtd/SIGNAL.json\n",
  }
  const project: { -readonly [K in keyof ProjectView]: ProjectView[K] } = {
    id: "p",
    name: "p",
    worktrees: [view],
  }
  const exec = async (argv: readonly string[]): Promise<ExecResult> => {
    runs.push([...argv])
    if (argv[0] === "git") return { status: 0, stdout: `${committedAt / 1000}\n`, stderr: "" }
    return { ...reply, stderr: "" }
  }
  const deliver = signals({
    exec,
    signal: signalCommand(exec),
    drivers: {
      start: async (_p: string, w: string, args: readonly string[]) =>
        !!started.push(`${w} ${args.join(" ")}`),
    } as unknown as Drivers,
    projects: () => [project],
    refreshDriver: async () => {},
    holds: () => pause.reason,
    limited: async () => limit.reason,
    polls: (w, head) => void polled.push(`${w} ${head}`),
    now: () => now,
    log: (line) => void logged.push(line),
  })
  return { deliver, runs, started, logged, limit, pause, reply, project, polled }
}

describe("signals", () => {
  it("delivers a feed's signal to the waiting branch and starts its driver", async () => {
    const { deliver, runs, started } = setup(waiting())
    await deliver.fromFeed("reviews", "p", [{ kind: "review", branch: "feat", fingerprint: "r1" }])
    expect(runs[0]!.slice(0, 4)).toEqual(["gtd", "signal", "/w/feat", "review"])
    expect(runs[0]).toContain("--fingerprint")
    expect(started).toEqual(["/w/feat --wait"])
  })

  it("drops a signal for another branch, or a kind the wait does not accept", async () => {
    const { deliver, runs } = setup(waiting())
    await deliver.fromFeed("f", "p", [
      { kind: "review", branch: "other", fingerprint: "1" },
      { kind: "merged", branch: "feat", fingerprint: "2" },
    ])
    expect(runs).toEqual([])
  })

  it("delivers nothing while a pause holds", async () => {
    const { deliver, runs } = setup(waiting(), "dispatch is paused in p")
    await deliver.fromFeed("f", "p", [{ kind: "review", branch: "feat", fingerprint: "1" }])
    await deliver.tick()
    expect(runs).toEqual([])
  })

  it("delivers timeout once the wait has rested as long as its timeout", async () => {
    const early = setup(waiting(), undefined, 0, 59 * 60_000)
    await early.deliver.tick()
    expect(early.runs.filter((r) => r[0] === "gtd")).toEqual([])
    const late = setup(
      waiting({ signal: { kinds: ["review", "timeout"], timeout: "1h" } }),
      undefined,
      0,
      60 * 60_000,
    )
    await late.deliver.tick()
    expect(late.runs.find((r) => r[0] === "gtd")?.slice(3, 4)).toEqual(["timeout"])
  })

  it("delivers a timeout past a full drive limit and marks its drive as polling", async () => {
    const { deliver, started, polled } = setup(
      waiting({ signal: { kinds: ["review", "timeout"], timeout: "1h" } }),
      undefined,
      0,
      60 * 60_000,
      "1 of 1 drives in use (limits.maxDrives)",
    )
    await deliver.tick()
    expect(started).toEqual(["/w/feat --wait"])
    expect(polled).toEqual(["/w/feat abc"])
  })

  it("reads durations", () => {
    expect(timeoutMs("2d")).toBe(172_800_000)
    expect(timeoutMs("soon")).toBeUndefined()
  })

  it("starts the driver with --wait", async () => {
    const { deliver, started } = setup(waiting())
    await deliver.fromFeed("reviews", "p", [{ kind: "review", branch: "feat", fingerprint: "r1" }])
    expect(started).toEqual(["/w/feat --wait"])
  })

  it("holds a signal while maxDrives or wip holds a new drive", async () => {
    const { deliver, runs, started } = setup(waiting(), undefined, 0, 0, "1 of 1 drives in use")
    await deliver.fromFeed("reviews", "p", [{ kind: "review", branch: "feat", fingerprint: "r1" }])
    expect(runs).toEqual([])
    expect(started).toEqual([])
  })

  it("logs a held feed signal once and delivers it on the next tick after a drive is free", async () => {
    const { deliver, runs, started, logged, limit } = setup(
      waiting(),
      undefined,
      0,
      0,
      "3 of 3 drives in use (limits.maxDrives)",
    )
    const poll = () =>
      deliver.fromFeed("checks", "p", [{ kind: "review", branch: "feat", fingerprint: "r1" }])
    await poll()
    await deliver.tick()
    await poll()
    expect(logged).toEqual([
      "signal review for /w/feat held: 3 of 3 drives in use (limits.maxDrives)\n",
    ])
    expect(runs).toEqual([])
    limit.reason = undefined
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd").map((r) => r.slice(3, 4))).toEqual([["review"]])
    expect(started).toEqual(["/w/feat --wait"])
    await deliver.tick()
    expect(started).toEqual(["/w/feat --wait"])
  })

  it("starts the drive of a delivered signal no driver runs for, once a drive is free", async () => {
    const { signal: _, ...rest } = waiting({ delivered: true })
    const delivered = rest as WorktreeView
    const { deliver, runs, started, limit } = setup(
      delivered,
      undefined,
      0,
      0,
      "5 of 5 drives in use",
    )
    await deliver.tick()
    expect(started).toEqual([])
    limit.reason = undefined
    await deliver.tick()
    expect(started).toEqual(["/w/feat --wait"])
    expect(runs.filter((r) => r[0] === "gtd")).toEqual([])
  })

  it("delivers no timeout to a wait whose delivered signal waits for a drive", async () => {
    const { deliver, runs, limit } = setup(
      waiting({
        delivered: true,
        signal: { kinds: ["timeout"], timeout: "30m" },
      }),
      undefined,
      0,
      60 * 60_000,
      "3 of 3 drives in use",
    )
    await deliver.tick()
    await deliver.tick()
    limit.reason = undefined
    await deliver.tick()
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd")).toEqual([])
  })

  it("runs gtd signal once for the same delivery at the same HEAD", async () => {
    const { deliver, runs, project } = setup(
      waiting({ signal: { kinds: ["timeout"], timeout: "30m" } }),
      undefined,
      0,
      60 * 60_000,
    )
    await deliver.tick()
    await deliver.tick()
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd")).toHaveLength(1)
    expect(
      await deliver.deliver("p", "/w/feat", {
        kind: "timeout",
        fingerprint: "timeout:abc",
      }),
    ).toBe(false)
    project.worktrees = [waiting({ head: "def", signal: { kinds: ["timeout"], timeout: "30m" } })]
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd")).toHaveLength(2)
  })

  it("keeps a held feed signal, unoffered, while the worktree has a delivered signal", async () => {
    const { deliver, runs, limit, project } = setup(
      waiting(),
      undefined,
      0,
      0,
      "1 of 1 drives in use",
    )
    await deliver.fromFeed("checks", "p", [{ kind: "review", branch: "feat", fingerprint: "r1" }])
    project.worktrees = [waiting({ delivered: true })]
    await deliver.tick()
    limit.reason = undefined
    await deliver.tick()
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd")).toEqual([])
    project.worktrees = [waiting({ head: "def" })]
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd").map((r) => r.slice(3, 4))).toEqual([["review"]])
  })

  it("keeps a held feed signal across a poll while the worktree has a delivered signal", async () => {
    const { deliver, runs, limit, project } = setup(
      waiting(),
      undefined,
      0,
      0,
      "1 of 1 drives in use",
    )
    const news = [{ kind: "review", branch: "feat", fingerprint: "r1" }]
    await deliver.fromFeed("checks", "p", news)
    project.worktrees = [waiting({ delivered: true })]
    limit.reason = undefined
    await deliver.fromFeed("checks", "p", news)
    project.worktrees = [waiting({ head: "def" })]
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd").map((r) => r.slice(3, 4))).toEqual([["review"]])
  })

  it("drops a held feed signal once the wait no longer takes it", async () => {
    const { deliver, runs, limit, project } = setup(
      waiting(),
      undefined,
      0,
      0,
      "1 of 1 drives in use",
    )
    await deliver.fromFeed("checks", "p", [{ kind: "review", branch: "feat", fingerprint: "r1" }])
    project.worktrees = [waiting({ status: "working" } as Partial<WorktreeView>)]
    limit.reason = undefined
    await deliver.tick()
    project.worktrees = [waiting()]
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd")).toEqual([])
  })

  it("runs gtd signal for every delivery without a fingerprint", async () => {
    const { deliver, runs } = setup(waiting())
    await deliver.deliver("p", "/w/feat", { kind: "person" })
    await deliver.deliver("p", "/w/feat", { kind: "person" })
    expect(runs.filter((r) => r[0] === "gtd")).toHaveLength(2)
  })

  it("runs gtd signal again for a delivery it failed", async () => {
    const { deliver, runs, reply } = setup(waiting())
    reply.status = 1
    await deliver.deliver("p", "/w/feat", {
      kind: "review",
      fingerprint: "r1",
    })
    reply.status = 0
    await deliver.deliver("p", "/w/feat", {
      kind: "review",
      fingerprint: "r1",
    })
    expect(runs.filter((r) => r[0] === "gtd")).toHaveLength(2)
  })

  it("runs gtd signal again for the same delivery at a new HEAD", async () => {
    const { deliver, runs, project } = setup(waiting())
    await deliver.deliver("p", "/w/feat", { kind: "review", fingerprint: "r1" })
    project.worktrees = [waiting({ head: "def" })]
    await deliver.deliver("p", "/w/feat", { kind: "review", fingerprint: "r1" })
    expect(runs.filter((r) => r[0] === "gtd")).toHaveLength(2)
  })

  it("delivers no timeout on the tick a held feed signal reaches the wait", async () => {
    const { deliver, runs, limit } = setup(
      waiting({ signal: { kinds: ["review", "timeout"], timeout: "1h" } }),
      undefined,
      0,
      60 * 60_000,
      "1 of 1 drives in use",
    )
    await deliver.fromFeed("checks", "p", [{ kind: "review", branch: "feat", fingerprint: "r1" }])
    limit.reason = undefined
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd").map((r) => r.slice(3, 4))).toEqual([["review"]])
  })

  it("delivers to a worktree no project lists", async () => {
    const { deliver, runs } = setup(waiting())
    await deliver.deliver("p", "/w/gone", {
      kind: "review",
      fingerprint: "r1",
    })
    expect(runs.filter((r) => r[0] === "gtd").map((r) => r.slice(2, 4))).toEqual([
      ["/w/gone", "review"],
    ])
  })

  it("retries a held feed signal for its own worktree, next to one with a delivered signal", async () => {
    const { deliver, runs, limit, project } = setup(
      waiting({ path: "/w/a", branch: "a", delivered: true }),
      undefined,
      0,
      0,
      "1 of 1 drives in use",
    )
    project.worktrees = [...project.worktrees, waiting({ path: "/w/b", branch: "b" })]
    await deliver.fromFeed("checks", "p", [{ kind: "review", branch: "b", fingerprint: "r1" }])
    limit.reason = undefined
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd").map((r) => r.slice(2, 4))).toEqual([
      ["/w/b", "review"],
    ])
  })

  it("keeps a held feed signal while a pause holds, and delivers it after", async () => {
    const { deliver, runs, limit, pause } = setup(
      waiting(),
      undefined,
      0,
      0,
      "1 of 1 drives in use",
    )
    await deliver.fromFeed("checks", "p", [{ kind: "review", branch: "feat", fingerprint: "r1" }])
    limit.reason = undefined
    pause.reason = "dispatch is paused in p"
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd")).toEqual([])
    pause.reason = undefined
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd").map((r) => r.slice(3, 4))).toEqual([["review"]])
  })

  it("drops a held feed signal that gtd signal fails to deliver", async () => {
    const { deliver, runs, limit, reply } = setup(
      waiting(),
      undefined,
      0,
      0,
      "1 of 1 drives in use",
    )
    await deliver.fromFeed("checks", "p", [{ kind: "review", branch: "feat", fingerprint: "r1" }])
    limit.reason = undefined
    reply.status = 1
    await deliver.tick()
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd")).toHaveLength(1)
  })

  it("drops a held feed signal once its worktree is gone", async () => {
    const { deliver, runs, limit, project } = setup(
      waiting(),
      undefined,
      0,
      0,
      "1 of 1 drives in use",
    )
    await deliver.fromFeed("checks", "p", [{ kind: "review", branch: "feat", fingerprint: "r1" }])
    project.worktrees = []
    limit.reason = undefined
    await deliver.tick()
    project.worktrees = [waiting()]
    await deliver.tick()
    expect(runs.filter((r) => r[0] === "gtd")).toEqual([])
  })
})

describe("signalCommand", () => {
  const run = async (delivery: Parameters<ReturnType<typeof signalCommand>>[1]) => {
    let argv: string[] = []
    let data: string | undefined
    await signalCommand(async (a) => {
      argv = [...a]
      const at = argv.indexOf("--data")
      if (at !== -1) data = readFileSync(argv[at + 1]!, "utf8")
      return { status: 0, stdout: "", stderr: "" }
    })("/w/feat", delivery)
    return { argv, data }
  }

  it("passes only the kind without data or a fingerprint", async () => {
    const { argv } = await run({ kind: "timeout" })
    expect(argv).toEqual(["gtd", "signal", "/w/feat", "timeout"])
  })

  it("passes the data in a file it removes afterwards, and the fingerprint", async () => {
    const { argv, data } = await run({
      kind: "review",
      fingerprint: "r1",
      data: { a: 1 },
    })
    expect(argv).toEqual([
      "gtd",
      "signal",
      "/w/feat",
      "review",
      "--data",
      expect.stringMatching(/data\.json$/),
      "--fingerprint",
      "r1",
    ])
    expect(data).toBe('{"a":1}')
    expect(existsSync(argv[5]!)).toBe(false)
  })
})

describe("signals tick with a failing driver start", () => {
  it("logs a failed start and still starts the other delivered drives and delivers timeouts", async () => {
    const { signal: _, ...rest } = waiting({ delivered: true })
    const view = (path: string) => ({ ...rest, path }) as WorktreeView
    const runs: string[][] = []
    const started: string[] = []
    const logged: string[] = []
    const exec = async (argv: readonly string[]): Promise<ExecResult> => {
      runs.push([...argv])
      if (argv[0] === "git") return { status: 0, stdout: "0\n", stderr: "" }
      return {
        status: 0,
        stdout: "gtd signal: written to .gtd/SIGNAL.json\n",
        stderr: "",
      }
    }
    const project: ProjectView = {
      id: "p",
      name: "p",
      worktrees: [
        view("/w/offline"),
        view("/w/next"),
        waiting({
          path: "/w/rest",
          signal: { kinds: ["timeout"], timeout: "1h" },
        }),
      ],
    }
    const deliver = signals({
      exec,
      signal: signalCommand(exec),
      drivers: {
        start: async (_p: string, w: string, args: readonly string[]) => {
          if (w === "/w/offline") throw new Error("space mbp: offline")
          return !!started.push(`${w} ${args.join(" ")}`)
        },
      } as unknown as Drivers,
      projects: () => [project],
      refreshDriver: async () => {},
      holds: () => undefined,
      limited: async () => undefined,
      polls: () => {},
      now: () => 60 * 60_000,
      log: (line) => void logged.push(line),
    })
    await expect(deliver.tick()).resolves.toBeUndefined()
    expect(logged).toEqual(["start the driver of /w/offline: Error: space mbp: offline\n"])
    expect(started).toEqual(["/w/next --wait", "/w/rest --wait"])
    expect(runs.find((r) => r[0] === "gtd")?.slice(2, 4)).toEqual(["/w/rest", "timeout"])
  })
})
