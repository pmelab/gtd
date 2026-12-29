/**
 * Behavioural coverage of `src/cli/Program.ts`'s commands, each run through the
 * real `runCli` shell over an in-memory repo — the same shape the `@inmem`
 * e2e tier observes. Argv parsing is pinned in `src/cli/Cli.test.ts`.
 */

import { Cause, Context, Effect, Exit } from "effect"
import { describe, expect, it, vi } from "vitest"

// The bind-host lookup reads the real `os.networkInterfaces()` — a host
// on a tailnet would make the "no Tailscale interface" refusal below fail.
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  networkInterfaces: () => ({}),
}))

import { runCli, type Command, type ToolCommands } from "./index.js"
import { EXIT_USAGE_ERROR, noopText, WIRE_SCHEMA } from "../wire/index.js"
import { needsOf, runCommand, SelectorUsageError, type CommandRequirements } from "./Program.js"
import { InMemRepo, makeCapturingCliIo, testLayers, takePinBeat } from "../twins/index.js"
import { GitService, HISTORY_REF, Host } from "../platform/index.js"

const run = async (
  repo: InMemRepo,
  ...args: string[]
): Promise<{
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}> => {
  const { io, result } = makeCapturingCliIo(repo)
  await Effect.runPromise(runCli(["node", "gtd.js", ...args], io))
  return result()
}

/** Lands via `gtd land --json` — which writes the commit itself — then takes the pin or unpin beat it leads to, as a driver would. */
const landAndApply = async (
  repo: InMemRepo,
): Promise<{ readonly exitCode: number; readonly stdout: string }> => {
  const { stdout, exitCode } = await run(repo, "land", "--json")
  if (exitCode === 0) await takePinBeat(repo)
  return { exitCode, stdout }
}

/** Writes `files` into the tree, then lands them as one turn. */
const landTurn = async (repo: InMemRepo, files: Record<string, string> = {}): Promise<void> => {
  for (const [path, content] of Object.entries(files)) repo.writeFile(path, content)
  expect((await landAndApply(repo)).exitCode).toBe(0)
}

/** A repo whose only commit adds `gtd.config.ts` (and any `extra` files). */
const seed = (source: string, extra: Record<string, string> = {}): InMemRepo => {
  const repo = new InMemRepo()
  repo.writeFile("gtd.config.ts", source)
  for (const [path, content] of Object.entries(extra)) repo.writeFile(path, content)
  repo.seedCommit("chore: add custom workflow")
  return repo
}

const IDLE_THEN_WORKING = `
export default async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "write NOTE.md to start a process")
  await agent("working", "do the work described in NOTE.md")
})
`

/** A repo at rest: its config runs {@link IDLE_THEN_WORKING}. */
const seedIdle = (): InMemRepo => {
  const repo = new InMemRepo()
  repo.writeFile("README.md", "# test project\n")
  repo.writeFile("gtd.config.ts", IDLE_THEN_WORKING)
  repo.seedCommit("chore: init")
  return repo
}

describe("gtd start <name> — a custom workflow's named workflow", () => {
  const WORKFLOW = `import { workflow } from "@pmelab/gtd/flows"

export default async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "hi")
  await agent("working", "go")
})

export const hotfix = workflow(
  async ({ scope }) => scope({}, async ({ agent }) => {
    await agent("working", "go")
  }),
  { params: { greeting: "hello" } },
)
`

  it("the happy path writes the opening commit itself", async () => {
    const repo = seed(WORKFLOW)
    const before = repo.commitHistory().length
    const { exitCode } = await run(repo, "start", "hotfix")
    expect(exitCode).toBe(0)
    expect(repo.commitHistory()).toHaveLength(before + 1)
    expect(repo.lastCommitMessage()).toBe(
      `gtd(human): working\n\nGtd-Workflow: hotfix\nGtd-Param: greeting=hello\nGtd-Format: 7`,
    )
  })

  it("an unknown name is a usage error (exit 2) pointing at the list", async () => {
    const repo = seed(WORKFLOW)
    const before = repo.commitHistory().length
    const { exitCode, stderr } = await run(repo, "start", "bogus")
    expect(exitCode).toBe(2)
    expect(repo.commitHistory()).toHaveLength(before)
    expect(stderr).toContain('no workflow is named "bogus" — run `gtd start` to list them')
  })

  it("commits every change in the working tree, whatever a path is called", async () => {
    const repo = seed(WORKFLOW)
    repo.writeFile("NOTE.md", "a note\n")
    repo.writeFile("evil\nrm -rf x", "")
    const { exitCode } = await run(repo, "start", "hotfix")
    expect(exitCode).toBe(0)
    expect(repo.lastCommitSubject()).toBe("gtd(human): working")
    expect(repo.statusPorcelain()).toBe("")
    expect(repo.hasPath("NOTE.md")).toBe(true)
  })

  it("`default` is not startable by name", async () => {
    const repo = seed(WORKFLOW)
    const { exitCode, stderr } = await run(repo, "start", "default")
    expect(exitCode).toBe(2)
    expect(stderr).toContain('no workflow is named "default"')
  })

  it("--entry is an ordinary unknown flag", async () => {
    const repo = seed(WORKFLOW)
    const { exitCode } = await run(repo, "--entry", "hotfix")
    expect(exitCode).toBe(2)
  })

  it("a process already underway refuses", async () => {
    const repo = seed(WORKFLOW)
    await landTurn(repo, { ".gtd/TODO.md": "sketch\n" })
    const before = repo.commitHistory().length
    const { exitCode, stderr } = await run(repo, "start", "hotfix")
    expect(exitCode).toBe(1)
    expect(repo.commitHistory()).toHaveLength(before)
    expect(stderr).toContain("already underway")
  })

  it("an undeclared --param name is a usage error (exit 2), listing the declared names", async () => {
    const repo = seed(WORKFLOW)
    const before = repo.commitHistory().length
    const { exitCode, stderr, stdout } = await run(repo, "start", "hotfix", "--param", "bogus=1")
    expect(exitCode).toBe(2)
    expect(stdout).toBe("")
    expect(repo.commitHistory()).toHaveLength(before)
    expect(stderr).toContain("bogus")
    expect(stderr).toContain("greeting")
  })

  it("a declared --param override renders as a Gtd-Param trailer on the opening commit", async () => {
    const repo = seed(WORKFLOW)
    const { exitCode } = await run(repo, "start", "hotfix", "--param", "greeting=world")
    expect(exitCode).toBe(0)
    expect(repo.lastCommitMessage()).toContain("Gtd-Param: greeting=world")
  })

  it("a dirty working tree does not refuse the start — the opening commit captures it", async () => {
    const repo = seed(WORKFLOW)
    repo.writeFile("scratch.txt", "uncommitted\n")
    const before = repo.commitHistory().length
    const { exitCode } = await run(repo, "start", "hotfix")
    expect(exitCode).toBe(0)
    expect(repo.commitHistory()).toHaveLength(before + 1)
    expect(repo.fileAtRef("HEAD", "scratch.txt")).toBe("uncommitted\n")
  })

  it("starting opens the workflow's episode at its first step", async () => {
    const repo = seed(WORKFLOW)
    await run(repo, "start", "hotfix")
    expect(repo.lastCommitSubject()).toBe("gtd(human): working")
    const pin = JSON.parse((await run(repo, "next", "--json")).stdout) as Record<string, unknown>
    expect(pin).toMatchObject({
      kind: "script",
      state: "gtd:pin",
      actor: "check",
      pin: "add",
    })
    expect(await takePinBeat(repo, "add")).toBe(true)
    const next = JSON.parse((await run(repo, "next", "--json")).stdout) as Record<string, unknown>
    expect(next.kind).toBe("prompt")
    expect(next.state).toBe("working")
    expect(next.workflow).toBe("hotfix")
  })

  it("a pinned workflow the config no longer defines is refused with the abandon advice", async () => {
    const repo = seed(WORKFLOW)
    await run(repo, "start", "hotfix")
    repo.writeFile("gtd.config.ts", WORKFLOW.replace("export const hotfix", "const hotfix"))
    const { exitCode, stderr } = await run(repo, "next")
    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('runs workflow "hotfix", which gtd.config.ts no longer defines')
    expect(stderr).toContain("gtd abandon")
  })
})

