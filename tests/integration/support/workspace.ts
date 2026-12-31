import { Effect, Layer } from "effect"
import { EventEmitter } from "node:events"
import { spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  statSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { SupervisorLink } from "../../../src/platform/index.js"
import { runCli } from "../../../src/cli/index.js"
import { GtdError, GtdUsageError, NodeServices } from "../../../src/platform/index.js"
import {
  driverPanes,
  runControlCommand,
  runNowCommand,
  runWorkspaceCommand,
  stateDirectory,
  SupervisorClock,
  serveSpace,
  SupervisorHost,
  UserlandTools,
  type SpaceLink,
  type ServedSpace,
  type SpaceReads,
  type SpaceUi,
  type FeedView,
  type ProjectView,
} from "../../../src/supervisor/index.js"
import {
  InMemRepo,
  inMemoryActions,
  inMemoryClock,
  inMemoryNotifications,
  inMemoryServices,
  inMemoryTerminal,
  inMemoryWorktrees,
  settle,
  makeCapturingCliIo,
  type CapturedCliResult,
} from "../../../src/twins/index.js"
import { createTRPCClient, httpLink } from "@trpc/client"
import {
  UiUsageError,
  type AppRouter,
  type SpawnOutcome,
  type UiHandler,
  type UiHostOps,
} from "../../../src/ui/index.js"
import type {
  ExecResult,
  InboxItem,
  ServicesAdapter,
  TerminalAdapter,
  WorktreesAdapter,
} from "../../../src/workspace/index.js"
import { noFilter, type WorktreeFilter } from "../../../src/workspace/internal.js"
import {
  fakeTailnet,
  inMemoryUiLayers,
  mediaSlice,
  TAILNET_OWNER,
  TAILNET_PEER,
} from "./ui-host.js"

type ToolWorkspace = NonNullable<NonNullable<Parameters<typeof makeCapturingCliIo>[2]>["workspace"]>

const entryOf = <K, V>(map: Map<K, V>, key: K, empty: () => V): V => {
  const found = map.get(key) ?? empty()
  map.set(key, found)
  return found
}

/** What reaches a space process: its ssh target, its machine's command as one line, or `box`. */
const reachOf = (space: ServedSpace): string => space.ssh ?? space.command?.join(" ") ?? "box"

const offered = <T>(on: boolean, method: T): T | undefined => (on ? method : undefined)

/** What a worktree with no scripted `gtd next` answer reports: a process that has ended. */
const IDLE_NEXT = JSON.stringify({
  kind: "capture",
  actor: "human",
  idle: true,
  label: "Idle",
})

/**
 * The supervisor's clock, moved by hand. A task runs when it is scheduled and
 * at each due time `advance` passes; `settled` waits for every run to end.
 */
class ManualClock {
  now = Date.parse("2026-01-01T00:00:00Z")
  private readonly tasks = new Set<{
    ms: number
    due: number
    task: () => Promise<void>
  }>()
  private readonly running = new Set<Promise<void>>()

  every = (ms: number, task: () => Promise<void>): (() => void) => {
    const entry = { ms, due: this.now + ms, task }
    this.tasks.add(entry)
    this.run(task)
    return () => void this.tasks.delete(entry)
  }

  private run(task: () => Promise<void>): void {
    const running: Promise<void> = task().finally(() => this.running.delete(running))
    this.running.add(running)
  }

  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled(this.running)
  }

  /** Runs the tasks that fall due within `ms`, and does not wait for them. */
  fire(ms: number): void {
    const end = this.now + ms
    for (const entry of this.tasks) {
      if (entry.due > end) continue
      this.now = entry.due
      entry.due += entry.ms
      this.run(entry.task)
    }
    this.now = end
  }

  async advance(ms: number): Promise<void> {
    const end = this.now + ms
    for (;;) {
      const next = [...this.tasks].filter((t) => t.due <= end).sort((a, b) => a.due - b.due)[0]
      if (next === undefined) break
      this.now = next.due
      next.due += next.ms
      this.run(next.task)
      await this.settled()
    }
    this.now = end
  }
}

interface Run {
  readonly abort: AbortController
  readonly done: Promise<CapturedCliResult>
  readonly output: () => string
  url?: string
}

/**
 * A workspace on disk (its `gtd.workspace.ts`, a state home) with `gtd
 * workspace` run in-process against twins: the worktrees adapter, `gtd next`
 * answered from a table, the fake tailnet and an in-memory listener.
 */
