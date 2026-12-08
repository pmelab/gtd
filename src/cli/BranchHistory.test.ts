import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { InMemRepo, testLayers } from "../twins/index.js"
import { branchHistory, type BranchHistory } from "./BranchHistory.js"

const START = Date.parse("2026-01-01T10:00:00Z") / 1000

// The twin starts on `main`.
const repoOn = (): InMemRepo => {
  const repo = new InMemRepo()
  repo.now = START
  return repo
}

const commit = (
  repo: InMemRepo,
  subject: string,
  trailers: readonly string[] = [],
  files: Record<string, string> = {},
): string => {
  for (const [path, text] of Object.entries(files)) repo.writeFile(path, text)
  repo.now! += 90
  repo.seedCommit(`${subject}\n\n${trailers.join("\n")}`)
  return repo.resolveRef("HEAD")!
}

const plainCommits = (repo: InMemRepo, n: number): void => {
  for (let i = 0; i < n; i++) commit(repo, "plain commit", [], { "n.txt": `${i}\n` })
}

const fixture = (): InMemRepo => {
  const repo = repoOn()
  // A finished process, kept under refs/gtd/history.
  const entry = commit(repo, "gtd(human): flow.a → flow.b", [], { "TODO.md": "Old job\n" })
  const tip = commit(repo, "gtd(check): flow.b → done", ["Gtd-Branch: main", "Gtd-Exit: 0"])
  repo.updateRef(`refs/gtd/history/${entry}`, tip)
  // The live process.
  commit(repo, "gtd(human): design.a → design.b", [], { "TODO.md": "Build it\n" })
  commit(repo, "gtd(agent): design.b → design.c", ["Gtd-Cost: 0.5 opus"])
  repo.now! += 600
  commit(repo, "gtd(check): design.c → design.d", ["Gtd-Exit: 2"])
  commit(repo, "gtd(check): design.d → design.e")
  commit(repo, "gtd(judge): design.e → design.b", ['Gtd-Judge: {"id":"q1","answer":"no","p":0.9}'])
  commit(
    repo,
    "gtd(human): design.b → impl.a",
    ['Gtd-Approved: {"step":"design.b#1","name":"Ada","email":"a@b.c"}'],
    { ".gtd/plan.md": "# 🔘 Pick\n\n- [ ] one\n- [x] two\n\n- [x] ✏️ mine\n\n[^1]: a note\n" },
  )
  return repo
}

const read = (repo: InMemRepo): Promise<BranchHistory> =>
  Effect.runPromise(branchHistory.pipe(Effect.provide(testLayers(repo))))

