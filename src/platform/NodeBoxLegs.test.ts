import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { handBackMessage, leaseMessage, parseCommitMessage } from "../replay/index.js"
import { boxLegs } from "./NodeBoxLegs.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim()

const AGENT = { kind: "prompt", actor: "agent", state: "build", changes: [] }
const GATE = { kind: "message", actor: "human", state: "review", file: "answer.md", changes: [] }
const SIGNAL = {
  kind: "message",
  actor: "signal",
  state: "wait",
  signal: { kinds: ["merged"] },
  changes: [],
}
/** The rest once `path` changed there. */
const changed = (rest: object, path: string) => ({
  ...rest,
  kind: "capture",
  changes: [{ path, status: "??" }],
})

/**
 * A process on `gtd/feat` in a linked worktree of the box. Its `gtd next` answers with `rests`,
 * one after each `gtd land`, which commits the tree as the real one does.
 */
const setup = (rests: readonly Record<string, unknown>[] = [AGENT]) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-box-legs-")))
  dirs.push(root)
  const main = join(root, "main")
  const worktree = join(root, "wt")
  git(root, "init", "-q", "-b", "main", main)
  git(main, "config", "user.name", "t")
  git(main, "config", "user.email", "t@t")
  mkdirSync(join(main, ".gtd"))
  writeFileSync(join(main, ".gtd/process.gtdpin"), "engine GTD_LEG_BOX")
  git(main, "add", "-A")
  git(main, "commit", "-q", "-m", "init")
  git(main, "worktree", "add", "-q", "-b", "gtd/feat", worktree)
  rests.forEach((rest, i) => writeFileSync(join(root, `next.${i}`), JSON.stringify(rest)))
  writeFileSync(join(root, "at"), "0")
  const self = join(root, "gtd")
  writeFileSync(
    self,
    `#!/bin/sh
at=$(cat ${root}/at)
case "$1" in
  next) cat ${root}/next.$at ;;
  land) test ! -e ${root}/refuse && git add -A && git commit -q --allow-empty -m landed && echo $((at + 1)) > ${root}/at ;;
esac
`,
  )
  chmodSync(self, 0o755)
  const legs = boxLegs({
    env: process.env,
    home: root,
    store: join(root, "store"),
    self: [self],
    workflowModule: "gtd.config.ts",
    pinSource: (bytes) => Buffer.from(bytes).toString(),
    pinState: "gtd:pin",
    legIn: (message) => parseCommitMessage(message).leg,
    leaseMessage,
    handBackMessage,
  })
  const subjects = () => git(worktree, "log", "--format=%s", "main..").split("\n").filter(Boolean)
  return { root, main, worktree, legs, subjects }
}

const LEG = { id: "leg-1", machine: "mbp" }

describe("lease", () => {
  it("makes the worktree follow a push from the leg: its files and HEAD are the pushed commit's", () => {
    const { root, worktree, legs } = setup()
    legs.lease(worktree, LEG)
    const leg = join(root, "leg")
    git(root, "clone", "-q", "-b", "gtd/feat", worktree, leg)
    git(leg, "config", "user.name", "t")
    git(leg, "config", "user.email", "t@t")
    writeFileSync(join(leg, "built.txt"), "built on mbp\n")
    rmSync(join(leg, ".gtd/process.gtdpin"))
    git(leg, "add", "-A")
    git(leg, "commit", "-q", "-m", "build")
    git(leg, "push", "-q", "origin", "gtd/feat")
    expect(git(worktree, "rev-parse", "HEAD")).toBe(git(leg, "rev-parse", "HEAD"))
    expect(git(worktree, "symbolic-ref", "HEAD")).toBe("refs/heads/gtd/feat")
    expect(readFileSync(join(worktree, "built.txt"), "utf8")).toBe("built on mbp\n")
    expect(existsSync(join(worktree, ".gtd/process.gtdpin"))).toBe(false)
    expect(git(worktree, "status", "--porcelain")).toBe("")
  })

  it("commits the lease with no change to the files, and names its machine after the hand-back too", () => {
    const { worktree, legs, subjects } = setup()
    expect(legs.lastMachine(worktree)).toBeUndefined()
    expect(legs.handedBack(worktree)).toBeUndefined()
    const lease = legs.lease(worktree, LEG)
    expect(legs.handedBack(worktree)).toBeUndefined()
    expect(lease).toBe(git(worktree, "rev-parse", "HEAD"))
    expect(git(worktree, "diff", "HEAD~1", "HEAD")).toBe("")
    legs.handBack(worktree, LEG.id)
    // Closed: a second hand-back would be a fault in the history.
    legs.handBack(worktree, LEG.id)
    expect(subjects()).toEqual(["gtd(check): mbp → leg", "gtd(check): leg → mbp"])
    expect(legs.lastMachine(worktree)).toBe("mbp")
    git(worktree, "commit", "-q", "--allow-empty", "-m", "a person's fix")
    expect(legs.handedBack(worktree)).toBe(LEG.id)
  })

  it("refuses a machine name no commit can carry", () => {
    const { worktree, legs, subjects } = setup()
    expect(() => legs.lease(worktree, { id: "leg-1", machine: "my mac" })).toThrow(
      'a lease cannot name the machine "my mac"',
    )
    expect(subjects()).toEqual([])
  })
})