export class WorkspaceBench {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-workspace-")))
  readonly stateHome = mkdtempSync(join(tmpdir(), "gtd-workspace-state-"))
  readonly worktrees = inMemoryWorktrees()
  terminal = inMemoryTerminal()
  readonly actions = inMemoryActions()
  /** Panes that an earlier supervisor opened, before the scenario's first one. */
  readonly seeded = new Set<string>()
  /** The timers of `SupervisorHost.after`. */
  readonly clock = inMemoryClock()
  /** Whether the default worktrees adapter offers a watch. */
  watching = true
  /** Whether the default worktrees adapter offers `unpushed`. */
  unpushedOffered = true
  /** Whether the default worktrees adapter offers `claim`. */
  claimOffered = true
  readonly services = inMemoryServices()
  /** While set, each services listing waits for `releaseListings`, with what releases each waiting one. */
  private heldListings: (() => void)[] | undefined
  private heldUps: (() => void)[] | undefined
  /** A `gtd workspace` start that was not waited for. */
  private starting: Promise<void> | undefined
  readonly notifications = inMemoryNotifications()
  /** The changing calls the supervisor made to the worktrees, services and terminal adapters, in order. */
  readonly calls: { call: string; worktree: string }[] = []
  /** The worktrees whose services gtd listed, in order. */
  readonly listings: string[] = []
  /** The description each worktree was created with, by `project/branch`. */
  readonly descriptions: Record<string, string> = {}
  private readonly answers = new Map<string, SpawnOutcome>()
  /** What `gtd next` answers once `gtd land` ran in the worktree, by path. */
  readonly landsAt = new Map<string, SpawnOutcome>()
  /** Answers for worktrees that do not exist yet, by `project/branch`. */
  private readonly answersLater = new Map<string, SpawnOutcome>()
  /** The worktree of each `gtd next` the supervisor ran, in order. */
  readonly nextRuns: string[] = []
  /** Worktrees where `gtd next` waits for `release`, with what releases each waiting run. */
  private readonly held = new Map<string, (() => void)[]>()
  private readonly running = new Set<string>()
  /** Worktrees where two `gtd next` ran at once. */
  readonly overlapped = new Set<string>()
  /** Files inside worktrees, by absolute path. */
  readonly files = new Map<string, string>()
  /** What the supervisor runs when a watched file changes, by path; each returns once that change is handled. */
  private readonly fileWatches = new Map<string, Set<() => Promise<void>>>()
  /** Each driver one-shot the supervisor ran, in order. */
  readonly oneShots: {
    readonly worktree: string
    readonly argv: readonly string[]
  }[] = []
  /** Worktrees whose driver refuses every one-shot, with its stderr. */
  readonly refusing = new Map<string, string>()
  /** Each action the supervisor ran, in order; `exit` ends it. */
  readonly actionRuns: {
    readonly worktree: string
    readonly argv: readonly string[]
    readonly env: Readonly<Record<string, string>>
    readonly exit: (code: number, stderr?: string) => void
  }[] = []
  /** Exit codes of actions that end as soon as they start, by the argv prefix they start with. */
  readonly endingActions = new Map<string, number>()
  /** How often the supervisor killed its running actions. */
  stoppedActions = 0
  /** The terminal adapter no longer answers status reads. */
  terminalStopped = false
  /** Pane handles whose status the terminal adapter cannot tell. */
  readonly untold = new Set<string>()
  /** The rex servers of the machines that are away. */
  readonly offlineRex = new Set<string>()
  /** The supervisor connection of each driver a step connected, by `project/branch`. */
  readonly links = new Map<string, SupervisorLink>()
  /** The handle of each status read the supervisor made, in order. */
  readonly statusReads: string[] = []
  /** A feed's `ctx.exec` answers, by argv joined with spaces. */
  readonly commands = new Map<string, ExecResult>()
  /** Answers for every command whose argv, joined with spaces, starts with the key. */
  readonly commandPrefixes = new Map<string, ExecResult>()
  /** Every `ctx.exec` call, by argv joined with spaces. */
  readonly executed: string[] = []
  /** The cwd of every `ctx.exec` call, by argv joined with spaces. */
  readonly executedIn: { readonly command: string; readonly cwd: string }[] = []
  /** Commands whose runs wait for `answerCommand`, with what releases each waiting run. */
  private readonly heldCommands = new Map<string, (() => void)[]>()
  /** The feeds' clock. */
  readonly feedClock = new ManualClock()
  private readonly tailnet = fakeTailnet()
  private readonly runs: Run[] = []
  private handler: UiHandler | undefined
  private listening: (() => void) | undefined
  lastRun: CapturedCliResult | undefined
  lastResponse: Response | undefined
  lastStatus: number | undefined
  lastSignal: { code: number | null; signal: NodeJS.Signals | null } | undefined
  /** The last `gtd workspace proceed|retry` run beside the supervisor. */
  lastCommand: CapturedCliResult | undefined

  /** Rewrites a file in the workspace root as an editor does, and waits until the supervisor has handled it. */
  async changeFile(rel: string, content: string): Promise<void> {
    this.writeFile(rel, content)
    const watches = this.fileWatches.get(join(this.root, rel)) ?? []
    await Promise.all([...watches].map((changed) => changed()))
    await this.feedsSettled()
  }

  // A held command would keep a feed's poll running for good.
  private async feedsSettled(): Promise<void> {
    if (this.heldCommands.size === 0) await this.feedClock.settled()
    else await settle()
  }

  holdCommand(argv: string): void {
    this.heldCommands.set(argv, [])
  }

  /** Lets the held runs of the command answer, and no longer holds new ones. */
  async answerCommand(argv: string): Promise<void> {
    const waiting = this.heldCommands.get(argv) ?? []
    this.heldCommands.delete(argv)
    for (const resume of waiting) resume()
    await this.feedsSettled()
  }

