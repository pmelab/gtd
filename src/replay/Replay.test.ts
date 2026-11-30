import { beforeEach, describe, expect, it } from "vitest"
import fc from "fast-check"
import {
  FLOWS_PROTOCOL,
  agent,
  changes,
  head,
  human,
  judge,
  kept,
  mark,
  read,
  refuse,
  restart,
  run,
  commit,
  scope,
  type Flow,
  type ScopeAccess,
} from "../flows/index.js"
import type { Episode, ReplayOutcome } from "./Replay.js"
import {
  formatCommitMessage,
  replay,
  treeFromRecord,
  type JudgeVerdict,
  type TreeView,
} from "./index.js"

// A tiny in-memory history: each `land` commits a tree and a message, the way
// a landing would, so tests read like the process they model.
interface Commit {
  readonly hash: string
  readonly message: string
  readonly tree: TreeView
  readonly kept?: { readonly hash: string; readonly tree: TreeView }
}

const hashOf = (n: number): string => n.toString(16).padStart(40, "0")

class History {
  readonly commits: Commit[] = []
  files: Record<string, string> = {}
  private counter = 1

  land(
    actor: string,
    from: string,
    occurrence: number,
    to: string,
    edit: Record<string, string | null> = {},
    judgeVerdicts?: readonly JudgeVerdict[],
  ): this {
    this.apply(edit)
    this.commits.push({
      hash: hashOf(this.counter++),
      message: formatCommitMessage({
        actor,
        from,
        to,
        step: { name: from, occurrence },
        ...(judgeVerdicts !== undefined ? { judge: judgeVerdicts } : {}),
      }),
      tree: treeFromRecord({ ...this.files }),
    })
    return this
  }

  raw(
    message: string,
    edit: Record<string, string | null> = {},
    keptTip?: { hash: string; files: Record<string, string> },
  ): this {
    this.apply(edit)
    this.commits.push({
      hash: hashOf(this.counter++),
      message,
      tree: treeFromRecord({ ...this.files }),
      ...(keptTip !== undefined
        ? { kept: { hash: keptTip.hash, tree: treeFromRecord(keptTip.files) } }
        : {}),
    })
    return this
  }

  private apply(edit: Record<string, string | null>): void {
    const next = { ...this.files }
    for (const [path, content] of Object.entries(edit)) {
      if (content === null) delete next[path]
      else next[path] = content
    }
    this.files = next
  }

  episode(): Episode {
    return {
      base: { hash: hashOf(0), tree: treeFromRecord({ "README.md": "# x\n" }) },
      commits: this.commits,
    }
  }
}

const replayOf = (
  wf: Flow,
  h: History,
  extra: {
    pending?: Record<string, string>
    verdicts?: JudgeVerdict[]
    treeAt?: (hash: string) => TreeView | undefined
  } = {},
): Promise<ReplayOutcome> =>
  replay({
    flow: wf,
    episode: h.episode(),
    vars: { cap: "2" },
    env: {},
    start: hashOf(0),
    budgetBytes: 1024,
    ...(extra.treeAt !== undefined ? { treeAt: extra.treeAt } : {}),
    ...(extra.pending !== undefined
      ? {
          pending: {
            tree: treeFromRecord({ ...h.files, ...extra.pending }),
            ...(extra.verdicts !== undefined ? { verdicts: extra.verdicts } : {}),
          },
        }
      : {}),
  })

const PROTOCOL_KEY = Symbol.for("@pmelab/gtd/flow-protocol")

describe("the flows protocol handshake", () => {
  it("installs the protocol it implements under the registered key", async () => {
    let seen: unknown
    await replayOf(async () => {
      seen = (globalThis as Record<symbol, unknown>)[PROTOCOL_KEY]
      await human("idle")
    }, new History())
    expect(seen).toBe(FLOWS_PROTOCOL)
  })

  it("refuses a mismatch the workflow caught and swallowed", async () => {
    const outcome = await replayOf(async () => {
      ;(globalThis as Record<symbol, unknown>)[PROTOCOL_KEY] = FLOWS_PROTOCOL + 1
      await human("idle").catch(() => undefined)
    }, new History())
    expect(outcome).toEqual({
      kind: "failed",
      message: `gtd: the workflow speaks flows protocol ${FLOWS_PROTOCOL}, but the engine installed protocol ${FLOWS_PROTOCOL + 1} — upgrade the @pmelab/gtd the workflow imports`,
    })
  })

  it("frames an ordinary workflow error as the workflow throwing", async () => {
    const outcome = await replayOf(async () => {
      throw new Error("boom")
    }, new History())
    expect(outcome).toEqual({ kind: "failed", message: "gtd: the workflow threw: boom" })
  })

  it("unwraps a mismatch thrown by a second copy of the flows facade", async () => {
    // A workflow package resolving its own @pmelab/gtd throws that copy's
    // class, which `instanceof` against the engine's copy never matches.
    class FlowsProtocolError extends Error {
      override name = "FlowsProtocolError"
    }
    const outcome = await replayOf(async () => {
      throw new FlowsProtocolError("gtd: the workflow speaks flows protocol 0")
    }, new History())
    expect(outcome).toEqual({
      kind: "failed",
      message: "gtd: the workflow speaks flows protocol 0",
    })
  })
})

const restName = (outcome: ReplayOutcome): string => {
  if (outcome.kind !== "rest") throw new Error(`expected a rest, got ${JSON.stringify(outcome)}`)
  return `${outcome.rest.name}#${outcome.rest.id.occurrence}`
}

// Plain loops, a counter cap, and helper-driven branches: the shape the
// workflow might have.
const fixLoop = async () => {
  await human("idle", { file: "TODO.md" })
  for (let attempt = 1; ; attempt++) {
    await run("check", "npm test")
    if (read(".gtd/FEEDBACK.md") === undefined) break
    if (attempt > 2) {
      await human("stuck")
      continue
    }
    await agent("fix", "fix it")
  }
  await human("done")
}

