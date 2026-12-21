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