describe("config loading", () => {
  it('gtd next --verbose narrates "config: module" exactly once — the extra load that surfaces warnings is silent', async () => {
    const repo = seedIdle()
    const { stderr, exitCode } = await run(repo, "next", "--verbose")
    expect(exitCode).toBe(0)
    expect(stderr.match(/config: module /g)).toHaveLength(1)
  })
})

describe("gtd next --json — label emission", () => {
  const workflowWith = (options: string): string => `
export default async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "write NOTE.md to start a process")
  await agent("working", "do the work described in NOTE.md"${options})
})
`

  // Plain `gtd next` prints no header at a `prompt` rest, so the plain
  // `Label:` line needs a message rest.
  it("gtd next shows the step's declared label as a plain-text Label: line at a non-prompt rest", async () => {
    const repo = seed(`
export default async ({ human }) => {
  await human("idle", "write NOTE.md to start a process")
  await human("reviewing", "check the note", { label: "planning" })
}
`)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    const { stdout, exitCode } = await run(repo, "next")
    expect(exitCode).toBe(0)
    expect(stdout).toContain("State: reviewing")
    expect(stdout).toContain("Label: planning")
  })

  it("gtd next --json carries the step's declared label", async () => {
    const repo = seed(workflowWith(', { label: "planning" }'))
    await landTurn(repo, { "NOTE.md": "a note\n" })
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    expect((JSON.parse(stdout) as Record<string, unknown>).label).toBe("planning")
  })

  it("gtd next --json omits label entirely when the step declares none", async () => {
    const repo = seed(workflowWith(""))
    await landTurn(repo, { "NOTE.md": "a note\n" })
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout) as Record<string, unknown>).not.toHaveProperty("label")
  })
})

describe("gtd next --json — log path emission", () => {
  // `log` is the per-worktree loop log path (src/platform/WorktreeState.ts's
  // `loopLogPath`) — always present, unlike the omit-when-unset keys above.

  const seededRepo = (): InMemRepo => {
    const repo = new InMemRepo()
    repo.writeFile("NOTE.md", "a note\n")
    repo.writeFile("gtd.config.ts", IDLE_THEN_WORKING)
    repo.seedCommit("gtd: init")
    return repo
  }

  it("defaults to .git/gtd-loop.log", async () => {
    const repo = seededRepo()
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    const parsed = JSON.parse(stdout) as Record<string, unknown>
    expect(parsed.log).toBe(".git/gtd-loop.log")
  })

  it("GTD_LOOP_LOG overrides it verbatim", async () => {
    const repo = seededRepo()
    const { io, result } = makeCapturingCliIo(repo, {
      GTD_LOOP_LOG: "/elsewhere/run.log",
    })
    await Effect.runPromise(runCli(["node", "gtd.js", "next", "--json"], io))
    const { stdout, exitCode } = result()
    expect(exitCode).toBe(0)
    const parsed = JSON.parse(stdout) as Record<string, unknown>
    expect(parsed.log).toBe("/elsewhere/run.log")
  })
})

describe("gtd next --json — memory key emission", () => {
  const CHECKING = `
export default async ({ human, run }) => {
  await human("idle", "write NOTE.md to start a process")
  await run("checking", "echo hi")
}
`

  // Loops through a script step without touching the initial step, so the
  // agent's scope-run is never broken by a new process.
  const PROMPT_THEN_CHECK = `
export default async ({ human, run, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "write NOTE.md to start a process")
  for (;;) {
    await agent("working", "do the work described in NOTE.md")
    await run("check", "echo hi")
  }
})
`

  const atWorking = async (source = IDLE_THEN_WORKING): Promise<InMemRepo> => {
    const repo = seed(source)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    return repo
  }

  const MEMORY_KEY = /^root#[0-9a-f]{7}$/
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

  type WithSession = {
    readonly session?: { readonly id: string; readonly resume: boolean }
  }

  it("gtd next --json computes a <scope>#<hash7> memory key for a prompt rest", async () => {
    const repo = await atWorking()
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    expect((JSON.parse(stdout) as Record<string, unknown>).memory).toMatch(MEMORY_KEY)
  })

  it("gtd next --json omits memory entirely for a non-prompt rest", async () => {
    const repo = await atWorking(CHECKING)
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout) as Record<string, unknown>).not.toHaveProperty("memory")
  })

  it("gtd next --json derives a session for a prompt rest, resume: false on the fresh scope-run", async () => {
    const repo = await atWorking()
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    const parsed = JSON.parse(stdout) as WithSession
    expect(parsed.session?.id).toMatch(UUID)
    expect(parsed.session?.resume).toBe(false)
  })

  it("two next --json calls back-to-back yield the SAME id and resume — a peek writes nothing", async () => {
    const repo = await atWorking()
    const first = JSON.parse((await run(repo, "next", "--json")).stdout) as WithSession
    const second = JSON.parse((await run(repo, "next", "--json")).stdout) as WithSession
    expect(second.session?.id).toBe(first.session?.id)
    expect(first.session?.resume).toBe(false)
    expect(second.session?.resume).toBe(false)
  })

  it("three consecutive next --json calls at a prompt rest are byte-identical and leave the commit count unchanged", async () => {
    const repo = await atWorking()
    const before = repo.commitHistory().length
    const first = (await run(repo, "next", "--json")).stdout
    const second = (await run(repo, "next", "--json")).stdout
    const third = (await run(repo, "next", "--json")).stdout
    expect(second).toBe(first)
    expect(third).toBe(first)
    expect(repo.commitHistory().length).toBe(before)
  })

  it("resume flips false → true once a turn lands back at the same prompt step, id unchanged", async () => {
    const repo = await atWorking(PROMPT_THEN_CHECK)
    const first = JSON.parse((await run(repo, "next", "--json")).stdout) as WithSession
    expect(first.session?.resume).toBe(false)

    await landTurn(repo, { "NOTE.md": "the agent did the work\n" })
    await landTurn(repo, { "FEEDBACK.md": "check ran\n" })

    const second = JSON.parse((await run(repo, "next", "--json")).stdout) as WithSession
    expect(second.session?.id).toBe(first.session?.id)
    expect(second.session?.resume).toBe(true)
  })

  it("gtd next --json omits session for a non-prompt rest", async () => {
    const repo = await atWorking(CHECKING)
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout) as Record<string, unknown>).not.toHaveProperty("session")
  })
})

describe("gtd next --json — stall detection (attempt commits)", () => {
  const WORKFLOW = `import { workflow } from "@pmelab/gtd/flows"

const work = async ({ run, scope }) => scope({}, async ({ agent }) => {
  await agent("working", "do the work described in NOTE.md")
  await run("checking", "echo hi")
})

export default async (steps) => {
  await steps.human("idle", "write NOTE.md to start a process")
  await work(steps)
}

export const resume = workflow(work)
`

  const atWorking = async (): Promise<InMemRepo> => {
    const repo = seed(WORKFLOW)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    return repo
  }

  it("is not kind stalled before the attempt lands", async () => {
    const repo = await atWorking()
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout).kind).not.toBe("stalled")
  })

  it("a clean-tree entry commit resting at a prompt step is NOT a stall — the actor differs (human entered, agent acts)", async () => {
    const repo = seed(WORKFLOW)
    await run(repo, "start", "resume")
    await takePinBeat(repo, "add")
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout).kind).toBe("prompt")
  })

  it("is never stalled at a script rest", async () => {
    const repo = await atWorking()
    await landTurn(repo, { "WORK.md": "done\n" })
    const { stdout } = await run(repo, "next", "--json")
    expect(JSON.parse(stdout).kind).toBe("script")
  })

  it("is never stalled at a message rest", async () => {
    const repo = seed(WORKFLOW)
    const { stdout } = await run(repo, "next", "--json")
    expect(JSON.parse(stdout).kind).toBe("message")
  })
})

