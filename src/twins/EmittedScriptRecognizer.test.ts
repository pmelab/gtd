import { describe, expect, it } from "vitest"
import { applyEmittedScript } from "./EmittedScriptRecognizer.js"
import { InMemRepo, type ScriptedCommand } from "./index.js"

const snapshot = (repo: InMemRepo) => ({
  head: repo.resolveRef("HEAD"),
  message: repo.lastCommitMessage(),
  status: repo.statusPorcelain(),
  files: repo.pathsUnder("").map((path) => [path, repo.readFile(path)]),
})

const NO_COMMANDS: ReadonlyMap<string, ScriptedCommand> = new Map()

describe("applyEmittedScript — the scripted-command table", () => {
  it("an 'exit' hit with status 0 continues", () => {
    const repo = new InMemRepo()
    repo.writeFile("a.txt", "1")
    const commands: ReadonlyMap<string, ScriptedCommand> = new Map([
      ["./run-check.sh", { kind: "exit", status: 0, output: "ok" }],
    ])

    const result = applyEmittedScript(repo, commands, "./run-check.sh")

    expect(result).toMatchObject({ ok: true })
  })

  it("an 'exit' hit with a non-zero status fails the script", () => {
    const repo = new InMemRepo()
    const commands: ReadonlyMap<string, ScriptedCommand> = new Map([
      ["./run-check.sh", { kind: "exit", status: 1, output: "boom" }],
    ])

    const result = applyEmittedScript(repo, commands, "./run-check.sh")

    expect(result).toMatchObject({ ok: false, status: 1, output: "boom\n" })
  })

  it("a 'rewrite' hit mutates the repo's file", () => {
    const repo = new InMemRepo()
    repo.writeFile("FEEDBACK.md", "old")
    const commands: ReadonlyMap<string, ScriptedCommand> = new Map([
      ["./format-feedback.sh", { kind: "rewrite", file: "FEEDBACK.md", content: "new" }],
    ])

    const result = applyEmittedScript(repo, commands, "./format-feedback.sh")

    expect(result).toMatchObject({ ok: true })
    expect(repo.readFile("FEEDBACK.md")).toBe("new")
  })
})

describe("applyEmittedScript — unrecognized blocks fail loudly", () => {
  it("names the offending line in the error and applies nothing", () => {
    const repo = new InMemRepo()
    repo.writeFile("a.txt", "1")
    const before = snapshot(repo)

    const result = applyEmittedScript(repo, NO_COMMANDS, "curl -X POST https://example.com/hook")

    expect(result.ok).toBe(false)
    expect(result.error).toContain("curl -X POST https://example.com/hook")
    expect(snapshot(repo)).toEqual(before)
  })

  it("a git write is no script: the git port makes it", () => {
    const repo = new InMemRepo()
    repo.writeFile("a.txt", "1")
    const before = snapshot(repo)

    const result = applyEmittedScript(repo, NO_COMMANDS, "git add -A\ngit commit -m 'x'")

    expect(result.error).toContain("unrecognized script block: git add -A")
    expect(snapshot(repo)).toEqual(before)
  })
})