describe("replay", () => {
  it("rests at the first step of an empty episode", async () => {
    expect(restName(await replayOf(fixLoop, new History()))).toBe("idle#1")
  })

  it("answers each step from its commit and rests at the first step without one", async () => {
    const h = new History()
      .land("human", "idle", 1, "check", { "TODO.md": "go" })
      .land("check", "check", 1, "fix", { ".gtd/FEEDBACK.md": "red" })
    expect(restName(await replayOf(fixLoop, h))).toBe("fix#1")
  })

  it("branches on the tree the step committed", async () => {
    const h = new History()
      .land("human", "idle", 1, "check", { "TODO.md": "go" })
      .land("check", "check", 1, "done", {})
    expect(restName(await replayOf(fixLoop, h))).toBe("done#1")
  })

  it("counts loop rounds with an ordinary counter", async () => {
    const h = new History().land("human", "idle", 1, "check", { "TODO.md": "go" })
    for (let round = 1; round <= 2; round++) {
      h.land("check", "check", round, "fix", { ".gtd/FEEDBACK.md": `red ${round}` })
      h.land("agent", "fix", round, "check", { "src/a.ts": `${round}` })
    }
    h.land("check", "check", 3, "stuck", { ".gtd/FEEDBACK.md": "red 3" })
    expect(restName(await replayOf(fixLoop, h))).toBe("stuck#1")
  })

  it("is deterministic: the same history always yields the same rest", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.boolean(), { maxLength: 6 }), async (reds) => {
        const h = new History().land("human", "idle", 1, "check", { "TODO.md": "go" })
        let checks = 0
        let fixes = 0
        for (const red of reds) {
          checks++
          if (!red) {
            h.land("check", "check", checks, "done", { ".gtd/FEEDBACK.md": null })
            break
          }
          const to = checks > 2 ? "stuck" : "fix"
          h.land("check", "check", checks, to, { ".gtd/FEEDBACK.md": `red ${checks}` })
          if (to === "stuck") {
            h.land("human", "stuck", checks - 2, "check")
          } else {
            fixes++
            h.land("agent", "fix", fixes, "check", { "src/a.ts": `${fixes}` })
          }
        }
        const first = await replayOf(fixLoop, h)
        const second = await replayOf(fixLoop, h)
        expect(first.kind).not.toBe("divergence")
        expect(JSON.stringify(second)).toBe(JSON.stringify(first))
      }),
      { numRuns: 40 },
    )
  })

  describe("divergence", () => {
    it("is reported when a commit records a different step than replay reaches", async () => {
      const h = new History().land("human", "idle", 1, "check", { "TODO.md": "go" })
      h.land("check", "fix", 1, "check", { ".gtd/FEEDBACK.md": "red" })
      const outcome = await replayOf(fixLoop, h)
      expect(outcome.kind).toBe("divergence")
      expect(outcome.kind === "divergence" && outcome.message).toContain('expected "check#1"')
    })

    it("is reported when a step commit carries no Gtd-Step trailer", async () => {
      const h = new History().raw("gtd(human): idle → check", { "TODO.md": "go" })
      const outcome = await replayOf(fixLoop, h)
      expect(outcome.kind).toBe("divergence")
      expect(outcome.kind === "divergence" && outcome.message).toContain("records no step")
    })

    it("is reported when the subject names a different next step than replay reaches", async () => {
      const h = new History().land("human", "idle", 1, "fix", { "TODO.md": "go" })
      const outcome = await replayOf(fixLoop, h)
      expect(outcome.kind).toBe("divergence")
      expect(outcome.kind === "divergence" && outcome.message).toContain('reached "check"')
    })

    it("is reported when history continues past the end of the flow", async () => {
      const short = async () => {
        await human("only")
      }
      const h = new History().land("human", "only", 1, "only").land("human", "only", 2, "only")
      expect((await replayOf(short, h)).kind).toBe("divergence")
    })
  })

  it("skips an attempt — an empty, trailer-less self-loop at the resting step", async () => {
    const h = new History()
      .land("human", "idle", 1, "check", { "TODO.md": "go" })
      .land("check", "check", 1, "fix", { ".gtd/FEEDBACK.md": "red" })
      .raw("gtd(agent): fix")
    expect(restName(await replayOf(fixLoop, h))).toBe("fix#1")
  })

  it("lands a pending turn on the resting step and rests at the next one", async () => {
    const h = new History().land("human", "idle", 1, "check", { "TODO.md": "go" })
    const outcome = await replayOf(fixLoop, h, { pending: { ".gtd/FEEDBACK.md": "red" } })
    expect(outcome.kind === "rest" && outcome.landed?.name).toBe("check")
    expect(restName(outcome)).toBe("fix#1")
  })

  it("collects marks made after the pending turn's step resolved, in call order", async () => {
    const wf = async () => {
      mark("before", "no-turn-yet")
      await human("idle")
      mark("risk-tier", "high")
      mark("production-signal", "a")
      mark("production-signal", "b")
      await agent("next", "go")
    }
    const h = new History()
    const outcome = await replayOf(wf, h, { pending: { "TODO.md": "go" } })
    expect(outcome.kind === "rest" && outcome.marks).toEqual([
      { name: "risk-tier", value: "high" },
      { name: "production-signal", value: "a" },
      { name: "production-signal", value: "b" },
    ])
  })

  it("ignores marks made while replaying history, and has none without a pending turn", async () => {
    const wf = async () => {
      await human("idle")
      mark("risk-tier", "high")
      await agent("next", "go")
      mark("late", "x")
      await agent("last", "go")
    }
    const h = new History().land("human", "idle", 1, "next", { "TODO.md": "go" })
    const resting = await replayOf(wf, h)
    expect(resting.kind === "rest" && resting.marks).toEqual([])
    const landing = await replayOf(wf, h, { pending: { "a.txt": "a" } })
    expect(landing.kind === "rest" && landing.marks).toEqual([{ name: "late", value: "x" }])
  })

  it("carries marks on an ended outcome", async () => {
    const wf = async () => {
      await human("idle")
      mark("done", "yes")
    }
    const outcome = await replayOf(wf, new History(), { pending: { "TODO.md": "go" } })
    expect(outcome.kind === "ended" && outcome.marks).toEqual([{ name: "done", value: "yes" }])
  })

  it("reads helpers against the replay position, not the working tree", async () => {
    const wf = async () => {
      await human("write")
      if (changes({ paths: ".gtd/*.md" }).some((c) => c.status === "added"))
        await agent("saw", read(".gtd/NOTE.md") ?? "")
      else await agent("missed", "nothing")
    }
    const h = new History().land("human", "write", 1, "saw", { ".gtd/NOTE.md": "hello" })
    const outcome = await replayOf(wf, h)
    expect(restName(outcome)).toBe("saw#1")
    expect(
      outcome.kind === "rest" &&
        outcome.rest.request.kind === "agent" &&
        outcome.rest.request.prompt,
    ).toBe("hello")
  })

  it("reports what the last step changed, with content on both sides", async () => {
    let seen: unknown
    const wf = async () => {
      for (;;) {
        await human("write")
        seen = changes().map(({ path, status, before, after }) => ({ path, status, before, after }))
      }
    }
    const h = new History()
      .land("human", "write", 1, "write", { keep: "old", gone: "bye" })
      .land("human", "write", 2, "write", { keep: "new", gone: null, fresh: "hi" })
    await replayOf(wf, h)
    expect(seen).toEqual([
      { path: "fresh", status: "added", before: undefined, after: "hi" },
      { path: "gone", status: "deleted", before: "bye", after: undefined },
      { path: "keep", status: "modified", before: "old", after: "new" },
    ])
  })

  it("changes({ since }) diffs the tree at hash to the tree replay stands on", async () => {
    let seen: unknown
    const wf = async () => {
      const since = hashOf(1)
      for (;;) {
        await human("write")
        seen = changes({ since }).map(({ path, status }) => ({ path, status }))
      }
    }
    const h = new History()
      .land("human", "write", 1, "write", { a: "1" })
      .land("human", "write", 2, "write", { b: "1" })
      .land("human", "write", 3, "write", { c: "1" })
    await replayOf(wf, h)
    expect(seen).toEqual([
      { path: "b", status: "added" },
      { path: "c", status: "added" },
    ])
  })

  it("changes({ since }) reaches a commit before the episode through treeAt, and { to } ends earlier", async () => {
    let fromOlder: unknown
    let upTo: unknown
    let filtered: unknown
    const older = "f".repeat(40)
    const wf = async () => {
      for (;;) {
        await human("write")
        fromOlder = changes({ since: older }).paths
        upTo = changes({ since: hashOf(0), to: hashOf(1) }).paths
        filtered = changes({ since: hashOf(0), paths: ["a", "nope"] }).paths
      }
    }
    const h = new History()
      .land("human", "write", 1, "write", { a: "1" })
      .land("human", "write", 2, "write", { b: "1" })
    await replayOf(wf, h, { treeAt: (hash) => (hash === older ? treeFromRecord({}) : undefined) })
    expect(fromOlder).toEqual(["a", "b"])
    expect(upTo).toEqual(["a", "README.md"])
    expect(filtered).toEqual(["a"])
  })

  it("changes({ since }) resolves against the episode base, and is empty over a zero-length range", async () => {
    let seenFromBase: unknown
    let seenFromLast: unknown
    const wf = async () => {
      for (;;) {
        await human("write")
        seenFromBase = changes({ since: hashOf(0) }).paths
        seenFromLast = changes({ since: hashOf(2) }).paths
      }
    }
    const h = new History()
      .land("human", "write", 1, "write", { a: "1" })
      .land("human", "write", 2, "write", { b: "1" })
    await replayOf(wf, h)
    expect(seenFromBase).toEqual(["a", "b", "README.md"])
    expect(seenFromLast).toEqual([])
  })

  // A squash or rebase never strands a captured hash: `since` is never
  // persisted, and every replay re-derives its own commit list from whatever
  // history exists at that moment (see the comment at `treeAt`). What DOES
  // reach the guard is a hash from outside that run entirely — read out of
  // state, from another branch, or otherwise fabricated. This case models
  // that: a hash real in one episode, handed to a second, unrelated episode
  // that never held it.
  it("fails the step when changes({ since }) is given a hash that resolved in an earlier episode but not this one", async () => {
    const hash = hashOf(2)
    const wf = async () => {
      for (;;) {
        await human("write")
        changes({ since: hash })
      }
    }
    // First: prove `hash` really does resolve — a two-commit episode where it
    // names the second commit.
    const resolvable = new History()
      .land("human", "write", 1, "write", { a: "1" })
      .land("human", "write", 2, "write", { b: "1" })
    const resolved = await replayOf(wf, resolvable)
    expect(resolved.kind).not.toBe("failed")

    // Then: a squash collapses those two commits into one, so the same hash
    // no longer names anything in this episode's commit list.
    const squashed = new History().land("human", "write", 1, "write", { a: "1", b: "1" })
    const outcome = await replayOf(wf, squashed)
    expect(outcome.kind).toBe("failed")
    expect(outcome.kind === "failed" && outcome.message).toContain(
      `changes(since: ${hash}): ${hash} is not a commit on this branch`,
    )
    expect(outcome.kind === "failed" && outcome.message).toContain("pass a hash this run read from")
  })

  it("keeps a local variable across replayed steps", async () => {
    let seen: string | undefined = "unset"
    const wf = async () => {
      let previous: string | undefined
      for (;;) {
        await run("check", "true")
        seen = previous
        previous = read("OUT")
        await human("look")
      }
    }
    const h = new History()
      .land("check", "check", 1, "look", { OUT: "first" })
      .land("human", "look", 1, "check")
      .land("check", "check", 2, "look", { OUT: "second" })
    await replayOf(wf, h)
    expect(seen).toBe("first")
  })

  it("answers a judge step from its Gtd-Judge trailer", async () => {
    const question = { id: "verdict", primitive: "choice", instructions: "", criteria: "" } as const
    const wf = async () => {
      const { answers } = await judge("same", { questions: [question], evidence: {} })
      const verdict = answers.verdict
      if (verdict?.answer === "identical" && verdict.p >= 0.7) await human("escalate")
      else await human("retry")
    }
    const confident = new History().land("judge", "same", 1, "escalate", {}, [
      { id: "verdict", answer: "identical", p: 0.9 },
    ])
    expect(restName(await replayOf(wf, confident))).toBe("escalate#1")
    const unsure = new History().land("judge", "same", 1, "retry", {}, [
      { id: "verdict", answer: "identical", p: 0.5 },
    ])
    expect(restName(await replayOf(wf, unsure))).toBe("retry#1")
    const skipped = new History().land("judge", "same", 1, "retry")
    expect(restName(await replayOf(wf, skipped))).toBe("retry#1")
  })

  it("prefixes names inside scope() and derives the memory scope from the name", async () => {
    const wf = () => scope("build", () => scope("health", () => agent("fix", "x")))
    const outcome = await replayOf(wf, new History())
    expect(restName(outcome)).toBe("build.health.fix#1")
    expect(outcome.kind === "rest" && outcome.rest.memoryScope).toBe("build.health")
  })

  it("gives a scope's model to the agent steps inside, and refuses two identities in one scope", async () => {
    const wf = () =>
      scope({ model: "smart" }, async () => {
        await agent("one", "a")
        await scope({ name: "plan", model: "base" }, () => agent("two", "b"))
        await agent("three", "c", { model: "base" })
      })
    const modelAt = (outcome: ReplayOutcome) =>
      outcome.kind === "rest" &&
      outcome.rest.request.kind === "agent" &&
      outcome.rest.request.options.model
    expect(modelAt(await replayOf(wf, new History()))).toBe("smart")
    const h = new History().land("agent", "one", 1, "plan.two", { a: "1" })
    expect(modelAt(await replayOf(wf, h))).toBe("base")
    h.land("agent", "plan.two", 1, "three", { b: "1" })
    expect((await replayOf(wf, h)).kind).toBe("failed")
  })

  it("ends the episode on return and on restart", async () => {
    const returning = async () => {
      await human("only")
    }
    const h = new History().land("human", "only", 1, "only")
    expect(await replayOf(returning, h)).toMatchObject({ kind: "ended", via: "return" })

    const restarting = async () => {
      await human("first")
      await restart()
      await human("never")
    }
    const r = new History().land("human", "first", 1, "first")
    expect(await replayOf(restarting, r)).toMatchObject({ kind: "ended", via: "restart" })
  })

  it("reports refuse() as a refusal and a throw as a failure", async () => {
    const refusing = async () => {
      await human("gate")
      if (read("bad") !== undefined) refuse("no bad files")
      await human("next")
    }
    const outcome = await replayOf(refusing, new History(), { pending: { bad: "x" } })
    expect(outcome).toEqual({ kind: "refused", message: "no bad files" })

    const throwing = async () => {
      throw new Error("boom")
    }
    expect(await replayOf(throwing, new History())).toMatchObject({ kind: "failed" })
  })

  it("fails a run step whose body is not a shell script", async () => {
    const wf = async () => {
      await run("check", (() => undefined) as unknown as string)
    }
    const outcome = await replayOf(wf, new History())
    expect(outcome).toMatchObject({ kind: "failed" })
    expect(outcome.kind === "failed" && outcome.message).toContain("shell script string")
  })

  it("fails a commit step with an empty message", async () => {
    const wf = async () => {
      await commit("shipping", "  ")
    }
    const outcome = await replayOf(wf, new History())
    expect(outcome.kind === "failed" && outcome.message).toContain("non-empty commit message")
  })

  it('treats the step kind "ship" from a bundled older copy as "commit"', async () => {
    const seen: { value?: string | undefined } = {}
    const wf = async () => {
      const holder = globalThis as Record<symbol, { step: (r: unknown) => Promise<unknown> }>
      const context = holder[Symbol.for("@pmelab/gtd/flow-context")]!
      seen.value = (await context.step({
        kind: "ship",
        name: "shipping",
        message: "feat: a thing",
        options: { label: "x" },
      })) as string
      await human("after")
    }
    const message = formatCommitMessage({
      actor: "check",
      from: "shipping",
      to: "after",
      step: { name: "shipping", occurrence: 1 },
    })
    const h = new History().raw(message)
    h.commits[0] = { ...h.commits[0]!, mergeParent: hashOf(99) } as never
    const outcome = await replayOf(wf, h)
    expect(restName(outcome)).toBe("after#1")
    expect(seen.value).toBe(hashOf(99))
  })

  it("fails a flow that awaits something other than a step", async () => {
    const waiting = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      await human("late")
    }
    const outcome = await replayOf(waiting, new History())
    expect(outcome.kind === "failed" && outcome.message).toContain("not a step")
  })
})