describe("gtd next --json — capture/message kinds at a human gate", () => {
  it("is kind message at a clean message rest", async () => {
    const repo = seed(IDLE_THEN_WORKING)
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout).kind).toBe("message")
  })

  it("is kind capture at a dirty message rest — the human already acted", async () => {
    const repo = seed(IDLE_THEN_WORKING)
    repo.writeFile("NOTE.md", "a note\n")
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout).kind).toBe("capture")
  })
})

describe("gtd next — exit code is uniformly 0 across every rest shape", () => {
  const WORKFLOW = `
export default async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "write NOTE.md to start a process")
  await agent("working", "do the work described in NOTE.md")
  await human("waiting", "confirm before continuing")
})
`

  it("a clean tree at the initial step is 0 (idle)", async () => {
    const repo = seed(WORKFLOW)
    expect((await run(repo, "next")).exitCode).toBe(0)
    expect((await run(repo, "next", "--json")).exitCode).toBe(0)
  })

  it("a dirty tree at the initial step (kind capture) is still 0", async () => {
    const repo = seed(WORKFLOW)
    repo.writeFile("NOTE.md", "a note\n")
    expect((await run(repo, "next")).exitCode).toBe(0)
    expect((await run(repo, "next", "--json")).exitCode).toBe(0)
  })

  it("a clean, NON-initial message gate (kind message) is still 0", async () => {
    const repo = seed(WORKFLOW)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    await landTurn(repo, { "DONE.md": "done\n" })
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(JSON.parse(stdout).kind).toBe("message")
    expect(exitCode).toBe(0)
    expect((await run(repo, "next")).exitCode).toBe(0)
  })

  it("a non-initial prompt rest (kind prompt) is still 0", async () => {
    const repo = seed(WORKFLOW)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(JSON.parse(stdout).kind).toBe("prompt")
    expect(exitCode).toBe(0)
    expect((await run(repo, "next")).exitCode).toBe(0)
  })
})

describe("gtd next — refuses when history diverges from what replay reaches", () => {
  const atWorking = async (): Promise<InMemRepo> => {
    const repo = seed(IDLE_THEN_WORKING)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    return repo
  }

  /** A step commit recording a step the workflow never reaches there. */
  const diverged = async (): Promise<InMemRepo> => {
    const repo = await atWorking()
    repo.writeFile("WORK.md", "done\n")
    repo.seedCommit("gtd(agent): elsewhere → review\n\nGtd-Step: elsewhere#1")
    return repo
  }

  it("refuses, saying the workflow changed and pointing at `gtd abandon`", async () => {
    const repo = await diverged()
    const { exitCode, stderr } = await run(repo, "next")
    expect(exitCode).toBe(1)
    expect(stderr).toContain("the workflow changed under this process")
    expect(stderr).toContain("gtd abandon")
  })

  it("a workflow edited under an in-flight process refuses the same way", async () => {
    const repo = await atWorking()
    repo.writeFile("gtd.config.ts", IDLE_THEN_WORKING.replace('"working"', '"building"'))
    const { exitCode, stderr } = await run(repo, "next")
    expect(exitCode).toBe(1)
    expect(stderr).toContain("the workflow changed under this process")
  })

  it("a process whose history replays cleanly is unaffected", async () => {
    const repo = await atWorking()
    expect((await run(repo, "next")).exitCode).toBe(0)
  })

  it("`gtd abandon` still works on a diverged process — the escape hatch must not refuse alongside everything else", async () => {
    const repo = await diverged()
    const before = repo.commitHistory().length

    const { stdout, exitCode } = await run(repo, "abandon")
    expect(exitCode).toBe(0)
    expect(stdout).toContain("abandoned the process resting at")
    expect(repo.commitHistory()).toHaveLength(before - 3)
  })
})

describe("a history written in a format this gtd does not read", () => {
  // The exact wording is pinned in Format.test.ts; this is the part that proves the format gate fired.
  const FOREIGN = "is written in history format 8, but this gtd reads formats 1 to 7"

  /** A step commit that would also diverge, so only the format gate can explain the refusal. */
  const foreignStep = async (): Promise<InMemRepo> => {
    const repo = seed(IDLE_THEN_WORKING)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    repo.writeFile("WORK.md", "done\n")
    repo.seedCommit("gtd(agent): elsewhere → review\n\nGtd-Step: elsewhere#1\nGtd-Format: 8")
    return repo
  }

  it("`gtd next` exits 1 naming both formats, never reporting divergence", async () => {
    const { exitCode, stderr } = await run(await foreignStep(), "next")
    expect(exitCode).toBe(1)
    expect(stderr).toContain(FOREIGN)
    expect(stderr).not.toContain("the workflow changed under this process")
  })

  it("`gtd abandon` refuses it too, rewinding nothing", async () => {
    const repo = await foreignStep()
    const before = repo.commitHistory().length
    for (const command of ["abandon"]) {
      const { exitCode, stderr } = await run(repo, command)
      expect(exitCode).toBe(1)
      expect(stderr).toContain(FOREIGN)
    }
    expect(repo.commitHistory()).toHaveLength(before)
  })

  it("refuses even when a foreign subject hides the commit from the episode", async () => {
    const repo = seed(IDLE_THEN_WORKING)
    repo.writeFile("NOTE.md", "a note\n")
    repo.seedCommit("gtd2[human] idle -> working\n\nGtd-Format: 8")
    for (const command of ["next", "abandon"]) {
      const { exitCode, stderr } = await run(repo, command)
      expect(exitCode).toBe(1)
      expect(stderr).toContain(FOREIGN)
    }
  })

  it("a commit gtd never wrote is not read for a format, even quoting the trailer", async () => {
    const repo = seed(IDLE_THEN_WORKING)
    repo.writeFile("NOTE.md", "a note\n")
    repo.seedCommit("feat: x\n\nGtd-Format: 8")
    expect((await run(repo, "next")).exitCode).toBe(0)
  })

  it("`gtd restore` refuses a retained tip in a foreign format", async () => {
    const repo = seed(IDLE_THEN_WORKING)
    const base = repo.resolveRef("HEAD")!
    repo.writeFile("NOTE.md", "a note\n")
    repo.seedCommit("gtd(human): idle → working\n\nGtd-Step: idle#1\nGtd-Format: 8")
    repo.updateRef(HISTORY_REF, repo.resolveRef("HEAD")!)
    repo.hardResetTo(base)
    const { exitCode, stderr } = await run(repo, "restore")
    expect(exitCode).toBe(1)
    expect(stderr).toContain(FOREIGN)
  })
})

