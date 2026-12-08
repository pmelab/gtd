import { Effect, Exit, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { CommandRunner, RepoFiles } from "../platform/index.js"
import type { LandStep } from "../step/index.js"
import { gitTestLayer, InMemRepo, makeInMemoryRepoFilesOps } from "../twins/index.js"
import { WIRE_SCHEMA } from "../wire/index.js"
import { performSteps, type JsonMode } from "./Output.js"

const setup = (ran = { status: 0, output: "" }) => {
  const repo = new InMemRepo()
  repo.writeFile("readme.txt", "hello")
  repo.seedCommit("init")
  const scripts: string[] = []
  const layer = Layer.mergeAll(
    gitTestLayer(repo),
    Layer.succeed(RepoFiles, makeInMemoryRepoFilesOps(repo, "/repo")),
    CommandRunner.layer((command) => {
      scripts.push(command)
      return Effect.succeed(ran)
    }),
  )
  const run = (json: JsonMode, steps: ReadonlyArray<LandStep>) => {
    let written = ""
    const out = {
      write: (chunk: string | Uint8Array) => (written += String(chunk)),
      flush: () => {},
    }
    const exit = Effect.runSyncExit(performSteps(json, out, steps).pipe(Effect.provide(layer)))
    return { exit, written }
  }
  return { repo, scripts, run }
}

const commit: LandStep = { kind: "gitWrite", write: { kind: "commitAll", message: "gtd: x" } }
const transition: LandStep = {
  kind: "outcome",
  outcome: { kind: "transition", from: "idle", to: "working" },
}

describe("performSteps", () => {
  it("makes the git write through the git port and prints the outcome", () => {
    const { repo, scripts, run } = setup()
    repo.writeFile("new.txt", "new")
    const done = run({ kind: "off" }, [commit, transition])
    expect(repo.lastCommitSubject()).toBe("gtd: x")
    expect(scripts).toEqual([])
    expect(done.written).toBe("-> idle → working\n")
  })

  it("runs a shell step and prints what it printed", () => {
    const { scripts, run } = setup({ status: 0, output: "pinned\n" })
    expect(run({ kind: "off" }, [{ kind: "shell", script: "rm -f -- x" }]).written).toBe("pinned\n")
    expect(scripts).toEqual(["rm -f -- x"])
  })

  it("--json prints { schema, outcome }", () => {
    const { run } = setup()
    expect(JSON.parse(run({ kind: "document" }, [transition]).written)).toEqual({
      schema: WIRE_SCHEMA,
      outcome: "-> idle → working\n",
    })
  })

  it("--json=<path> prints one field; an unknown path fails before any write", () => {
    const { repo, run } = setup()
    expect(run({ kind: "select", path: "schema" }, []).written).toBe(`${WIRE_SCHEMA}\n`)
    const head = repo.resolveRef("HEAD")
    expect(Exit.isFailure(run({ kind: "select", path: "nope" }, [commit]).exit)).toBe(true)
    expect(repo.resolveRef("HEAD")).toBe(head)
  })

  it("a failing step fails with what was printed so far, and later steps never run", () => {
    const { repo, run } = setup()
    repo.hookRejection = "lint failed"
    const done = run({ kind: "off" }, [transition, commit, { kind: "shell", script: "never" }])
    expect(Exit.isFailure(done.exit)).toBe(true)
    if (Exit.isFailure(done.exit)) {
      expect(String(done.exit.cause)).toContain("-> idle → working\nlint failed")
    }
    expect(done.written).toBe("")
  })
  it("a format step rewrites the steering file in its canonical form", () => {
    const { repo, run } = setup()
    repo.writeFile(".gtd/a.md", "One\nparagraph.\n")
    run({ kind: "off" }, [{ kind: "format", file: ".gtd/a.md" }])
    expect(repo.readFile(".gtd/a.md")).toBe("One paragraph.\n")
  })
})