  writeFile(rel: string, content: string): void {
    const path = join(this.root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content.endsWith("\n") ? content : `${content}\n`)
  }

  /** `<project>/<branch>` to the worktree's path. */
  async pathOf(ref: string): Promise<string> {
    const slash = ref.indexOf("/")
    const [project, branch] = [ref.slice(0, slash), ref.slice(slash + 1)]
    const found = (await this.worktrees.adapter.list(project)).find((w) => w.branch === branch)
    if (found === undefined) throw new Error(`no worktree ${ref}`)
    return found.path
  }

  /** A driver pane that an earlier supervisor started in the worktree, still running; on `rex` when given. */
  async seedDriver(ref: string, rex?: string): Promise<void> {
    const [project] = ref.split("/") as [string]
    const path = await this.pathOf(ref)
    const space =
      rex === undefined ? undefined : { space: { name: "space", machine: "space", rex } }
    const handle = await this.terminal.adapter.run(project, path, ["drive"], {}, space)
    this.seeded.add(handle)
    driverPanes(stateDirectory(this.stateHome, this.root)).set(path, handle)
  }

  /** A worktree's path to `<project>/<branch>`. */
  async refOf(path: string): Promise<string> {
    for (const project of await this.worktrees.adapter.projects()) {
      const found = (await this.worktrees.adapter.list(project.id)).find((w) => w.path === path)
      if (found !== undefined) return `${project.id}/${found.branch}`
    }
    throw new Error(`no worktree at ${path}`)
  }

  /** The handle of the newest pane opened in the worktree. */
  async paneOf(ref: string): Promise<string> {
    const path = await this.pathOf(ref)
    const pane = this.terminal
      .panes()
      .filter((p) => p.worktree === path)
      .at(-1)
    if (pane === undefined) throw new Error(`no pane in ${ref}`)
    return pane.handle
  }

  /** The newest action run in the worktree. */
  async actionOf(ref: string): Promise<WorkspaceBench["actionRuns"][number]> {
    const path = await this.pathOf(ref)
    const run = this.actionRuns.filter((r) => r.worktree === path).at(-1)
    if (run === undefined) throw new Error(`no action ran in ${ref}`)
    return run
  }

  private runAction(
    argv: readonly string[],
    worktree: string,
    env: Readonly<Record<string, string>>,
  ): Promise<ExecResult> {
    return new Promise((resolve) => {
      const exit = (status: number, stderr = "") => resolve({ status, stdout: "", stderr })
      this.actionRuns.push({ worktree, argv, env, exit })
      const ending = [...this.endingActions].find(([prefix]) => argv.join(" ").startsWith(prefix))
      if (ending !== undefined) exit(ending[1])
    })
  }

  private loggedWorktrees(): WorktreesAdapter {
    const adapter = this.worktrees.adapter
    return {
      ...adapter,
      create: async (project, branch, base, options) => {
        const path = await adapter.create!(project, branch, base, options)
        if (options?.description !== undefined) {
          this.descriptions[`${project}/${branch}`] = options.description
        }
        this.calls.push({
          call: "worktrees.create",
          worktree: `${project}/${branch}`,
        })
        return path
      },
      switch: async (project, branch) => {
        const path = await adapter.switch!(project, branch)
        this.calls.push({
          call: "worktrees.switch",
          worktree: `${project}/${branch}`,
        })
        return path
      },
      remove: async (project, path, options) => {
        this.calls.push({
          call: options.force ? "worktrees.remove (force)" : "worktrees.remove",
          worktree: await this.refOf(path),
        })
        await adapter.remove!(project, path, options)
      },
      refresh: async (project) => {
        this.calls.push({ call: "worktrees.refresh", worktree: project })
        return adapter.refresh!(project)
      },
    }
  }

  private loggedServices(): ServicesAdapter {
    const adapter = this.services.adapter
    const logged =
      (call: string, op: (project: string, path: string) => Promise<void>) =>
      async (project: string, path: string) => {
        this.calls.push({ call, worktree: await this.refOf(path) })
        await op(project, path)
      }
    return {
      ...adapter,
      list: async (project, path) => {
        this.listings.push(await this.refOf(path))
        const held = this.heldListings
        if (held !== undefined) await new Promise<void>((resume) => held.push(resume))
        return adapter.list(project, path)
      },
      up: logged("services.up", async (project, path) => {
        const held = this.heldUps
        if (held !== undefined) await new Promise<void>((resume) => held.push(resume))
        await adapter.up(project, path)
      }),
      down: logged("services.down", adapter.down),
      idle: logged("services.idle", adapter.idle!),
      hold: async (project, path, held) => {
        this.calls.push({
          call: held ? "services.hold" : "services.release",
          worktree: await this.refOf(path),
        })
        await adapter.hold!(project, path, held)
      },
    }
  }

  private offlinePane(handle: string): boolean {
    const pane = this.terminal.panes().find((p) => p.handle === handle)
    return this.offlineRex.has(pane?.rex ?? "")
  }