describe("replay: a commit step's value", () => {
  const SHIP = hashOf(99)
  const shipFlow = (seen: { value?: string | undefined }) => async () => {
    seen.value = await commit("shipping", "feat: a thing")
    await human("after")
  }
  const landing = (message: string, mergeParent?: string) => {
    const h = new History().raw(message)
    return mergeParent === undefined
      ? h
      : Object.assign(h, {
          commits: h.commits.map((c) => ({ ...c, mergeParent })),
        })
  }
  const ship6 = formatCommitMessage({
    actor: "check",
    from: "shipping",
    to: "after",
    step: { name: "shipping", occurrence: 1 },
  })

  it("is the second parent in format 6", async () => {
    const seen: { value?: string | undefined } = {}
    await replayOf(shipFlow(seen), landing(ship6, SHIP))
    expect(seen.value).toBe(SHIP)
  })

  it("is undefined when the landing has one parent", async () => {
    const seen: { value?: string | undefined } = { value: "x" }
    await replayOf(shipFlow(seen), landing(ship6))
    expect(seen.value).toBeUndefined()
  })

  it("is the Gtd-Shipped trailer in format 5", async () => {
    const seen: { value?: string | undefined } = {}
    const old = ship6.replace("Gtd-Format: 6", `Gtd-Format: 5\nGtd-Shipped: ${SHIP}`)
    await replayOf(shipFlow(seen), landing(old, hashOf(98)))
    expect(seen.value).toBe(SHIP)
  })
})

