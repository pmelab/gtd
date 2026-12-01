import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import {
  commitAll,
  commitAsIs,
  commitClean,
  commitPath,
  deleteRef,
  discardPending,
  fetchHistoryRefs,
  hardResetTo,
  keepTurn,
  mixedResetTo,
  pathspec,
  recordExitScript,
  ScriptSurface,
  shellQuote,
  shipCommit,
  softResetTo,
  updateRef,
} from "./GitScript.js"
import type { LandStep } from "../step/index.js"

const runBashCheckSyntax = (script: string): number => {
  try {
    execFileSync("bash", ["-n"], { input: script })
    return 0
  } catch (error) {
    return (error as { status?: number }).status ?? 1
  }
}

/**
 * A fake `git` on `PATH` that behaves per invocation count (tracked in a
 * counter file), so a script's real retry/discrimination logic can be
 * exercised against real bash without a real repo. `firstBehavior`/
 * `secondBehavior` are shell snippets run in place of the real command.
 */
const withFakeGit = (
  firstBehavior: string,
  secondBehavior = `exit 0`,
): { readonly binDir: string; readonly counterFile: string } => {
  const binDir = mkdtempSync(join(tmpdir(), "gitscript-fakebin-"))
  const counterFile = join(binDir, "count")
  const gitPath = join(binDir, "git")
  writeFileSync(
    gitPath,
    [
      "#!/bin/bash",
      `count=$(( $(cat '${counterFile}' 2>/dev/null || echo 0) + 1 ))`,
      `echo "$count" > '${counterFile}'`,
      `if [ "$count" -eq 1 ]; then`,
      `  ${firstBehavior}`,
      `else`,
      `  ${secondBehavior}`,
      `fi`,
    ].join("\n"),
    { mode: 0o755 },
  )
  chmodSync(gitPath, 0o755)
  return { binDir, counterFile }
}

const runWithFakeGit = (script: string, binDir: string): { status: number | null } =>
  spawnSync("sh", ["-c", script], {
    env: { ...process.env, PATH: `${binDir}:${process.env["PATH"]}` },
    encoding: "utf8",
  })

const allBuilders: ReadonlyArray<[string, string]> = [
  ["commitAll", commitAll("gtd(agent): working")],
  ["commitAsIs", commitAsIs("gtd(agent): working")],
  ["commitClean", commitClean("gtd(human): gate → again")],
  ["softResetTo", softResetTo("HEAD~1")],
  ["mixedResetTo", mixedResetTo("HEAD~1")],
  ["hardResetTo", hardResetTo("HEAD~1")],
  ["discardPending", discardPending()],
  ["updateRef", updateRef("refs/worktree/gtd/review-head", "abc123")],
  ["keepTurn", keepTurn("refs/gtd/kept/abc/build.naive", "gtd(agent): it's done\n\nGtd-Format: 1")],
  ["deleteRef", deleteRef("refs/worktree/gtd/review-head")],
]

const LOG = ".gtd/run/step#1.log"

describe("commitAll", () => {
  it("stages everything then commits with --allow-empty, retrying without hooks", () => {
    const script = commitAll("gtd(agent): working")
    expect(script).toContain("git add -A")
    expect(script).toContain("git commit --allow-empty -m 'gtd(agent): working'")
    expect(script).toContain("--no-verify")
  })

  it("short-circuits: a failed git add never reaches the commit", () => {
    const { binDir, counterFile } = withFakeGit(`exit 1`)
    const result = runWithFakeGit(commitAll("msg"), binDir)
    expect(result.status).not.toBe(0)
    expect(execFileSync("cat", [counterFile], { encoding: "utf8" }).trim()).toBe("1")
  })
})

describe("commitAsIs", () => {
  it("commits the staged index as-is with --allow-empty, without an add", () => {
    const script = commitAsIs("gtd(agent): working")
    expect(script).not.toContain("git add -A")
    expect(script).toContain("git commit --allow-empty -m 'gtd(agent): working'")
    expect(script).toContain("--no-verify")
  })
})