  private loggedTerminal(): TerminalAdapter {
    const adapter = this.terminal.adapter
    return {
      ...adapter,
      status: (handle) => {
        this.statusReads.push(handle)
        return this.terminalStopped
          ? new Promise(() => {})
          : this.untold.has(handle) || this.offlinePane(handle)
            ? Promise.reject(new Error("the terminal cannot tell"))
            : adapter.status(handle)
      },
      copy: async (space, ...paths) => {
        if (this.offlineRex.has(space.rex ?? "")) throw new Error("rex timed out")
        await adapter.copy!(space, ...paths)
      },
      close: async (handle) => {
        const pane = this.terminal.panes().find((p) => p.handle === handle)
        this.calls.push({
          call: "terminal.close",
          worktree: await this.refOf(pane!.worktree),
        })
        await adapter.close(handle)
      },
    }
  }

  answer(path: string, outcome: SpawnOutcome): void {
    this.answers.set(path, outcome)
  }

  /** Answers `gtd next` in the worktree `project/branch` once it exists. */
  answerLater(ref: string, outcome: SpawnOutcome): void {
    this.answersLater.set(ref, outcome)
  }

  hold(path: string): void {
    this.held.set(path, [])
  }

  /** Lets the held `gtd next` runs in `path` answer, and no longer holds new ones. */
  async release(path: string): Promise<void> {
    const waiting = this.held.get(path) ?? []
    this.held.delete(path)
    for (const resume of waiting) resume()
    await settle()
  }

  /** Worktrees whose `gtd next` is a real run, not a scripted answer. */
  readonly realNext = new Map<string, () => Promise<SpawnOutcome>>()

  private async runNext(path: string): Promise<SpawnOutcome> {
    this.nextRuns.push(path)
    if (this.running.has(path)) this.overlapped.add(path)
    this.running.add(path)
    const waiting = this.held.get(path)
    if (waiting !== undefined) await new Promise<void>((resume) => waiting.push(resume))
    this.running.delete(path)
    return this.answerOf(path)
  }

  private async answerOf(path: string): Promise<SpawnOutcome> {
    await this.takeLaterAnswer(path)
    return this.realNext.get(path)?.() ?? this.nextIn(path)
  }

  private async takeLaterAnswer(path: string): Promise<void> {
    if (this.answers.has(path) || this.answersLater.size === 0) return
    const later = this.answersLater.get(await this.refOf(path).catch(() => ""))
    if (later !== undefined) this.answers.set(path, later)
  }

  /** Whether a driver runs in the worktree's newest pane and answers one-shots. */
  private async driverListens(worktree: string): Promise<boolean> {
    const pane = this.terminal
      .panes()
      .filter((p) => p.worktree === worktree)
      .at(-1)
    // A leg's driver listens on its machine, not in the worktree.
    if (pane === undefined || "GTD_LEG" in pane.env) return false
    return (await this.terminal.adapter.status(pane.handle))?.alive === true
  }

  /** `gtd land` needs no driver: it lands the gate commit. */
  private async land(argv: readonly string[], worktree: string): Promise<ExecResult> {
    this.oneShots.push({ worktree, argv })
    const [project = "", branch = ""] = (await this.refOf(worktree)).split("/")
    const landed = this.landsAt.get(worktree)
    if (landed !== undefined) this.answers.set(worktree, landed)
    this.worktrees.commit(project, branch)
    return { status: 0, stdout: "", stderr: "" }
  }

  private spaceCommand(argv: readonly string[], worktree: string): Promise<ExecResult> {
    const gtd = argv[0] === "gtd" ? argv[1] : undefined
    if (gtd === "land") return this.land(argv, worktree)
    if (gtd === "drive") return this.oneShot(argv, worktree)
    return this.exec(argv, worktree)
  }

  /** A driver one-shot: answered while the driver listens, else exit 2. */
  private async oneShot(argv: readonly string[], worktree: string): Promise<ExecResult> {
    this.oneShots.push({ worktree, argv })
    if (!(await this.driverListens(worktree))) {
      return { status: 2, stdout: "", stderr: "no driver runs\n" }
    }
    const refusal = this.refusing.get(worktree)
    return {
      status: refusal === undefined ? 0 : 1,
      stdout: "",
      stderr: refusal ?? "",
    }
  }

  /** What each worktree's `.gtd/` and index hold, as the supervisor reads them. */
  readonly prints = new Map<string, string>()

  private nextIn(path: string): SpawnOutcome {
    return this.answers.get(path) ?? { status: 0, stdout: IDLE_NEXT, stderr: "" }
  }

  private async headOf(path: string): Promise<string | undefined> {
    for (const { id } of await this.worktrees.adapter.projects()) {
      const found = (await this.worktrees.adapter.list(id)).find((w) => w.path === path)
      if (found !== undefined) return found.head
    }
    return undefined
  }

  private defaultWorktrees(roots?: readonly string[]): WorktreesAdapter {
    if (roots !== undefined) this.defaultRoots = roots
    const { watch, unpushed, claim, ...adapter } = this.loggedWorktrees()
    const optional = {
      claim: offered(this.claimOffered, claim),
      watch: offered(this.watching, watch),
      unpushed: offered(this.unpushedOffered, unpushed),
    }
    return {
      ...adapter,
      ...Object.fromEntries(Object.entries(optional).filter(([, method]) => method !== undefined)),
    }
  }

