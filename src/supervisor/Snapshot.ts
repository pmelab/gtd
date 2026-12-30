import { readdir, readFile, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { partnerBranch } from "./OwnedWorktree.js"
import { gateKind, widgetFormat } from "../steering/index.js"
import {
  durationMs,
  type AdapterFailure,
  type ServicesAdapter,
  type WatchHint,
  type Worktree,
  type WorkspaceSettings,
} from "../workspace/index.js"
import type { SpawnOutcome } from "../ui/index.js"
import type { ActionRun } from "./Actions.js"
import { gatePath } from "./Gate.js"
import type { Lifecycle } from "./Lifecycle.js"
import { asFailure, byPath, type ProjectView, type ScanDeps } from "./Scan.js"
import { listServices, type ServicesView } from "./Services.js"
import { activityOf, driversRunning, holdsDrive, type Activity } from "./Drives.js"
import {
  DRIVE_GRACE_MS,
  driverKnownRuns,
  driverRuns,
  isOrphan,
  noDriver,
  worktreeStatus,
  type DriverState,
  type WorktreeStatus,
} from "./Status.js"

/** A problem with the workspace itself, shown above every project. */
export interface Banner {
  readonly kind:
    | "adapterUnavailable"
    | "configError"
    | "unknownProject"
    | "mainStale"
    | "reactionFailed"
    | "spaceOffline"
  readonly message: string
}

export interface SnapshotDeps extends ScanDeps {
  /** Runs and keeps `gtd next`, once per state of a worktree. */
  readonly lifecycle: Pick<Lifecycle, "next" | "stale">
  /** The config file's name, as banners show it. */
  readonly configName: string
  /** Runs `run` once after `ms`; the result cancels it. */
  readonly after: (ms: number, run: () => void) => () => void
  /** Listed once per worktree and on demand, never on a timer: a listing can take seconds. */
  readonly services?: ServicesAdapter
  /** The last action gtd ran in the worktree while this supervisor runs. */
  readonly lastAction?: (path: string) => ActionRun | undefined
  /** When the worktree's HEAD was committed, in ms since the epoch: where a wait began. */
  readonly committedAt?: (worktree: string) => Promise<number | undefined>
  /** The project's space, when it is offline. */
  readonly offlineSpace?: (project: string) => string | undefined
  /** Queues an orphan's drive when no machine fits its process; false when it may start. */
  readonly park?: (project: string, worktree: string, workflow: string | undefined) => boolean
  /** Called after a worktree status may have changed. */
  readonly changed?: () => void
  readonly now?: () => number
}

/** The worktree statuses the supervisor keeps, and what keeps them current. */
export interface Snapshot {
  readonly projects: () => readonly ProjectView[]
  readonly banners: () => readonly Banner[]
  /** The worktrees where a driver runs, but not at a human gate, by project, as last read. */
  readonly driving: () => ReadonlyMap<string, readonly string[]>
  /** The worktrees where a driver runs, at a human gate too, as last read. */
  readonly drives: () => ReadonlySet<string>
  /** Each listed worktree's driver activity, by path, as last read. */
  readonly activity: () => ReadonlyMap<string, Activity>
  /** Lists the services of `paths` again, or of every worktree not listed yet. */
  readonly refreshServices: (paths?: readonly string[]) => Promise<void>
  /** Runs `gtd next` in the worktree at once, in turn with its project's other rechecks. */
  readonly recheckWorktree: (path: string) => void
  /** Finds a worktree no recheck listed yet and reads only that one; false when no project lists it. */
  readonly discover: (path: string) => Promise<boolean>
  /** Reads one worktree again: its listing, `gtd next` and driver pane. */
  readonly refreshDriver: (path: string) => Promise<void>
  /**
   * A `timeout` signal woke the wait at `head`: its drive only polls, so it shows as waiting
   * and holds no drive until the process leaves its checks.
   */
  readonly polls: (path: string, head: string) => void
  /** Lists the project again at once, and runs `gtd next` where HEAD moved or the worktree is new. */
  readonly refresh: (project: string) => Promise<void>
  /** Subscribes to the watches, starts orphaned drivers and reads the full snapshot. */
  readonly start: () => Promise<void>
  readonly close: () => void
}

// A commit raises many hints; one recheck after a short wait covers them.
const DEBOUNCE_MS = 500
// The safety net: it finds what no hint reports, such as an uncommitted edit.
const NET_MS = 600_000
// Cheap in-process check for `.gtd/` and index changes.
const FINGERPRINT_MS = 1_000
const MAX_WAIT_MS = 30_000
// Terminal hints tell of driver changes; this read finds what a lost hint hid.
const DRIVER_NET_MS = 60_000
const RECONNECT_MS = 1_000
const DRIVER_SPACING_MS = 2_000
export const DEFAULT_POLL = "10s"
const SERVICES_CONCURRENCY = 4

/** What a worktree's status is made of; a driver changes without a new `gtd next`. */
interface GateFacts {
  readonly gateKind?: string
  readonly gateBase?: string
  readonly waitingSince?: number
}

interface Seen {
  readonly gate: GateFacts
  readonly next: SpawnOutcome
  /** When the read of `next` and `gate` began, in read order. */
  readonly nextRead: number
  readonly driver: DriverState
  readonly driverRead: number
}

/** Reads overlap and end in any order: of each half, the read that began last is current. */
const latest = (kept: Seen, read: Seen): Seen => {
  const { next, gate, nextRead } = kept.nextRead > read.nextRead ? kept : read
  const { driver, driverRead } = kept.driverRead > read.driverRead ? kept : read
  return { next, gate, nextRead, driver, driverRead }
}

interface Kept {
  readonly worktrees: readonly Worktree[]
  readonly seen: Map<string, Seen>
  readonly failure?: AdapterFailure
}

/** What one project recheck runs `gtd next` for, besides worktrees whose HEAD moved. */
interface Want {
  /** Paths whose `gtd next` runs whatever the cache holds: the safety net. */
  readonly force: Set<string>
  /** Starts the driver of each orphan it finds: only the first read does. */
  restart: boolean
  readonly paths: Set<string>
}

const limiter = (limit: number) => {
  let active = 0
  const waiting: (() => void)[] = []
  return async <A>(run: () => Promise<A>): Promise<A> => {
    while (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve))
    active++
    try {
      return await run()
    } finally {
      active--
      waiting.shift()?.()
    }
  }
}