describe("outcomes — step no-op / abandon no-op / restore", () => {
  it("a clean-tree step is a no-op that writes nothing, naming the resting step", async () => {
    const repo = seed(IDLE_THEN_WORKING)
    const before = repo.commitHistory().length

    const { stdout, exitCode } = await run(repo, "land", "--json")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout)).not.toHaveProperty("script")
    expect(JSON.parse(stdout)).toMatchObject({ state: "idle", settled: false })
    expect(repo.commitHistory()).toHaveLength(before)
  })

  it("plain gtd land at the same clean-tree no-op prints the prose no-op line, not the script", async () => {
    const repo = seed(IDLE_THEN_WORKING)
    const { stdout, exitCode } = await run(repo, "land")
    expect(exitCode).toBe(0)
    expect(stdout).toBe(noopText("idle"))
  })

  it("gtd abandon with nothing underway prints the no-op wording and writes nothing", async () => {
    const repo = seed(IDLE_THEN_WORKING)
    const before = repo.commitHistory().length

    const { stdout, exitCode } = await run(repo, "abandon")
    expect(exitCode).toBe(0)
    expect(stdout).toBe('no gtd process is underway (resting at "idle") — nothing to abandon\n')
    expect(repo.commitHistory()).toHaveLength(before)
  })

  it("gtd restore prints the restored short hash and subject", async () => {
    const repo = seed(IDLE_THEN_WORKING)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    const tip = repo.resolveRef("HEAD")!
    repo.updateRef(HISTORY_REF, tip)
    // HEAD an ancestor of the retained tip, as after an abandon.
    repo.hardResetTo(repo.resolveRef("HEAD~1")!)

    const { stdout, exitCode } = await run(repo, "restore")
    expect(exitCode).toBe(0)
    expect(stdout).toContain(
      `HEAD is back at ${tip.slice(0, 7)} ("gtd(check): gtd:pin → working"), resting at "working"`,
    )
    expect(repo.resolveRef("HEAD")).toBe(tip)
  })
})

describe("gtd next — Next: preview of where landing the pending turn would go", () => {
  // A human rest past the initial step: plain `gtd next` prints no header at a
  // `prompt` rest, so the plain `Next:` line needs a non-prompt one.
  const WORKFLOW = `import { changes } from "@pmelab/gtd/flows"

export default async ({ human }) => {
  await human("idle", "write NOTE.md to start a process")
  await human("working", "do the work described in NOTE.md")
  if (changes({ paths: "PLAN.md" }).some((c) => c.status === "added")) {
    await human("accepted", "plan accepted")
  }
}
`

  const atWorking = async (): Promise<InMemRepo> => {
    const repo = seed(WORKFLOW, { "REVIEW.md": "old review\n" })
    await landTurn(repo, { "NOTE.md": "a note\n" })
    return repo
  }

  const nextOf = async (repo: InMemRepo): Promise<unknown> => {
    const { stdout, exitCode } = await run(repo, "next", "--json")
    expect(exitCode).toBe(0)
    const parsed = JSON.parse(stdout) as Record<string, unknown>
    expect(parsed).toHaveProperty("next")
    return parsed.next
  }

  it("--json's `next` names the step replay reaches with the pending turn", async () => {
    const repo = await atWorking()
    repo.writeFile("PLAN.md", "the plan\n")
    expect(await nextOf(repo)).toEqual({ target: "accepted" })
  })

  it("a turn that finishes a pinned flow targets the unpin", async () => {
    const repo = await atWorking()
    repo.writeFile("REVIEW.md", "an updated review\n")
    expect(await nextOf(repo)).toMatchObject({ target: "gtd:unpin" })
  })

  it("plain gtd next shows the same preview as a `Next:` line", async () => {
    const repo = await atWorking()
    repo.writeFile("PLAN.md", "the plan\n")
    const { stdout, exitCode } = await run(repo, "next")
    expect(exitCode).toBe(0)
    expect(stdout).toContain("Next: → accepted")
  })

  it("a clean tree previews nothing", async () => {
    const repo = await atWorking()
    expect(await nextOf(repo)).toBeNull()
  })
})

describe("gtd land — the settled signal (exit code, script content, and the --json settled field)", () => {
  // `checking` re-runs until a run leaves OUT.txt behind: a clean run there
  // replays to the same step, which is the settled no-op.
  const SETTLED_WORKFLOW = `import { changes } from "@pmelab/gtd/flows"

export default async ({ human, run, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "hi")
  await agent("working", "go")
  do {
    await run("checking", "run-checks")
  } while (!changes({ paths: "OUT.txt" }).some((c) => c.status === "added"))
})
`

  // `checking` runs once, so a clean run finishes the flow.
  const REENTRY_WORKFLOW = `
export default async ({ human, run, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "hi")
  await agent("working", "go")
  await run("checking", "run-checks")
})
`

  const atWorking = async (source: string): Promise<InMemRepo> => {
    const repo = seed(source)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    return repo
  }

  const atChecking = async (source = SETTLED_WORKFLOW): Promise<InMemRepo> => {
    const repo = await atWorking(source)
    await landTurn(repo, { "WORK.md": "done\n" })
    return repo
  }

  it("a clean tree at the script rest is settled, with a print-only required script", async () => {
    const repo = await atChecking()
    const { stdout, exitCode } = await run(repo, "land")
    expect(exitCode).toBe(0)
    expect(stdout).toContain("nothing to do")
    expect(stdout).not.toContain("git commit")
  })

  it("a clean tree at a prompt rest is not settled — that's a stall, not a terminal state", async () => {
    const repo = await atWorking(SETTLED_WORKFLOW)
    const { exitCode, stdout } = await run(repo, "land", "--json")
    expect(exitCode).toBe(0)
    expect((JSON.parse(stdout) as { readonly settled: boolean }).settled).toBe(false)
  })

  it("a dirty tree at the script rest is not settled — it's the no-op that settles, not the step", async () => {
    const repo = await atChecking()
    repo.writeFile("OUT.txt", "all green\n")
    const { stdout, exitCode } = await run(repo, "land", "--json")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({
      settled: false,
      state: "gtd:unpin",
    })
    expect(repo.lastCommitMessage()).toContain("gtd(")
    expect(repo.fileAtRef("HEAD", "OUT.txt")).toBe("all green\n")
  })

  it("a clean run that finishes a pinned flow lands an ordinary commit at the unpin", async () => {
    const repo = await atChecking(REENTRY_WORKFLOW)
    const { stdout, exitCode } = await run(repo, "land", "--json")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout)).not.toHaveProperty("script")
    expect(repo.lastCommitSubject()).toBe("gtd(check): checking → gtd:unpin")
  })

  it("the same rest with a pending change lands an ordinary commit too", async () => {
    const repo = await atChecking(REENTRY_WORKFLOW)
    repo.writeFile("OUT.txt", "all green\n")
    const before = repo.commitHistory().length
    const { exitCode } = await run(repo, "land", "--json")
    expect(exitCode).toBe(0)
    expect(repo.commitHistory()).toHaveLength(before + 1)
    expect(repo.fileAtRef("HEAD", "OUT.txt")).toBe("all green\n")
  })

  it("plain gtd land lands the commit and prints the outcome line, never a script", async () => {
    const repo = await atChecking(REENTRY_WORKFLOW)
    const before = repo.commitHistory().length
    const { stdout, exitCode } = await run(repo, "land")
    expect(exitCode).toBe(0)
    expect(stdout).not.toContain("git commit")
    expect(stdout).not.toContain("--json=script")
    expect(repo.commitHistory()).toHaveLength(before + 1)
  })

  it("gtd land --json=script is an unknown selector (exit 2)", async () => {
    const repo = await atChecking(REENTRY_WORKFLOW)
    const before = repo.commitHistory().length
    expect((await run(repo, "land", "--json=script")).exitCode).toBe(2)
    expect(repo.commitHistory()).toHaveLength(before)
  })

  it("gtd land --json a no-op at a script rest reports settled:true, idle:false", async () => {
    const repo = await atChecking()
    const { stdout, exitCode } = await run(repo, "land", "--json")
    expect(exitCode).toBe(0)
    const parsed = JSON.parse(stdout) as {
      readonly settled: boolean
      readonly idle: boolean
      readonly state: string
    }
    expect(parsed.settled).toBe(true)
    expect(parsed.idle).toBe(false)
    expect(parsed.state).toBe("checking")
    expect(parsed).not.toHaveProperty("script")
  })

  it("gtd land --json a decision that ends a pinned flow reports settled:false, idle:false, state:unpin", async () => {
    const repo = await atChecking(REENTRY_WORKFLOW)
    const { stdout, exitCode } = await run(repo, "land", "--json")
    expect(exitCode).toBe(0)
    const parsed = JSON.parse(stdout) as {
      readonly settled: boolean
      readonly idle: boolean
      readonly state: string
    }
    expect(parsed.settled).toBe(false)
    expect(parsed.idle).toBe(false)
    expect(parsed.state).toBe("gtd:unpin")
  })

  it("gtd land --json an ordinary commit reports settled:false", async () => {
    const repo = await atWorking(SETTLED_WORKFLOW)
    repo.writeFile("OUT.txt", "all green\n")
    const { stdout } = await run(repo, "land", "--json")
    const parsed = JSON.parse(stdout) as {
      readonly settled: boolean
      readonly idle: boolean
    }
    expect(parsed.settled).toBe(false)
    expect(parsed.idle).toBe(false)
  })

  it("gtd land --json --cost=<n> --model=<name> carries both verbatim, and a genuine no-op reports both null", async () => {
    const withCost = await atWorking(SETTLED_WORKFLOW)
    withCost.writeFile("OUT.txt", "all green\n")
    const { stdout: withCostStdout } = await run(
      withCost,
      "land",
      "--json",
      "--cost=0.5",
      "--model=opus",
    )
    const parsedWithCost = JSON.parse(withCostStdout) as {
      readonly cost: number | null
      readonly model: string | null
    }
    expect(parsedWithCost.cost).toBe(0.5)
    expect(parsedWithCost.model).toBe("opus")

    const noop = await atChecking()
    const { stdout: noopStdout } = await run(noop, "land", "--json")
    const parsedNoop = JSON.parse(noopStdout) as {
      readonly cost: number | null
      readonly model: string | null
      readonly subject: string | null
    }
    expect(parsedNoop.cost).toBeNull()
    expect(parsedNoop.model).toBeNull()
    expect(parsedNoop.subject).toBeNull()
  })
})

