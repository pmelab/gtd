import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { PaneStatus } from "../workspace/index.js"
import { driverPanes, drivers } from "./index.js"
import type { LinkReport } from "./Links.js"

describe("drivers start", () => {
  it("starts no second driver while one is known to run, and reports it started", async () => {
    const alive: PaneStatus = {
      record: undefined,
      alive: true,
      busy: false,
      exit: null,
    }
    const runs: string[] = []
    const driverRuns = drivers(
      {
        run: async () => {
          runs.push("run")
          return `tab${runs.length}`
        },
        status: async () => alive,
        close: async () => {},
      },
      driverPanes(mkdtempSync(join(tmpdir(), "gtd-drivers-"))),
    )
    expect(await driverRuns.start("p", "/w", [])).toBe(true)
    expect(await driverRuns.start("p", "/w", [])).toBe(true)
    expect(runs).toEqual(["run"])
    expect(driverRuns.panes("/w")).toEqual(["tab1"])
  })
})

describe("drivers state", () => {
  const setup = () => {
    const statuses = new Map<string, PaneStatus | "unknown">()
    const runs: string[] = []
    const reads: string[] = []
    const panes = driverPanes(mkdtempSync(join(tmpdir(), "gtd-drivers-")))
    // A driver an earlier supervisor started.
    panes.set("/w", "tab1")
    const driverRuns = drivers(
      {
        run: async () => {
          runs.push(`tab${runs.length + 2}`)
          return runs.at(-1)!
        },
        status: async (handle) => {
          reads.push(handle)
          const s = statuses.get(handle)
          if (s === "unknown") throw new Error("host offline")
          return s
        },
        close: async () => {},
      },
      panes,
    )
    return { statuses, runs, reads, panes, driverRuns }
  }
  const lost: PaneStatus = {
    record: undefined,
    alive: false,
    busy: false,
    exit: { code: 1 },
  }
  const alive: PaneStatus = {
    record: undefined,
    alive: true,
    busy: false,
    exit: null,
  }

  it("keeps the driver the terminal could not tell of over a second one that lost its lock", async () => {
    const { statuses, runs, driverRuns } = setup()
    statuses.set("tab1", "unknown")
    statuses.set("tab2", lost)
    await driverRuns.start("p", "/w", ["--wait"])
    expect(runs).toEqual(["tab2"])
    expect(driverRuns.pane("/w")).toBe("tab1")
    expect(await driverRuns.state("/w")).toEqual({ kind: "unknown" })
    const working: PaneStatus = { ...alive, record: { state: "working" } }
    statuses.set("tab1", working)
    expect(await driverRuns.state("/w")).toEqual({
      kind: "pane",
      pane: working,
    })
  })

  it("reads the second driver once the one the terminal could not tell of is gone", async () => {
    const { statuses, driverRuns } = setup()
    statuses.set("tab1", "unknown")
    statuses.set("tab2", alive)
    await driverRuns.start("p", "/w", ["--wait"])
    expect(await driverRuns.state("/w")).toEqual({ kind: "pane", pane: alive })
    const working: PaneStatus = { ...alive, record: { state: "working" } }
    statuses.set("tab1", working)
    expect(await driverRuns.state("/w")).toEqual({
      kind: "pane",
      pane: working,
    })
    statuses.delete("tab1")
    expect(await driverRuns.state("/w")).toEqual({ kind: "pane", pane: alive })
  })

  it("drops the older ended panes once a newer driver runs, and reads them no more", async () => {
    const { statuses, panes, reads, driverRuns } = setup()
    panes.set("/w", "tab2")
    panes.set("/w", "tab3")
    statuses.set("tab1", lost)
    statuses.set("tab2", "unknown")
    statuses.set("tab3", alive)
    expect(await driverRuns.state("/w")).toEqual({ kind: "pane", pane: alive })
    expect(driverRuns.panes("/w")).toEqual(["tab2", "tab3"])
    statuses.delete("tab2")
    await driverRuns.state("/w")
    expect(driverRuns.panes("/w")).toEqual(["tab3"])
    reads.splice(0)
    await driverRuns.state("/w")
    expect(reads).toEqual(["tab3"])
  })

  it("keeps the crash of the second driver once the one the terminal could not tell of is gone", async () => {
    const { statuses, driverRuns } = setup()
    statuses.set("tab1", "unknown")
    statuses.set("tab2", alive)
    await driverRuns.start("p", "/w", ["--wait"])
    statuses.delete("tab1")
    expect(await driverRuns.state("/w")).toEqual({ kind: "pane", pane: alive })
    statuses.set("tab2", lost)
    expect(await driverRuns.state("/w")).toEqual({ kind: "pane", pane: lost })
  })

  it("points the jump at the driver the state follows", async () => {
    const { statuses, driverRuns } = setup()
    statuses.set("tab1", "unknown")
    statuses.set("tab2", alive)
    await driverRuns.start("p", "/w", ["--wait"])
    await driverRuns.state("/w")
    expect(driverRuns.pane("/w")).toBe("tab2")
    statuses.set("tab1", { ...alive, record: { state: "working" } })
    await driverRuns.state("/w")
    expect(driverRuns.pane("/w")).toBe("tab1")
    statuses.delete("tab1")
    statuses.set("tab2", lost)
    await driverRuns.state("/w")
    expect(driverRuns.pane("/w")).toBe("tab2")
  })

  it("points the jump at the new driver once the followed one is closed", async () => {
    const { statuses, driverRuns } = setup()
    statuses.set("tab1", lost)
    await driverRuns.state("/w")
    expect(driverRuns.pane("/w")).toBe("tab1")
    await driverRuns.start("p", "/w", [])
    expect(driverRuns.pane("/w")).toBe("tab2")
  })
})

