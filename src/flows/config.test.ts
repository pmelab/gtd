import { describe, expect, it } from "vitest"
import { configProblems, defineConfig } from "./config.js"

describe("defineConfig", () => {
  it("returns a valid config as given", () => {
    const config = { historyRemote: "origin" }
    expect(defineConfig(config)).toBe(config)
  })

  it("rejects a removed key at type level and at runtime", () => {
    // @ts-expect-error -- `vars` is no `gtd.config.ts` setting
    expect(() => defineConfig({ vars: { testCommand: "npm test" } })).toThrow(
      "config.vars: is not a known key",
    )
  })

  it("rejects the removed `skills` and `access` keys, saying why", () => {
    expect(configProblems({ skills: {}, access: {} })).toEqual([
      {
        path: ["skills"],
        message: "was removed: skills belong to the environment, not to gtd",
      },
      {
        path: ["access"],
        message:
          "was removed: gtd enforces no access control — see docs/adr/0025-gtd-enforces-no-access-control.md",
      },
    ])
  })

  it("says what replaced `modes` and `ui`", () => {
    expect(configProblems({ modes: {}, ui: { port: 8443 } })).toEqual([
      {
        path: ["modes"],
        message: "was removed: every steering file is a widget document gtd checks itself",
      },
      {
        path: ["ui"],
        message:
          "was removed: only `gtd workspace` serves gate pages, at /<project>/<worktree>/gate — see docs/adr/0017-gate-pages-only-in-the-workspace.md",
      },
    ])
  })
})

describe("configProblems", () => {
  it("rejects a config that is no object", () => {
    expect(configProblems([])).toEqual([{ path: [], message: "must be an object" }])
  })
})
