import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import { GitService, Host, NodeServices } from "../platform/index.js"
import type { GitWrite } from "../step/index.js"
import { recordExitScript, shellQuote } from "./GitScript.js"

const LOG = ".gtd/run/step#1.log"

/** The live git port's writes, in `dir`. */
const apply = (dir: string, write: GitWrite): Promise<string> =>
  Effect.runPromise(
    Effect.flatMap(GitService, (g) => g.applyWrites([write])).pipe(
      Effect.provide(GitService.Live),
      Effect.provide(Host.layer({ root: dir, home: dir, env: {} })),
      Effect.provide(NodeServices.layer),
    ),
  )

describe("shellQuote", () => {
  it.each([
    ["a newline", "gtd(agent): line one\nline two"],
    ["a backtick", "gtd(agent): `echo hi`"],
    ["a double quote", 'gtd(agent): say "hi"'],
    ["a dollar sign", "gtd(agent): $HOME expansion"],
    ["an arrow", "gtd(agent): design.product-author → design.product-answer"],
    ["a single quote", "gtd(agent): it's done"],
    ["a command substitution", "$(touch PWNED_MARKER)"],
    ["a semicolon-chained command", "host; touch PWNED_MARKER"],
  ])("round-trips a message containing %s", (_label, s) => {
    const out = execFileSync("bash", ["-c", `printf %s ${shellQuote(s)}`], {
      encoding: "utf8",
    })
    expect(out).toBe(s)
  })

  // 500 samples through 500 bash spawns starved the 30s test timeout whenever
  // the suite ran under `npm test`'s parallel task load. The property is unchanged;
  // all samples now round-trip through a SINGLE bash, NUL-delimited on the way
  // back out (NUL is filtered from the inputs, so it can't collide).
  it("round-trips arbitrary strings — including newlines and non-ASCII — through a real bash printf", async () => {
    const samples = fc.sample(
      // `unit: "binary"` covers the full Unicode code-point range (control
      // chars, newlines, non-ASCII) in one code point per unit, unlike the
      // default `"grapheme-ascii"` unit fast-check 4.8 otherwise samples,
      // which never produces a newline or a non-ASCII byte. NUL can't
      // survive an argv round-trip (bash/exec truncate at the first NUL),
      // so it's filtered out here deliberately rather than left to chance.
      fc.string({ unit: "binary" }).filter((s) => !s.includes("\0")),
      500,
    )
    const script = samples.map((s) => `printf '%s\\0' ${shellQuote(s)}`).join("\n")
    const out = execFileSync("bash", ["-c", script], { encoding: "utf8" })
    expect(out.split("\0").slice(0, -1)).toEqual(samples)
  })
})