describe("replay: keep", () => {
  let seen: { read?: string | undefined; changes?: number }
  beforeEach(() => {
    seen = {}
  })
  const keepFlow =
    (name = "naive"): Flow =>
    async () => {
      await human("idle")
      await agent(name, "p", { keep: true })
      seen.read = read("naive.txt")
      seen.changes = changes().length
      await human("after")
    }

  it("accepts keep as an agent option", async () => {
    const h = new History().land("human", "idle", 1, "naive", {})
    const outcome = await replayOf(keepFlow(), h)
    expect(outcome.kind).toBe("rest")
    expect(restName(outcome)).toBe("naive#1")
  })

  it("a pending turn completes the keep step but replay stays on the pre-turn tree", async () => {
    const h = new History().land("human", "idle", 1, "naive", {})
    const outcome = await replayOf(keepFlow(), h, { pending: { "naive.txt": "naive\n" } })
    expect(restName(outcome)).toBe("after#1")
    expect(outcome.kind === "rest" && outcome.landed?.name).toBe("naive")
    expect(seen.read).toBeUndefined()
    expect(seen.changes).toBe(0)
  })

  it("a marker commit answers its step and the next step is reached", async () => {
    const marker = formatCommitMessage({
      actor: "agent",
      from: "naive",
      to: "after",
      step: { name: "naive", occurrence: 1 },
    })
    const h = new History()
      .land("human", "idle", 1, "naive", {})
      .raw(`${marker}\nGtd-Kept: ${hashOf(77)}`)
    const outcome = await replayOf(keepFlow(), h)
    expect(restName(outcome)).toBe("after#1")
    expect(seen.read).toBeUndefined()
    expect(seen.changes).toBe(0)
  })

  it("rejects keep together with allowEmpty", async () => {
    const flow: Flow = async () => {
      await human("idle")
      await agent("naive", "p", { keep: true, allowEmpty: true } as never)
    }
    const h = new History().land("human", "idle", 1, "naive", {})
    const outcome = await replayOf(flow, h)
    expect(outcome.kind === "failed" && outcome.message).toContain("allowEmpty")
  })

  it.each(["a b", "a..b", "a~b", "a.lock", "a:b", "a/b"])(
    "fails naming the step when %j is not a valid ref component",
    async (name) => {
      const h = new History().land("human", "idle", 1, name, {})
      const outcome = await replayOf(keepFlow(name), h)
      expect(outcome.kind).toBe("failed")
      expect(outcome.kind === "failed" && outcome.message).toContain(`step "${name}"`)
    },
  )

  it("does not check the name of a step that does not keep", async () => {
    const flow: Flow = async () => {
      await human("idle")
      await agent("a b", "p")
    }
    const h = new History().land("human", "idle", 1, "a b", {})
    expect(restName(await replayOf(flow, h))).toBe("a b#1")
  })
})

