import { basename } from "node:path"
import type { ExecResult, WorktreesAdapter } from "../workspace/index.js"
import type { AuditLog } from "./Audit.js"
import type { Drivers } from "./Drivers.js"
import type { ProjectView, WorktreeView } from "./Scan.js"
import { driverRuns } from "./Status.js"

export type PressAction = "proceed" | "retry"

export interface Press {
  readonly action: PressAction
  /** The worktree's path. */
  readonly worktree: string
  /** The full HEAD commit the person saw. */
  readonly commit: string
  /** The tailnet login, when known. */
  readonly identity?: string
  /** Where the press came in, such as `/trpc/proceed`. */
  readonly endpoint: string
  /** Start the drive even when the drive limits would queue it. */
  readonly now?: boolean
}

export type PressOutcome =
  | { readonly outcome: "accepted" }
  | {
      readonly outcome: "unknown" | "wrongStatus" | "stale" | "refused" | "noDriver"
      readonly message: string
    }

export interface ControlDeps {
  readonly worktrees: WorktreesAdapter
  readonly drivers: Drivers
  /** The worktree statuses as the dashboard shows them. */
  readonly projects: () => readonly ProjectView[]
  /** Reads a worktree the snapshot does not know yet; false when none exists. */
  readonly discover: (path: string) => Promise<boolean>
  readonly oneShot: (argv: readonly string[], worktree: string) => Promise<ExecResult>
  readonly after: (ms: number, run: () => void) => () => void
  /** Reads the worktree's driver pane again once the driver changed. */
  readonly refreshDriver: (worktree: string) => Promise<void>
  /** Why the drive limits hold a new drive in the project; none when it may start. */
  readonly limited: (project: string) => Promise<string | undefined>
  /** Runs one slot check and start at a time, shared with dispatch, so two never take one free slot. */
  readonly serial: <T>(run: () => Promise<T>) => Promise<T>
  /** Counts a driver a Proceed started at a person's gate as a drive before it leaves the gate. */
  readonly reserve: (project: string, worktree: string) => void
  readonly queue: PressQueue
  readonly log: (line: string) => void
  readonly audit: AuditLog
  readonly now: () => number
}

/** A press whose drive waits for a slot. */
interface Queued {
  readonly action: PressAction
  readonly project: string
  readonly argv: readonly string[]
  readonly reason: string
}

/** The presses whose drive waits for a slot, by worktree, in the order they came in. */
export interface PressQueue {
  readonly entries: Map<string, Queued>
  /** The projects with each queued worktree shown as queued, with its place and reason. */
  readonly annotate: (projects: readonly ProjectView[]) => readonly ProjectView[]
}

export const pressQueue = (): PressQueue => {
  const entries = new Map<string, Queued>()
  return {
    entries,
    annotate: (projects) => {
      const order = [...entries.keys()]
      return projects.map((project) => ({
        ...project,
        worktrees: project.worktrees.map((w) => {
          const queued = entries.get(w.path)
          if (queued === undefined) return w
          const { kind: _kind, errorKind: _errorKind, humanRest: _humanRest, ...rest } = w
          return {
            ...rest,
            status: "queued" as const,
            message: `Queued: ${queued.reason}`,
            queued: { position: order.indexOf(w.path) + 1, reason: queued.reason },
          }
        }),
      }))
    },
  }
}

export interface Controls {
  readonly press: (press: Press) => Promise<PressOutcome>
  /** Starts the queued drives the limits let start now, in queue order. Call it inside `serial`. */
  readonly drain: () => Promise<void>
  /** The projects with each worktree's last refusal at its current HEAD. */
  readonly withRefusals: (projects: readonly ProjectView[]) => readonly ProjectView[]
}