describe("gtd land — exit code does not name the post-land rest's owner", () => {
  const WORKFLOW = `import { changes } from "@pmelab/gtd/flows"

export default async ({ human, run, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "write NOTE.md to start a process")
  await agent("working", "do the work described in NOTE.md")
  if (changes({ paths: "DONE.md" }).some((c) => c.status === "added")) {
    await human("waiting", "confirm before continuing")
  } else {
    await run("checking", "run-checks")
  }
})
`

  const atWorking = async (): Promise<InMemRepo> => {
    const repo = seed(WORKFLOW)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    return repo
  }

  it("a landing whose next rest is a prompt step exits 0", async () => {
    const repo = seed(WORKFLOW)
    repo.writeFile("NOTE.md", "a note\n")
    expect((await run(repo, "land")).exitCode).toBe(0)
  })

  it("a landing whose next rest is a script step exits 0", async () => {
    const repo = await atWorking()
    repo.writeFile("OUT.txt", "all green\n")
    expect((await run(repo, "land")).exitCode).toBe(0)
  })

  it("a landing whose next rest is a message step exits 0", async () => {
    const repo = await atWorking()
    repo.writeFile("DONE.md", "done\n")
    const { stdout, exitCode } = await run(repo, "land")
    expect(exitCode).toBe(0)
    expect(stdout).toContain("working → waiting")
  })
})

describe("gtd land — a steering file lands in its canonical form", () => {
  const NOTES_WORKFLOW = `
export default async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "hi")
  await agent("drafting", "write the notes", { file: ".gtd/NOTES.md" })
  await human("done", "read the notes", { file: ".gtd/NOTES.md" })
})
`

  it("formats the file ahead of the commit", async () => {
    const repo = seed(NOTES_WORKFLOW)
    await landTurn(repo, { ".gtd/NOTES.md": "# notes\n\nfirst\ndraft\n" })
    const { exitCode } = await landAndApply(repo)
    expect(exitCode).toBe(0)
    expect(repo.readFile(".gtd/NOTES.md")).toBe("# notes\n\nfirst draft\n")
  })
})

describe("runCommand — refuses in a repository with no commits", () => {
  // Typed as a total record, so a new `Command` kind fails typecheck until it
  // gets an entry here and `stateKinds` picks it up.
  const commandFor: Record<Command["kind"], Command> = {
    lsp: { kind: "lsp" },
    workspace: { kind: "workspace", selfSigned: false },
    workspaceControl: {
      kind: "workspaceControl",
      command: "proceed",
      worktree: ".",
      commit: "x",
    },
    land: { kind: "land" },
    leg: { kind: "leg", box: "/box", mirror: "/mirror", branch: "main" },
    drive: { kind: "drive", action: "run", wait: false, working: false },
    start: { kind: "start", name: "fix", args: [], vars: {} },
    signal: { kind: "signal", worktree: ".", signalKind: "review" },
    assist: { kind: "assist", task: "triage" },
    abandon: { kind: "abandon" },
    restore: { kind: "restore" },
    repin: { kind: "repin" },
    next: { kind: "next" },
    check: { kind: "check", file: ".gtd/TODO.md" },
    bundle: { kind: "bundle" },
    skills: { kind: "skills", action: "check" },
    base: { kind: "base" },
    judge: { kind: "judge" },
    judgeAnswer: { kind: "judgeAnswer" },
    historyList: { kind: "historyList" },
    historyBranch: { kind: "historyBranch" },
    historyShow: { kind: "historyShow", ref: "x" },
    historyFetch: { kind: "historyFetch", remote: "origin" },
    strays: { kind: "strays", base: "HEAD", tip: "HEAD", globs: [] },
  }

  const stateKinds = (Object.keys(commandFor) as Command["kind"][]).filter(
    (kind) => needsOf(kind) === "state",
  )

  const NO_COMMITS_MESSAGE =
    "gtd: the repository has no commits yet — make an initial commit, then run gtd again"

  it("derives exactly the seventeen non-standalone kinds — a canary for the table-driven cases below", () => {
    expect(stateKinds.sort()).toEqual(
      [
        "abandon",
        "assist",
        "base",
        "bundle",
        "drive",
        "start",
        "land",
        "next",
        "restore",
        "repin",
        "signal",
        "judge",
        "judgeAnswer",
        "historyList",
        "historyBranch",
        "historyShow",
        "historyFetch",
      ].sort(),
    )
  })

  it.each(stateKinds)(
    "%s refuses with the pinned message, creates no commit, and writes no script",
    async (kind) => {
      const repo = new InMemRepo()
      const before = repo.commitHistory().length
      const written: string[] = []
      const out = {
        write: (chunk: string | Uint8Array) => written.push(String(chunk)),
        flush: () => {},
      }

      const exit = await Effect.runPromiseExit(
        runCommand(commandFor[kind], { kind: "off" }, out).pipe(Effect.provide(testLayers(repo))),
      )

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(String(exit.cause)).toContain(NO_COMMITS_MESSAGE)
      }
      expect(repo.hasCommits()).toBe(false)
      expect(repo.commitHistory()).toHaveLength(before)
      expect(written).toEqual([])
    },
  )

  it("a repository with a commit passes the guard and dispatches normally", async () => {
    const repo = seedIdle()
    const written: string[] = []
    const out = {
      write: (chunk: string | Uint8Array) => written.push(String(chunk)),
      flush: () => {},
    }

    const exit = await Effect.runPromiseExit(
      runCommand({ kind: "next" }, { kind: "off" }, out).pipe(Effect.provide(testLayers(repo))),
    )

    expect(Exit.isSuccess(exit)).toBe(true)
    expect(written.length).toBeGreaterThan(0)
  })
})