describe("drivers state of a connected driver", () => {
  const blocked = { state: "blocked", title: "gate" }
  const setup = (report: LinkReport, pane: PaneStatus["record"]) => {
    const reads: string[] = []
    const lines: string[] = []
    const panes = driverPanes(mkdtempSync(join(tmpdir(), "gtd-drivers-")))
    panes.set("/w", "tab1")
    const driverRuns = drivers(
      {
        run: async () => "tab2",
        status: async (handle) => {
          reads.push(handle)
          return { record: pane, alive: true, busy: false, exit: null }
        },
        close: async () => {},
      },
      panes,
      { path: "", status: () => report, ready: async () => {}, release: () => {} },
      undefined,
      (line) => lines.push(line),
    )
    const record = async (head?: string) => {
      const state = await driverRuns.state("/w", head)
      return state.kind === "pane" ? state.pane.record : state.kind
    }
    return { reads, lines, record }
  }

  it("takes a gate at HEAD from the connection, without a read of the pane", async () => {
    const { reads, record } = setup(
      { record: blocked, phase: "gate", commit: "new" },
      { state: "working" },
    )
    expect(await record("new")).toEqual(blocked)
    expect(await record()).toEqual(blocked)
    expect(reads).toEqual([])
  })

  it("reads the pane when the gate is at another commit, or the driver works", async () => {
    const working = { state: "working", title: "implement" }
    for (const report of [
      { record: blocked, phase: "gate", commit: "old" },
      { record: blocked, phase: "working", commit: "new" },
    ] as const)
      expect(await setup(report, working).record("new")).toEqual(working)
  })

  it("keeps an approval request that the pane still shows", async () => {
    const approval = { state: "blocked", kind: "permission" }
    const { record } = setup({ record: blocked, phase: "gate", commit: "old" }, approval)
    expect(await record("new")).toEqual(approval)
  })

  it("has no record when the pane has none either", async () => {
    const { record } = setup({ record: blocked, phase: "gate", commit: "old" }, undefined)
    expect(await record("new")).toBeUndefined()
  })

  it("logs once which source said blocked, with its phase and commit", async () => {
    const { lines, record } = setup(
      { record: blocked, phase: "gate", commit: "old" },
      { state: "working" },
    )
    await record("new")
    await record("new")
    await record("old")
    expect(lines).toEqual([
      "driver /w: blocked at HEAD new, from the link (phase gate, commit old): out of date, the pane says working\n",
      "driver /w: blocked at HEAD old, from the link (phase gate, commit old)\n",
    ])
  })
})