const stamp = async (path: string): Promise<string> => {
  try {
    const st = await stat(path)
    return `${st.size}:${st.mtimeMs}`
  } catch {
    return "-"
  }
}

const walk = async (dir: string, out: string[]): Promise<void> => {
  let names: string[]
  try {
    names = (await readdir(dir)).sort()
  } catch {
    return
  }
  for (const name of names) {
    const path = join(dir, name)
    out.push(`${path}:${await stamp(path)}`)
    try {
      if ((await stat(path)).isDirectory()) await walk(path, out)
    } catch {
      // gone meanwhile
    }
  }
}

/** `.gtd/` names, sizes and mtimes, and the worktree's index stamp. */
export const worktreeFingerprint = async (worktree: string): Promise<string> => {
  const out: string[] = []
  await walk(join(worktree, ".gtd"), out)
  let gitDir = join(worktree, ".git")
  try {
    const text = await readFile(gitDir, "utf8")
    const m = /^gitdir: (.+)$/m.exec(text)
    if (m !== null) gitDir = resolve(worktree, m[1]!.trim())
  } catch {
    // a directory: the main checkout
  }
  out.push(`index:${await stamp(join(gitDir, "index"))}`)
  out.push(...(await partnerTips(gitDir)))
  return out.join("\n")
}

const readText = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, "utf8")
  } catch {
    return undefined
  }
}