describe("branchHistory", () => {
  it("lists the newest process first with its steps oldest first, and keeps the finished one", async () => {
    const { processes } = await read(fixture())
    expect(processes.map((p) => p.steps.map((s) => s.to))).toEqual([
      ["design.b", "design.c", "design.d", "design.e", "design.b", "impl.a"],
      ["flow.b", "done"],
    ])
    expect(processes[1]!.finished).toBe(true)
    expect(processes[0]!.steps[0]!.todo).toBe("Build it")
    expect(processes[0]!.steps.map((s) => s.gap)).toEqual([undefined, 90, 690, 90, 90, 90])
  })

  it("reads costs, exit codes, verdicts and human input", async () => {
    const { processes, total, byModel } = await read(fixture())
    const steps = processes[0]!.steps
    expect(steps[1]!.costs).toEqual([{ cost: 0.5, model: "opus" }])
    expect(steps.map((s) => s.exit)).toEqual([
      undefined,
      undefined,
      2,
      undefined,
      undefined,
      undefined,
    ])
    expect(steps[4]!.verdicts).toEqual([{ id: "q1", answer: "no", p: 0.9, sentBack: true }])
    expect(steps[5]!.approvedBy).toBe("Ada")
    expect(steps[5]!.ticked).toEqual(["two"])
    expect(steps[5]!.written).toEqual(["mine"])
    expect(steps[5]!.notes).toEqual(["a note"])
    expect(total).toBe(0.5)
    expect(byModel).toEqual({ opus: 0.5 })
  })

  it("names the commit a commit step made", async () => {
    const repo = repoOn()
    commit(repo, "feat: shipped it")
    const ship = repo.resolveRef("HEAD")!
    commit(repo, "gtd(human): a.a → a.b", [], { "TODO.md": "Job\n" })
    commit(repo, "gtd(agent): a.b → a.c", [`Gtd-Shipped: ${ship}`])
    const { processes } = await read(repo)
    expect(processes[0]!.steps[1]!.committed).toEqual({ hash: ship, subject: "feat: shipped it" })
  })

  it("links a finished process to the worktree running on gtd/<branch>", async () => {
    const repo = fixture()
    repo.switchBranchTo("gtd/main")
    const { processes } = await read(repo)
    expect(processes.map((p) => p.finished)).toEqual([false, true])
  })

  it("keeps a stopped process that has no landing, by ancestry", async () => {
    const repo = fixture()
    const entry = commit(repo, "gtd(human): stop.a → stop.b", [], { "TODO.md": "Stopped\n" })
    repo.updateRef(`refs/gtd/history/${entry}`, entry)
    const { processes } = await read(repo)
    expect(processes.map((p) => p.entry)).toContain(entry)
  })

  it("leaves out a kept process of another branch", async () => {
    const repo = repoOn()
    plainCommits(repo, 1)
    const entry = commit(repo, "gtd(human): a.a → a.b", [], { "TODO.md": "Job\n" })
    const tip = commit(repo, "gtd(check): a.b → done", ["Gtd-Branch: other"])
    repo.updateRef(`refs/gtd/history/${entry}`, tip)
    repo.switchBranchTo("feat", `${entry}^`)
    const { processes } = await read(repo)
    expect(processes).toEqual([])
  })

  it("marks a process closed by an unpin as finished", async () => {
    const repo = fixture()
    const entry = commit(repo, "gtd(human): pinned.a → pinned.b", [], { "TODO.md": "Pinned\n" })
    commit(repo, "gtd(check): pinned.b → done")
    const tip = commit(repo, "gtd(check): gtd:unpin → idle", [
      "Gtd-Pin: remove",
      "Gtd-Branch: main",
      "Gtd-Format: 6",
    ])
    repo.updateRef(`refs/gtd/history/${entry}`, tip)
    const { processes } = await read(repo)
    expect(processes.find((p) => p.entry === entry)?.finished).toBe(true)
  })

  const finishedAfter = (repo: InMemRepo): string => {
    const entry = commit(repo, "gtd(human): a.a → a.b", [], { "TODO.md": "Job\n" })
    commit(repo, "gtd(agent): a.b → a.c")
    const tip = commit(repo, "gtd(check): a.c → done", ["Gtd-Branch: main"])
    repo.updateRef(`refs/gtd/history/${entry}`, tip)
    return entry
  }

  const bodiesRead = async (repo: InMemRepo): Promise<number> => {
    const before = repo.bodyReadCount
    await read(repo)
    return repo.bodyReadCount - before
  }

  it("reads as many commits for a live process however long the history", async () => {
    const live = (n: number) => {
      const repo = repoOn()
      plainCommits(repo, n)
      commit(repo, "gtd(human): a.a → a.b", [], { "TODO.md": "Job\n" })
      commit(repo, "gtd(agent): a.b → a.c")
      commit(repo, "gtd(check): a.c → a.d")
      return repo
    }
    const small = live(100)
    const big = live(2000)
    expect((await read(big)).processes[0]!.steps.map((s) => s.to)).toEqual(["a.b", "a.c", "a.d"])
    expect(await bodiesRead(big)).toBe(await bodiesRead(small))
  })

  it("reads as many commits for a finished process however long the history", async () => {
    const small = repoOn()
    plainCommits(small, 100)
    finishedAfter(small)
    const big = repoOn()
    plainCommits(big, 2000)
    const entry = finishedAfter(big)
    expect((await read(big)).processes.find((p) => p.entry === entry)?.steps).toHaveLength(3)
    expect(await bodiesRead(big)).toBe(await bodiesRead(small))
  })

  it("keeps every step of a live process longer than one page", async () => {
    const repo = repoOn()
    plainCommits(repo, 3)
    commit(repo, "gtd(human): a.a → s0", [], { "TODO.md": "Job\n" })
    for (let i = 1; i <= 120; i++) commit(repo, `gtd(agent): s${i - 1} → s${i}`)
    const { processes } = await read(repo)
    expect(processes[0]!.steps).toHaveLength(121)
    expect(processes[0]!.steps[0]!.to).toBe("s0")
  })

  it("reads a finished process whose entry is the root commit", async () => {
    const repo = repoOn()
    const entry = finishedAfter(repo)
    const { processes } = await read(repo)
    expect(processes.find((p) => p.entry === entry)?.steps).toHaveLength(3)
  })

  it("skips a finished process whose entry is not in the history", async () => {
    const repo = repoOn()
    plainCommits(repo, 3)
    const tip = commit(repo, "gtd(check): a.b → done", ["Gtd-Branch: main"])
    repo.updateRef(`refs/gtd/history/${"a".repeat(40)}`, tip)
    const { processes } = await read(repo)
    expect(processes).toEqual([])
  })
})
