import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Effect, Exit } from "effect"
import { GitService, Host, NodeServices } from "../platform/index.js"
import type { GitWrite } from "../step/index.js"
import { InMemRepo, gitTestLayer, gitTiers, type GitTier, type ScriptedCommand } from "./index.js"

// Every case runs through real `sh` and through `applyEmittedScript`. A command
// a case runs is declared for the in-memory twin; Live runs it for real, so a
// declaration that lies fails here.
const FILE = ".gtd/a.md"
const COPY = `cp '${FILE}' copy.md`

const commands = new Map<string, ScriptedCommand>([
  [COPY, { kind: "rewrite", file: "copy.md", content: "a\n" }],
  ["false", { kind: "exit", status: 1, output: "" }],
])

for (const makeTier of gitTiers) {
  describe(`emitted scripts [${makeTier().name}]`, () => {
    let t: GitTier
    const run = (text: string) => t.runScript(text, commands)
    const read = (path: string) =>
      t.observe.existsPath(path) ? t.observe.readWorktreeFile(path) : undefined

    beforeEach(() => {
      t = makeTier()
    })

    afterEach(() => {
      t.dispose()
    })

    it("stops at the first failing step, with its status", () => {
      t.seed.writeFile(FILE, "a\n")
      const result = run(`set -eu\n\nfalse\n\n${COPY}`)
      expect(result).toMatchObject({ ok: false, status: 1 })
      expect(read("copy.md")).toBeUndefined()
    })

    it("a mkdir + printf write lands one line per token, whatever the token holds", () => {
      const lines = String.raw`mkdir -p .gtd/packages
printf '%s\n' 'a' '' 'it'\''s' '100%' '-x' 'a\b' '.gtd/packages/00-x.md' > '.gtd/packages/00-x.md'`
      expect(run(lines).ok).toBe(true)
      expect(read(".gtd/packages/00-x.md")).toBe(
        "a\n\nit's\n100%\n-x\na\\b\n.gtd/packages/00-x.md\n",
      )
    })
  })
}

describe("a busy git lock", () => {
  const land: GitWrite = { kind: "commitAll", message: "gtd: land" }

  const liveRepo = () => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-lock-"))
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir })
    git("init", "-q")
    git("config", "user.email", "a@b.c")
    git("config", "user.name", "t")
    git("commit", "-q", "--allow-empty", "-m", "init")
    writeFileSync(join(dir, "a.txt"), "a\n")
    writeFileSync(join(dir, ".git", "index.lock"), "")
    return dir
  }
  const applyLive = (dir: string) =>
    Effect.runPromiseExit(
      Effect.flatMap(GitService, (g) => g.applyWrites([land])).pipe(
        Effect.provide(GitService.Live),
        Effect.provide(Host.layer({ root: dir, home: dir, env: {} })),
        Effect.provide(NodeServices.layer),
      ),
    )
  const message = (exit: Exit.Exit<string, Error>): string =>
    Exit.isSuccess(exit) ? exit.value : String(Cause.squash(exit.cause))

  it("is retried until released, tracing each retry", async () => {
    const dir = liveRepo()
    try {
      const release = setTimeout(() => rmSync(join(dir, ".git", "index.lock")), 3000)
      const exit = await applyLive(dir)
      clearTimeout(release)
      expect(Exit.isSuccess(exit)).toBe(true)
      const retries = message(exit)
        .split("\n")
        .filter((l) => l.startsWith("gtd: git lock busy"))
      expect(retries.map((l) => l.replace(/busy: .*index\.lock,/, "busy:"))).toEqual([
        "gtd: git lock busy: retry 2 of 5",
        "gtd: git lock busy: retry 3 of 5",
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20_000)

  it("fails with git's own error when it meets it through all five tries", async () => {
    const dir = liveRepo()
    try {
      const exit = await applyLive(dir)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(message(exit)).toContain("File exists")
      expect(message(exit)).toContain("retry 5 of 5")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20_000)

  it("does not retry lock text that a hook printed", async () => {
    const dir = liveRepo()
    try {
      rmSync(join(dir, ".git", "index.lock"))
      writeFileSync(
        join(dir, ".git", "hooks", "pre-commit"),
        "#!/bin/sh\necho \"hook: Unable to create '/x/index.lock': File exists\" >&2\nexit 1\n",
        { mode: 0o755 },
      )
      const exit = await applyLive(dir)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(message(exit)).not.toContain("retry")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const applyTwin = (failures: number) => {
    const repo = new InMemRepo()
    repo.busyLock = { path: ".git/index.lock", failures }
    return Effect.runSyncExit(
      Effect.flatMap(GitService, (g) => g.applyWrites([land])).pipe(
        Effect.provide(gitTestLayer(repo)),
      ),
    )
  }

  it("is retried by the twin until released", () => {
    const exit = applyTwin(2)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(message(exit)).toBe(
      "gtd: git lock busy: .git/index.lock, retry 2 of 5\n" +
        "gtd: git lock busy: .git/index.lock, retry 3 of 5\n",
    )
  })

  it("fails in the twin when it never releases", () => {
    const exit = applyTwin(5)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(message(exit)).toContain("Unable to create '.git/index.lock': File exists")
  })
})