const LISTEN_ATTEMPTS = 20
const LISTEN_WAIT_MS = 250
const WANTED: Record<PressAction, WorktreeView["status"]> = { proceed: "needsYou", retry: "error" }
const STATUS_WORDS: Record<WorktreeView["status"], string> = {
  needsYou: "needs you",
  working: "is working",
  error: "is in error",
  idle: "is idle",
  waiting: "is waiting for a signal",
  queued: "is queued for a drive",
}
const PURPOSE: Record<PressAction, string> = {
  proceed: "Proceed is for a worktree that needs you",
  retry: "Retry is for a worktree in error",
}

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? ""

const locate = (projects: readonly ProjectView[], path: string) => {
  for (const project of projects) {
    const view = project.worktrees.find((w) => w.path === path)
    if (view !== undefined) return { project: project.id, view }
  }
  return undefined
}

export const controls = (deps: ControlDeps): Controls => {
  const refusals = new Map<
    string,
    {
      readonly commit: string
      readonly status: WorktreeView["status"]
      readonly message: string
    }
  >()
  const send = async (argv: readonly string[], path: string): Promise<ExecResult> => {
    try {
      return await deps.oneShot(argv, path)
    } catch (error) {
      return {
        status: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      }
    }
  }

  const landing = new Set<string>()
  // A person's decision lands at once; only the drive waits for a slot.
  // An agent's or a check's step has not run yet: landing it would record unfinished work.
  const queue = async (
    press: Press,
    project: string,
    view: WorktreeView,
    argv: readonly string[],
    reason: string,
  ): Promise<PressOutcome> => {
    // A second press at once must not land the next step too.
    if (landing.has(press.worktree) || deps.queue.entries.has(press.worktree))
      return { outcome: "accepted" }
    const lands = press.action === "proceed" && view.humanRest === true
    if (lands) {
      landing.add(press.worktree)
      try {
        const landed = await send(["gtd", "land"], press.worktree)
        if (landed.status !== 0)
          return {
            outcome: "refused",
            message: firstLine(landed.stderr) || `gtd land exited with ${landed.status}`,
          }
      } finally {
        landing.delete(press.worktree)
      }
    }
    deps.queue.entries.set(press.worktree, {
      action: press.action,
      project,
      argv: lands ? ["--wait"] : argv,
      reason,
    })
    deps.log(`${press.action} on ${press.worktree} queued: ${reason}\n`)
    return { outcome: "accepted" }
  }

  // A start that fails keeps the entry at its place, so a later drain tries again.
  const startQueued = async (worktree: string, queued: Queued): Promise<string | undefined> => {
    try {
      await deps.drivers.start(queued.project, worktree, queued.argv)
      if (queued.action === "proceed") deps.reserve(queued.project, worktree)
      deps.queue.entries.delete(worktree)
      await deps.refreshDriver(worktree)
      return undefined
    } catch (error) {
      const message = `start the driver of ${worktree}: ${error instanceof Error ? error.message : String(error)}`
      if (deps.queue.entries.has(worktree))
        deps.queue.entries.set(worktree, { ...queued, reason: message })
      deps.log(`${message}\n`)
      return message
    }
  }

  // fallow-ignore-next-line complexity
  const decide = async (
    press: Press,
    project: string,
    view: WorktreeView,
  ): Promise<PressOutcome> => {
    const queued = deps.queue.entries.get(press.worktree)
    if (queued !== undefined && press.now === true) {
      const failed = await startQueued(press.worktree, queued)
      return failed === undefined
        ? { outcome: "accepted" }
        : { outcome: "refused", message: failed }
    }
    if (queued !== undefined || view.status !== WANTED[press.action]) {
      return {
        outcome: "wrongStatus",
        message: `${PURPOSE[press.action]}; this one ${STATUS_WORDS[queued === undefined ? view.status : "queued"]}`,
      }
    }
    const now = (await deps.worktrees.list(project)).find((w) => w.path === press.worktree)
    if (now?.head !== press.commit) {
      return {
        outcome: "stale",
        message: "HEAD moved since the page loaded; reload and look again",
      }
    }
    let result = await send(["gtd", "drive", press.action, press.commit], press.worktree)
    if (result.status === 2) {
      const running = driverRuns(await deps.drivers.state(press.worktree))
      if (!running) {
        // Retry at a person's rest waits there: landing again would repeat the refusal.
        const argv =
          press.action === "proceed"
            ? ["--proceed", press.commit]
            : view.humanRest === true
              ? ["--wait"]
              : ["--retry", press.commit]
        const start = async () => {
          await deps.drivers.start(project, press.worktree, argv)
          if (press.action === "proceed") deps.reserve(project, press.worktree)
          await deps.refreshDriver(press.worktree)
        }
        if (press.now === true) {
          await start()
          return { outcome: "accepted" }
        }
        const held = await deps.serial(async () => {
          const reason = await deps.limited(project)
          if (reason === undefined) await start()
          return reason
        })
        if (held === undefined) return { outcome: "accepted" }
        return queue(press, project, view, argv, held)
      }
      // A driver that was just started answers 2 until it listens: send the press again.
      for (let attempt = 0; attempt < LISTEN_ATTEMPTS && result.status === 2; attempt++) {
        await new Promise<void>((resolve) => void deps.after(LISTEN_WAIT_MS, resolve))
        result = await send(["gtd", "drive", press.action, press.commit], press.worktree)
      }
    }
    if (result.status === 0) return { outcome: "accepted" }
    return {
      outcome: "refused",
      message:
        firstLine(result.stderr) || `the driver's ${press.action} exited with ${result.status}`,
    }
  }

  const reread = async (
    found: NonNullable<ReturnType<typeof locate>>,
    worktree: string,
    refresh: boolean,
  ) => {
    // A cached `working` may predate the driver reaching its gate.
    if (refresh) await deps.refreshDriver(worktree)
    return locate(deps.projects(), worktree) ?? found
  }

  return {
    drain: async () => {
      for (const [worktree, queued] of deps.queue.entries) {
        const gone = locate(deps.projects(), worktree) === undefined
        if (gone || driverRuns(await deps.drivers.state(worktree))) {
          deps.queue.entries.delete(worktree)
          continue
        }
        const reason = await deps.limited(queued.project)
        if (reason === undefined) await startQueued(worktree, queued)
        else if (deps.queue.entries.has(worktree))
          deps.queue.entries.set(worktree, { ...queued, reason })
      }
    },
    press: async (press) => {
      let found = locate(deps.projects(), press.worktree)
      if (found === undefined && (await deps.discover(press.worktree))) {
        found = locate(deps.projects(), press.worktree)
      }
      if (found === undefined) {
        return { outcome: "unknown", message: `no worktree at ${press.worktree}` }
      }
      found = await reread(found, press.worktree, found.view.status === "working")
      const outcome = await decide(press, found.project, found.view)
      deps.audit.write({
        time: new Date(deps.now()).toISOString(),
        identity: press.identity ?? "-",
        endpoint: press.endpoint,
        project: found.project,
        worktree: found.view.branch ?? basename(found.view.path),
        action: press.action,
        outcome: outcome.outcome,
      })
      if (outcome.outcome === "accepted") {
        refusals.delete(press.worktree)
        await deps.refreshDriver(press.worktree)
      } else {
        // A refusal holds only while the status stays what it was once the driver was read again.
        const after = await reread(found, press.worktree, outcome.outcome === "refused")
        refusals.set(press.worktree, {
          commit: press.commit,
          status: after.view.status,
          message: outcome.message,
        })
      }
      return outcome
    },
    withRefusals: (projects) =>
      projects.map((project) => ({
        ...project,
        worktrees: project.worktrees.map((w) => {
          const refusal = refusals.get(w.path)
          return refusal?.commit === w.head && refusal.status === w.status
            ? { ...w, refusal: refusal.message }
            : w
        }),
      })),
  }
}
