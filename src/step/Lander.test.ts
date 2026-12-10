import { Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { currentRest } from "../edge/index.js"
import { GTD_VERSION } from "../install/index.js"
import {
  GitService,
  processHistoryRef,
  RepoFiles,
  type GitOperations,
  type RepoFilesOps,
} from "../platform/index.js"
import { parseCommitMessage } from "../replay/index.js"
import {
  fakeGitOperations,
  InMemRepo,
  makeInMemoryRepoFilesOps,
  testLayers,
} from "../twins/index.js"
import { PIN_PATH } from "../wire/index.js"
import { land, type LandOutcome, type Turn } from "./Lander.js"

type Files = Readonly<Record<string, string>>

const LINEAR = `import { workflow } from "@pmelab/gtd/flows"

export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "idle-message")
  await agent("building", "build-prompt")
  await agent("checking", "check-prompt")
}))
`

const repoWith = (config: string): InMemRepo => {
  const repo = new InMemRepo()
  repo.writeFile("gtd.config.ts", config)
  repo.seedCommit("chore: add workflow")
  return repo
}

const write = (repo: InMemRepo, files: Files): void => {
  for (const [path, content] of Object.entries(files)) repo.writeFile(path, content)
}

/** Lands the pending turn in-process, `git` and `repoFiles` standing in for the twins' when given. */
const landAt = (
  repo: InMemRepo,
  turn: Turn = {},
  ports: { readonly git?: GitOperations; readonly repoFiles?: RepoFilesOps } = {},
): Promise<LandOutcome> => {
  let effect = Effect.flatMap(currentRest, (rest) => land(rest, turn))
  if (ports.git !== undefined) effect = Effect.provideService(effect, GitService, ports.git)
  if (ports.repoFiles !== undefined) {
    effect = Effect.provideService(effect, RepoFiles, ports.repoFiles)
  }
  return Effect.runPromise(effect.pipe(Effect.provide(testLayers(repo, {}))))
}

/** Lands `files` as one turn, taking the pin beat a starting turn leads to. */
const landed = async (repo: InMemRepo, files: Files = {}): Promise<string> => {
  write(repo, files)
  const outcome = await landAt(repo)
  if (outcome.kind === "refused") throw new Error(outcome.reason)
  const turn = repo.resolveRef("HEAD")!
  if (repo.readFile(PIN_PATH) === undefined) {
    repo.writeFile(PIN_PATH, "pinned\n")
    await landAt(repo)
  }
  return turn
}

const message = (repo: InMemRepo, ref = "HEAD") => parseCommitMessage(repo.lastCommitMessage(ref)!)

describe("land — a turn that moves the process", () => {
  it("starts the process on gtd/<b> and reports the transition", async () => {
    const repo = repoWith(LINEAR)
    repo.writeFile("a.txt", "a\n")
    const outcome = await landAt(repo)
    expect(outcome).toEqual({
      kind: "landed",
      target: "building",
      settled: false,
      idle: false,
      subject: "gtd(human): idle → building",
      report: "-> idle → building\n",
    })
    expect(repo.branchName()).toBe("gtd/main")
    expect(message(repo).step).toEqual({ name: "idle", occurrence: 1 })
    expect(repo.readFile("a.txt")).toBe("a\n")
    expect(repo.changedPathsWorktree()).toEqual([])
  })

  it("records the turn's cost, then one Gtd-Judge per verdict", async () => {
    const repo = repoWith(LINEAR)
    await landed(repo, { "a.txt": "a\n" })
    repo.writeFile("b.txt", "b\n")
    await landAt(repo, {
      cost: 1.5,
      model: "m",
      judge: [
        { id: "q1", answer: true, p: 0.9 },
        { id: "q2", answer: "x", p: 0.4 },
      ],
    })
    const trailers = repo.lastCommitMessage()!.split("\n").slice(2)
    expect(trailers).toEqual([
      "Gtd-Step: building#1",
      "Gtd-Cost: 1.5 m",
      'Gtd-Judge: {"id":"q1","answer":true,"p":0.9}',
      'Gtd-Judge: {"id":"q2","answer":"x","p":0.4}',
      "Gtd-Format: 7",
    ])
  })

  it("lands with no git hooks when the step asks", async () => {
    const repo = repoWith(`
export default async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle")
  await agent("build", "b", { noHooks: true })
  await agent("review", "r")
})
`)
    await landed(repo, { "a.txt": "a\n" })
    repo.hookRejection = "hook says no"
    repo.writeFile("b.txt", "b\n")
    expect(await landAt(repo)).toMatchObject({ kind: "landed", target: "review" })
    repo.writeFile("c.txt", "c\n")
    await expect(landAt(repo)).rejects.toThrow("hook says no")
  })
})

describe("land — nothing to land", () => {
  it("a clean tree at idle lands nothing", async () => {
    const repo = repoWith(LINEAR)
    const head = repo.resolveRef("HEAD")
    expect(await landAt(repo)).toEqual({
      kind: "landed",
      target: "idle",
      settled: false,
      idle: true,
      subject: null,
      report: 'nothing to do at "idle"\n',
    })
    expect(repo.resolveRef("HEAD")).toBe(head)
  })

  it("rewrapping the idle step's steering file lands nothing", async () => {
    const repo = repoWith(`
export default async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle", "m", { file: "NOTE.md" })
  await agent("building", "b")
})
`)
    repo.writeFile("NOTE.md", "Build a thing that runs.\n")
    repo.seedCommit("docs: note")
    const head = repo.resolveRef("HEAD")
    repo.writeFile("NOTE.md", "Build a thing\nthat runs.\n")
    expect(await landAt(repo)).toMatchObject({ kind: "landed", target: "idle", subject: null })
    expect(repo.resolveRef("HEAD")).toBe(head)
  })
})

describe("land — a turn the step takes again", () => {
  it("is recorded at the step the process stays at", async () => {
    const repo = repoWith(`
export default async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle")
  for (;;) await agent("polish", "p")
})
`)
    await landed(repo, { "a.txt": "a\n" })
    const head = repo.resolveRef("HEAD")
    repo.writeFile("b.txt", "b\n")
    expect(await landAt(repo)).toEqual({
      kind: "attempt",
      target: "polish",
      idle: false,
      subject: "gtd(agent): polish",
      report: "[commit] gtd(agent): polish\n",
    })
    expect(repo.resolveRef("HEAD~1")).toBe(head)
    expect(repo.fileAtRef("HEAD", "b.txt")).toBe("b\n")
  })
})

describe("land — a refusal", () => {
  it("writes nothing and names its reason", async () => {
    const repo = repoWith(LINEAR)
    repo.writeFile("a.txt", "a\n")
    await landAt(repo)
    const head = repo.resolveRef("HEAD")
    const outcome = await landAt(repo)
    expect(outcome.kind).toBe("refused")
    if (outcome.kind === "refused") expect(outcome.reason).toContain(`${PIN_PATH} is missing`)
    expect(repo.resolveRef("HEAD")).toBe(head)
  })
})

describe("land — finishing a process", () => {
  /** Lands to the unpin beat, then removes the pin the way its script does. */
  const toUnpin = async (repo: InMemRepo): Promise<string> => {
    const start = await landed(repo, { "a.txt": "a\n" })
    await landed(repo, { "b.txt": "b\n" })
    repo.writeFile("c.txt", "c\n")
    expect(await landAt(repo)).toMatchObject({ kind: "landed", target: "gtd:unpin" })
    expect(repo.listRefs(processHistoryRef(""))).toEqual([])
    repo.deleteFile(PIN_PATH)
    return start
  }

  it("closes at the unpin: keeps the history ref, records version and branch, and goes back to <b>", async () => {
    const repo = repoWith(LINEAR)
    const start = await toUnpin(repo)
    const outcome = await landAt(repo)
    expect(outcome).toMatchObject({ kind: "landed", target: "idle", idle: true, settled: false })
    const kept = repo.resolveRef(processHistoryRef(start))!
    expect(message(repo, kept)).toMatchObject({
      pin: "remove",
      version: GTD_VERSION,
      branch: "main",
    })
    expect(repo.branchName()).toBe("main")
  })

  it("records no branch on a detached HEAD", async () => {
    const repo = repoWith(LINEAR)
    const start = await toUnpin(repo)
    const git: GitOperations = {
      ...fakeGitOperations(repo),
      currentBranch: () => Effect.succeed(Option.none()),
    }
    await landAt(repo, {}, { git })
    const kept = message(repo, repo.resolveRef(processHistoryRef(start))!)
    expect(kept.version).toBe(GTD_VERSION)
    expect(kept.branch).toBeUndefined()
  })
})

describe("land — at a human rest", () => {
  const GATED = `
export default async ({ human }) => {
  await human("idle")
  await human("gate", "seam report")
  await human("after")
}
`
  const atGate = async (): Promise<InMemRepo> => {
    const repo = repoWith(GATED)
    await landed(repo, { "src/a.ts": "a\n" })
    return repo
  }

  it("completes the step on a clean tree, recording who landed it", async () => {
    const repo = await atGate()
    expect(await landAt(repo)).toMatchObject({ kind: "landed", target: "after" })
    expect(message(repo).approved).toEqual({
      step: { name: "gate", occurrence: 1 },
      name: "Test",
      email: "test@test.com",
    })
  })

  it("records who landed an edit", async () => {
    const repo = await atGate()
    repo.writeFile("src/edited.ts", "edit\n")
    await landAt(repo)
    expect(message(repo).approved).toMatchObject({ name: "Test" })
    expect(repo.fileAtRef("HEAD", "src/edited.ts")).toBe("edit\n")
  })

  it("records no one when git has no author identity", async () => {
    const repo = await atGate()
    const git = { ...fakeGitOperations(repo), authorIdent: () => Effect.succeed(Option.none()) }
    expect(await landAt(repo, {}, { git })).toMatchObject({ kind: "landed", target: "after" })
    expect(message(repo).approved).toBeUndefined()
  })

  it("records no one when the identity cannot ride a trailer", async () => {
    const repo = await atGate()
    const git = {
      ...fakeGitOperations(repo),
      authorIdent: () => Effect.succeed(Option.some({ name: "Ada\u001b[31m", email: "a@x.io" })),
    }
    await landAt(repo, {}, { git })
    expect(message(repo).approved).toBeUndefined()
  })
})

describe("land — reads the working tree once per rest", () => {
  const counting = (repo: InMemRepo) => {
    const base = makeInMemoryRepoFilesOps(repo, "/repo")
    let calls = 0
    const repoFiles: RepoFilesOps = {
      ...base,
      worktreeSync: () => {
        calls++
        return base.worktreeSync()
      },
    }
    return { repoFiles, calls: () => calls }
  }

  it("each landing reads the tree as it stands, once", async () => {
    const repo = repoWith(LINEAR)
    const { repoFiles, calls } = counting(repo)
    repo.writeFile("first.txt", "1\n")
    await landAt(repo, {}, { repoFiles })
    expect(calls()).toBe(1)
    expect(repo.fileAtRef("HEAD", "first.txt")).toBe("1\n")
  })

  it("a long-lived RepoFiles reused across landings never serves a stale tree", async () => {
    const repo = repoWith(LINEAR)
    await landed(repo, { "a.txt": "a\n" })
    const { repoFiles, calls } = counting(repo)
    repo.writeFile("first.txt", "1\n")
    await landAt(repo, {}, { repoFiles })
    repo.writeFile("second.txt", "2\n")
    await landAt(repo, {}, { repoFiles })
    expect(calls()).toBe(2)
    expect(repo.fileAtRef("HEAD", "second.txt")).toBe("2\n")
  })
})