describe("gtd base — prints the review anchor hash", () => {
  // Each round's review window starts at the commit that entered `deciding`;
  // FEEDBACK.md sends the process round again, a clean accept finishes it.
  const BASE_WORKFLOW = `import { changes, head, many, reviewChecklist, section, start, steeringFile } from "@pmelab/gtd/flows"

export default async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "hi")
  let base = start()
  for (;;) {
    await agent("working", "go")
    base = head()
    const file = steeringFile(".gtd/REVIEW.md", {
      sections: [section("Review", many(reviewChecklist({ since: base })))],
    })
    await human("deciding", "decide", { file })
    if (!changes({ paths: "FEEDBACK.md" }).some((c) => c.status === "added")) return
  }
})
`

  const atWorking = async (): Promise<InMemRepo> => {
    const repo = seed(BASE_WORKFLOW)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    return repo
  }

  const atDeciding = async (): Promise<InMemRepo> => {
    const repo = await atWorking()
    await landTurn(repo, { "WORK.md": "done\n" })
    return repo
  }

  it("refuses when no process is underway at HEAD", async () => {
    const repo = seed(BASE_WORKFLOW)
    const before = repo.commitHistory().length
    const { exitCode, stdout, stderr } = await run(repo, "base")
    expect(exitCode).toBe(1)
    expect(stderr).toContain("gtd base: refused —")
    expect(stdout).toBe("")
    expect(repo.commitHistory()).toHaveLength(before)
  })

  it("prints the process's diff base before the first review round lands", async () => {
    const repo = seed(BASE_WORKFLOW)
    const boundaryHash = repo.commitHistory().at(-1)!.hash
    await landTurn(repo, { "NOTE.md": "a note\n" })

    const { exitCode, stdout } = await run(repo, "base")
    expect(exitCode).toBe(0)
    expect(stdout).toBe(`${boundaryHash}\n`)
  })

  it("prints the base the resting step names once one has landed this process", async () => {
    const repo = await atDeciding()
    const decidingHash = repo.commitHistory().at(-1)!.hash

    const { exitCode, stdout } = await run(repo, "base")
    expect(exitCode).toBe(0)
    expect(stdout).toBe(`${decidingHash}\n`)
  })

  it("at a step with no review schema prints the process start", async () => {
    const repo = seed(BASE_WORKFLOW)
    const startHash = repo.commitHistory().at(-1)!.hash
    await landTurn(repo, { "NOTE.md": "a note\n" })
    await landTurn(repo, { "WORK.md": "done\n" })
    await landTurn(repo, { "FEEDBACK.md": "please change this\n", ".gtd/REVIEW.md": "## Review\n" })

    const { exitCode, stdout } = await run(repo, "base")
    expect(exitCode).toBe(0)
    expect(stdout).toBe(`${startHash}\n`)
  })

  it("refuses once the process has closed and HEAD rests at the initial step again", async () => {
    const repo = await atDeciding()
    await landTurn(repo, { ".gtd/REVIEW.md": "## Review\n" })
    expect(repo.lastCommitSubject("gtd/main")).toBe("gtd(check): gtd:unpin → idle")

    const { exitCode, stdout, stderr } = await run(repo, "base")
    expect(exitCode).toBe(1)
    expect(stderr).toContain("gtd base: refused —")
    expect(stdout).toBe("")
  })

  it("writes nothing to git, and prints a bare hash plus a trailing newline", async () => {
    const repo = await atWorking()
    const before = repo.commitHistory()

    const { exitCode, stdout } = await run(repo, "base")
    expect(exitCode).toBe(0)
    expect(stdout).toMatch(/^[0-9a-f-]+\n$/)

    const after = repo.commitHistory()
    expect(after).toHaveLength(before.length)
    expect(after.at(-1)!.hash).toBe(before.at(-1)!.hash)
  })
})

describe("gtd next/land --json=<path> — the select branch", () => {
  const seededRepo = (): InMemRepo => {
    const repo = new InMemRepo()
    repo.writeFile("NOTE.md", "a note\n")
    repo.writeFile("gtd.config.ts", IDLE_THEN_WORKING)
    repo.seedCommit("gtd: init")
    return repo
  }

  it("gtd next --json=kind reduces the SAME fields object gtd next --json renders — matches the document's own kind", async () => {
    const repo = seededRepo()
    const { stdout: documentOut, exitCode: documentExit } = await run(repo, "next", "--json")
    expect(documentExit).toBe(0)
    const parsedKind = (JSON.parse(documentOut) as { readonly kind: string }).kind

    const { stdout: selectOut, exitCode: selectExit } = await run(repo, "next", "--json=kind")
    expect(selectExit).toBe(0)
    expect(selectOut).toBe(`${parsedKind}\n`)
  })

  it("gtd land --json=state reduces the SAME fields object gtd land --json renders — matches the document's own state", async () => {
    const repo = seededRepo()
    const { stdout: documentOut, exitCode: documentExit } = await run(repo, "land", "--json")
    expect(documentExit).toBe(0)
    const parsedState = (JSON.parse(documentOut) as { readonly state: string }).state

    const { stdout: selectOut, exitCode: selectExit } = await run(repo, "land", "--json=state")
    expect(selectExit).toBe(0)
    expect(selectOut).toBe(`${parsedState}\n`)
  })

  it("a value selection is written with exactly one trailing newline, nothing else", async () => {
    const repo = seededRepo()
    const { stdout, exitCode } = await run(repo, "next", "--json=kind")
    expect(exitCode).toBe(0)
    expect(stdout.endsWith("\n")).toBe(true)
    expect(stdout.endsWith("\n\n")).toBe(false)
  })

  it("an absent selector writes zero bytes to stdout and exits EXIT_OK", async () => {
    const repo = seededRepo()
    // The initial `idle` step declares no `file:` — a real,
    // present-but-`undefined` field on the beat document, not an unknown path.
    const { stdout, exitCode } = await run(repo, "next", "--json=file")
    expect(exitCode).toBe(0)
    expect(stdout).toBe("")
  })

  it('a null-valued leaf (the beat document\'s next, on a clean tree) reads as absent — zero bytes, exit 0, never the string "null"', async () => {
    const repo = seededRepo()
    const { stdout, exitCode } = await run(repo, "next", "--json=next")
    expect(exitCode).toBe(0)
    expect(stdout).toBe("")
  })

  it("--json=next.target descends through a null next without going fatal — absent, not unknown, per the absent-parent rule", async () => {
    const repo = seededRepo()
    const { stdout, exitCode } = await run(repo, "next", "--json=next.target")
    expect(exitCode).toBe(0)
    expect(stdout).toBe("")
  })

  it('gtd land\'s | null LandFields (subject/cost/model) at a no-op landing read as absent — never the string "null"', async () => {
    const repo = seededRepo()
    const { stdout: subjectOut, exitCode: subjectExit } = await run(repo, "land", "--json=subject")
    expect(subjectExit).toBe(0)
    expect(subjectOut).toBe("")

    const { stdout: costOut, exitCode: costExit } = await run(repo, "land", "--json=cost")
    expect(costExit).toBe(0)
    expect(costOut).toBe("")

    const { stdout: modelOut, exitCode: modelExit } = await run(repo, "land", "--json=model")
    expect(modelExit).toBe(0)
    expect(modelOut).toBe("")
  })

  it("an unknown selector fails with exit code EXIT_USAGE_ERROR, not a generic runtime error", async () => {
    const repo = seededRepo()
    const { exitCode } = await run(repo, "next", "--json=does.not.exist")
    expect(exitCode).toBe(EXIT_USAGE_ERROR)
  })

  it("an unknown selector writes its message to stderr and nothing to stdout", async () => {
    const repo = seededRepo()
    const { stdout, stderr, exitCode } = await run(repo, "next", "--json=does.not.exist")
    expect(exitCode).toBe(EXIT_USAGE_ERROR)
    expect(stdout).toBe("")
    expect(stderr).toContain("does.not.exist")
  })

  it("an unknown selector on gtd land also exits EXIT_USAGE_ERROR", async () => {
    const repo = seededRepo()
    const { stdout, stderr, exitCode } = await run(repo, "land", "--json=does.not.exist")
    expect(exitCode).toBe(EXIT_USAGE_ERROR)
    expect(stdout).toBe("")
    expect(stderr).toContain("does.not.exist")
  })

  it("the underlying failure Program.ts raises for an unknown selector is a SelectorUsageError", async () => {
    const repo = seededRepo()
    const exit = await Effect.runPromiseExit(
      runCommand(
        { kind: "next" },
        { kind: "select", path: "does.not.exist" },
        {
          write: () => {},
          flush: () => {},
        },
      ).pipe(Effect.provide(testLayers(repo))),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause)
      expect(failure._tag).toBe("Some")
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(SelectorUsageError)
      }
    }
  })

  it("the self-validation-command resolution still runs only on the plain branch under JsonMode", async () => {
    // A degrade-on-error smoke check: a plain gtd next still succeeds (and
    // includes the resolved rest's rendered content) even though nothing here
    // declares a mode:/file: pair for the self-validate instruction to
    // resolve against.
    const repo = seededRepo()
    const { stdout, exitCode } = await run(repo, "next")
    expect(exitCode).toBe(0)
    expect(stdout.length).toBeGreaterThan(0)
  })
})

