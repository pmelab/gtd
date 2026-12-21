import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { PaneStatus } from "../workspace/index.js"
import { driverPanes, drivers } from "./index.js"

describe("drivers start", () => {
  it("starts no second driver while one is known to run, and reports it started", async () => {
    const alive: PaneStatus = { record: undefined, alive: true, busy: false, exit: null }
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
          const s = statuses.get(handle)
          if (s === "unknown") throw new Error("host offline")
          return s
        },
        close: async () => {},
      },
      panes,
    )
    return { statuses, runs, driverRuns }
  }
  const lost: PaneStatus = { record: undefined, alive: false, busy: false, exit: { code: 1 } }
  const alive: PaneStatus = { record: undefined, alive: true, busy: false, exit: null }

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
    expect(await driverRuns.state("/w")).toEqual({ kind: "pane", pane: working })
  })

  it("reads the second driver once the one the terminal could not tell of is gone", async () => {
    const { statuses, driverRuns } = setup()
    statuses.set("tab1", "unknown")
    statuses.set("tab2", alive)
    await driverRuns.start("p", "/w", ["--wait"])
    expect(await driverRuns.state("/w")).toEqual({ kind: "pane", pane: alive })
    const working: PaneStatus = { ...alive, record: { state: "working" } }
    statuses.set("tab1", working)
    expect(await driverRuns.state("/w")).toEqual({ kind: "pane", pane: working })
    statuses.delete("tab1")
    expect(await driverRuns.state("/w")).toEqual({ kind: "pane", pane: alive })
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