describe("replay: kept()", () => {
  const markerFor = (name: string, to: string, occurrence = 1, tip = hashOf(77)): string =>
    `${formatCommitMessage({
      actor: "agent",
      from: name,
      to,
      step: { name, occurrence },
    })}\nGtd-Kept: ${tip}`

  type Tip = ReturnType<typeof kept>
  let seen: { before?: Tip; after?: Tip }
  beforeEach(() => {
    seen = {}
  })
  const flow =
    (name = "naive"): Flow =>
    async () => {
      await human("idle")
      seen.before = kept(name)
      await agent("naive", "p", { keep: true })
      seen.after = kept(name)
      await human("after")
    }

  it("returns the newest consumed marker's hash and its diff against the marker's tree", async () => {
    const h = new History()
      .land("human", "idle", 1, "naive", { "base.txt": "b\n" })
      .raw(
        markerFor("naive", "after"),
        {},
        { hash: hashOf(77), files: { "base.txt": "b\n", "naive.ts": "export const n = 1\n" } },
      )
    const outcome = await replayOf(flow(), h)
    expect(restName(outcome)).toBe("after#1")
    expect(seen.after?.hash).toBe(hashOf(77))
    expect(seen.after?.changes.map((c) => [c.path, c.status, c.after])).toEqual([
      ["naive.ts", "added", "export const n = 1\n"],
    ])
  })

  it("the newest of two passes wins", async () => {
    const h = new History()
      .land("human", "idle", 1, "naive", {})
      .raw(markerFor("naive", "naive", 1, hashOf(70)), {}, { hash: hashOf(70), files: { a: "1" } })
      .raw(markerFor("naive", "after", 2, hashOf(71)), {}, { hash: hashOf(71), files: { a: "2" } })
    const twice: Flow = async () => {
      await human("idle")
      await agent("naive", "p", { keep: true })
      await agent("naive", "p", { keep: true })
      seen.after = kept("naive")
      await human("after")
    }
    await replayOf(twice, h)
    expect(seen.after?.hash).toBe(hashOf(71))
    expect(seen.after?.changes.get("a")?.after).toBe("2")
  })

  it("is undefined for a step that never kept", async () => {
    const h = new History().land("human", "idle", 1, "naive", {}).land("agent", "naive", 1, "after")
    expect(restName(await replayOf(flow(), h))).toBe("after#1")
    expect(seen.after).toBeUndefined()
  })

  it("is undefined when the marker's kept object is gone", async () => {
    const h = new History().land("human", "idle", 1, "naive", {}).raw(markerFor("naive", "after"))
    expect(restName(await replayOf(flow(), h))).toBe("after#1")
    expect(seen.after).toBeUndefined()
  })

  it("resolves the name through scope() like agent()", async () => {
    const scoped: Flow = async () => {
      await human("idle")
      await scope("build", async () => {
        await agent("naive", "p", { keep: true })
        seen.after = kept("naive")
      })
      seen.before = kept("naive")
      await human("after")
    }
    const h = new History()
      .land("human", "idle", 1, "build.naive", {})
      .raw(markerFor("build.naive", "after"), {}, { hash: hashOf(77), files: { "x.ts": "x" } })
    await replayOf(scoped, h)
    expect(seen.after?.hash).toBe(hashOf(77))
    expect(seen.before).toBeUndefined()
  })

  it('shows the pending tip with hash "" during the landing decision', async () => {
    const h = new History().land("human", "idle", 1, "naive", {})
    const outcome = await replayOf(flow(), h, { pending: { "naive.ts": "n\n" } })
    expect(restName(outcome)).toBe("after#1")
    expect(seen.after?.hash).toBe("")
    expect(seen.after?.changes.map((c) => [c.path, c.status])).toEqual([["naive.ts", "added"]])
  })

  it("does not show a marker the flow has not consumed yet", async () => {
    const h = new History()
      .land("human", "idle", 1, "naive", {})
      .raw(markerFor("naive", "after"), {}, { hash: hashOf(77), files: { "x.ts": "x" } })
    await replayOf(flow(), h)
    expect(seen.before).toBeUndefined()
    expect(seen.after?.hash).toBe(hashOf(77))
  })
})