describe("gtd judge / gtd judge answer", () => {
  const JUDGE_DOCUMENT = `{"schema":${WIRE_SCHEMA},"state":{"note":"idle"},"questions":[{"id":"q1","primitive":"noul","instructions":"i","criteria":"c"}]}`

  const QUESTION = `{ id: "q1", primitive: "noul", instructions: "i", criteria: "c" }`

  const judgeWorkflow = (evidence: string, then: string, vars = "{}"): string =>
    `import { read, workflow } from "@pmelab/gtd/flows"

export default workflow(
  async ({ judge, human, scope }) => {
    await judge("idle", { questions: [${QUESTION}], evidence: ${evidence} })
    await ${then}
  },
  { params: ${vars} },
)
`

  const seededRepo = (): InMemRepo =>
    seed(judgeWorkflow('{ note: "idle" }', 'scope({}, ({ agent }) => agent("working", "go"))'))

  const seededRepoWithoutJudge = (): InMemRepo => seed(IDLE_THEN_WORKING)

  const seededLandingRepo = (): InMemRepo =>
    seed(judgeWorkflow('{ note: "idle" }', 'human("landed", "done")'))

  it("gtd judge prints the judge document verbatim, plus exactly one trailing newline", async () => {
    const repo = seededRepo()
    const { stdout, exitCode } = await run(repo, "judge")
    expect(exitCode).toBe(0)
    expect(stdout).toBe(`${JUDGE_DOCUMENT}\n`)
  })

  it("gtd judge --json prints the same document — a read-only peek, no mutation", async () => {
    const repo = seededRepo()
    const before = repo.commitHistory().length
    const { stdout, exitCode } = await run(repo, "judge", "--json")
    expect(exitCode).toBe(0)
    expect(stdout).toBe(`${JUDGE_DOCUMENT}\n`)
    expect(repo.commitHistory()).toHaveLength(before)
  })

  it("gtd judge refuses through the ordinary error envelope when the rest is no judge step", async () => {
    const repo = seededRepoWithoutJudge()
    const { exitCode, stderr, stdout } = await run(repo, "judge")
    expect(exitCode).toBe(1)
    expect(stdout).toBe("")
    expect(stderr).toContain('declares no "judge:"')
  })

  it("polling gtd judge twice reads byte-identical output — a peek, not a dispatch", async () => {
    const repo = seededRepo()
    const first = await run(repo, "judge")
    const second = await run(repo, "judge")
    expect(first.stdout).toBe(second.stdout)
  })

  const runWithStdin = async (
    stdin: string,
    repo: InMemRepo,
    ...args: string[]
  ): Promise<{
    readonly stdout: string
    readonly stderr: string
    readonly exitCode: number
  }> => {
    const { io, result } = makeCapturingCliIo(repo, {}, {}, stdin)
    await Effect.runPromise(runCli(["node", "gtd.js", ...args], io))
    return result()
  }

  const VERDICT = JSON.stringify([{ id: "q1", answer: true, p: 0.97 }])

  it("gtd judge answer decodes a verdict on stdin against the pending question ids and succeeds", async () => {
    const repo = seededRepo()
    const { exitCode, stdout } = await runWithStdin(VERDICT, repo, "judge", "answer")
    expect(exitCode).toBe(0)
    expect(stdout.length).toBeGreaterThan(0)
  })

  it("gtd judge answer refuses a verdict naming a question id the pending judgment never declared, with the usage-error exit code", async () => {
    const repo = seededRepo()
    const { exitCode, stderr } = await runWithStdin(
      JSON.stringify([{ id: "not-a-real-question", answer: true, p: 0.97 }]),
      repo,
      "judge",
      "answer",
    )
    expect(exitCode).toBe(2)
    expect(stderr).toContain("does not match the pending questions")
  })

  it("gtd judge answer refuses when stdin is not valid JSON at all, with the usage-error exit code", async () => {
    const repo = seededRepo()
    const { exitCode, stderr } = await runWithStdin("not json", repo, "judge", "answer")
    expect(exitCode).toBe(2)
    expect(stderr).toContain("stdin is not valid JSON")
  })

  it("gtd judge answer refuses a verdict whose p is above 1 — an unvalidated p would clear every minP", async () => {
    const repo = seededRepo()
    const { exitCode, stderr } = await runWithStdin(
      JSON.stringify([{ id: "q1", answer: true, p: 5 }]),
      repo,
      "judge",
      "answer",
    )
    expect(exitCode).toBe(2)
    expect(stderr).toContain("does not match the pending questions")
  })

  it("gtd judge answer refuses a verdict whose p is negative", async () => {
    const repo = seededRepo()
    const { exitCode, stderr } = await runWithStdin(
      JSON.stringify([{ id: "q1", answer: true, p: -0.1 }]),
      repo,
      "judge",
      "answer",
    )
    expect(exitCode).toBe(2)
    expect(stderr).toContain("does not match the pending questions")
  })

  it("gtd judge answer refuses through the ordinary error envelope when the rest is no judge step", async () => {
    const repo = seededRepoWithoutJudge()
    const { exitCode, stderr } = await runWithStdin("[]", repo, "judge", "answer")
    expect(exitCode).toBe(1)
    expect(stderr).toContain('declares no "judge:"')
  })

  it("gtd judge answer lands the step commit itself, carrying a Gtd-Judge: trailer", async () => {
    const repo = seededLandingRepo()
    const { stdout, exitCode } = await runWithStdin(VERDICT, repo, "judge", "answer")
    expect(exitCode).toBe(0)
    expect(stdout).not.toContain("--json=script")
    expect(repo.lastCommitSubject()).toBe("gtd(judge): idle → landed")
    expect(repo.lastCommitMessage()).toContain('Gtd-Judge: {"id":"q1","answer":true,"p":0.97}')
  })

  it("gtd judge answer --json=script is an unknown selector (exit 2)", async () => {
    const repo = seededLandingRepo()
    const before = repo.commitHistory().length
    const { exitCode } = await runWithStdin(VERDICT, repo, "judge", "answer", "--json=script")
    expect(exitCode).toBe(2)
    expect(repo.commitHistory()).toHaveLength(before)
  })

  // The judged render's own truncation flag must reach the landing commit —
  // not a fresh re-resolve of the rest.
  const seededTruncatingLandingRepo = (judgeBudgetBytes: string, bigContent: string): InMemRepo =>
    seed(
      judgeWorkflow(
        '{ big: read(".gtd/BIG.md") ?? "" }',
        'human("landed", "done")',
        `{ judgeBudgetBytes: "${judgeBudgetBytes}" }`,
      ),
      { ".gtd/BIG.md": bigContent },
    )

  it("gtd judge answer records no truncation on the landing commit — replay recomputes the cut from the budget", async () => {
    const repo = seededTruncatingLandingRepo("20", "aaaaaaaaaa\nbbbbbbbbbb\ncccccccccc\n")
    const { exitCode } = await runWithStdin(VERDICT, repo, "judge", "answer")
    expect(exitCode).toBe(0)
    expect(repo.lastCommitMessage()).not.toContain("Gtd-Payload:")
  })
})

