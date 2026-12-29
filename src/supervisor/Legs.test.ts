import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { boxLegs, type BoxLegs } from "../platform/index.js"
import { handBackMessage, leaseMessage, openLease, parseCommitMessage } from "../replay/index.js"
import type { WorkspaceSettings } from "../workspace/index.js"
import { rex } from "../workspace-adapters/index.js"
import { driverPanes, drivers } from "./index.js"
import { boxUrl, legLaunch, type LegDeps } from "./Legs.js"

const PATH = process.env.PATH
const dirs: string[] = []
afterEach(() => {
  process.env.PATH = PATH
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim()

const script = (path: string, body: string): void => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

const SETTINGS: WorkspaceSettings = {
  box: "workbench",
  machines: {
    workbench: { rex: "unix:///box" },
    mbp: { rex: "unix:///mbp", capabilities: ["xcode"] },
  },
  projects: { app: { needs: ["xcode"] } },
}

const AGENT = { kind: "prompt", actor: "agent", idle: false, state: "build", changes: [] }

interface Setup {
  readonly settings?: WorkspaceSettings
  readonly next?: Record<string, unknown>
  readonly pin?: string
  readonly legs?: Partial<BoxLegs>
  readonly process?: Awaited<ReturnType<LegDeps["process"]>>
  /** The machine of each placement, in order; `mbp` after them. */
  readonly places?: string[]
  readonly held?: LegDeps["held"]
}

/** A process on `gtd/feat` in a box worktree, the supervisor's driver start, and `rex` and `mise` faked on `PATH`. */
const setup = (options: Setup = {}) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-legs-test-")))
  dirs.push(root)
  const at = (name: string): string => join(root, name)
  const bin = at("bin")
  const worktree = at("wt")
  mkdirSync(bin)
  git(root, "init", "-q", "-b", "feat", worktree)
  git(worktree, "config", "user.name", "t")
  git(worktree, "config", "user.email", "t@t")
  mkdirSync(join(worktree, ".gtd"))
  writeFileSync(join(worktree, ".gtd/process.gtdpin"), options.pin ?? "engine GTD_LEG_BOX")
  git(worktree, "add", "-A")
  git(worktree, "commit", "-q", "-m", "init")
  git(worktree, "switch", "-q", "-c", "gtd/feat")
  writeFileSync(at("next.json"), JSON.stringify(options.next ?? AGENT))
  script(join(bin, "gtd-self"), `cat ${at("next.json")}`)
  // The pane's command runs at once, so what `mise` sees is what the pane runs.
  script(
    join(bin, "rex"),
    `printf '%s\\n' "$*" >> ${at("rex.log")}
case "$*" in
  *" cp :"*) test -e ${at("skills-there")} || { echo 'no such file' >&2; exit 1; } ;;
  *" cp -r "*) test ! -e ${at("asleep")} || { echo 'no route to mbp' >&2; exit 1; } ;;
  *"session ls"*) echo '{"sessions":[]}' ;;
  *"new app "*)
    test ! -e ${at("no-pane")} || { echo 'no pane' >&2; exit 1; }
    git -C ${worktree} log -1 --format=%s > ${at("tip")}
    while [ "$1" != -- ]; do shift; done
    shift
    (cd ${root} && "$@")
    echo '{"initial_windows":[{"block_ids":["b1"]}]}' ;;
  *"block call"*) echo '{"last_exit":{"exit_code":11},"records":[]}' ;;
esac`,
  )
  script(
    join(bin, "mise"),
    `printf '%s\\n' "$@" > ${at("mise.argv")}; env | grep ^GTD_ | sort > ${at("mise.env")}`,
  )
  // A driver on the box must not be the real gtd, which would drive this repository.
  script(join(bin, "gtd"), "exit 0")
  process.env.PATH = `${bin}${delimiter}${PATH}`
  const live = boxLegs({
    env: process.env,
    home: root,
    store: at("store"),
    self: [join(bin, "gtd-self")],
    workflowModule: "gtd.config.ts",
    pinSource: (bytes) => Buffer.from(bytes).toString(),
    pinState: "gtd:pin",
    machineIn: (message) => parseCommitMessage(message).leg?.machine,
    leaseMessage,
    handBackMessage,
  })
  /** The leg whose lease replay finds open. */
  const leased = () => {
    const commits = git(worktree, "rev-list", "--reverse", "HEAD").split("\n")
    const found = openLease(
      commits.map((hash) => ({
        hash,
        leg: parseCommitMessage(git(worktree, "log", "-1", "--format=%B", hash)).leg,
      })),
    )
    if ("fault" in found) throw new Error(found.fault)
    return found.lease === undefined ? {} : { leg: found.lease }
  }
  const terminal = rex()
  const queued: Parameters<LegDeps["queue"]>[1][] = []
  const launch = legLaunch({
    settings: () => options.settings ?? SETTINGS,
    legs: { ...live, ...options.legs },
    version: "1.2.3",
    terminal,
    process: async () => options.process ?? leased(),
    place: async (_project, _worktree, _workflow, _last, held) => ({
      machine: held ? "workbench" : (options.places?.shift() ?? "mbp"),
    }),
    held: options.held ?? (async () => false),
    queue: (_, entry) => void queued.push(entry),
  })
  const runs = drivers(terminal, driverPanes(at("state")), undefined, launch)
  const lines = (name: string): string[] =>
    existsSync(at(name)) ? readFileSync(at(name), "utf8").trim().split("\n") : []
  return {
    worktree,
    queued,
    leased,
    panes: () => runs.panes(worktree),
    /** What Take back does to the process and its driver. */
    takeBack: (leg: string) => {
      live.handBack(worktree, leg)
      runs.release(worktree, leg)
    },
    lines,
    start: (...args: string[]) => runs.start("app", worktree, args),
    head: () => git(worktree, "rev-parse", "HEAD"),
    subjects: () => git(worktree, "log", "--format=%s").split("\n"),
    touch: (name: string) => writeFileSync(at(name), ""),
    /** The `rex` calls, with the parts that differ in each run named. */
    calls: () =>
      lines("rex.log").map((line) =>
        line
          .replaceAll(worktree, "<worktree>")
          .replace(/\S+gtd-leg-skills-\w+/, "<skills>")
          .replace(/\S+gtd-rex-cp-\w+/, "<scratch>")
          .replace(/leg-[0-9a-f]{8}/g, "<leg>")
          .replace(/(skills|kits)\/[0-9a-f]{16}/g, "$1/<key>"),
      ),
  }
}

const URL =
  'ext::sh -c exec% socat% -t600% -% "UNIX-CONNECT:$HOME/.local/state/gtd/git.sock" %G<worktree>'

describe("legLaunch", () => {
  it("copies the skills, then opens the pane of the leased driver on the machine's rex server", async () => {
    const t = setup()
    expect(await t.start("--wait")).toBe(true)
    expect(t.calls()).toEqual([
      "-S unix:///mbp --autostart=false cp :~/.local/share/gtd/skills/<key>/gtd.skills.json <scratch>/gtd.skills.json",
      "-S unix:///mbp --autostart=false cp -r <skills> :~/.local/share/gtd/skills/<key>",
      "-S unix:///mbp --autostart=false session ls --json",
      "-S unix:///mbp --autostart=false new app --window wt --json --keep-open --interactive -c / -- " +
        "env -- GTD_LEG=<leg> GTD_LEG_SKILLS=~/.local/share/gtd/skills/<key> " +
        "GTD_SUPERVISOR=~/.local/state/gtd/supervisor.sock GTD_SUPERVISOR_WORKTREE=<worktree>#<leg> " +
        `mise exec npm:@pmelab/gtd@1.2.3 -- gtd drive --box ${URL} ` +
        "--mirror ~/.local/share/gtd/mirrors/app.git --branch feat",
    ])
    // The argv and the environment as `mise` gets them.
    expect(t.lines("mise.argv")).toEqual([
      "exec",
      "npm:@pmelab/gtd@1.2.3",
      "--",
      "gtd",
      "drive",
      "--box",
      URL.replace("<worktree>", t.worktree),
      "--mirror",
      "~/.local/share/gtd/mirrors/app.git",
      "--branch",
      "feat",
    ])
    expect(t.lines("mise.env")).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^GTD_LEG=leg-[0-9a-f]{8}$/),
        "GTD_SUPERVISOR=~/.local/state/gtd/supervisor.sock",
        expect.stringMatching(/^GTD_SUPERVISOR_WORKTREE=.*#leg-[0-9a-f]{8}$/),
      ]),
    )
    expect(t.queued).toEqual([])
  })

  it("copies no skills the machine has, and takes the paths of the machine's `leg`", async () => {
    const leg = { root: "/data/gtd", gitSocket: "/run/git sock", supervisorSocket: "/run/s.sock" }
    const mbp = { ...SETTINGS.machines!.mbp!, leg }
    const t = setup({ settings: { ...SETTINGS, machines: { ...SETTINGS.machines, mbp } } })
    t.touch("skills-there")
    expect(await t.start("--wait")).toBe(true)
    expect(t.calls()[0]).toContain("cp :/data/gtd/skills/<key>/gtd.skills.json ")
    expect(t.calls().filter((call) => call.includes("cp -r"))).toEqual([])
    expect(t.lines("mise.argv").join(" ")).toContain('"UNIX-CONNECT:/run/git% sock" %G')
    expect(t.lines("mise.argv")).toContain("/data/gtd/mirrors/app.git")
    expect(t.lines("mise.env")).toContain("GTD_SUPERVISOR=/run/s.sock")
  })

  /** A project whose stack comes from a kit; `template` is below `kit` unless given. */
  const withKit = (template?: string) => {
    const kit = realpathSync(mkdtempSync(join(tmpdir(), "gtd-kit-")))
    dirs.push(kit)
    writeFileSync(join(kit, "mise.toml"), "")
    writeFileSync(join(kit, "stack.toml"), "")
    const services = { template: template ?? join(kit, "stack.toml") }
    const app = { ...SETTINGS.projects!.app, kit, services }
    return { kit, settings: { ...SETTINGS, projects: { app }, services: { setupTask: "seed" } } }
  }

  it("copies the kit before the pane opens, and tells the leg where it is and what its stack is", async () => {
    const { kit, settings } = withKit()
    const t = setup({ settings })
    expect(await t.start("--wait")).toBe(true)
    const calls = t.calls()
    const copied = calls.indexOf(
      `-S unix:///mbp --autostart=false cp -r ${kit} :~/.local/share/gtd/kits/<key>`,
    )
    expect(copied).toBeGreaterThan(-1)
    expect(calls.findIndex((call) => call.includes(" new app "))).toBeGreaterThan(copied)
    expect(t.lines("mise.env")).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^GTD_KIT=~\/\.local\/share\/gtd\/kits\/[0-9a-f]{16}$/),
        'GTD_LEG_STACK={"setupTask":"seed","project":"app","template":"stack.toml"}',
      ]),
    )
  })

  it("copies a changed kit to a new place", async () => {
    const { kit, settings } = withKit()
    const t = setup({ settings })
    const place = () => t.lines("mise.env").find((line) => line.startsWith("GTD_KIT="))
    await t.start("--wait")
    const first = place()
    await t.start("--wait")
    expect(place()).toBe(first)
    writeFileSync(join(kit, "mise.toml"), "[tools]")
    await t.start("--wait")
    expect(place()).not.toBe(first)
  })

  it("starts no leg whose template the kit does not hold", async () => {
    const t = setup({ settings: withKit("/elsewhere/stack.toml").settings })
    expect(await t.start("--wait")).toBe(false)
    expect(t.subjects()).toEqual(["init"])
    expect(t.queued.map((q) => q.reason)).toEqual([
      "leg on mbp: the stack's template is not in projects.app.kit",
    ])
  })

  it("drives a process with a hold on the box, never on another machine", async () => {
    const t = setup({
      settings: { ...SETTINGS, projects: { app: { needs: [] } } },
      held: async () => true,
    })
    expect(await t.start("--wait")).toBe(true)
    expect(t.calls().at(-1)).toContain("-c <worktree> -- env -- gtd drive --wait")
    expect(t.subjects()).toEqual(["init"])
  })

  it("starts nothing while it cannot tell whether the services are held", async () => {
    const t = setup({ held: () => Promise.reject(new Error("no pitchfork")) })
    expect(await t.start("--wait")).toBe(false)
    expect(t.lines("rex.log")).toEqual([])
    expect(t.queued.map((q) => q.reason)).toEqual([
      "cannot tell whether its services are held: no pitchfork",
    ])
  })

  it("has the lease on the process branch before the pane opens, and lands the proceeded gate there", async () => {
    const t = setup()
    expect(await t.start("--proceed", t.head())).toBe(true)
    expect(t.lines("tip")).toEqual(["gtd(check): leg → mbp"])
    expect(t.lines("mise.argv").slice(-2)).toEqual(["--proceed", t.head()])
  })

  it("opens no pane when the lease commit fails", async () => {
    const t = setup({
      legs: {
        lease: () => {
          throw new Error("cannot commit")
        },
      },
    })
    expect(await t.start("--wait")).toBe(false)
    expect(t.calls().filter((call) => call.includes(" new "))).toEqual([])
    expect(t.queued.map((q) => q.reason)).toEqual(["leg on mbp: cannot commit"])
  })

  it("commits no lease while the machine does not answer", async () => {
    const t = setup()
    t.touch("asleep")
    expect(await t.start("--wait")).toBe(false)
    expect(t.subjects()).toEqual(["init"])
    expect(t.queued.map((q) => q.reason)).toEqual(["leg on mbp: rex: no route to mbp"])
  })

  it("closes the lease when the pane does not open, and queues the start from there", async () => {
    const t = setup()
    t.touch("no-pane")
    expect(await t.start("--proceed", t.head())).toBe(false)
    expect(t.subjects().slice(0, 2)).toEqual(["gtd(check): mbp → leg", "gtd(check): leg → mbp"])
    expect(t.queued.map((q) => [q.argv, q.reason])).toEqual([
      [["--proceed", t.head()], "leg on mbp: rex: no pane"],
    ])
  })

  it("places no process whose pin does not know leases on another machine", async () => {
    const t = setup({ pin: "an old engine" })
    expect(await t.start("--wait")).toBe(false)
    expect(t.lines("rex.log")).toEqual([])
    expect(t.subjects()).toEqual(["init"])
    expect(t.queued.map((q) => q.reason)).toEqual([
      "leg on mbp: its pin does not know leases: run gtd repin",
    ])
  })

  it("drives a process with such a pin on the box when the box fits", async () => {
    const t = setup({
      pin: "an old engine",
      settings: { ...SETTINGS, projects: { app: { needs: [] } } },
    })
    expect(await t.start("--wait")).toBe(true)
    expect(t.queued).toEqual([])
    expect(t.calls().at(-1)).toBe(
      "new app --window wt --json --keep-open --interactive -c <worktree> -- env -- gtd drive --wait",
    )
    expect(t.subjects()).toEqual(["init"])
  })

  it("takes the process back from a leg whose pane ended with no hand-back, and starts the next", async () => {
    const t = setup()
    // The faked pane ends at once, as one that cannot install gtd or reach the box.
    expect(await t.start("--wait")).toBe(true)
    expect(await t.start("--retry", t.head())).toBe(true)
    expect(t.queued).toEqual([])
    expect(t.subjects().slice(0, 3)).toEqual([
      "gtd(check): leg → mbp",
      "gtd(check): mbp → leg",
      "gtd(check): leg → mbp",
    ])
  })

  it("leaves no open lease after Take back, and the next wake places the process again, also on the box", async () => {
    const t = setup({
      settings: { ...SETTINGS, projects: { app: { needs: [] } } },
      places: ["mbp", "workbench"],
    })
    expect(await t.start("--wait")).toBe(true)
    const { id } = t.leased().leg!
    t.takeBack(id)
    expect(t.leased()).toEqual({})
    expect(t.panes()).toEqual([])
    expect(await t.start("--wait")).toBe(true)
    expect(t.calls().at(-1)).toContain("-c <worktree> -- env -- gtd drive --wait")
    expect(t.subjects()).toEqual(["gtd(check): mbp → leg", "gtd(check): leg → mbp", "init"])
  })

  it("starts nothing while a leg holds the process", async () => {
    const t = setup({ process: { leg: { id: "leg-1", machine: "mbp" } } })
    expect(await t.start("--wait")).toBe(false)
    expect(t.lines("rex.log")).toEqual([])
    expect(t.queued.map((q) => q.reason)).toEqual(["leg on mbp still holds the process"])
  })

  it("opens no pane for a process that rests where no driver is needed", async () => {
    const t = setup({ next: { ...AGENT, kind: "message", actor: "human", state: "review" } })
    expect(await t.start("--wait")).toBe(true)
    expect(t.lines("rex.log")).toEqual([])
    expect(t.queued).toEqual([])
  })
})

describe("boxUrl", () => {
  it("escapes what an ext:: URL reads as its own", () => {
    expect(boxUrl("/run/git.sock", "/a b/50%")).toBe(
      'ext::sh -c exec% socat% -t600% -% "UNIX-CONNECT:/run/git.sock" %G/a% b/50%%',
    )
  })
})
