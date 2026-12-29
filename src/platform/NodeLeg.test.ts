import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { handBackMessage } from "../replay/index.js"
import { runLiveDrive } from "./index.js"
import { liveLeg, runLeg } from "./NodeLeg.js"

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

describe("runLeg", () => {
  /** A leg whose driver is `script`, run by a shell in the leg's worktree. */
  const legOf = (id: string, script: string, env: Record<string, string> = {}) => {
    const { box, cwd } = setup()
    const run = (as: string, body: string) =>
      Effect.runPromise(
        runLeg({
          id: as,
          box,
          mirror: "../mirror.git",
          branch: "main",
          args: [],
          cwd,
          env: { ...process.env, ...env, OUT: cwd },
          self: ["sh", "-c", body],
        }),
      )
    const legs = join(cwd, "../mirror.git.legs")
    return { cwd, legs, run, first: run(id, script) }
  }

  it.each(["leg-1", "leg-2"])("refuses %s while leg-1 drives the branch", async (second) => {
    const { cwd, legs, run, first } = legOf(
      "leg-1",
      'echo work > work.txt; touch "$OUT/up"; while [ ! -e "$OUT/stop" ]; do sleep 0.05; done; cp work.txt "$OUT/"',
    )
    await vi.waitFor(() => expect(existsSync(join(cwd, "up"))).toBe(true), 10_000)
    await expect(run(second, "true")).rejects.toThrow("a leg already drives gtd/main")
    writeFileSync(join(cwd, "stop"), "")
    expect(await first).toBe(0)
    expect(readFileSync(join(cwd, "work.txt"), "utf8")).toBe("work\n")
    expect(readdirSync(legs)).toEqual([])
    expect(await run(second, "exit 11")).toBe(11)
  })

  it("keeps a worktree whose driver outlived its leg command", async () => {
    const { cwd, legs, run, first } = legOf("leg-0", "true")
    await first
    const left = join(legs, "leg-1")
    git(join(cwd, "../mirror.git"), "worktree", "add", "-q", left, "gtd/main")
    let started = (): void => undefined
    let stop = (): void => undefined
    const running = new Promise<void>((done) => (started = done))
    const stopped = new Promise<never>((_, fail) => (stop = () => fail(new Error("stopped"))))
    const unused = () => Promise.reject(new Error("not in this test"))
    const driver = runLiveDrive(
      {
        action: "run",
        wait: true,
        working: false,
        json: false,
        agent: { run: unused },
        cwd: left,
        env: {},
      },
      { next: () => (started(), stopped), land: unused, head: unused, uncommit: unused },
      unused,
    )
    await running
    await expect(run("leg-2", "true")).rejects.toThrow("a driver still runs in")
    expect(existsSync(left)).toBe(true)
    stop()
    await driver
    expect(await run("leg-2", "true")).toBe(0)
    expect(readdirSync(legs)).toEqual([])
  })

  it("reaches the box through a command: an ext:: URL", async () => {
    const { box, cwd } = setup()
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    }
    const url = `ext::git %s ${box}`
    const push = `git commit -q --allow-empty -m far && git push -q '${url}' HEAD:gtd/main`
    const code = await Effect.runPromise(
      runLeg({
        id: "leg-1",
        box: url,
        mirror: "../mirror.git",
        branch: "main",
        args: [],
        cwd,
        env,
        self: ["sh", "-c", push],
      }),
    )
    expect(code).toBe(0)
    expect(git(box, "log", "-1", "--format=%s", "gtd/main")).toBe("far")
  })

  it("gives the driver a relative skills directory from where the leg started", async () => {
    const { cwd, first } = legOf("leg-1", 'printf %s "$GTD_LEG_SKILLS" > "$OUT/skills"', {
      GTD_LEG_SKILLS: "./copied",
    })
    expect(await first).toBe(0)
    expect(readFileSync(join(cwd, "skills"), "utf8")).toBe(join(cwd, "copied"))
  })
})