describe("replay: skills resolution", () => {
  interface Tiers {
    skills?: Record<string, readonly string[]>
    configuredSkills?: Record<string, readonly string[]>
  }

  const restOf = async (flow: Flow, tiers: Tiers = {}) => {
    const outcome = await replay({
      flow,
      episode: new History().episode(),
      vars: {},
      env: {},
      start: hashOf(0),
      budgetBytes: 1024,
      ...tiers,
    })
    return outcome
  }

  const wireSkills = async (flow: Flow, tiers: Tiers = {}) => {
    const outcome = await restOf(flow, tiers)
    if (outcome.kind !== "rest") throw new Error(`expected a rest, got ${JSON.stringify(outcome)}`)
    return outcome.rest.skills
  }

  type Body = () => Promise<void>
  const inScope =
    (options: { name: string; skills?: readonly string[] }, ...rest: Body[]): Flow =>
    async () => {
      await scope(options, async () => {
        for (const f of rest) await f()
      })
    }
  const step: Body = async () => {
    await agent("step", "prompt")
  }

  it("rejects a skills option on agent()", async () => {
    const outcome = await restOf(async () => {
      await agent("step", "prompt", { skills: ["own"] } as never)
    })
    expect(outcome).toMatchObject({
      kind: "failed",
      message: 'gtd: step "step": unknown key(s) skills in agent() options',
    })
  })

  it("reads the list a scope() option declares", async () => {
    expect(await wireSkills(inScope({ name: "a", skills: ["own"] }, step))).toEqual(["own"])
  })

  it("inherits a parent scope's list in a nested scope", async () => {
    const flow = inScope({ name: "a", skills: ["parent"] }, async () => {
      await scope("b", step)
    })
    expect(await wireSkills(flow)).toEqual(["parent"])
  })

  it("replaces the parent's list wholesale when a nested scope sets its own", async () => {
    const flow = inScope({ name: "a", skills: ["parent"] }, async () => {
      await scope({ name: "b", skills: ["child"] }, step)
    })
    expect(await wireSkills(flow)).toEqual(["child"])
  })

  it("falls back to the bundled export keyed by scope, walking up prefixes", async () => {
    const flow = inScope({ name: "a" }, async () => {
      await scope("b", step)
    })
    expect(await wireSkills(flow, { skills: { a: ["bundled"] } })).toEqual(["bundled"])
    expect(await wireSkills(flow, { skills: { a: ["x"], "a.b": ["inner"] } })).toEqual(["inner"])
  })

  it("resolves an implicit dotted scope from its own export entry", async () => {
    const flow = inScope({ name: "a" }, async () => {
      await agent("review.reviewing", "prompt")
    })
    expect(await wireSkills(flow, { skills: { a: ["x"], "a.review": ["own"] } })).toEqual(["own"])
  })

  it("ranks the config export above the scope() option above the export", async () => {
    const flow = inScope({ name: "a", skills: ["option"] }, step)
    expect(await wireSkills(flow, { skills: { a: ["bundled"] } })).toEqual(["option"])
    expect(
      await wireSkills(flow, { skills: { a: ["bundled"] }, configuredSkills: { a: ["rc"] } }),
    ).toEqual(["rc"])
  })

  it("lets a parent config entry reach a nested scope with no list, but not one with its own", async () => {
    const bare = inScope({ name: "a" }, async () => {
      await scope("b", step)
    })
    const own = inScope({ name: "a" }, async () => {
      await scope({ name: "b", skills: ["child"] }, step)
    })
    expect(await wireSkills(bare, { configuredSkills: { a: ["rc"] } })).toEqual(["rc"])
    expect(await wireSkills(own, { configuredSkills: { a: ["rc"] } })).toEqual(["child"])
  })

  it("leaves an empty resolved list absent, never []", async () => {
    const flow = inScope({ name: "a", skills: ["option"] }, step)
    expect(await wireSkills(flow, { configuredSkills: { a: [] } })).toBeUndefined()
    expect(await wireSkills(inScope({ name: "a" }, step), { skills: { a: [] } })).toBeUndefined()
  })

  it("runs two scope() calls of one memory scope with different lists as two conversations", async () => {
    const flow: Flow = async () => {
      await scope({ name: "a", skills: ["one"] }, async () => {
        await agent("first", "prompt")
      })
      await scope({ name: "a", skills: ["two"] }, async () => {
        await agent("second", "prompt")
      })
    }
    const history = new History()
    history.land("agent", "a.first", 1, "a.second", { "x.txt": "x" })
    const outcome = await replay({
      flow,
      episode: history.episode(),
      vars: {},
      env: {},
      start: hashOf(0),
      budgetBytes: 1024,
    })
    expect(outcome.kind).toBe("rest")
  })
})

describe("replay: access resolution", () => {
  interface Tiers {
    access?: Record<string, ScopeAccess>
    configuredAccess?: Record<string, ScopeAccess>
  }

  const restOf = (flow: Flow, tiers: Tiers = {}, history = new History()) =>
    replay({
      flow,
      episode: history.episode(),
      vars: {},
      env: {},
      start: hashOf(0),
      budgetBytes: 1024,
      ...tiers,
    })

  const wireAccess = async (flow: Flow, tiers: Tiers = {}) => {
    const outcome = await restOf(flow, tiers)
    if (outcome.kind !== "rest") throw new Error(`expected a rest, got ${JSON.stringify(outcome)}`)
    return outcome.rest.access
  }

  const step = async () => {
    await agent("step", "prompt")
  }

  it("is unrestricted when nothing declares access", async () => {
    expect(await wireAccess(async () => step())).toEqual({ read: null, write: null })
  })

  it("rejects an access option on agent()", async () => {
    const outcome = await restOf(async () => {
      await agent("step", "prompt", { access: { write: [] } } as never)
    })
    expect(outcome).toMatchObject({
      kind: "failed",
      message: 'gtd: step "step": unknown key(s) access in agent() options',
    })
  })

  it("lets a steering step write its steering file and nothing else", async () => {
    const flow: Flow = async () => {
      await scope({ name: "a", access: { read: ["docs/**"], write: ["src/**"] } }, async () => {
        await agent("step", "prompt", { file: ".gtd/NOTES.md" })
      })
    }
    expect(await wireAccess(flow)).toEqual({
      read: ["docs/**", ".gtd/NOTES.md"],
      write: [".gtd/NOTES.md"],
    })
  })

  it("keeps read and write independent: write grants no read", async () => {
    const flow: Flow = async () => {
      await scope({ name: "a", access: { write: ["src/**"] } }, step)
    }
    expect(await wireAccess(flow)).toEqual({ read: null, write: ["src/**"] })
    const readOnly: Flow = async () => {
      await scope({ name: "a", access: { read: ["docs/**"], write: ["src/**"] } }, step)
    }
    expect((await wireAccess(readOnly))?.read).toEqual(["docs/**"])
  })

  it("inherits a parent's access, replaces it wholesale, and reopens with {}", async () => {
    const inherit: Flow = async () => {
      await scope({ name: "a", access: { write: ["p/**"] } }, () => scope("b", step))
    }
    expect(await wireAccess(inherit)).toEqual({ read: null, write: ["p/**"] })
    const replace: Flow = async () => {
      await scope({ name: "a", access: { write: ["p/**"] } }, () =>
        scope({ name: "b", access: { read: ["c/**"] } }, step),
      )
    }
    expect(await wireAccess(replace)).toEqual({ read: ["c/**"], write: null })
    const reopen: Flow = async () => {
      await scope({ name: "a", access: { write: ["p/**"] } }, () =>
        scope({ name: "b", access: {} }, step),
      )
    }
    expect(await wireAccess(reopen)).toEqual({ read: null, write: null })
  })

  it("ranks the config export above the scope() option above the export", async () => {
    const flow: Flow = async () => {
      await scope({ name: "a", access: { write: ["option"] } }, step)
    }
    expect((await wireAccess(flow, { access: { a: { write: ["bundled"] } } }))?.write).toEqual([
      "option",
    ])
    expect(
      (
        await wireAccess(flow, {
          access: { a: { write: ["bundled"] } },
          configuredAccess: { a: { write: ["rc"] } },
        })
      )?.write,
    ).toEqual(["rc"])
    const bare: Flow = async () => {
      await scope("a", () => scope("b", step))
    }
    expect((await wireAccess(bare, { configuredAccess: { a: { write: ["rc"] } } }))?.write).toEqual(
      ["rc"],
    )
  })

  it("runs two scope() calls of one memory scope with different access as two conversations", async () => {
    const flow: Flow = async () => {
      await scope({ name: "a", access: { write: ["one"] } }, () => agent("first", "prompt"))
      await scope({ name: "a", access: { write: ["two"] } }, () => agent("second", "prompt"))
    }
    const history = new History()
    history.land("agent", "a.first", 1, "a.second", { "x.txt": "x" })
    const outcome = await restOf(flow, {}, history)
    expect(outcome.kind).toBe("rest")
  })

  it("does not conflict two steps that differ only in steering file", async () => {
    const flow: Flow = async () => {
      await scope({ name: "a", access: { write: [] } }, async () => {
        await agent("first", "prompt", { file: ".gtd/ONE.md" })
        await agent("second", "prompt", { file: ".gtd/TWO.md" })
      })
    }
    const history = new History()
    history.land("agent", "a.first", 1, "a.second", {
      "README.md": "# x\n",
      ".gtd/ONE.md": "# One\n",
    })
    const outcome = await restOf(flow, {}, history)
    expect(outcome.kind).toBe("rest")
    if (outcome.kind === "rest") expect(outcome.rest.access?.write).toEqual([".gtd/TWO.md"])
  })

  it("fails a malformed scope() access, naming the scope", async () => {
    const flow: Flow = async () => {
      await scope({ name: "a", access: { write: "src/**" } as never }, () => scope("b", step))
    }
    const outcome = await restOf(flow)
    expect(outcome).toMatchObject({ kind: "failed" })
    expect(outcome.kind === "failed" && outcome.message).toContain('scope "a"')
  })
})