  /** What the supervisor reads beside the adapters, here and on a space. */
  private reads(): SpaceReads {
    return {
      next: (path) => this.runNext(path),
      branchHistory: async () => ({
        status: 0,
        stdout: JSON.stringify({ processes: [], total: 0, byModel: {} }),
        stderr: "",
      }),
      isPidAlive: (pid) => pid === process.pid,
      watchFile: (path, changed) => {
        const watches = this.fileWatches.get(path) ?? new Set()
        this.fileWatches.set(path, watches)
        watches.add(changed)
        return () => void watches.delete(changed)
      },
      // A space process runs a driver one-shot, `gtd land` and any other command in a worktree alike.
      oneShot: (argv, worktree) => this.spaceCommand(argv, worktree),
      runAction: (argv, worktree, env) => this.runAction(argv, worktree, env),
      fingerprint: async (path) => this.prints.get(path) ?? "",
      readFile: async (path) => this.files.get(path),
    }
  }

  /** The roots the supervisor gave the default worktrees adapter. */
  defaultRoots: readonly string[] = []

  /** What runs when a worktree's `.gtd/` changes, by its path. */
  private readonly gtdWatches = new Map<string, Set<() => void>>()

  private readonly watchGtd = (worktree: string, changed: () => void): (() => void) => {
    const watches = this.gtdWatches.get(worktree) ?? new Set()
    this.gtdWatches.set(worktree, watches)
    watches.add(changed)
    return () => void watches.delete(changed)
  }

  /**
   * Each request a space process got, by what reaches it — the ssh target, a
   * machine's command as one line, or `box` on the box: its kind and first
   * string argument.
   */
  readonly spaceRequests = new Map<
    string,
    { kind: string; subject: unknown; args: readonly unknown[] }[]
  >()
  /** The ssh targets whose space process the supervisor closed. */
  readonly closedSpaces = new Set<string>()
  /** The ssh targets and space names no space process answers on: each connection ends at once. */
  readonly unreachableSpaces = new Set<string>()
  /** Ends the running space processes of each ssh target, by space. */
  private readonly spaceEnds = new Map<string, Map<string, (reason: string) => void>>()
  /** The space processes started on each ssh target, by space. */
  readonly spaceStarts = new Map<string, Map<string, number>>()

  private unreachable(space: ServedSpace): boolean {
    return [reachOf(space), space.name].some((key) => this.unreachableSpaces.has(key))
  }

  /** `gtd workspace serve` in this process, on the same twins, as `ssh <target>`, a machine's command or a child process on the box would run it. */
  private connectSpace(space: ServedSpace): SpaceLink {
    const ssh = reachOf(space)
    const starts = entryOf(this.spaceStarts, ssh, () => new Map<string, number>())
    starts.set(space.name, (starts.get(space.name) ?? 0) + 1)
    if (this.unreachable(space)) {
      return {
        send: () => {},
        listen: (_line, ended) => queueMicrotask(() => ended("connection refused")),
        close: () => {},
      }
    }
    let onLine = (_text: string): void => {}
    let onEnd = (_reason: string): void => {}
    let ended = false
    const served = serveSpace(
      ({ roots }) => ({
        worktrees: this.defaultWorktrees(roots),
        services: this.loggedServices(),
        actions: this.actions.adapter,
        reads: this.reads(),
        ui: this.gateUi(),
        watchGtd: this.watchGtd,
      }),
      (message) => {
        if (!ended) onLine(JSON.stringify(message))
      },
    )
    const end = (reason: string): void => {
      if (ended) return
      ended = true
      served.close()
      onEnd(reason)
    }
    entryOf(this.spaceEnds, ssh, () => new Map<string, (reason: string) => void>()).set(
      space.name,
      end,
    )
    const requests = entryOf(this.spaceRequests, ssh, () => [])
    return {
      send: (line) => {
        const { kind, args } = JSON.parse(line) as {
          kind: string
          args?: unknown[]
        }
        requests.push({
          kind,
          args: args ?? [],
          subject: args?.find((arg) => typeof arg === "string"),
        })
        served.line(line)
      },
      listen: (line, ended) => {
        onLine = line
        onEnd = ended
      },
      close: () => {
        this.closedSpaces.add(ssh)
        end("closed")
      },
    }
  }

  /** The space process of `ssh` ends, as a dropped connection ends it. */
  async endSpace(ssh: string): Promise<void> {
    for (const end of this.spaceEnds.get(ssh)?.values() ?? []) end("connection lost")
    await settle()
  }

  /** The process of the space `name` ends, as a dropped connection ends it. */
  async endSpaceNamed(name: string): Promise<void> {
    for (const ends of this.spaceEnds.values()) ends.get(name)?.("connection lost")
    await settle()
  }

  /** The files in a worktree's `.gtd/` change, as its space's watch sees it. */
  async changeGtd(path: string): Promise<void> {
    this.prints.set(path, `${this.prints.get(path) ?? ""}x`)
    for (const changed of this.gtdWatches.get(path) ?? []) changed()
    await settle()
  }

