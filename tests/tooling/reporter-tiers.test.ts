import { describe, expect, it } from "vitest"
import { tierViolations } from "../vitest.reporter.js"

type T = [state: string, name?: string]

const mod = (project: string, tests: T[], moduleId = "a.feature") =>
  ({
    project: { name: project },
    moduleId,
    children: {
      allTests: () => tests.map(([state, name = ""]) => ({ name, result: () => ({ state }) })),
    },
  }) as never

describe("tier guard", () => {
  it("flags a tier module whose scenarios were all skipped", () => {
    expect(tierViolations([mod("e2e-live", [["skipped", "x (@live)"]])])).toHaveLength(1)
  })
  it("accepts a module that ran a scenario of its tier", () => {
    expect(tierViolations([mod("e2e-inmem", [["skipped"], ["passed", "x (@inmem)"]])])).toEqual([])
  })
  it("reads the tier among several tags", () => {
    expect(tierViolations([mod("e2e-live", [["passed", "x (@live @tarball)"]])])).toEqual([])
  })
  it("accepts a scenario of its tier that ran and failed", () => {
    expect(tierViolations([mod("e2e-live", [["failed", "x (@live)"]])])).toEqual([])
  })
  it("flags e2e-live that ran an @inmem scenario", () => {
    expect(tierViolations([mod("e2e-live", [["passed", "x (@inmem)"]])])).toHaveLength(2)
    expect(
      tierViolations([
        mod("e2e-live", [
          ["passed", "x (@live)"],
          ["passed", "y (@inmem)"],
        ]),
      ]),
    ).toHaveLength(1)
  })
  it("checks each module, not the project total", () => {
    const ok = mod("e2e-live", [["passed", "x (@live)"]], "ok.feature")
    const leaked = mod("e2e-live", [["passed", "y (@inmem)"]], "bad.feature")
    expect(tierViolations([ok, leaked]).every((v) => v.includes("bad.feature"))).toBe(true)
  })
  it("ignores other projects", () => {
    expect(tierViolations([mod("unit", [["skipped"]])])).toEqual([])
  })
})