describe("human({ approve })", () => {
  const gate: Flow = async () => {
    await human("gate", { approve: true })
    await human("after")
  }
  const sign = (step: string, occurrence: number) => ({
    step: { name: step, occurrence },
    name: "Test",
    email: "test@test.com",
  })
  const approval = (approved?: ReturnType<typeof sign>): string =>
    formatCommitMessage({
      actor: "human",
      from: "gate",
      to: "after",
      step: { name: "gate", occurrence: 1 },
      ...(approved !== undefined ? { approved } : {}),
    })

  it("is accepted: no unknown-option failure, the gate is the rest", async () => {
    const outcome = await replayOf(gate, new History())
    expect(outcome.kind).toBe("rest")
    if (outcome.kind === "rest") expect(outcome.rest.name).toBe("gate")
  })

  it("consumes a commit carrying a matching Gtd-Approved and continues past the gate", async () => {
    const h = new History().raw(approval(sign("gate", 1)))
    const outcome = await replayOf(gate, h)
    expect(outcome.kind).toBe("rest")
    if (outcome.kind === "rest") expect(outcome.rest.name).toBe("after")
  })

  it("diverges on a commit without Gtd-Approved", async () => {
    const outcome = await replayOf(gate, new History().raw(approval()))
    expect(outcome).toEqual({
      kind: "divergence",
      message: `gtd: commit ${hashOf(1).slice(0, 7)} completes approval gate "gate#1" but records no Gtd-Approved for it — the workflow changed under this process; run \`gtd abandon\` to start over`,
      at: hashOf(0),
      reached: "gate",
    })
  })

  it("diverges on a Gtd-Approved naming another step, or another occurrence", async () => {
    for (const other of [sign("elsewhere", 1), sign("gate", 2)]) {
      const outcome = await replayOf(gate, new History().raw(approval(other)))
      expect(outcome.kind).toBe("divergence")
      expect(outcome.kind === "divergence" && outcome.message).toContain(
        'completes approval gate "gate#1" but records no Gtd-Approved for it',
      )
    }
  })

  it("refuses the removed mode option as an unknown key", async () => {
    const flow = async () => agent("gate", "p", { file: ".gtd/A.md", mode: "qa" } as never)
    expect(await replayOf(flow, new History())).toEqual({
      kind: "failed",
      message: 'gtd: step "gate": unknown key(s) mode in agent() options',
    })
  })

  it("refuses a steering file on a run step", async () => {
    const flow = async () => run("gate", "true", { file: ".gtd/A.md" } as never)
    expect(await replayOf(flow, new History())).toEqual({
      kind: "failed",
      message: 'gtd: step "gate": unknown key(s) file in run() options',
    })
  })

  it.each([
    [{ widgets: ["boolean"] }, "widgets requires file in agent() options"],
    [{ file: ".gtd/A.md", widgets: ["select"] }, "widgets must list widget kinds"],
    [
      { file: ".gtd/A.md", coverage: true },
      "add reviewCoverage(file, base) from @pmelab/gtd/workflow-kit",
    ],
  ])("refuses agent options %j", async (options, message) => {
    const flow = async () => agent("gate", "p", options as never)
    const outcome = await replayOf(flow, new History())
    expect(outcome.kind === "failed" && outcome.message).toContain(message)
  })

  describe("refuses approve with file", () => {
    const tail =
      "in human() options — an approval records exactly the judged tree, and a steering file is rewritten on landing"
    const outcomeOf = async (options: Record<string, unknown>) =>
      replayOf(async () => {
        await human("gate", options as never)
      }, new History())

    it.each([[{ approve: true, file: ".gtd/REVIEW.md" }, "file"]])(
      "fails on %j naming %s",
      async (options, keys) => {
        expect(await outcomeOf(options)).toEqual({
          kind: "failed",
          message: `gtd: step "gate": approve cannot be combined with ${keys} ${tail}`,
        })
      },
    )

    it("replays approve with label or base, and approve: false with file", async () => {
      for (const options of [
        { approve: true, label: "x" },
        { approve: true, base: "start" },
        { approve: false, file: ".gtd/REVIEW.md" },
        { approve: true, file: undefined },
      ]) {
        expect((await outcomeOf(options)).kind).toBe("rest")
      }
    })
  })

  it("does not demand Gtd-Approved at a plain human step", async () => {
    const h = new History().land("human", "plain", 1, "after")
    const outcome = await replayOf(async () => {
      await human("plain")
      await human("after")
    }, h)
    expect(outcome.kind).toBe("rest")
  })
})

