import { Effect, Exit } from "effect"
import { describe, expect, it } from "vitest"
import { CommandRunner } from "../platform/index.js"
import { WIRE_SCHEMA } from "../wire/index.js"
import { performScript, type JsonMode } from "./Output.js"

const run = (json: JsonMode, script: string, ran = { status: 0, output: "gtd: ok\n" }) => {
  let written = ""
  const out = { write: (chunk: string | Uint8Array) => (written += String(chunk)), flush: () => {} }
  const scripts: string[] = []
  const runner = CommandRunner.layer((command) => {
    scripts.push(command)
    return Effect.succeed(ran)
  })
  const exit = Effect.runSyncExit(performScript(json, out, script).pipe(Effect.provide(runner)))
  return { exit, written, scripts }
}

describe("performScript", () => {
  it("runs the script and prints what it reported", () => {
    const done = run({ kind: "off" }, "git reset\n")
    expect(done.scripts).toEqual(["git reset\n"])
    expect(done.written).toBe("gtd: ok\n")
  })

  it("--json prints { schema, outcome }, and no script", () => {
    expect(JSON.parse(run({ kind: "document" }, "git reset\n").written)).toEqual({
      schema: WIRE_SCHEMA,
      outcome: "gtd: ok\n",
    })
  })

  it("--json=<path> prints one field; an unknown path fails", () => {
    expect(run({ kind: "select", path: "schema" }, "x").written).toBe(`${WIRE_SCHEMA}\n`)
    expect(Exit.isFailure(run({ kind: "select", path: "nope" }, "x").exit)).toBe(true)
  })

  it("fails with what the script printed when it exits non-zero", () => {
    const done = run({ kind: "off" }, "x", { status: 1, output: "fatal: nope\n" })
    expect(Exit.isFailure(done.exit)).toBe(true)
    expect(done.written).toBe("")
  })
})
