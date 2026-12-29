import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { userBranch } from "./OwnedWorktree.js"
import { join } from "node:path"
import type { ExecResult, FeedSignal } from "../workspace/index.js"
import type { Drivers } from "./Drivers.js"
import type { ProjectView, WorktreeView } from "./Scan.js"

/** News for one resting process: what `gtd signal` takes. */
export interface Delivery {
  readonly kind: string
  readonly fingerprint?: string
  readonly data?: unknown
}

type Exec = (argv: readonly string[], cwd: string) => Promise<ExecResult>

/** Runs `gtd signal` for one delivery in `worktree`. */
export type SignalCommand = (worktree: string, delivery: Delivery) => Promise<ExecResult>

/** `gtd signal` through `exec`, its data in a scratch file on the machine that runs it. */
export const signalCommand =
  (exec: Exec): SignalCommand =>
  async (worktree, delivery) => {
    const scratch = mkdtempSync(join(tmpdir(), "gtd-signal-"))
    try {
      const data = join(scratch, "data.json")
      if (delivery.data !== undefined) writeFileSync(data, JSON.stringify(delivery.data))
      return await exec(
        [
          "gtd",
          "signal",
          worktree,
          delivery.kind,
          ...(delivery.data === undefined ? [] : ["--data", data]),
          ...(delivery.fingerprint === undefined ? [] : ["--fingerprint", delivery.fingerprint]),
        ],
        worktree,
      )
    } finally {
      // Stryker disable next-line BooleanLiteral: the scratch directory exists here; force only matters for a missing path
      rmSync(scratch, { recursive: true, force: true })
    }
  }

export interface SignalDeps {
  /** Runs in the worktree, on its project's space. */
  readonly exec: Exec
  readonly signal: SignalCommand
  readonly drivers: Drivers
  readonly projects: () => readonly ProjectView[]
  readonly refreshDriver: (worktree: string) => Promise<void>
  /** Why a pause holds signals of the feed; none when no pause does. */
  readonly holds: (scope: { readonly project: string; readonly feed: string }) => string | undefined
  /** Why a new drive of the project, of a process of `workflow`, waits now: a limit, or no machine fits; none when it may start. */
  readonly limited: (
    project: string,
    workflow?: string,
    held?: boolean,
  ) => Promise<string | undefined>
  /** As `limited`, but only the process's needs count. */
  readonly unfit?: (project: string, workflow?: string) => string | undefined
  /** A `timeout` was delivered to the wait at `head`: its drive only polls. */
  readonly polls: (worktree: string, head: string) => void
  readonly now: () => number
  readonly log: (line: string) => void
}

export interface Signals {
  /** Runs `gtd signal` on the worktree and, when it wrote the trace, starts the driver. */
  readonly deliver: (project: string, worktree: string, delivery: Delivery) => Promise<boolean>
  /** Delivers what a feed's poll returned to the waiting processes it names. */
  readonly fromFeed: (
    feed: string,
    project: string,
    signals: readonly FeedSignal[],
  ) => Promise<void>
  /**
   * Retries the feed signals a limit held, starts the drive of each delivered signal no driver
   * runs for, then delivers `timeout` to every wait that has rested as long as its timeout.
   */
  readonly tick: () => Promise<void>
}

const UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

/** A wait step's `timeout` in milliseconds; `undefined` when it is no duration. */
export const timeoutMs = (timeout: string): number | undefined => {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(timeout)
  return match === null ? undefined : Number(match[1]) * UNITS[match[2]!]!
}

export const branchOf = (view: WorktreeView): string | undefined => userBranch(view.branch)

interface Held {
  readonly project: string
  readonly feed: string
  readonly worktree: string
  readonly delivery: Delivery
}

// A delivered signal waits for its drive: the wait takes no other until the driver consumes it.
const accepting = (view: WorktreeView, kind: string): boolean =>
  view.status === "waiting" && view.delivered !== true && view.signal?.kinds.includes(kind) === true