/** The tip of `ref`, loose or packed; `-` when absent. */
const tipOf = async (commonDir: string, ref: string): Promise<string> => {
  const loose = await readText(join(commonDir, ref))
  if (loose !== undefined) return loose.trim()
  const packed = (await readText(join(commonDir, "packed-refs"))) ?? ""
  const line = packed.split("\n").find((l) => l.endsWith(` ${ref}`))
  return line === undefined ? "-" : line.split(" ")[0]!
}

/** `gtd next` reads the partner branch's tip. */
const partnerTips = async (gitDir: string): Promise<string[]> => {
  const head = (await readText(join(gitDir, "HEAD"))) ?? ""
  const m = /^ref: refs\/heads\/(.+)$/m.exec(head)
  if (m === null) return []
  const current = m[1]!.trim()
  const common = (await readText(join(gitDir, "commondir")))?.trim()
  const commonDir = common === undefined ? gitDir : resolve(gitDir, common)
  const partner = partnerBranch(current)
  return [`partner:${partner}:${await tipOf(commonDir, `refs/heads/${partner}`)}`]
}

/** The gate kind and review base of the steering file `gtd next` names. */
const gateFacts = async (
  path: string,
  next: SpawnOutcome,
  read: ((file: string) => Promise<string | undefined>) | undefined,
): Promise<GateFacts> => {
  let file: unknown
  try {
    const beat = JSON.parse(next.stdout) as { file?: unknown; actor?: unknown }
    file = beat.actor === "human" ? beat.file : undefined
  } catch {
    return {}
  }
  if (typeof file !== "string" || file === "") return {}
  const base = widgetFormat.view((await read?.(join(path, file))) ?? "").base
  return {
    gateKind: gateKind(file),
    ...(base !== undefined ? { gateBase: base } : {}),
  }
}

const actorOf = (next: SpawnOutcome): unknown => {
  try {
    return (JSON.parse(next.stdout) as { actor?: unknown }).actor
  } catch {
    return undefined
  }
}

/** The status, with the workflow as the dashboard shows it. */
const shownStatus = (status: WorktreeStatus, settings: WorkspaceSettings) => {
  if (status.workflow === undefined) return status
  const shown = settings.workflows?.[status.workflow]
  return {
    ...status,
    workflowLabel: shown?.label ?? status.workflow,
    ...(shown?.color !== undefined ? { workflowColor: shown.color } : {}),
    ...(shown?.kind !== undefined ? { workflowKind: shown.kind } : {}),
  }
}

