import type { TerminalAdapter, Worktree } from "../workspace/index.js"
import type { SpawnOutcome } from "../ui/index.js"
import type { Drivers } from "./Drivers.js"
import type { OpenedPanes } from "./Panes.js"
import type { ProjectView } from "./Scan.js"
import { driverRuns, processEnded } from "./Status.js"

// `gtd next` costs a process and a replay each: two at a time per workspace.
const NEXT_CAP = 2
const LOG_RUNS_MS = 60_000

/** What gtd knows of a worktree when it decides whether it may take an item or go. */
export interface WorktreeFacts {
  readonly main: boolean
  readonly processEnded: boolean
  readonly driverRuns: boolean
  /** A pane of the worktree runs a person's command. */
  readonly paneBusy: boolean
  readonly actionRuns: boolean
  readonly starting: boolean
  readonly errorNote: boolean
  readonly dirty: boolean
}

/**
 * Why the worktree may not go (`remove`) or take an item (`item`); none when it may.
 * A dirty tree only asks before Remove, but holds an item.
 */
export const blockers = (facts: WorktreeFacts, purpose: "remove" | "item"): readonly string[] => {
  const removing = purpose === "remove"
  return [
    removing && facts.main && "it is the main checkout",
    !facts.processEnded && "its process has not ended",
    facts.driverRuns && "its driver runs",
    removing && facts.paneBusy && "a pane runs a command",
    removing && facts.actionRuns && "an action runs in it",
    facts.starting && "an item is starting in it",
    removing && facts.errorNote && "it has an error note",
    !removing && facts.dirty && "the tree has uncommitted changes",
  ].filter((reason): reason is string => reason !== false)
}

export interface LifecycleDeps {
  /** `gtd next --json`, run in the worktree. */
  readonly next: (worktree: string) => Promise<SpawnOutcome>
  /** What `.gtd/` and the index hold: with HEAD, branch and tree state, what `gtd next` reads. */
  readonly fingerprint?: (worktree: string) => Promise<string>
  readonly drivers: Pick<Drivers, "state" | "panes">
  readonly terminal: Pick<TerminalAdapter, "status">
  /** The shell panes gtd opened in the worktree. */
  readonly panes: Pick<OpenedPanes, "of">
  readonly starting?: (worktree: string) => boolean
  readonly actionRuns?: (worktree: string) => boolean
  readonly errorNote?: (worktree: string) => boolean
  /**
   * Cleanup after a process ended: true once it is settled (done, or nothing to do),
   * false while something still keeps the worktree, so a later poll tries again.
   */
  readonly cleanup?: (project: string, worktree: string) => Promise<boolean>
  readonly after?: (ms: number, run: () => void) => () => void
  readonly log?: (line: string) => void
}

export interface PaneState {
  readonly handle: string
  readonly busy: boolean
}

export interface Lifecycle {
  /**
   * `gtd next` in the worktree: run once per state of the worktree, its answer shared
   * by every caller until HEAD, branch, tree or `.gtd/` changes. `force` runs it anyway.
   */
  readonly next: (worktree: Worktree, force?: boolean) => Promise<SpawnOutcome>
  /** The worktree changed since its kept `gtd next` answer; false when none is kept. */
  readonly stale: (worktree: Worktree) => Promise<boolean>
  /** Why the worktree may not take an item now. */
  readonly free: (worktree: Worktree) => Promise<readonly string[]>
  /** Why gtd keeps the worktree, whoever asks to remove it. */
  readonly removable: (worktree: Worktree) => Promise<readonly string[]>
  /** The live panes of the worktree: its drivers', and those gtd opened in it. */
  readonly panes: (worktree: string) => Promise<readonly PaneState[]>
  readonly starting: (worktree: string) => boolean
  readonly actionRuns: (worktree: string) => boolean
  /**
   * After each snapshot: a worktree whose `gtd next` reports no process after it
   * reported one has ended its process; cleanup runs until it settles.
   */
  readonly settle: (projects: readonly ProjectView[]) => Promise<void>
  readonly close: () => void
}

const failed = (outcome: SpawnOutcome): boolean =>
  outcome.spawnError !== undefined || outcome.status !== 0

const keyOf = (w: Worktree, fingerprint: string): string =>
  JSON.stringify([
    w.head,
    w.branch ?? null,
    w.foreground ?? null,
    w.dirty ?? null,
    w.description ?? null,
    fingerprint,
  ])