  /**
   * What a gate page reads its worktree through: `gtd next` and git; git
   * answers nothing in memory, which a gate page reads as unknown.
   */
  private gateUi(): SpaceUi {
    return {
      run: async (cwd, command) =>
        command === "gtd next --json"
          ? this.nextIn(cwd)
          : { status: 127, stdout: "", stderr: "no shell in memory" },
      headSha: async (path) => this.headOf(path),
      readLocalGtdVersion: async () => undefined,
      readFile: async (path) => {
        const content = this.files.get(path)
        return content === undefined ? { kind: "absent" } : { kind: "content", content }
      },
      readMedia: async (root, path, start, length) => {
        const content = this.files.get(join(root, path))
        return content === undefined ? undefined : mediaSlice(content, start, length)
      },
      writeFile: async (path, content) => void this.files.set(path, content),
    }
  }

  /** gtd's core in a box worktree, over the scripted `gtd next`: a lease shows there, and moves HEAD. */
  private legs(): Parameters<typeof runWorkspaceCommand>[0]["legs"] {
    const refs = new Map<string, readonly [string, string]>()
    const last = new Map<string, string>()
    return {
      lastMachine: () => undefined,
      handedBack: (path) =>
        "lease" in JSON.parse(this.answers.get(path)?.stdout || "{}") ? undefined : last.get(path),
      prepare: async (path, args) => {
        const ref = await this.refOf(path)
        const slash = ref.indexOf("/")
        const [project, branch] = [ref.slice(0, slash), ref.slice(slash + 1)]
        refs.set(path, [project, branch])
        return { kind: "ready", branch, proceed: args[0] === "--proceed" }
      },
      skills: () => ({ key: "none", directory: this.root, dispose: () => {} }),
      lease: (path, lease) => {
        last.set(path, lease.id)
        const answer = this.answers.get(path)
        const next = JSON.parse(answer?.stdout || "{}") as object
        this.answers.set(path, {
          status: 0,
          stdout: JSON.stringify({ ...next, lease }),
          stderr: "",
        })
        this.worktrees.commit(...refs.get(path)!)
        return "<lease>"
      },
      handBack: (path) => {
        const { lease: _, ...next } = JSON.parse(this.answers.get(path)?.stdout || "{}")
        this.answers.set(path, { status: 0, stdout: JSON.stringify(next), stderr: "" })
        this.worktrees.commit(...refs.get(path)!)
      },
      head: () => "<head>",
    }
  }

  /** The supervisor in memory: the real command, on the twins. */
  private tool(): ToolWorkspace {
    const serveRecords = new Map()
    const uiHost: UiHostOps = {
      ...this.gateUi(),
      networkInterfaces: () => ({}),
      serveRecords: {
        read: (port) => serveRecords.get(port),
        write: (port, record) => void serveRecords.set(port, record),
        delete: (port) => void serveRecords.delete(port),
      },
      isPidAlive: (pid) => pid === process.pid,
      scratch: (body) => body("/inmem-scratch", () => ""),
    }
    const host = Layer.succeed(SupervisorHost, {
      ...this.reads(),
      stopActions: () => void this.stoppedActions++,
      defaultWorktrees: (roots) => this.defaultWorktrees(roots),
      defaultTerminal: () => this.loggedTerminal(),
      defaultServices: () => this.loggedServices(),
      defaultActions: () => this.actions.adapter,
      defaultNotifications: () => this.notifications.adapter,
      after: this.clock.after,
      watchGtd: this.watchGtd,
      connectSpace: (space) => this.connectSpace(space),
    })
    const tools = Layer.succeed(UserlandTools, {
      exec: (argv, cwd) => this.exec(argv, cwd),
      fetch: async () => {
        throw new Error("no fetch scripted")
      },
    })
    const clock = Layer.succeed(SupervisorClock, {
      now: () => this.feedClock.now,
      every: this.feedClock.every,
    })
    const ui = inMemoryUiLayers(uiHost, this.tailnet, new Map(), (handler) => {
      this.handler = handler
      this.listening?.()
    })
    return (request, out) =>
      runWorkspaceCommand({ ...request, legs: this.legs() }, out).pipe(
        Effect.provide(Layer.mergeAll(ui, host, tools, clock)),
        Effect.provide(NodeServices.layer),
        Effect.mapError((error) =>
          error instanceof UiUsageError
            ? new GtdUsageError(error.message, error.detail)
            : new GtdError(error.message, error.detail),
        ),
      )
  }

  /** A command from the scripted answers, as a feed's `ctx.exec` or a space process runs it. */
  private async exec(argv: readonly string[], cwd: string): Promise<ExecResult> {
    this.executed.push(argv.join(" "))
    this.executedIn.push({ command: argv.join(" "), cwd })
    const waiting = this.heldCommands.get(argv.join(" "))
    if (waiting !== undefined) await new Promise<void>((resume) => waiting.push(resume))
    return this.scripted(argv.join(" "))
  }

  private scripted(command: string): ExecResult {
    const answer =
      this.commands.get(command) ??
      [...this.commandPrefixes].find(([prefix]) => command.startsWith(`${prefix} `))?.[1]
    if (answer === undefined) throw new Error(`no answer scripted for ${command}`)
    return answer
  }

  /** A command started without waiting for it; `lastCommand` is set when it returns. */
  runningCommand: Promise<void> | undefined