describe("commitClean", () => {
  const logGit = (body: string): { binDir: string; log: string } => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-log-git-"))
    const log = join(dir, "log")
    const gitPath = join(dir, "git")
    writeFileSync(gitPath, `#!/bin/sh\necho "$*" >> '${log}'\n${body}\n`)
    chmodSync(gitPath, 0o755)
    return { binDir: dir, log }
  }
  const readLog = (log: string): string[] =>
    execFileSync("cat", [log], { encoding: "utf8" }).trim().split("\n")
  const cases = `case "$1" in
  rev-parse) echo head0 ;;
  status) ;;
  config) echo \${GTD_CFG:-false} ;;
  commit-tree) echo commit0 ;;
esac`

  it("a dirty tree exits 1 before any commit", () => {
    const { binDir, counterFile } = withFakeGit(`echo head0`, `echo " M a.txt"`)
    const result = runWithFakeGit(commitClean("msg"), binDir)
    expect(result.status).toBe(1)
    expect(execFileSync("cat", [counterFile], { encoding: "utf8" }).trim()).toBe("2")
  })

  it("a refused update-ref (HEAD moved) exits 1; the write is guarded by the pinned HEAD", () => {
    const { binDir, log } = logGit(`${cases}\nif [ "$1" = update-ref ]; then exit 1; fi`)
    const result = runWithFakeGit(commitClean("msg"), binDir)
    expect(result.status).toBe(1)
    const lines = readLog(log)
    expect(lines[lines.length - 1]).toBe("update-ref -m commit: msg HEAD commit0 head0")
  })
})

describe("commitAllowEmpty retry discrimination (via commitAsIs)", () => {
  it("retries without hooks on the hook's own empty-git-commit rejection", () => {
    const { binDir, counterFile } = withFakeGit(
      `echo "fatal: rejecting an empty git commit" >&2; exit 1`,
      `case "$*" in *--no-verify*) exit 0 ;; *) exit 1 ;; esac`,
    )
    const result = runWithFakeGit(commitAsIs("msg"), binDir)
    expect(result.status).toBe(0)
    expect(execFileSync("cat", [counterFile], { encoding: "utf8" }).trim()).toBe("2")
  })

  it("does NOT retry — and stays failed — on a non-hook commit failure", () => {
    const { binDir, counterFile } = withFakeGit(`echo "some other failure" >&2; exit 1`)
    const result = runWithFakeGit(commitAsIs("msg"), binDir)
    expect(result.status).not.toBe(0)
    expect(execFileSync("cat", [counterFile], { encoding: "utf8" }).trim()).toBe("1")
  })
})

describe("softResetTo", () => {
  it("emits git reset --soft <ref>", () => {
    expect(softResetTo("HEAD~1")).toBe("git reset --soft 'HEAD~1'")
  })
})

describe("mixedResetTo", () => {
  it("emits git reset --mixed <ref>", () => {
    expect(mixedResetTo("HEAD~1")).toBe("git reset --mixed 'HEAD~1'")
  })
})

describe("hardResetTo", () => {
  it("emits git reset --hard <ref>", () => {
    expect(hardResetTo("HEAD~1")).toBe("git reset --hard 'HEAD~1'")
  })
})

describe("discardPending", () => {
  it("stages everything then hard-resets to HEAD", () => {
    const script = discardPending()
    expect(script).toContain("git add -A")
    expect(script).toContain("git reset --hard HEAD")
  })

  it("short-circuits: a failed git add never reaches the hard reset", () => {
    const { binDir, counterFile } = withFakeGit(`exit 1`)
    const result = runWithFakeGit(discardPending(), binDir)
    expect(result.status).not.toBe(0)
    expect(execFileSync("cat", [counterFile], { encoding: "utf8" }).trim()).toBe("1")
  })
})

describe("updateRef", () => {
  it("emits git update-ref <ref> <hash>", () => {
    expect(updateRef("refs/worktree/gtd/review-head", "abc123")).toBe(
      "git update-ref 'refs/worktree/gtd/review-head' 'abc123'",
    )
  })
})

describe("deleteRef", () => {
  it("emits git update-ref -d <ref> verbatim (tolerant of a missing ref already in real git)", () => {
    expect(deleteRef("refs/worktree/gtd/review-head")).toBe(
      "git update-ref -d 'refs/worktree/gtd/review-head'",
    )
  })
})

