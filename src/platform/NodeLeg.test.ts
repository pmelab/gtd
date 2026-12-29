import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { handBackMessage } from "../replay/index.js"
import { liveLeg } from "./NodeLeg.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim()

const LEASE =
  'gtd(check): leg → m1\n\nGtd-Leg: {"kind":"lease","id":"leg-1","machine":"m1"}\nGtd-Format: 7'

/** A box with a leased process, and a leg's clone of it on `gtd/main`. */
const setup = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-leg-")))
  dirs.push(root)
  const box = join(root, "box.git")
  const cwd = join(root, "leg")
  git(root, "init", "-q", "--bare", box)
  git(root, "init", "-q", "-b", "main", cwd)
  git(cwd, "config", "user.name", "t")
  git(cwd, "config", "user.email", "t@t")
  git(cwd, "commit", "-q", "--allow-empty", "-m", "init")
  git(cwd, "switch", "-q", "-c", "gtd/main")
  git(cwd, "commit", "-q", "--allow-empty", "-m", LEASE)
  git(cwd, "push", "-q", box, "main", "gtd/main")
  const leg = liveLeg({
    cwd,
    env: process.env,
    box,
    retryMs: 10,
    handBackMessage: (last) => handBackMessage(last, "leg-1"),
  })
  const land = (subject: string) => git(cwd, "commit", "-q", "--allow-empty", "-m", subject)
  return { box, cwd, leg, land }
}

describe("liveLeg", () => {
  it("tries a push again while the box does not answer, and tells why", async () => {
    const { box, cwd, leg, land } = setup()
    land("one")
    renameSync(box, `${box}.asleep`)
    const reasons: string[] = []
    const refusal = await leg.push((reason) => {
      reasons.push(reason)
      if (reasons.length === 2) renameSync(`${box}.asleep`, box)
    })
    expect(refusal).toBeUndefined()
    expect(reasons).toHaveLength(2)
    expect(reasons[0]).toContain("does not appear to be a git repository")
    expect(git(box, "rev-parse", "gtd/main")).toBe(git(cwd, "rev-parse", "HEAD"))
  })

  it("moves no ref on the box when one of them is refused", async () => {
    const { box, cwd, leg, land } = setup()
    const before = git(box, "rev-parse", "gtd/main")
    // The person committed on the user branch while the leg's commit step moved it too.
    git(box, "update-ref", "refs/heads/main", before)
    land("one")
    git(cwd, "update-ref", "refs/heads/main", "HEAD")
    git(cwd, "update-ref", "refs/gtd/history/x", "HEAD")
    expect(await leg.push(() => undefined)).toContain("stale info")
    expect(git(box, "rev-parse", "gtd/main")).toBe(before)
    expect(git(box, "for-each-ref", "refs/gtd/")).toBe("")
  })

  it("hands back on the process branch, leaving the tree and the user branch alone", async () => {
    const { box, cwd, leg } = setup()
    git(cwd, "switch", "-q", "main")
    writeFileSync(join(cwd, "stray.txt"), "stray")
    leg.handBack()
    expect(await leg.push(() => undefined)).toBeUndefined()
    expect(git(box, "log", "-1", "--format=%B", "gtd/main")).toBe(
      'gtd(check): m1 → leg\n\nGtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}\nGtd-Format: 7',
    )
    expect(git(box, "ls-tree", "gtd/main")).toBe("")
    expect(git(box, "log", "--format=%s", "main")).toBe("init")
    // The lease is closed: a second hand-back would be a fault in the history.
    const tip = git(cwd, "rev-parse", "gtd/main")
    leg.handBack()
    expect(git(cwd, "rev-parse", "gtd/main")).toBe(tip)
  })
})
