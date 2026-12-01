import { describe, expect, it } from "vitest"
import { compileConfig } from "./compile.js"

const FILE = "/repo/gtd.config.ts"

describe("compileConfig", () => {
  it("compiles no config export to empty settings", () => {
    expect(compileConfig(undefined, FILE)).toEqual({ diagnostics: [] })
  })

  it("reports every problem at the file, under config", () => {
    const compiled = compileConfig({ vars: {}, skills: { a: ["x"] } }, FILE)
    expect(compiled.diagnostics.map((d) => d.path)).toEqual([
      ["config", "vars"],
      ["config", "skills"],
    ])
  })
})