export const lifecycle = (deps: LifecycleDeps): Lifecycle => {
  const fingerprint = deps.fingerprint ?? (async () => "")
  // The last answer per path, and the key it holds for (none after a failure).
  const answers = new Map<string, { readonly key?: string; readonly outcome: SpawnOutcome }>()
  const pending = new Map<string, { readonly key: string; readonly run: Promise<SpawnOutcome> }>()
  // Paths whose last answer reported a process.
  const running = new Set<string>()
  // Paths whose process ended, by project, until cleanup settles.
  const ended = new Map<string, string>()
  const cleaning = new Set<string>()

  let active = 0
  let runs = 0
  const waiting: (() => void)[] = []
  const capped = async (path: string): Promise<SpawnOutcome> => {
    while (active >= NEXT_CAP) await new Promise<void>((resolve) => waiting.push(resolve))
    active++
    runs++
    try {
      return await deps.next(path)
    } finally {
      active--
      waiting.shift()?.()
    }
  }

  let stopLog = (): void => {}
  const logRuns = (): void => {
    if (deps.after === undefined) return
    stopLog = deps.after(LOG_RUNS_MS, () => {
      deps.log?.(`gtd next: ${runs} runs in the last minute\n`)
      runs = 0
      logRuns()
    })
  }
  logRuns()

  const next = async (w: Worktree, force = false): Promise<SpawnOutcome> => {
    const key = keyOf(w, await fingerprint(w.path))
    const known = answers.get(w.path)
    if (!force && known?.key === key) return known.outcome
    const inFlight = pending.get(w.path)
    if (!force && inFlight?.key === key) return inFlight.run
    const run = capped(w.path).then((outcome) => {
      answers.set(w.path, failed(outcome) ? { outcome } : { key, outcome })
      return outcome
    })
    pending.set(w.path, { key, run })
    try {
      return await run
    } finally {
      if (pending.get(w.path)?.run === run) pending.delete(w.path)
    }
  }

  const panes = async (path: string): Promise<readonly PaneState[]> => {
    const driver = deps.drivers.panes(path)
    const opened = deps.panes.of(path)
    const handles = [...driver, ...opened.map((p) => p.handle)]
    const states = await Promise.all(
      handles.map(async (handle) => ({
        handle,
        pane: await deps.terminal.status(handle),
      })),
    )
    return states.flatMap(({ handle, pane }) =>
      pane === undefined ? [] : [{ handle, busy: pane.busy }],
    )
  }

  const starting = (path: string): boolean => deps.starting?.(path) ?? false
  const actionRuns = (path: string): boolean => deps.actionRuns?.(path) ?? false

  const factsOf = async (w: Worktree, withPanes: boolean): Promise<WorktreeFacts> => {
    const [outcome, driver, live] = await Promise.all([
      next(w),
      deps.drivers.state(w.path),
      withPanes ? panes(w.path) : [],
    ])
    return {
      main: w.main,
      processEnded: processEnded(outcome),
      driverRuns: driverRuns(driver),
      paneBusy: live.some((p) => p.busy),
      starting: starting(w.path),
      actionRuns: actionRuns(w.path),
      errorNote: deps.errorNote?.(w.path) ?? false,
      dirty: w.dirty !== false,
    }
  }

  const clean = async (project: string, path: string): Promise<void> => {
    if (cleaning.has(path) || deps.cleanup === undefined) return
    cleaning.add(path)
    try {
      if (await deps.cleanup(project, path)) ended.delete(path)
    } catch (error) {
      deps.log?.(`end ${project}: ${error instanceof Error ? error.message : String(error)}\n`)
    } finally {
      cleaning.delete(path)
    }
  }

  const forget = (path: string): void => {
    running.delete(path)
    ended.delete(path)
    answers.delete(path)
  }

  // A process ended when `gtd next` reports none after it reported one.
  const record = (project: string, path: string): void => {
    const outcome = answers.get(path)?.outcome
    // A failed `gtd next` tells nothing: the history stays.
    if (outcome === undefined || failed(outcome)) return
    if (!processEnded(outcome)) {
      running.add(path)
      ended.delete(path)
    } else if (running.delete(path)) ended.set(path, project)
  }

  return {
    next,
    stale: async (w) => {
      const known = answers.get(w.path)?.key
      return known !== undefined && known !== keyOf(w, await fingerprint(w.path))
    },
    free: async (w) => blockers(await factsOf(w, false), "item"),
    removable: async (w) => blockers(await factsOf(w, true), "remove"),
    panes,
    starting,
    actionRuns,
    settle: async (projects) => {
      const listed = new Map(
        projects.flatMap((p) => p.worktrees.map((w) => [w.path, p.id] as const)),
      )
      for (const path of [...running, ...ended.keys()]) if (!listed.has(path)) forget(path)
      for (const [path, project] of listed) record(project, path)
      await Promise.all([...ended].map(([path, project]) => clean(project, path)))
    },
    close: () => stopLog(),
  }
}