describe("pathspec", () => {
  it("quotes every path and space-joins them", () => {
    expect(pathspec(["src/a.ts", "src/b.ts"])).toBe("'src/a.ts' 'src/b.ts'")
  })

  it("returns an empty string for an empty list", () => {
    expect(pathspec([])).toBe("")
  })
})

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
  it("round-trips arbitrary strings — including newlines and non-ASCII — through a real bash printf", () => {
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

describe("every builder's output", () => {
  it.each(allBuilders)("%s is syntactically valid bash", (_name, script) => {
    expect(runBashCheckSyntax(script)).toBe(0)
  })
})

describe("ScriptSurface.render", () => {
  const steps: readonly LandStep[] = [
    { kind: "command", command: `echo hi` },
    {
      kind: "gitWrite",
      write: { kind: "commitAll", message: "gtd(human): building" },
    },
    {
      kind: "outcome",
      outcome: { kind: "commit", subject: "gtd(human): building" },
    },
  ]

  it("renders every step in order ", () => {
    const script = ScriptSurface.render(steps)
    expect(script).toContain("set -eu")
    expect(script).toContain("echo hi")
    expect(script).toContain("git add -A")
    expect(script).toContain("# gtd: outcome (print-only)")
    expect(runBashCheckSyntax(script)).toBe(0)
  })

  it("renders the empty script for no steps", () => {
    expect(ScriptSurface.render([])).toBe("")
  })

  it("renders a `command` step's onFailure wrapper", () => {
    const script = ScriptSurface.render([
      { kind: "command", command: "false", onFailure: "custom prompt" },
    ])
    expect(script).toContain("custom prompt")
    expect(runBashCheckSyntax(script)).toBe(0)
  })

  it("renders a transition outcome naming both states", () => {
    const script = ScriptSurface.render([
      {
        kind: "outcome",
        outcome: { kind: "transition", from: "building", to: "done" },
      },
    ])
    expect(script).toContain("building")
    expect(script).toContain("done")
    expect(runBashCheckSyntax(script)).toBe(0)
  })
})

describe("ScriptSurface.render — updateRef", () => {
  const steps: readonly LandStep[] = [
    {
      kind: "gitWrite",
      write: { kind: "commitAll", message: "gtd(human): building → done" },
    },
    {
      kind: "gitWrite",
      write: { kind: "updateRef", ref: "refs/gtd/history/abc", target: "HEAD" },
    },
  ]

  it("renders git update-ref after the commit, under set -eu", () => {
    const script = ScriptSurface.render(steps)
    expect(script.startsWith("set -eu")).toBe(true)
    expect(script).toContain("git update-ref 'refs/gtd/history/abc' 'HEAD'")
    expect(script.indexOf("git commit")).toBeLessThan(script.indexOf("git update-ref"))
    expect(runBashCheckSyntax(script)).toBe(0)
  })
})

describe("fetchHistoryRefs", () => {
  it("quotes the remote and uses a non-forcing history refspec", () => {
    const script = fetchHistoryRefs("o'rigin")
    expect(script).toContain("'o'\\''rigin'")
    expect(script).toContain("refs/gtd/history/*:refs/gtd/history/*")
    expect(script).not.toContain("+refs/")
    expect(script).toContain("history refs arrived")
    expect(runBashCheckSyntax(script)).toBe(0)
  })
})

describe("keepTurn", () => {
  const block = keepTurn("refs/gtd/kept/abc/build.naive", "gtd(agent): done")

  it("a branch update refused by the guard exits 1, deleting the kept ref after reset -q", () => {
    const binDir = mkdtempSync(join(tmpdir(), "gitscript-fakebin-"))
    const log = join(binDir, "log")
    writeFileSync(
      join(binDir, "git"),
      [
        "#!/bin/sh",
        `echo "$*" >> '${log}'`,
        `case "$1" in`,
        `  rev-parse) echo head0 ;;`,
        `  write-tree) echo tree0 ;;`,
        `  commit-tree) echo commit0 ;;`,
        `  config) echo false ;;`,
        `  update-ref) [ "$4" = HEAD ] && exit 1; exit 0 ;;`,
        `  *) exit 0 ;;`,
        `esac`,
      ].join("\n"),
      { mode: 0o755 },
    )
    const result = runWithFakeGit(`set -eu\n${block}`, binDir)
    expect(result.status).toBe(1)
    const calls = readFileSync(log, "utf8").trim().split("\n")
    expect(calls).toContain("update-ref -m commit: gtd(agent): done HEAD commit0 head0")
    const resetAt = calls.indexOf("reset -q")
    expect(resetAt).toBeGreaterThan(-1)
    expect(calls.slice(resetAt + 1)).toEqual([
      "update-ref -d refs/gtd/kept/abc/build.naive/commit0",
    ])
    expect(calls).not.toContain("reset --hard HEAD")
  })

  it("a failed reset -q exits 1 and keeps the kept ref", () => {
    const binDir = mkdtempSync(join(tmpdir(), "gitscript-fakebin-"))
    const log = join(binDir, "log")
    writeFileSync(
      join(binDir, "git"),
      [
        "#!/bin/sh",
        `echo "$*" >> '${log}'`,
        `case "$1" in`,
        `  rev-parse) echo head0 ;;`,
        `  write-tree) echo tree0 ;;`,
        `  commit-tree) echo commit0 ;;`,
        `  config) echo false ;;`,
        `  update-ref) [ "$4" = HEAD ] && exit 1; exit 0 ;;`,
        `  reset) exit 1 ;;`,
        `  *) exit 0 ;;`,
        `esac`,
      ].join("\n"),
      { mode: 0o755 },
    )
    const result = runWithFakeGit(`set -eu\n${block}`, binDir)
    expect(result.status).toBe(1)
    const calls = readFileSync(log, "utf8").trim().split("\n")
    expect(calls).not.toContain("update-ref -d refs/gtd/kept/abc/build.naive/commit0")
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
    sh(
      dir,
      ScriptSurface.render([
        {
          kind: "gitWrite",
          write: {
            kind: "commitAll",
            message: "gtd(check): a → b",
            exit: true,
          },
        },
      ]),
    )

  it("lands a failing body's exit code as a Gtd-Exit trailer", () => {
    const dir = repo()
    expect(sh(dir, recordExitScript("exit 3", LOG)).status).toBe(3)
    land(dir)
    expect(landed(dir)).toContain("Gtd-Exit: 3")
  })

  it("lands a passing body's exit code, and none without a body", () => {
    const dir = repo()
    sh(dir, recordExitScript("true", LOG))
    land(dir)
    expect(landed(dir)).toContain("Gtd-Exit: 0")
    land(dir)
    expect(landed(dir)).not.toContain("Gtd-Exit")
  })

  it("commits the merged output in the landing, and the next landing's tree has no log", () => {
    const dir = repo()
    sh(dir, recordExitScript("echo out1\necho err1 >&2\necho out2\nexit 4", LOG))
    land(dir)
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" })
    expect(git("show", `HEAD:${LOG}`)).toBe("out1\nerr1\nout2\n")
    expect(landed(dir)).toContain("Gtd-Exit: 4")
    sh(dir, commitAll("gtd(agent): next"))
    expect(git("ls-tree", "-r", "--name-only", "HEAD")).not.toContain(".gtd/run")
    expect(existsSync(join(dir, LOG))).toBe(false)
  })

  it("leaves no log in the tree or on disk after any landing kind that follows the run's", () => {
    const git = (dir: string, ...a: string[]) =>
      execFileSync("git", a, { cwd: dir, encoding: "utf8" })
    const landings: Record<string, string> = {
      path: commitPath("pin.txt", "gtd: unpin"),
      clean: commitClean("gtd: approve"),
      kept: keepTurn("refs/gtd/kept", "gtd(agent): kept"),
    }
    for (const [kind, script] of Object.entries(landings)) {
      const dir = repo()
      sh(dir, recordExitScript("echo out", LOG))
      land(dir)
      if (kind !== "clean") writeFileSync(join(dir, "pin.txt"), "pin")
      expect(sh(dir, script).status, kind).toBe(0)
      expect(git(dir, "ls-tree", "-r", "--name-only", "HEAD"), kind).not.toContain(".gtd/run")
      expect(existsSync(join(dir, LOG)), kind).toBe(false)
    }
  })

  it("lands a ship with the recorded exit code, or 0 without a body, as a merge of the ship", () => {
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
      sh(dir, shipCommit("target", parent, "shipped", "gtd(check): a → b"))
      expect(landed(dir)).toContain(`Gtd-Exit: ${code}`)
      expect(landed(dir)).not.toContain("Gtd-Shipped")
      expect(git("rev-parse", "HEAD^2")).toBe(git("rev-parse", "target"))
    }
  })

  it("records the exit code of a body that changes directory", () => {
    const dir = repo()
    execFileSync("mkdir", ["sub"], { cwd: dir })
    sh(dir, recordExitScript("cd sub\nexit 6", LOG))
    land(dir)
    expect(landed(dir)).toContain("Gtd-Exit: 6")
  })
})

describe("commitAll with noHooks", () => {
  const withFailingHook = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-nohooks-"))
    const git = (...args: string[]): void => void execFileSync("git", args, { cwd: dir })
    git("init", "-q")
    git("config", "user.email", "t@example.com")
    git("config", "user.name", "T")
    git("config", "commit.gpgsign", "false")
    writeFileSync(join(dir, "pre-commit-ran"), "")
    const hook = join(dir, ".git/hooks/pre-commit")
    writeFileSync(hook, "#!/bin/sh\necho 'lint failed' >&2\nexit 1\n")
    chmodSync(hook, 0o755)
    writeFileSync(join(dir, "work.txt"), "work\n")
    return dir
  }
  const run = (dir: string, script: string) =>
    spawnSync("sh", ["-c", script], { cwd: dir, encoding: "utf8" })

  it("lands while a failing hook is installed", () => {
    const dir = withFailingHook()
    expect(run(dir, commitAll("gtd(agent): work", false, true)).status).toBe(0)
    expect(
      execFileSync("git", ["log", "-1", "--format=%s"], {
        cwd: dir,
        encoding: "utf8",
      }),
    ).toBe("gtd(agent): work\n")
  })

  it("is refused by the same hook without the option", () => {
    const dir = withFailingHook()
    expect(run(dir, commitAll("gtd(agent): work")).status).not.toBe(0)
  })
})
