import type { RootSteps, Steps } from "../flows/index.js"
import { describe, expect, it } from "vitest"
import { drive, type DriveArgs } from "../drive/index.js"
import { workflow } from "../flows/index.js"
import { testRepo } from "./index.js"
import { driveTwin, type DriveTwin, type DriveTwinOptions } from "./driveTwin.js"

const gate = async ({ human, scope }: RootSteps): Promise<void> =>
  scope({}, async ({ agent }: Steps) => {
    await human("idle", "write .gtd/NEXT.md to start")
    await agent("build", "Build it.")
    await human("review", "read the result")
  })

const setup = (options: DriveTwinOptions = {}) => {
  const repo = testRepo({ workflow: { default: workflow(gate) } })
  const twin = driveTwin(repo, options)
  return { repo, twin }
}

/** Drives, following each restart in the same pane as the supervisor's pane would. */
const run = async (twin: DriveTwin, args: DriveArgs): Promise<number> => {
  let n = twin.restarts.length
  let code = await drive(args, twin.ports)
  while (twin.restarts.length > n) {
    n = twin.restarts.length
    code = await drive({ wait: true }, twin.ports)
  }
  return code
}

describe("driveTwin: gtd drive in memory", () => {
  it("lands the opening beat in a plain terminal, runs the agent and rests at the next gate", async () => {
    const { repo, twin } = setup()
    repo.write(".gtd/NEXT.md", "build it\n")
    twin.agent.enqueue({ effect: () => repo.write("out.txt", "built\n") })
    twin.press("q")
    const code = await run(twin, {})
    expect(code).toBe(130)
    expect(repo.read("out.txt")).toBe("built\n")
    expect(twin.agent.turns).toHaveLength(1)
    expect(twin.screen.join("\n")).toContain("read the result")
  })

  it("does not start the agent when the worktree cannot be prepared, and says why", async () => {
    const { repo, twin } = setup({
      prepare: () =>
        "skill review: /home/me/.claude/skills/review shadows the workflow's pinned copy — remove it",
    })
    repo.write(".gtd/NEXT.md", "build it\n")
    const code = await run(twin, {})
    expect(code).toBe(1)
    expect(twin.agent.turns).toHaveLength(0)
    expect(twin.screen.join("\n")).toContain(
      "gtd drive: skill review: /home/me/.claude/skills/review shadows",
    )
  })

  it("prepares the worktree before each agent turn", async () => {
    let prepared = 0
    const { repo, twin } = setup({ prepare: () => void prepared++ })
    repo.write(".gtd/NEXT.md", "build it\n")
    twin.agent.enqueue({ effect: () => repo.write("out.txt", "built\n") })
    twin.press("q")
    await run(twin, {})
    expect(prepared).toBe(1)
    expect(twin.agent.turns).toHaveLength(1)
  })

  it("does not land the opening beat with --wait, but waits at the gate", async () => {
    const { repo, twin } = setup()
    repo.write(".gtd/NEXT.md", "build it\n")
    twin.agent.enqueue({ effect: () => repo.write("out.txt", "built\n") })
    twin.press("q")
    await run(twin, {})
    const atGate = repo.hashes().at(-1)
    twin.press("q")
    const code = await run(twin, { wait: true })
    expect(code).toBe(130)
    expect(repo.hashes().at(-1)).toBe(atGate)
    twin.press("q")
    await run(twin, {})
    expect(repo.hashes().at(-1)).not.toBe(atGate)
  })

  /** Brings the process to the "review" gate, then returns the commit it rests at. */
  const toGate = async (options: DriveTwinOptions = {}) => {
    const made = setup(options)
    made.repo.write(".gtd/NEXT.md", "build it\n")
    made.twin.agent.enqueue({ effect: () => made.repo.write("out.txt", "built\n") })
    made.twin.press("q")
    await run(made.twin, {})
    return { ...made, commit: made.repo.hashes().at(-1)! }
  }

  it("lands --proceed only when HEAD is that commit", async () => {
    const { repo, twin, commit } = await toGate()
    twin.press("q")
    await run(twin, { proceed: "0".repeat(40) })
    expect(repo.hashes().at(-1)).toBe(commit)
    twin.press("q")
    await run(twin, { proceed: commit })
    expect(repo.hashes().at(-1)).not.toBe(commit)
  })

  it("refuses a second driver in the same worktree", async () => {
    const { repo, twin } = setup()
    twin.lock.held = true
    expect(await drive({}, twin.ports)).toBe(1)
    expect(twin.screen.join("\n")).toContain("already runs")
    expect(repo.hashes()).toHaveLength(1)
  })

  it("starts again on the new pin in the same pane after a landing that changes it", async () => {
    const { repo, twin } = setup()
    repo.write(".gtd/NEXT.md", "build it\n")
    twin.press("q")
    await drive({}, twin.ports)
    expect(twin.restarts).toEqual([["--wait"]])
  })

  describe("the keys at a gate", () => {
    it("p proceeds", async () => {
      const { repo, twin, commit } = await toGate()
      twin.press("p")
      await run(twin, { wait: true })
      expect(repo.hashes().at(-1)).not.toBe(commit)
    })
    it("e opens the steering file", async () => {
      const steered = async ({ human }: RootSteps): Promise<void> => {
        await human("idle", "start")
        await human("review", "read it", { file: "REVIEW.md" })
      }
      const repo = testRepo({ workflow: { default: workflow(steered) } })
      const twin = driveTwin(repo, { edit: (file, r) => r.write(file, "# Review\n") })
      repo.write("go", "\n")
      twin.press("e")
      twin.press("q")
      await run(twin, {})
      expect(twin.opened).toEqual(["editor:REVIEW.md"])
    })
    it("s opens a subshell and returns to the gate", async () => {
      const { twin } = await toGate()
      twin.press("s")
      twin.press("q")
      await run(twin, { wait: true })
      expect(twin.opened).toEqual(["shell"])
    })
    it("r reads the rest again without landing", async () => {
      const { repo, twin, commit } = await toGate()
      twin.press("r")
      twin.press("q")
      expect(await run(twin, { wait: true })).toBe(130)
      expect(repo.hashes().at(-1)).toBe(commit)
    })
    it("q and Ctrl+C quit", async () => {
      const { twin } = await toGate()
      twin.press("ctrl-c")
      expect(await run(twin, { wait: true })).toBe(130)
    })
  })

  it("Ctrl+C stops one step, which p then runs again", async () => {
    const { repo, twin } = setup()
    repo.write(".gtd/NEXT.md", "build it\n")
    twin.press("q")
    await run(twin, {})
    const before = twin.agent.turns.length
    expect(before).toBe(1)
    const fresh = setup()
    fresh.repo.write(".gtd/NEXT.md", "build it\n")
    fresh.twin.agent.enqueue({})
    fresh.twin.agent.enqueue({ effect: () => fresh.repo.write("out.txt", "ok\n") })
    fresh.twin.interruptNextStep()
    fresh.twin.press("p")
    fresh.twin.press("q")
    await run(fresh.twin, {})
    expect(fresh.twin.agent.turns).toHaveLength(2)
    expect(fresh.repo.read("out.txt")).toBe("ok\n")
  })

  describe("one-shot commands", () => {
    it("proceed lands the gate at that commit, and is refused at another", async () => {
      const { repo, twin, commit } = await toGate()
      twin.send("proceed", "f".repeat(40))
      twin.send("proceed", commit)
      await run(twin, { wait: true })
      expect(twin.replies.map((r) => r.ok)).toEqual([false, true])
      expect(repo.hashes().at(-1)).not.toBe(commit)
    })
    it("retry reads the rest again and quit stops", async () => {
      const { twin, commit } = await toGate()
      twin.send("retry", commit)
      twin.send("quit", commit)
      expect(await run(twin, { wait: true })).toBe(130)
      expect(twin.replies.map((r) => r.ok)).toEqual([true, true])
    })
  })

  describe("a refused landing", () => {
    // Refuses the landings that follow the agent's turn, not the capture and pin before it.
    const setupFailing = (times: number) => {
      let armed = false
      let left = times
      const made = setup({
        landing: () =>
          armed && left-- > 0
            ? { kind: "refused", reason: "gtd land: refused — fix the file" }
            : undefined,
      })
      made.repo.write(".gtd/NEXT.md", "build it\n")
      made.twin.agent.enqueue({
        effect: () => {
          armed = true
          made.repo.write("out.txt", "built\n")
        },
      })
      return made
    }
    it("gets at most two fix turns", async () => {
      const { repo, twin } = setupFailing(2)
      twin.press("q")
      await run(twin, {})
      expect(twin.agent.turns).toHaveLength(3)
      expect(twin.agent.turns[1]?.prompt).toContain("refused — fix the file")
      expect(repo.read("out.txt")).toBe("built\n")
    })
    it("stops the driver after the second fix turn fails to land", async () => {
      const { twin } = setupFailing(9)
      expect(await run(twin, {})).toBe(1)
      expect(twin.agent.turns).toHaveLength(3)
    })
  })

  it("hands the lease back when a landing throws in a leg", async () => {
    let armed = false
    const { repo, twin } = setup({
      env: { GTD_LEG: "leg-1" },
      leg: { id: "leg-1" },
      landing: () => {
        if (armed) throw new Error("the disk is full")
        return undefined
      },
    })
    repo.write(".gtd/NEXT.md", "build it\n")
    await repo.drive()
    const mark = JSON.stringify({ kind: "lease", id: "leg-1", machine: "m1" })
    repo.commit(`gtd(check): leg → m1\n\nGtd-Leg: ${mark}\nGtd-Format: 7`)
    twin.agent.enqueue({ effect: () => void (armed = true) })
    expect(await run(twin, { wait: true })).toBe(1)
    expect(twin.screen.join("\n")).toContain("the disk is full")
    expect(twin.pushes).toEqual(["gtd(check): m1 → leg"])
    expect(twin.lock.held).toBe(false)
  })

  it("stops when a landing changes nothing", async () => {
    let armed = false
    const { repo, twin } = setup({
      landing: () => (armed ? { kind: "landed", settled: false, idle: false } : undefined),
    })
    repo.write(".gtd/NEXT.md", "build it\n")
    twin.agent.enqueue({
      effect: () => {
        armed = true
        repo.write("out.txt", "built\n")
      },
    })
    expect(await run(twin, {})).toBe(1)
    expect(twin.screen.join("\n")).toContain("changed nothing")
  })

  it("asks the judge in-process at a judge gate and acts on the verdict", async () => {
    const judged = async ({ human, judge }: RootSteps): Promise<void> => {
      await human("idle", "start")
      const { answers } = await judge("ready", {
        questions: [{ id: "ready", primitive: "noul", instructions: "Ready?", criteria: "" }],
        evidence: { plan: "p" },
      })
      await human(answers.ready?.answer === "yes" ? "ship" : "rework", "rest")
    }
    const repo = testRepo({ workflow: { default: workflow(judged) } })
    const twin = driveTwin(repo, {
      judge: () => JSON.stringify([{ id: "ready", answer: true, p: 0.9 }]),
    })
    repo.write("go", "\n")
    twin.press("q")
    await run(twin, {})
    expect(twin.screen.join("\n")).toMatch(/status:blocked:ship/)
  })

  it("waits at the judge gate when the judge fails, even with --proceed at HEAD", async () => {
    const judged = async ({ human, judge }: RootSteps): Promise<void> => {
      await human("idle", "start")
      await judge("ready", {
        questions: [{ id: "ready", primitive: "noul", instructions: "Ready?", criteria: "" }],
        evidence: { plan: "p" },
      })
      await human("ship", "rest")
    }
    const repo = testRepo({ workflow: { default: workflow(judged) } })
    const twin = driveTwin(repo, {
      judge: () => {
        throw new Error("jev is down")
      },
    })
    repo.write("go", "\n")
    twin.press("q")
    await run(twin, { proceed: repo.hashes().at(-1)! })
    const screen = twin.screen.join("\n")
    expect(screen).toContain("the judge failed")
    expect(screen).toMatch(/status:blocked:ready/)
  })

  describe("environment variables", () => {
    const envFlow = async ({ human, run: runStep, scope }: RootSteps): Promise<void> => {
      await human("idle", "write .gtd/NEXT.md to start")
      await runStep("probe", "echo $GTD_GREETING")
      await scope({}, async ({ agent }: Steps) => {
        await agent("say", "Say {{env.greeting}}.")
      })
      await human("done", "done")
    }
    const withEnv = (host: Record<string, string>) => {
      const repo = testRepo({
        workflow: { default: workflow(envFlow, { env: { greeting: "hi" } }) },
      })
      const twin = driveTwin(repo, { env: host })
      repo.write(".gtd/NEXT.md", "go\n")
      twin.press("q")
      return { repo, twin }
    }

    it("exports the default to a run step as GTD_<NAME>, and the live value over it", async () => {
      for (const [host, value] of [
        [{}, "hi"],
        [{ GTD_GREETING: "hello" }, "hello"],
      ] as const) {
        const seen: Record<string, string>[] = []
        const repo = testRepo({
          workflow: { default: workflow(envFlow, { env: { greeting: "hi" } }) },
        })
        const twin = driveTwin(repo, {
          env: host,
          scripts: (_script, env) => (seen.push({ ...env }), 0),
        })
        repo.write(".gtd/NEXT.md", "go\n")
        twin.press("q")
        await run(twin, {})
        expect(seen[0]).toEqual({ GTD_GREETING: value })
      }
    })

    it("shows the adapter the expanded prompt, while gtd next prints the placeholder", async () => {
      const { repo, twin } = withEnv({ GTD_GREETING: "hello" })
      let printed = ""
      twin.agent.enqueue({
        effect: async () => {
          printed = (await repo.next()).content
          repo.write("out.txt", "x\n")
        },
      })
      await run(twin, {})
      expect(twin.agent.turns[0]?.prompt).toContain("Say hello.")
      expect(printed).toContain("Say {{env.greeting}}.")
    })

    it("replays to the same rest on machines whose values differ", async () => {
      const rests: string[] = []
      for (const host of [{ GTD_GREETING: "a" }, { GTD_GREETING: "b" }]) {
        const { repo, twin } = withEnv(host)
        twin.agent.enqueue({ effect: () => repo.write("out.txt", "x\n") })
        await run(twin, {})
        rests.push(`${repo.hashes().length}:${(await repo.next()).content}`)
      }
      expect(rests[0]).toBe(rests[1])
    })
  })
})