describe("prepare", () => {
  const ready = { kind: "ready", branch: "feat", proceed: false }

  it("is ready at an agent's step, and proceeds only from the commit the person saw", async () => {
    const { worktree, legs } = setup()
    expect(await legs.prepare(worktree, ["--wait"])).toEqual(ready)
    expect(await legs.prepare(worktree, ["--retry", "abc"])).toEqual(ready)
    expect(await legs.prepare(worktree, ["--proceed", legs.head(worktree)])).toEqual({
      ...ready,
      proceed: true,
    })
  })

  it("refuses a pin that does not know leases", async () => {
    const { worktree, legs } = setup()
    writeFileSync(join(worktree, ".gtd/process.gtdpin"), "an old engine")
    git(worktree, "commit", "-qam", "old pin")
    expect(await legs.prepare(worktree, ["--wait"])).toEqual({
      kind: "refused",
      reason: "its pin does not know leases: run gtd repin",
      oldPin: true,
    })
  })

  it("runs the pin beat on the box, and passes the first gate only of a process with parameters", async () => {
    const pin = {
      kind: "script",
      actor: "check",
      state: "gtd:pin",
      changes: [],
      content: "echo pinned > pinned.txt",
    }
    const plain = setup([pin, GATE])
    expect(await plain.legs.prepare(plain.worktree, ["--wait"])).toEqual({ kind: "rests" })
    expect(plain.subjects()).toEqual(["landed"])
    expect(readFileSync(join(plain.worktree, "pinned.txt"), "utf8")).toBe("pinned\n")
    const started = setup([{ ...pin, params: { issue: "1" } }, GATE])
    expect(await started.legs.prepare(started.worktree, ["--wait"])).toEqual({
      ...ready,
      proceed: true,
    })
  })

  it("lands a signal or an answer that waits uncommitted: a leg sees commits only", async () => {
    const signal = setup([changed(SIGNAL, ".gtd/SIGNAL.json"), AGENT])
    writeFileSync(join(signal.worktree, ".gtd/SIGNAL.json"), "{}")
    expect(await signal.legs.prepare(signal.worktree, ["--wait"])).toEqual(ready)
    expect(signal.subjects()).toEqual(["landed"])
    const answer = setup([changed(GATE, "answer.md"), AGENT])
    writeFileSync(join(answer.worktree, "answer.md"), "yes")
    expect(await answer.legs.prepare(answer.worktree, ["--wait"])).toEqual(ready)
    expect(answer.subjects()).toEqual(["landed"])
  })

  it("lands a change beside the gate's file only when the person proceeds", async () => {
    const { worktree, legs, subjects } = setup([changed(GATE, "package-lock.json"), AGENT])
    writeFileSync(join(worktree, "package-lock.json"), "{}")
    expect(await legs.prepare(worktree, ["--wait"])).toEqual({ kind: "rests" })
    expect(subjects()).toEqual([])
    expect(await legs.prepare(worktree, ["--proceed", legs.head(worktree)])).toEqual(ready)
    expect(subjects()).toEqual(["landed"])
  })

  it("rests at the gate when the answer there is refused", async () => {
    const { root, worktree, legs } = setup([changed(GATE, "answer.md"), AGENT])
    writeFileSync(join(worktree, "answer.md"), "?")
    writeFileSync(join(root, "refuse"), "")
    expect(await legs.prepare(worktree, ["--wait"])).toEqual({ kind: "rests" })
  })

  it("is ready at a gate with a judge, which the leg runs", async () => {
    const { worktree, legs } = setup([{ ...GATE, judge: '{"questions":[]}' }])
    expect(await legs.prepare(worktree, ["--wait"])).toEqual(ready)
  })

  it.each([
    ["a gate nobody proceeded", GATE],
    ["a signal that has not come", SIGNAL],
    ["no process", { ...GATE, idle: true }],
  ])("rests at %s", async (_, rest) => {
    const { worktree, legs } = setup([rest])
    expect(await legs.prepare(worktree, ["--wait"])).toEqual({ kind: "rests" })
  })

  it("refuses unfinished work, which would stay behind", async () => {
    const { worktree, legs } = setup()
    writeFileSync(join(worktree, "half.txt"), "half")
    expect(await legs.prepare(worktree, ["--wait"])).toEqual({
      kind: "refused",
      reason: "the worktree has uncommitted changes",
    })
  })
})

describe("skills", () => {
  const entry = {
    url: "https://example.com/skills.git",
    path: "review",
    commit: "c".repeat(40),
    tree: "7".repeat(40),
  }

  it("stages the pinned skills beside their manifest, or an empty manifest", () => {
    const { root, main, worktree, legs } = setup()
    const none = legs.skills(worktree)
    expect(readFileSync(join(none.directory, "gtd.skills.json"), "utf8")).toBe('{"skills":[]}\n')
    none.dispose()
    expect(existsSync(none.directory)).toBe(false)

    writeFileSync(join(worktree, "gtd.config.ts"), "")
    writeFileSync(join(worktree, "gtd.skills.json"), JSON.stringify({ skills: [entry] }))
    expect(() => legs.skills(worktree)).toThrow("is not in the store: run gtd skills install")
    mkdirSync(join(root, "store", entry.tree), { recursive: true })
    writeFileSync(join(root, "store", entry.tree, "SKILL.md"), "review it")
    const some = legs.skills(worktree)
    dirs.push(some.directory)
    expect(some.key).not.toBe(none.key)
    expect(readdirSync(some.directory).sort()).toEqual([entry.tree, "gtd.skills.json"])
    expect(readFileSync(join(some.directory, entry.tree, "SKILL.md"), "utf8")).toBe("review it")
    expect(existsSync(join(main, "gtd.skills.json"))).toBe(false)
  })
})