describe("pin commits", () => {
  const PIN = ".gtd/process.gtdpin"
  const pinned = () =>
    new History()
      .land("human", "idle", 1, "build", { "NOTE.md": "n" })
      .raw("gtd(check): gtd:pin → build\n\nGtd-Pin: add", { [PIN]: "gtdpin 1 gtd 1\n" })

  it("are never a turn: the next step answers from the commit after the pin", async () => {
    const flow = async () => {
      await human("idle")
      await agent("build", "b")
      await agent("check", "c")
    }
    const h = pinned().land("agent", "build", 1, "check", { "a.ts": "a" })
    expect(restName(await replayOf(flow, h))).toBe("check#1")
  })

  it("hide the pin from every tree flow code reads, so a turn's changes leave it out", async () => {
    let seen: { readonly changed: readonly string[]; readonly pin: string | undefined } | undefined
    const flow = async () => {
      await human("idle")
      await agent("build", "b")
      seen = { changed: changes().map((c) => c.path), pin: read(PIN) }
      await agent("check", "c")
    }
    const h = pinned().land("agent", "build", 1, "check", { "a.ts": "a" })
    await replayOf(flow, h)
    expect(seen).toEqual({ changed: ["a.ts"], pin: undefined })
  })

  it("are never what head() names: a flow reverting the start reverts the turn", async () => {
    let named: string | undefined
    const flow = async () => {
      await human("idle")
      named = head()
      await agent("build", "b")
    }
    await replayOf(flow, pinned())
    expect(named).toBe(hashOf(1))
  })

  it("trailing an ended flow are no divergence", async () => {
    const flow = async () => {
      await human("idle")
      await agent("build", "b")
    }
    const h = pinned()
      .land("agent", "build", 1, "gtd:unpin", { "a.ts": "a" })
      .raw("gtd(check): gtd:unpin → idle\n\nGtd-Pin: remove", { [PIN]: null })
    expect((await replayOf(flow, h)).kind).toBe("ended")
  })
})

describe("replay: a repin's anchor", () => {
  const anchorTo = (to: string, at: number): string =>
    formatCommitMessage({ actor: "check", from: "gtd:pin", to, pin: "add", anchor: hashOf(at) })

  // The old flow went idle → build → old; this one goes idle → build → check.
  const anchoredHistory = (): History =>
    new History()
      .land("human", "idle", 1, "build", { "a.txt": "a" })
      .land("agent", "build", 1, "old", { "b.txt": "b" })
      .raw(anchorTo("build", 1))

  it("records where replay diverged and the step it reached there", async () => {
    const h = new History().land("human", "idle", 1, "fix", { "TODO.md": "go" })
    const outcome = await replayOf(fixLoop, h)
    expect(outcome).toMatchObject({ kind: "divergence", at: hashOf(1), reached: "check" })
  })

  it("rests at the anchored step, redone on the anchor's tree", async () => {
    let afterBuild: readonly string[] = []
    const flow: Flow = async () => {
      await human("idle")
      await agent("build", "p")
      afterBuild = changes().map((c) => c.path)
      await agent("check", "p")
    }
    expect(restName(await replayOf(flow, anchoredHistory()))).toBe("build#1")
    const outcome = await replayOf(flow, anchoredHistory(), { pending: { "c.txt": "c" } })
    expect(restName(outcome)).toBe("check#1")
    expect(afterBuild).toEqual(["c.txt"])
  })

  it("fails changes({ since }) on a commit it set aside", async () => {
    const flow: Flow = async () => {
      await human("idle")
      changes({ since: hashOf(2) })
      await agent("build", "p")
    }
    const outcome = await replayOf(flow, anchoredHistory())
    expect(outcome.kind === "failed" && outcome.message).toContain("a repin set 0000000 aside")
  })

  it("diverges again when the flow reaches another step than the anchor names", async () => {
    const flow: Flow = async () => {
      await human("idle")
      await agent("make", "p")
    }
    expect(await replayOf(flow, anchoredHistory())).toMatchObject({
      kind: "divergence",
      at: hashOf(3),
      reached: "make",
    })
  })

  it("lets the flow code leading to the step read HEAD's tree", async () => {
    const flow: Flow = async () => {
      await human("idle")
      await agent("build", `seen: ${read("b.txt") ?? "nothing"}`)
    }
    const outcome = await replayOf(flow, anchoredHistory())
    expect(outcome.kind === "rest" && outcome.rest.request).toMatchObject({ prompt: "seen: b" })
  })

  it("diverges when the flow ends where it names a step", async () => {
    const outcome = await replayOf(async () => {
      await human("idle")
    }, anchoredHistory())
    expect(outcome).toMatchObject({ kind: "divergence", at: hashOf(3), reached: undefined })
  })

  it("closes the process when it names the unpin and the flow ends", async () => {
    const h = new History()
      .land("human", "idle", 1, "build", { "a.txt": "a" })
      .land("agent", "build", 1, "old")
      .raw(anchorTo("gtd:unpin", 1))
    const outcome = await replayOf(async () => {
      await human("idle")
    }, h)
    expect(outcome.kind).toBe("ended")
  })

  it("closes the process when a format 3 anchor names the unpin by its old name", async () => {
    const h = new History()
      .land("human", "idle", 1, "build", { "a.txt": "a" })
      .land("agent", "build", 1, "old")
      .raw(`gtd(check): pin → unpin\n\nGtd-Pin: add\nGtd-Anchor: ${hashOf(1)}\nGtd-Format: 3`)
    const outcome = await replayOf(async () => {
      await human("idle")
    }, h)
    expect(outcome.kind).toBe("ended")
  })

  it("reads a format 4 anchor naming unpin as a step", async () => {
    const outcome = await replayOf(
      async () => {
        await human("idle")
      },
      new History()
        .land("human", "idle", 1, "build", { "a.txt": "a" })
        .land("agent", "build", 1, "old")
        .raw(anchorTo("unpin", 1)),
    )
    expect(outcome).toMatchObject({ kind: "divergence", reached: undefined })
  })

  it("fails when it names no commit replay reads", async () => {
    const h = anchoredHistory().raw(anchorTo("build", 2))
    const outcome = await replayOf(async () => {
      await human("idle")
    }, h)
    expect(outcome.kind === "failed" && outcome.message).toContain(
      "which is no commit replay reads",
    )
  })
})