describe("runCommand — the repository-root guard's messages", () => {
  const guarded = async (
    override: (
      git: Context.Service.Shape<typeof GitService>,
      host: Context.Service.Shape<typeof Host>,
    ) => Effect.Effect<unknown, Error, CommandRequirements>,
  ): Promise<string> => {
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        return yield* override(yield* GitService, yield* Host)
      }).pipe(Effect.provide(testLayers(seedIdle()))),
    )
    return Exit.isFailure(exit) ? (Cause.squash(exit.cause) as Error).message : ""
  }
  const out = { write: () => {}, flush: () => {} }
  const next = runCommand({ kind: "next" }, { kind: "off" }, out)

  it("outside a git repository says so instead of quoting git", async () => {
    const message = await guarded((git) =>
      next.pipe(
        Effect.provideService(GitService, {
          ...git,
          topLevel: () =>
            Effect.fail(
              new Error(
                "git rev-parse --show-toplevel failed (exit 128): fatal: not a git repository (or any of the parent directories): .git",
              ),
            ),
        }),
      ),
    )
    expect(message).toBe("gtd: not a git repository — run gtd inside one (`git init` makes one)")
  })

  it("from a subdirectory names the root to cd to", async () => {
    const message = await guarded((_git, host) =>
      next.pipe(
        Effect.provideService(Host, {
          ...host,
          root: "/repo/my sub",
          realPath: (path: string) => Effect.succeed(path),
        }),
      ),
    )
    expect(message).toBe(
      "gtd: run gtd from the repository root — cd /repo (the current directory is /repo/my sub)",
    )
  })
})

describe("steering schema", () => {
  const PLAN = `import { many, section, singleSelect, steeringFile } from "@pmelab/gtd/flows"

const plan = steeringFile(".gtd/PLAN.md", {
  sections: [section("Plan"), section("Questions", many(singleSelect()))],
})

export default async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "hi")
  await agent("planning", "write the plan", { file: plan })
  await human("reviewing", "review the plan", { file: plan })
})
`
  const GOOD = "## Plan\n\nDo it.\n\n## Questions\n\n### 🔘 Which?\n\n- [ ] A\n- [ ] B\n"
  const next = async (repo: InMemRepo): Promise<Record<string, unknown>> =>
    JSON.parse((await run(repo, "next", "--json")).stdout) as Record<string, unknown>

  it("tells the agent the structure its file must have", async () => {
    const repo = seed(PLAN)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    const content = (await next(repo)).content as string
    expect(content).toContain(".gtd/PLAN.md must have exactly these sections")
    expect(content).toContain("- ## Questions\n  - any number of 🔘 single select")
  })

  it("sends an agent turn with an edited heading back to retry", async () => {
    const repo = seed(PLAN)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    await landTurn(repo, {
      ".gtd/PLAN.md": GOOD.replace("## Plan", "## The plan"),
    })
    const after = await next(repo)
    expect(after.state).toBe("planning")
    expect(after.content).toContain('missing section "Plan"')
  })

  it("shows a person the parts a gate file lacks", async () => {
    const repo = seed(PLAN)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    await landTurn(repo, { ".gtd/PLAN.md": GOOD })
    expect((await next(repo)).state).toBe("reviewing")
    repo.writeFile(".gtd/PLAN.md", GOOD.replace("## Plan", "## The plan"))
    const content = (await next(repo)).content as string
    expect(content).toContain("Missing in .gtd/PLAN.md:")
    expect(content).toContain('- missing section "Plan"')
  })

  it("sends a human edit that breaks the schema back to the gate", async () => {
    const repo = seed(PLAN)
    await landTurn(repo, { "NOTE.md": "a note\n" })
    await landTurn(repo, { ".gtd/PLAN.md": GOOD })
    repo.writeFile(".gtd/PLAN.md", GOOD.replace("## Questions", "## Queries"))
    await landAndApply(repo)
    const after = await next(repo)
    expect(after.state).toBe("reviewing")
    expect(after.content).toContain('missing section "Questions"')
  })
})

it("gtd drive --box asks for the stack the box sent, with the kit below this machine's home", async () => {
  const asked: unknown[][] = []
  const { io, result } = makeCapturingCliIo(
    new InMemRepo(),
    { GTD_LEG: "leg-1", GTD_LEG_STACK: '{"project":"app"}', GTD_KIT: "~/kits/k" },
    {
      legStack: async (...args) => {
        asked.push(args)
        throw new Error("no stack here")
      },
    },
  )
  const argv = ["drive", "--box", "/box", "--mirror", "/mirror", "--branch", "main"]
  await Effect.runPromise(runCli(["node", "gtd.js", ...argv], io))
  expect(asked).toEqual([['{"project":"app"}', "/repo/kits/k"]])
  expect(result().exitCode).toBe(1)
  expect(result().stderr).toContain("no stack here")
})

describe("gtd triage and gtd resolve — one headless agent turn", () => {
  const seededRepo = (): InMemRepo => {
    const repo = new InMemRepo()
    repo.writeFile("NOTE.md", "a note\n")
    repo.writeFile("gtd.config.ts", IDLE_THEN_WORKING)
    repo.seedCommit("gtd: init")
    return repo
  }

  type Assist = ToolCommands["Service"]["assist"]
  const runWith = async (repo: InMemRepo, assist: Assist, ...args: string[]) => {
    const { io, result } = makeCapturingCliIo(repo, {}, { assist })
    await Effect.runPromise(runCli(["node", "gtd.js", ...args], io))
    return result()
  }

  it("prints the agent's answer; the label defaults to gtd next's label, else its state", async () => {
    const repo = seededRepo()
    const next = JSON.parse((await run(repo, "next", "--json")).stdout) as {
      label?: string
      state: string
    }
    const asked: Parameters<Assist>[0][] = []
    const { stdout, exitCode } = await runWith(
      repo,
      async (request) => {
        asked.push(request)
        return { ok: true, answer: "the pin is stale\nREDRIVE", failure: undefined }
      },
      "triage",
    )
    expect(exitCode).toBe(0)
    expect(stdout).toBe("the pin is stale\nREDRIVE\n")
    expect(asked).toEqual([
      { task: "triage", label: next.label ?? next.state, cwd: expect.any(String) },
    ])
  })

  it("passes the label it is given, and the task", async () => {
    const asked: Parameters<Assist>[0][] = []
    await runWith(
      seededRepo(),
      async (request) => {
        asked.push(request)
        return { ok: true, answer: "RESOLVED", failure: undefined }
      },
      "resolve",
      "merge conflict in a.ts",
    )
    expect(asked.map(({ task, label }) => ({ task, label }))).toEqual([
      { task: "resolve", label: "merge conflict in a.ts" },
    ])
  })

  it("exits 1 when the turn fails or writes no answer", async () => {
    const failed = await runWith(
      seededRepo(),
      async () => ({ ok: false, answer: "", failure: "claude exited 1" }),
      "triage",
    )
    expect(failed.exitCode).toBe(1)
    expect(failed.stderr).toContain("gtd triage: the agent turn failed — claude exited 1")
    const silent = await runWith(
      seededRepo(),
      async () => ({ ok: true, answer: "", failure: undefined }),
      "resolve",
    )
    expect(silent.exitCode).toBe(1)
    expect(silent.stderr).toContain("gtd resolve: the agent wrote no answer")
  })
})