export const signals = (deps: SignalDeps): Signals => {
  // A worktree's path names it across all projects.
  const viewOf = (worktree: string) =>
    deps
      .projects()
      .flatMap((p) => p.worktrees)
      .find((w) => w.path === worktree)

  // The last delivery `gtd signal` answered, by worktree: the same one at the same HEAD is a duplicate.
  const answered = new Map<string, string>()
  const deliveryKey = (worktree: string, delivery: Delivery) =>
    delivery.fingerprint === undefined
      ? undefined
      : `${viewOf(worktree)?.head ?? ""}\0${delivery.kind}\0${delivery.fingerprint}`

  // A timeout's drive only polls: it takes no drive slot, but it runs only where its needs are met.
  const limitOf = async (project: string, worktree: string, delivery: Delivery) => {
    const view = viewOf(worktree)
    const workflow = view?.workflow
    return delivery.kind === "timeout"
      ? deps.unfit?.(project, workflow)
      : deps.limited(project, workflow, view?.servicesHeld)
  }
  const markPolls = (worktree: string, delivery: Delivery) => {
    const head = viewOf(worktree)?.head
    if (delivery.kind === "timeout" && head !== undefined) deps.polls(worktree, head)
  }

  // `true` when delivered, the limit's reason when a limit holds it, `false` when it failed.
  const send = async (
    project: string,
    worktree: string,
    delivery: Delivery,
  ): Promise<boolean | string> => {
    // The signal stays undelivered, and the wait keeps waiting, until a drive is free.
    const limit = await limitOf(project, worktree, delivery)
    if (limit !== undefined) return limit
    const key = deliveryKey(worktree, delivery)
    if (key !== undefined && answered.get(worktree) === key) return false
    try {
      const result = await deps.signal(worktree, delivery)
      if (result.status === 0 && key !== undefined) answered.set(worktree, key)
      if (result.status !== 0 || !result.stdout.includes("written")) return false
      markPolls(worktree, delivery)
      await deps.drivers.start(project, worktree, ["--wait"])
      await deps.refreshDriver(worktree)
      return true
    } catch (error) {
      deps.log(`signal ${delivery.kind} for ${worktree}: ${String(error)}\n`)
      return false
    }
  }

  const deliver: Signals["deliver"] = async (project, worktree, delivery) =>
    (await send(project, worktree, delivery)) === true

  // Feed signals a limit held, by feed: retried on each tick until the next poll of the feed replaces them.
  const held = new Map<string, Map<string, Held>>()
  const scopeKey = (project: string, feed: string) => `${project}\0${feed}`
  const heldKey = (h: Held) => `${h.worktree}\0${h.delivery.kind}\0${h.delivery.fingerprint ?? ""}`
  const forget = (worktree: string) => {
    for (const scope of held.values())
      for (const [key, h] of scope) if (h.worktree === worktree) scope.delete(key)
  }

  // `undefined` keeps the held signal for a later tick.
  const retryOne = async (h: Held): Promise<"drop" | "reached" | undefined> => {
    if (deps.holds({ project: h.project, feed: h.feed }) !== undefined) return undefined
    const view = viewOf(h.worktree)
    // Kept for after the driver consumed the delivered signal.
    if (view?.delivered === true) return undefined
    if (view === undefined || !accepting(view, h.delivery.kind)) return "drop"
    const sent = await send(h.project, h.worktree, h.delivery)
    if (sent === true) return "reached"
    return sent === false ? "drop" : undefined
  }

  // The worktrees a held signal reached on this tick.
  const retry = async (): Promise<Set<string>> => {
    const reached = new Set<string>()
    for (const scope of held.values()) {
      for (const [key, h] of scope) {
        const outcome = await retryOne(h)
        if (outcome === "drop") scope.delete(key)
        if (outcome !== "reached") continue
        reached.add(h.worktree)
        forget(h.worktree)
      }
    }
    return reached
  }

  // Delivers a feed signal; when a limit holds it, keeps it in `now` and logs it unless `before` held it.
  const offer = async (
    h: Held,
    before: ReadonlyMap<string, Held>,
    now: Map<string, Held>,
  ): Promise<boolean> => {
    const sent = await send(h.project, h.worktree, h.delivery)
    if (sent === true) forget(h.worktree)
    if (typeof sent !== "string") return sent
    const key = heldKey(h)
    if (!before.has(key)) deps.log(`signal ${h.delivery.kind} for ${h.worktree} held: ${sent}\n`)
    now.set(key, h)
    return false
  }

  // The waiting worktree that takes the signal. One whose delivered signal awaits its driver
  // takes none, but keeps the signal held for the ticks.
  const targetOf = (
    view: ProjectView | undefined,
    name: string,
    signal: Omit<Held, "worktree">,
    before: ReadonlyMap<string, Held>,
    now: Map<string, Held>,
  ) => {
    const branch = view?.worktrees.filter((w) => branchOf(w) === name) ?? []
    for (const w of branch) {
      const key = heldKey({ ...signal, worktree: w.path })
      const kept = before.get(key)
      if (kept !== undefined && w.delivered === true) now.set(key, kept)
    }
    return branch.find((w) => accepting(w, signal.delivery.kind))
  }

  const timedOut = async (w: WorktreeView): Promise<boolean> => {
    const limit = w.signal?.timeout === undefined ? undefined : timeoutMs(w.signal.timeout)
    if (limit === undefined || !accepting(w, "timeout")) return false
    const committed = await deps.exec(["git", "log", "-1", "--format=%ct"], w.path)
    const since = Number(committed.stdout.trim()) * 1000
    return committed.status === 0 && Number.isFinite(since) && deps.now() - since >= limit
  }

  // A delivered signal whose driver does not run waits for a drive, after the held signals.
  const startDelivered = async (): Promise<void> => {
    for (const project of deps.projects())
      for (const w of project.worktrees) {
        if (w.delivered !== true) continue
        if ((await deps.limited(project.id, w.workflow, w.servicesHeld)) !== undefined) continue
        // A failed start, say on a space gone offline, is retried on a later tick.
        try {
          await deps.drivers.start(project.id, w.path, ["--wait"])
          await deps.refreshDriver(w.path)
        } catch (error) {
          deps.log(`start the driver of ${w.path}: ${String(error)}\n`)
        }
      }
  }

  return {
    deliver,
    fromFeed: async (feed, project, news) => {
      if (news.length === 0 || deps.holds({ project, feed }) !== undefined) return
      const view = deps.projects().find((p) => p.id === project)
      const before = held.get(scopeKey(project, feed)) ?? new Map<string, Held>()
      const now = new Map<string, Held>()
      held.set(scopeKey(project, feed), now)
      // One signal per process per poll, in the feed's order: the rest wait for the next poll.
      const delivered = new Set<string>()
      for (const signal of news) {
        const delivery = {
          kind: signal.kind,
          fingerprint: signal.fingerprint,
          data: signal.data ?? null,
        }
        const target = targetOf(view, signal.branch, { project, feed, delivery }, before, now)
        if (target === undefined || delivered.has(target.path)) continue
        if (await offer({ project, feed, worktree: target.path, delivery }, before, now))
          delivered.add(target.path)
      }
    },
    tick: async () => {
      const reached = await retry()
      await startDelivered()
      for (const project of deps.projects()) {
        if (deps.holds({ project: project.id, feed: "" }) !== undefined) continue
        for (const w of project.worktrees) {
          if (reached.has(w.path) || !(await timedOut(w))) continue
          // The wait's own commit names the timeout, so the same wait never takes it twice.
          await deliver(project.id, w.path, {
            kind: "timeout",
            fingerprint: `timeout:${w.head}`,
          })
        }
      }
    },
  }
}