describe("a run step's exit code", () => {
  const sh = (cwd: string, script: string) =>
    spawnSync("sh", ["-c", script], { cwd, encoding: "utf8" })
  const repo = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-exit-"))
    execFileSync("git", ["init", "-q"], { cwd: dir })
    execFileSync("git", ["config", "user.email", "a@b.c"], { cwd: dir })
    execFileSync("git", ["config", "user.name", "n"], { cwd: dir })
    return dir
  }
  const landed = (dir: string): string =>
    execFileSync("git", ["log", "-1", "--format=%B"], {
      cwd: dir,
      encoding: "utf8",
    })
  const land = (dir: string) =>
    apply(dir, { kind: "commitAll", message: "gtd(check): a → b", exit: true })
  const ship = (
    branch: string,
    parent: string,
    shipMessage: string,
    message: string,
  ): GitWrite => ({
    kind: "ship",
    branch,
    parent,
    shipMessage,
    message,
    historyRef: "refs/gtd/history/x",
  })

  it("lands a failing body's exit code as a Gtd-Exit trailer", async () => {
    const dir = repo()
    expect(sh(dir, recordExitScript("exit 3", LOG)).status).toBe(3)
    await land(dir)
    expect(landed(dir)).toContain("Gtd-Exit: 3")
  })

  it("lands a passing body's exit code, and none without a body", async () => {
    const dir = repo()
    sh(dir, recordExitScript("true", LOG))
    await land(dir)
    expect(landed(dir)).toContain("Gtd-Exit: 0")
    await land(dir)
    expect(landed(dir)).not.toContain("Gtd-Exit")
  })

  it("commits the merged output in the landing, and the next landing's tree has no log", async () => {
    const dir = repo()
    sh(dir, recordExitScript("echo out1\necho err1 >&2\necho out2\nexit 4", LOG))
    await land(dir)
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" })
    expect(git("show", `HEAD:${LOG}`)).toBe("out1\nerr1\nout2\n")
    expect(landed(dir)).toContain("Gtd-Exit: 4")
    await apply(dir, { kind: "commitAll", message: "gtd(agent): next" })
    expect(git("ls-tree", "-r", "--name-only", "HEAD")).not.toContain(".gtd/run")
    expect(existsSync(join(dir, LOG))).toBe(false)
  })

  it("commits gtd's own files even where the project's .gitignore covers them", async () => {
    const git = (dir: string, ...a: string[]) =>
      execFileSync("git", a, { cwd: dir, encoding: "utf8" })
    const ignoring = (): string => {
      const dir = repo()
      writeFileSync(join(dir, ".gitignore"), "*.log\n*.gtdpin\n")
      return dir
    }

    const run = ignoring()
    sh(run, recordExitScript("echo shipped", LOG))
    await land(run)
    expect(git(run, "show", `HEAD:${LOG}`)).toBe("shipped\n")

    const ship_ = ignoring()
    git(ship_, "commit", "-q", "--allow-empty", "-m", "base")
    git(ship_, "branch", "target")
    const parent = git(ship_, "rev-parse", "target").trim()
    sh(ship_, "mkdir .gtd && echo pin > .gtd/process.gtdpin")
    await apply(ship_, ship("target", parent, "shipped", "gtd(check): a → b"))
    expect(git(ship_, "show", "HEAD:.gtd/process.gtdpin")).toBe("pin\n")

    const pin = ignoring()
    sh(pin, "mkdir .gtd && echo pin > .gtd/process.gtdpin")
    await apply(pin, { kind: "commitPath", path: ".gtd/process.gtdpin", message: "gtd: pin" })
    expect(git(pin, "show", "HEAD:.gtd/process.gtdpin")).toBe("pin\n")
  })

  it("leaves no log in the tree or on disk after any landing kind that follows the run's", async () => {
    const git = (dir: string, ...a: string[]) =>
      execFileSync("git", a, { cwd: dir, encoding: "utf8" })
    const landings: Record<string, GitWrite> = {
      path: { kind: "commitPath", path: "pin.txt", message: "gtd: unpin" },
      clean: { kind: "commitClean", message: "gtd: approve" },
    }
    for (const [kind, write] of Object.entries(landings)) {
      const dir = repo()
      sh(dir, recordExitScript("echo out", LOG))
      await land(dir)
      if (kind !== "clean") writeFileSync(join(dir, "pin.txt"), "pin")
      await apply(dir, write)
      expect(git(dir, "ls-tree", "-r", "--name-only", "HEAD"), kind).not.toContain(".gtd/run")
      expect(existsSync(join(dir, LOG)), kind).toBe(false)
    }
  })

  it("lands a ship with the recorded exit code, or 0 without a body, as a merge of the ship", async () => {
    for (const [body, code] of [
      ["exit 5", "5"],
      [undefined, "0"],
    ] as const) {
      const dir = repo()
      const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim()
      git("commit", "-q", "--allow-empty", "-m", "base")
      git("branch", "target")
      const parent = git("rev-parse", "target")
      git("commit", "-q", "--allow-empty", "-m", "work")
      if (body !== undefined) sh(dir, recordExitScript(body, LOG))
      await apply(dir, ship("target", parent, "shipped", "gtd(check): a → b"))
      expect(landed(dir)).toContain(`Gtd-Exit: ${code}`)
      expect(landed(dir)).not.toContain("Gtd-Shipped")
      expect(git("rev-parse", "HEAD^2")).toBe(git("rev-parse", "target"))
    }
  })

  it("records the exit code of a body that changes directory", async () => {
    const dir = repo()
    execFileSync("mkdir", ["sub"], { cwd: dir })
    sh(dir, recordExitScript("cd sub\nexit 6", LOG))
    await land(dir)
    expect(landed(dir)).toContain("Gtd-Exit: 6")
  })
})