export const liveSnapshot = (deps: SnapshotDeps): Snapshot => {
  const kept = new Map<string, Kept>()
  let projectsFailure: AdapterFailure | undefined
  const running = new Map<string, Promise<void>>()
  // Worktrees `discover` added: a recheck that listed before them keeps them.
  const added = new Map<string, Map<string, { w: Worktree; at: number }>>()
  let tick = 0
  const wanted = new Map<string, Want>()
  const debounced = new Set<string>()
  const timers = new Set<() => void>()
  let closed = false
  const streams = new Set<AsyncIterator<unknown>>()
  const lastAction = (path: string): { action?: ActionRun } => {
    const action = deps.lastAction?.(path)
    return action === undefined ? {} : { action }
  }
  const servicesOf = new Map<string, ServicesView>()
  const listing = new Map<string, Promise<void>>()

  const later = (ms: number, run: () => void): void => {
    const cancel = deps.after(ms, () => {
      timers.delete(cancel)
      run()
    })
    timers.add(cancel)
  }
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => later(ms, resolve))

  // When each worktree, at its HEAD, began to wait for a drive.
  const awaiting = new Map<string, { readonly head: string; readonly since: number }>()
  const now = deps.now ?? Date.now
  const graced = (w: Worktree, status: WorktreeStatus): WorktreeStatus => {
    if (status.awaitsDrive !== true) {
      awaiting.delete(w.path)
      return status
    }
    const seen = awaiting.get(w.path)
    if (seen === undefined || seen.head !== w.head) {
      awaiting.set(w.path, { head: w.head, since: now() })
      later(DRIVE_GRACE_MS, () => deps.changed?.())
      return status
    }
    return now() - seen.since >= DRIVE_GRACE_MS ? noDriver(status) : status
  }

  // Since when each worktree's leg cannot be reached.
  const unreachable = new Map<string, { readonly leg: string; readonly since: number }>()
  const reached = (path: string, driver: DriverState, status: WorktreeStatus): WorktreeStatus => {
    const { leg } = status
    if (leg === undefined || driverKnownRuns(driver)) {
      unreachable.delete(path)
      return status
    }
    const known = unreachable.get(path)
    const since = known?.leg === leg.id ? known.since : now()
    unreachable.set(path, { leg: leg.id, since })
    return { ...status, leg: { ...leg, unreachableSince: since } }
  }

  // The wait's HEAD, by worktree, where a `timeout` woke a drive that only polls.
  const polling = new Map<string, string>()
  const statusOf = (project: Kept, path: string): WorktreeStatus => {
    const { next, driver } = project.seen.get(path)!
    const status = reached(path, driver, worktreeStatus(next, driver))
    const mark = polling.get(path)
    if (mark === undefined) return status
    const head = project.worktrees.find((w) => w.path === path)?.head
    if (head !== mark && actorOf(next) !== "check") {
      polling.delete(path)
      return status
    }
    return status.status === "working"
      ? { ...status, status: "waiting", message: "polls after its timeout" }
      : status
  }

  const orphans: {
    readonly project: string
    readonly path: string
    readonly workflow: string | undefined
  }[] = []
  let reads = 0
  const driverOf = async (
    path: string,
    head: string | undefined,
  ): Promise<Pick<Seen, "driver" | "driverRead">> => {
    const driverRead = ++reads
    return { driver: await deps.drivers.state(path, head), driverRead }
  }
  const look = async (
    project: string,
    { path, head }: Worktree,
    restart: boolean,
    next: SpawnOutcome,
    nextRead: number,
  ): Promise<Seen> => {
    const { driver, driverRead } = await driverOf(path, head)
    if (restart && isOrphan(next, driver))
      orphans.push({ project, path, workflow: worktreeStatus(next, driver).workflow })
    const gate = await gateFacts(path, next, deps.readFile)
    const since = actorOf(next) === "signal" ? await deps.committedAt?.(path) : undefined
    return {
      next,
      nextRead,
      driver,
      driverRead,
      gate: since === undefined ? gate : { ...gate, waitingSince: since },
    }
  }

  // Drivers outlive the supervisor: only an orphan is started, and a crashed driver waits for Retry.
  const restartOrphans = async (): Promise<void> => {
    const found = orphans
      .splice(0)
      .sort((a, b) => a.project.localeCompare(b.project) || a.path.localeCompare(b.path))
    for (const { project, path, workflow } of found) {
      if (deps.park?.(project, path, workflow) === true) continue
      if (!(await deps.drivers.start(project, path, ["--wait"]))) continue
      await readDriver(path)
    }
    if (found.length > 0) deps.changed?.()
  }

  /** The worktree as listed now: the step may have moved HEAD, and the gate page is keyed on it. */
  const relisted = async (id: string, project: Kept, path: string) =>
    (await listOf(id)).find((l) => l.path === path) ??
    project.worktrees.find((l) => l.path === path)

  const refreshDriver = async (path: string): Promise<void> => {
    // A driver that prints no status record is judged by `gtd next` too.
    const nextRead = ++reads
    const owner = [...kept].find(([, p]) => p.seen.has(path))
    const w = owner && (await relisted(owner[0], owner[1], path))
    const seen = w && (await look(owner![0], w, false, await deps.lifecycle.next(w), nextRead))
    const read = seen ?? (await driverOf(path, undefined))
    for (const [id, project] of kept) {
      const before = project.seen.get(path)
      if (before === undefined) continue
      project.seen.set(path, latest(before, { ...before, ...read }))
      const current = before.nextRead > nextRead ? undefined : w
      const worktrees = project.worktrees.map((l) => (l.path === path ? (current ?? l) : l))
      kept.set(id, { ...project, worktrees })
    }
    deps.changed?.()
  }

  const readDriver = async (path: string): Promise<void> => {
    const owner = [...kept.values()].find((p) => p.seen.has(path))
    if (owner === undefined) return
    const read = await driverOf(path, owner.worktrees.find((w) => w.path === path)?.head)
    // A recheck may have replaced the project meanwhile: write into what is kept now.
    for (const { seen } of kept.values()) {
      const before = seen.get(path)
      if (before !== undefined) seen.set(path, latest(before, { ...before, ...read }))
    }
  }

  /** Forgets the driver panes of worktrees gone from a complete listing. */
  const pruneDrivers = (): void => {
    const complete =
      projectsFailure === undefined &&
      [...kept.values()].every((p) => p.failure === undefined) &&
      // An offline space lists no projects: its worktrees are unknown, not gone.
      Object.keys(deps.settings().projects ?? {}).every(
        (id) => deps.offlineSpace?.(id) === undefined,
      )
    if (!complete) return
    const listed = new Set([...kept.values()].flatMap((p) => p.worktrees.map((w) => w.path)))
    deps.drivers.prune?.((path) => listed.has(path))
  }

  let refreshing: Promise<void> | undefined
  const unread = new Set<string>()
  /** Reads the drivers of `paths`, or of every kept worktree, again; a path asked twice meanwhile is read once. */
  const refreshDrivers = (paths?: readonly string[]): void => {
    for (const path of paths ?? [...kept.values()].flatMap((p) => [...p.seen.keys()]))
      unread.add(path)
    if (refreshing !== undefined) return
    refreshing = (async () => {
      while (unread.size > 0 && !closed) {
        // A path stays queued until its own read starts, so a hint meanwhile adds no second read.
        for (const path of unread) {
          unread.delete(path)
          await readDriver(path)
        }
        deps.changed?.()
      }
    })().finally(() => (refreshing = undefined))
  }

  // A busy pane sends many events: a pane is read at most once per spacing, and once more after it.
  const hintedAt = new Map<string, number>()
  const deferred = new Set<string>()
  const driverHinted = (handle: string): void => {
    const path = deps.drivers.owner?.(handle)
    if (path === undefined || deferred.has(path)) return
    const wait = (hintedAt.get(path) ?? -Infinity) + DRIVER_SPACING_MS - Date.now()
    if (wait <= 0) {
      hintedAt.set(path, Date.now())
      refreshDrivers([path])
      return
    }
    deferred.add(path)
    later(wait, () => {
      deferred.delete(path)
      hintedAt.set(path, Date.now())
      refreshDrivers([path])
    })
  }

  const limitServices = limiter(SERVICES_CONCURRENCY)
  /**
   * Unasked, a path whose listing runs joins it, and a failed listing is tried
   * again. Asked, it is listed after that listing, and a path no project keeps
   * yet is listed once one does.
   */
  const refreshServices = async (paths?: readonly string[]): Promise<void> => {
    const services = deps.services
    if (services === undefined) return
    for (const path of paths ?? []) servicesOf.delete(path)
    const all = [...kept].flatMap(([id, p]) => p.worktrees.map((w) => [id, w.path] as const))
    const due = all.filter(([, path]) =>
      paths === undefined
        ? servicesOf.get(path)?.servicesFailure !== undefined || !servicesOf.has(path)
        : paths.includes(path),
    )
    if (due.length === 0) return
    await Promise.all(
      due.map(([id, path]) => {
        const before = listing.get(path)
        if (before !== undefined && paths === undefined) return before
        const run = (before ?? Promise.resolve())
          .then(() =>
            limitServices(async () => {
              const view = await listServices(services, id, path)
              if (!closed) servicesOf.set(path, view)
            }),
          )
          .finally(() => listing.get(path) === run && listing.delete(path))
        listing.set(path, run)
        return run
      }),
    )
    deps.changed?.()
  }

  const forgetGone = (before: Kept | undefined, listed: readonly Worktree[]): void => {
    for (const w of before?.worktrees ?? [])
      if (!listed.some((l) => l.path === w.path)) {
        deps.drivers.forget(w.path)
        servicesOf.delete(w.path)
      }
  }

  /** A read of one worktree that ended while its project was rechecked is not undone. */
  const keepNewer = (
    current: Kept,
    listed: Worktree[],
    seen: Map<string, Seen>,
    nextRead: number,
  ): void => {
    for (const [i, w] of listed.entries()) {
      const now = current.seen.get(w.path)
      if (now === undefined) continue
      if (now.nextRead > nextRead) listed[i] = current.worktrees.find((l) => l.path === w.path) ?? w
      seen.set(w.path, latest(now, seen.get(w.path)!))
    }
  }

  const recheckProject = async (id: string, want: Want): Promise<void> => {
    const before = kept.get(id)
    const started = ++tick
    const nextRead = ++reads
    let listed: Worktree[]
    try {
      listed = [...(await deps.worktrees.list(id))].sort(byPath)
    } catch (error) {
      kept.set(id, {
        worktrees: [],
        seen: new Map(),
        ...before,
        failure: asFailure("list", error),
      })
      return
    }
    // A worktree is read again only when `gtd next` gave a new answer.
    const seen = new Map(
      await Promise.all(
        listed.map(async (w) => {
          const next = await deps.lifecycle.next(w, want.force.has(w.path))
          const status = before?.seen.get(w.path)
          return [
            w.path,
            status?.next === next ? status : await look(id, w, want.restart, next, nextRead),
          ] as const
        }),
      ),
    )
    const current = kept.get(id)
    if (current !== undefined) keepNewer(current, listed, seen, nextRead)
    const extra = added.get(id)
    if (extra !== undefined) {
      for (const [path, { w, at }] of extra) {
        if (started > at || listed.some((l) => l.path === path)) extra.delete(path)
        else if (current?.seen.has(path)) {
          listed.push(w)
          seen.set(path, current.seen.get(path)!)
        }
      }
      listed.sort(byPath)
    }
    if (closed) return
    forgetGone(before, listed)
    kept.set(id, { worktrees: listed, seen })
  }

  const listOf = async (id: string): Promise<readonly Worktree[]> =>
    deps.worktrees.list(id).catch(() => [])

  /** Reads only the new worktree and keeps it, also through a recheck that listed before it. */
  const adopt = async (id: string, w: Worktree): Promise<boolean> => {
    if (kept.get(id)?.seen.has(w.path)) return true
    const nextRead = ++reads
    const seen = await look(id, w, false, await deps.lifecycle.next(w), nextRead)
    const now = kept.get(id)
    if (closed || now === undefined) return false
    if (!now.worktrees.some((k) => k.path === w.path)) {
      kept.set(id, {
        ...now,
        worktrees: [...now.worktrees, w].sort(byPath),
        seen: new Map(now.seen).set(w.path, seen),
      })
    }
    added.set(id, (added.get(id) ?? new Map()).set(w.path, { w, at: ++tick }))
    deps.changed?.()
    // Not awaited: a stalled listing must not hold up the worktree or its job.
    void refreshServices()
    return true
  }

  const discover = async (path: string): Promise<boolean> => {
    for (const id of kept.keys()) {
      const w = (await listOf(id)).find((l) => l.path === path)
      if (w !== undefined) return adopt(id, w)
    }
    return false
  }

  // One recheck per project at a time: what is asked meanwhile runs once after it.
  const drain = async (id: string): Promise<void> => {
    for (let want = wanted.get(id); want !== undefined; want = wanted.get(id)) {
      wanted.delete(id)
      await recheckProject(id, want).catch(() => {})
      deps.changed?.()
      void refreshServices()
    }
    running.delete(id)
  }
  const request = (
    id: string,
    force: readonly string[],
    path?: string,
    restart = false,
  ): Promise<void> => {
    const want = wanted.get(id) ?? {
      force: new Set<string>(),
      restart: false,
      paths: new Set<string>(),
    }
    for (const f of force) want.force.add(f)
    want.restart ||= restart
    if (path !== undefined) want.paths.add(path)
    wanted.set(id, want)
    const busy = running.get(id)
    if (busy !== undefined) return busy
    const started = drain(id)
    running.set(id, started)
    return started
  }

  /** Every project again; `gtd next` runs only where the cache key changed. */
  const readAll = async (restart = false): Promise<void> => {
    let found
    try {
      found = await deps.worktrees.projects()
      projectsFailure = undefined
    } catch (error) {
      projectsFailure = asFailure("projects", error)
      return
    }
    const ids = new Set(found.map((p) => p.id))
    for (const id of kept.keys()) if (!ids.has(id)) kept.delete(id)
    await Promise.all([...ids].map((id) => request(id, [], undefined, restart)))
  }

  const hinted = (hint: WatchHint): void => {
    const key = hint.project !== undefined && kept.has(hint.project) ? hint.project : undefined
    const slot = key ?? ""
    // The first hint sets the wait and later ones join it, so a steady stream of hints cannot postpone the recheck.
    if (debounced.has(slot)) return
    debounced.add(slot)
    later(DEBOUNCE_MS, () => {
      debounced.delete(slot)
      void (key === undefined ? readAll() : request(key, []))
    })
  }

  const follow = async <H>(
    watch: () => AsyncIterable<H>,
    onHint: (hint: H) => void,
    onReconnect: () => void,
  ): Promise<void> => {
    let wait = RECONNECT_MS
    let stream: AsyncIterator<H> | undefined
    for (let first = true; !closed; first = false) {
      try {
        const iterator = watch()[Symbol.asyncIterator]()
        streams.add(iterator)
        if (stream !== undefined) streams.delete(stream)
        stream = iterator
        const next = iterator.next()
        // Hints sent while no stream was open are lost: read everything once.
        if (!first) onReconnect()
        for (let result = await next; !result.done && !closed; result = await iterator.next()) {
          wait = RECONNECT_MS
          onHint(result.value)
        }
      } catch {
        // A failed stream is watched again, like one that ended.
      }
      if (closed) return
      await sleep(wait)
      wait = Math.min(wait * 2, MAX_WAIT_MS)
    }
  }

  /** `.gtd/` and index edits: a changed fingerprint rechecks that worktree. */
  const checkPrints = async (): Promise<void> => {
    for (const [id, project] of kept) {
      if (project.failure !== undefined) continue
      for (const w of project.worktrees) {
        if (closed) return
        if (await deps.lifecycle.stale(w)) void request(id, [], w.path)
      }
    }
  }

  /** Relists every project; forces `gtd next` where no process ended, spread over the interval. */
  const net = async (): Promise<void> => {
    await readAll()
    const live = [...kept].flatMap(([id, p]) =>
      [...p.seen]
        .filter(([, { driver }]) => driverRuns(driver))
        .map(([path]) => [id, path] as const),
    )
    live.forEach(([id, path], i) =>
      later(Math.floor((i * NET_MS) / live.length), () => void request(id, [path])),
    )
  }

  const every = (ms: number, run: () => Promise<void>): void => {
    later(ms, () => {
      every(ms, run)
      void run()
    })
  }

  const spaceOf = (id: string): { readonly space?: string } => {
    const space = deps.settings().projects?.[id]?.space
    return space === undefined ? {} : { space }
  }

  return {
    projects: () =>
      [...kept]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, project]) => {
          const offline = deps.offlineSpace?.(id)
          // An offline space is its banner and badge, not an adapter failure.
          const failure = offline === undefined ? project.failure : undefined
          const unavailable = offline === undefined ? (failure ?? projectsFailure) : undefined
          return {
            id,
            name: deps.settings().projects?.[id]?.name ?? id,
            ...spaceOf(id),
            namesWorktrees: deps.settings().nameWorktree !== undefined,
            ...(offline !== undefined ? { offline } : {}),
            ...(failure !== undefined ? { failure } : {}),
            worktrees: project.worktrees.map((w) => ({
              path: w.path,
              ...((w.foreground ?? w.branch) !== undefined
                ? { branch: (w.foreground ?? w.branch)! }
                : {}),
              ...(w.description !== undefined ? { description: w.description } : {}),
              ...(w.claim !== undefined ? { claim: w.claim } : {}),
              ...(w.owned === true ? { owned: true } : {}),
              head: w.head,
              main: w.main,
              gate: gatePath(id, w),
              ...project.seen.get(w.path)!.gate,
              ...shownStatus(graced(w, statusOf(project, w.path)), deps.settings()),
              ...servicesOf.get(w.path),
              ...lastAction(w.path),
              ...(unavailable !== undefined ? { unavailable } : {}),
            })),
          }
        }),
    banners: () => {
      const failures = [
        projectsFailure,
        ...[...kept].map(([id, p]) =>
          deps.offlineSpace?.(id) === undefined ? p.failure : undefined,
        ),
      ]
      const messages = new Set(
        failures.flatMap((f) =>
          f === undefined ? [] : [`${f.adapter} unavailable: ${f.message}`],
        ),
      )
      const unavailable = [...messages].map((message) => ({
        kind: "adapterUnavailable" as const,
        message,
      }))
      // Without a read of the projects, an id may only seem unknown.
      if (projectsFailure !== undefined) return unavailable
      const unknown = Object.keys(deps.settings().projects ?? {})
        .filter((id) => !kept.has(id))
        .map((id) => ({
          kind: "unknownProject" as const,
          message: `${deps.configName}: workspace.projects.${id}: no project has this id`,
        }))
      return [...unavailable, ...unknown]
    },
    driving: () =>
      new Map(
        [...kept].map(([id, project]) => [
          id,
          [...project.seen]
            .filter(([path, seen]) => holdsDrive(seen.driver, statusOf(project, path)))
            .map(([path]) => path),
        ]),
      ),
    drives: () =>
      driversRunning(
        [...kept.values()].flatMap((project) =>
          [...project.seen].map(([path, seen]) => [path, seen.driver] as const),
        ),
      ),
    activity: () =>
      new Map(
        [...kept.values()].flatMap((project) =>
          [...project.seen].map(
            ([path, seen]) => [path, activityOf(seen.driver, statusOf(project, path))] as const,
          ),
        ),
      ),
    refreshServices,
    refreshDriver,
    polls: (path, head) => void polling.set(path, head),
    discover,
    recheckWorktree: (path) => {
      const project = [...kept].find(([, p]) => p.worktrees.some((w) => w.path === path))
      if (project !== undefined) void request(project[0], [path], path)
    },
    refresh: (project) => request(project, []),
    start: async () => {
      const watch = deps.worktrees.watch
      const pollMs = durationMs(deps.settings().pollEvery ?? DEFAULT_POLL)
      if (watch !== undefined) {
        void follow(watch.bind(deps.worktrees), hinted, () => void readAll())
      }
      if (deps.drivers.watch !== undefined) {
        void follow(deps.drivers.watch, driverHinted, () => refreshDrivers())
      }
      // A driver back on its connection needs no read of its pane.
      await deps.drivers.ready?.()
      await readAll(true)
      pruneDrivers()
      await restartOrphans()
      every(FINGERPRINT_MS, checkPrints)
      every(NET_MS, net)
      if (watch === undefined) every(pollMs, () => readAll())
      every(deps.drivers.watch === undefined ? pollMs : DRIVER_NET_MS, async () => refreshDrivers())
    },
    close: () => {
      closed = true
      for (const cancel of timers) cancel()
      timers.clear()
      for (const stream of streams) void stream.return?.()
    },
  }
}