  /** Runs `gtd <args>` from the workspace root, as a script beside the supervisor does. */
  async command(args: readonly string[]): Promise<void> {
    const { io, result } = makeCapturingCliIo(
      new InMemRepo(),
      { XDG_STATE_HOME: this.stateHome },
      {
        workspaceControl: (request) =>
          runControlCommand(request).pipe(
            Effect.mapError((error) => new GtdError(error.message, error.detail)),
          ),
      },
      "",
      this.root,
    )
    await Effect.runPromise(runCli(["node", "gtd.js", ...args], io)).catch(() => {})
    this.lastCommand = result()
  }

  /** The Now view of `gtd workspace now`: what its screen showed after the keys, then it quits. */
  async now(keys: readonly string[], filter: WorktreeFilter = noFilter): Promise<string> {
    let screen = ""
    const input = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {},
    })
    const run = Effect.runPromise(
      runNowCommand({
        cwd: this.root,
        stateHome: this.stateHome,
        filter,
        loadModule: async () => ({
          workspace: { adapters: { terminal: this.loggedTerminal() } },
        }),
        input,
        output: {
          isTTY: true,
          columns: 80,
          write: (chunk: string) => (screen += chunk),
        },
      }).pipe(Effect.provide(Layer.succeed(SupervisorHost, {} as never))),
    )
    while (screen === "") await delay(5)
    for (const key of [...keys, "q"]) {
      input.emit("data", key)
      await delay(20)
    }
    await run
    const frames = screen.split("\x1b[H\x1b[2J")
    return (frames.at(-1) ?? "").replace("\x1b[?25h\x1b[?1049l", "")
  }

  holdListings(): void {
    this.heldListings = []
  }

  holdUps(): void {
    this.heldUps = []
  }

  releaseUps(): void {
    const waiting = this.heldUps ?? []
    this.heldUps = undefined
    for (const resume of waiting) resume()
  }

  /** Lets the held services listings answer, and waits for a start that was not waited for. */
  async releaseListings(): Promise<void> {
    const waiting = this.heldListings ?? []
    this.heldListings = undefined
    for (const resume of waiting) resume()
    await this.starting
    this.starting = undefined
  }

  /** Starts `gtd workspace` and returns once its start waits for a held services listing. */
  async startInBackground(): Promise<void> {
    this.starting = this.start()
    while ((this.heldListings?.length ?? 0) === 0) await delay(5)
  }

  /** Starts `gtd workspace` and returns once it serves or has exited. */
  async start(...args: string[]): Promise<void> {
    const abort = new AbortController()
    const { io, result } = makeCapturingCliIo(
      new InMemRepo(),
      { XDG_STATE_HOME: this.stateHome },
      { workspace: this.tool() },
      "",
      this.root,
    )
    const serving = new Promise<"serving">((resolve) => {
      this.listening = () => resolve("serving")
    })
    const done = Effect.runPromise(runCli(["node", "gtd.js", "workspace", ...args], io), {
      signal: abort.signal,
    })
      .catch(() => {})
      .then(result)
    const run: Run = { abort, done, output: () => result().stdout }
    this.runs.push(run)
    const outcome = await Promise.race([serving, done])
    if (outcome !== "serving") {
      this.lastRun = outcome
      return
    }
    // The URL is printed right after the listener binds; the first polls follow.
    await delay(0)
    run.url = result().stdout.split("\n")[0]!.trim()
    await this.feedsSettled()
  }

  /** What the latest supervisor printed so far. */
  get output(): string {
    return this.runs.at(-1)?.output() ?? ""
  }

  /** The supervisors that were stopped: a write after the stop still shows. */
  private readonly stopped: Run[] = []

  /** What every supervisor of the scenario printed, in order. */
  get allOutput(): string {
    return [...this.stopped, ...this.runs].map((run) => run.output()).join("")
  }

  /** The URL the first supervisor printed. */
  get firstUrl(): string | undefined {
    return this.runs[0]?.url
  }

  async stopAll(): Promise<void> {
    const runs = this.runs.splice(0)
    for (const run of runs) run.abort.abort()
    await Promise.all(runs.map((run) => run.done))
    this.stopped.push(...runs)
    this.handler = undefined
  }

  /** A request as a browser of `login` sends it through tailscale serve: same-origin unless `init` says otherwise. */
  async request(path: string, login = TAILNET_OWNER, init: RequestInit = {}): Promise<Response> {
    if (this.handler === undefined) throw new Error("gtd workspace is not serving")
    const headers = new Headers(init.headers)
    if (!headers.has("sec-fetch-site")) headers.set("sec-fetch-site", "same-origin")
    headers.set("tailscale-user-login", login)
    const response = await this.handler(
      new Request(`http://inmem${path}`, { ...init, headers }),
      () => {},
      TAILNET_PEER,
    )
    this.lastStatus = response.status
    this.lastResponse = response
    return response
  }

  /** A tRPC client of the gate page at `gate`, talking to it as the page's own script does. */
  gateClient(gate: string) {
    return createTRPCClient<AppRouter>({
      links: [
        httpLink({
          url: `http://inmem${gate}/trpc`,
          fetch: (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input))
            return this.request(
              `${url.pathname}${url.search}`,
              TAILNET_OWNER,
              (init ?? {}) as RequestInit,
            )
          },
        }),
      ],
    })
  }

  /** Moves the feeds' clock on by `ms`, and does not wait for the polls it starts. */
  fire(ms: number): void {
    this.feedClock.fire(ms)
  }

  /** Moves both supervisor clocks on by `ms`. */
  async advance(ms: number): Promise<void> {
    await this.feedClock.advance(ms)
    await this.clock.advance(ms)
  }

  /** A tRPC call of the dashboard's API, as the dashboard's script sends it. */
  async call(procedure: string, input: unknown, kind: "query" | "mutation"): Promise<unknown> {
    const response =
      kind === "query"
        ? await this.request(
            `/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`,
          )
        : await this.post(`/trpc/${procedure}`, input)
    const body = (await response.json()) as {
      result?: { data: unknown }
      error?: unknown
    }
    return body.result?.data ?? body.error
  }

  async post(path: string, body: unknown): Promise<Response> {
    if (this.handler === undefined) throw new Error("gtd workspace is not serving")
    const response = await this.handler(
      new Request(`http://inmem${path}`, {
        method: "POST",
        headers: {
          "tailscale-user-login": TAILNET_OWNER,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      () => {},
      TAILNET_PEER,
    )
    this.lastStatus = response.status
    return response
  }

  async inbox(): Promise<{
    items: readonly InboxItem[]
    feeds: readonly FeedView[]
    drives: { inUse: number; max?: number }
    paused: readonly { project?: string; feed?: string }[]
  }> {
    const response = await this.request("/trpc/inbox")
    const body = (await response.json()) as {
      result: {
        data: {
          items: readonly InboxItem[]
          feeds: readonly FeedView[]
          drives: { inUse: number; max?: number }
          paused: readonly { project?: string; feed?: string }[]
        }
      }
    }
    return body.result.data
  }

  /** Every entry directly in the workspace root. */
  rootEntries(): string[] {
    return readdirSync(this.root).sort()
  }

  deleteState(): void {
    rmSync(stateDirectory(this.stateHome, this.root), {
      recursive: true,
      force: true,
    })
  }

  async projects(): Promise<readonly ProjectView[]> {
    const response = await this.request("/trpc/projects")
    const body = (await response.json()) as {
      result: { data: readonly ProjectView[] }
    }
    return body.result.data
  }

  async banners(): Promise<readonly { kind: string; message: string }[]> {
    const response = await this.request("/trpc/banners")
    const body = (await response.json()) as {
      result: { data: readonly { kind: string; message: string }[] }
    }
    return body.result.data
  }

  /** The top-level keys of the supervisor's `state.json`. */
  stateKeys(): string[] {
    try {
      const file = join(stateDirectory(this.stateHome, this.root), "state.json")
      return Object.keys(JSON.parse(readFileSync(file, "utf8")) as object)
    } catch {
      return []
    }
  }

  lockExists(): boolean {
    return existsSync(join(stateDirectory(this.stateHome, this.root), "lock"))
  }

  /**
   * A real `gtd workspace --http`, spawned from the workspace root, sent
   * `signal` once it serves and `whileServing` has ended.
   */
  async spawnAndSignal(
    gtdBin: string,
    env: NodeJS.ProcessEnv,
    signal: NodeJS.Signals,
    whileServing: () => Promise<void> = async () => {},
  ): Promise<void> {
    const child = spawn(process.execPath, [gtdBin, "workspace", "--http", "--port", "0"], {
      cwd: this.root,
      env: { ...env, XDG_STATE_HOME: this.stateHome },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")))
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")))
    const exited = new Promise<{
      code: number | null
      signal: NodeJS.Signals | null
    }>((resolve) => child.once("exit", (code, died) => resolve({ code, signal: died })))
    for (let i = 0; i < 600 && !output.includes("http://"); i++) await delay(50)
    if (!output.includes("http://")) {
      child.kill("SIGKILL")
      throw new Error(`gtd workspace never printed its URL: ${output}`)
    }
    await whileServing()
    child.kill(signal)
    this.lastSignal = await exited
  }

  /** The mode bits of the supervisor's socket. */
  socketMode(): number {
    return statSync(join(stateDirectory(this.stateHome, this.root), "socket")).mode & 0o777
  }

  /** A real `gtd <args>`, spawned from the workspace root, until it ends. */
  spawnGtd(
    gtdBin: string,
    env: NodeJS.ProcessEnv,
    args: readonly string[],
  ): Promise<CapturedCliResult> {
    const child = spawn(process.execPath, [gtdBin, ...args], {
      cwd: this.root,
      env: { ...env, XDG_STATE_HOME: this.stateHome },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")))
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")))
    return new Promise((resolve) =>
      child.once("close", (code) =>
        resolve({
          stdout,
          stdoutBytes: Buffer.from(stdout),
          stderr,
          exitCode: code ?? -1,
        }),
      ),
    )
  }

  async dispose(): Promise<void> {
    for (const link of this.links.values()) link.close()
    await this.stopAll()
    rmSync(this.root, { recursive: true, force: true })
    rmSync(this.stateHome, { recursive: true, force: true })
  }
}