describe("the engine the driver calls in-process", () => {
  it("reads the beat gtd next --json prints", async () => {
    const { repo } = setup()
    repo.write(".gtd/NEXT.md", "build it\n")
    const printed = JSON.parse((await repo.gtd("next", "--json")).stdout) as unknown
    expect(JSON.parse(JSON.stringify(await repo.engine().next()))).toEqual(printed)
  })

  it("lands as gtd land --json reports it", async () => {
    const { repo } = setup()
    repo.write(".gtd/NEXT.md", "build it\n")
    expect(await repo.engine().land({})).toEqual({
      kind: "landed",
      settled: false,
      idle: false,
    })
  })

  it("answers a refused landing with gtd land's reason", async () => {
    const { repo } = setup()
    const engine = repo.engine()
    expect(await engine.land({ verdict: "[]" })).toEqual({
      kind: "refused",
      reason: 'gtd judge answer: refused — the resolved rest ("idle") declares no "judge:"',
    })
  })

  it("moves the commits after a point back into the tree", async () => {
    const { repo } = setup()
    const engine = repo.engine()
    const since = await engine.head()
    repo.write("a.txt", "a\n")
    repo.commit("a")
    repo.write("b.txt", "b\n")
    repo.commit("b")
    expect(await engine.uncommit(since)).toBe(2)
    expect(await engine.head()).toBe(since)
    expect(repo.read("b.txt")).toBe("b\n")
    expect(await engine.uncommit(since)).toBe(0)
  })
})
