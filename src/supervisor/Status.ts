import type { SpawnOutcome } from "../ui/index.js"
import { EXIT_LEG_AT_GATE, SIGNAL_PATH } from "../wire/index.js"
import type { PaneStatus } from "../workspace/index.js"

/** `queued`: a press was taken, and its drive waits for a slot. */
export type StatusName = "needsYou" | "working" | "error" | "idle" | "waiting" | "queued"

/** Why a worktree is in error. */
export type ErrorKind = "stalled" | "crashed" | "driver" | "note"

export interface WorktreeStatus {
  readonly status: StatusName
  /** The rest's label, or what went wrong. */
  readonly label: string
  readonly errorKind?: ErrorKind
  /** What the driver waits for when it needs you: `permission`, `question`, `auth`. */
  readonly kind?: string
  readonly message?: string
  /** The rest names a steering file, so its gate page has its own Proceed. */
  readonly gated?: boolean | undefined
  /** The next move is a person's: a drive waits there, and only Proceed lands it. */
  readonly humanRest?: boolean
  /** The process rests at a wait step: the signal kinds it accepts and its timeout. */
  readonly signal?: {
    readonly kinds: readonly string[]
    readonly timeout?: string
  }
  /** A signal is delivered but no driver is known to run: it waits for a drive to land it. */
  readonly delivered?: true
  /** The next step is gtd's, and no driver runs it yet: a fault once it lasts. */
  readonly awaitsDrive?: true
  /** The process's state at its rest, from `gtd next`. */
  readonly state?: string
  /** With `queued`: the place in the queue, from 1, and why the drive limits hold it. */
  readonly queued?: { readonly position: number; readonly reason: string }
  /** The workflow the running process was started with; absent when none runs. */
  readonly workflow?: string
  /** The leg that drives the process on another machine, until it hands back. */
  readonly leg?: {
    readonly id: string
    readonly machine: string
    /** The leg has no link to the supervisor and no pane known to run: since when, in ms since the epoch. */
    readonly unreachableSince?: number
  }
}

/** What gtd knows of a worktree's driver pane. */
export type DriverState =
  /** gtd started no driver here, or its pane is gone. */
  | { readonly kind: "none" }
  /** The terminal adapter could not tell. */
  | { readonly kind: "unknown" }
  | { readonly kind: "pane"; readonly pane: PaneStatus }

interface NextFields {
  readonly kind?: unknown
  readonly idle?: unknown
  readonly initial?: unknown
  readonly actor?: unknown
  readonly file?: unknown
  readonly label?: unknown
  readonly state?: unknown
  readonly content?: unknown
  readonly signal?: unknown
  readonly changes?: unknown
  readonly workflow?: unknown
  readonly lease?: WorktreeStatus["leg"]
}

type Next =
  | { readonly ok: false; readonly status: WorktreeStatus }
  | ({ readonly ok: true } & NextFields)

// An allowlist: any other actor (a person, a judge, one a workflow invents)
// waits for someone the driver cannot stand in for.
const DRIVEN_ACTORS: ReadonlySet<unknown> = new Set(["agent", "check", "commit"])

// Only a delivered signal file makes a signal rest the driver's to land; a
// stray edit leaves the worktree waiting.
const signalDelivered = (next: NextFields): boolean =>
  Array.isArray(next.changes) &&
  next.changes.some(
    (c: { path?: unknown; status?: unknown }) => c.path === SIGNAL_PATH && c.status !== "D",
  )

const driven = (next: NextFields): boolean =>
  DRIVEN_ACTORS.has(next.actor) || (next.actor === "signal" && signalDelivered(next))

/** A person's rest the gate page can show, or a judge's questions. A text-only stop asks nothing. */
const offersDecision = (next: NextFields): boolean =>
  next.actor !== "human" || (typeof next.file === "string" && next.file !== "")

const signalOf = (next: NextFields): WorktreeStatus["signal"] =>
  typeof next.signal === "object" && next.signal !== null
    ? (next.signal as NonNullable<WorktreeStatus["signal"]>)
    : undefined

const failed = (message: string): Next => ({
  ok: false,
  status: { status: "error", label: "gtd next failed", message },
})

const firstLine = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim().split("\n")[0] : undefined

const parseNext = (outcome: SpawnOutcome): Next => {
  if (outcome.spawnError !== undefined) return failed(outcome.spawnError)
  if (outcome.status !== 0) return failed(outcome.stderr.trim())
  try {
    return { ok: true, ...(JSON.parse(outcome.stdout) as NextFields) }
  } catch {
    return failed(`no JSON: ${outcome.stdout.trim()}`)
  }
}

// Exit 0 while the process is mid-flow, 130 (SIGINT) and 143 (SIGTERM) are a
// person quitting; done (exit 0 once the process ended) shows as idle first.
// A leg that reached a gate handed the process back.
const QUIT_CODES: ReadonlySet<number> = new Set([0, 130, 143, EXIT_LEG_AT_GATE])

const crashed = (driver: DriverState): number | undefined =>
  driver.kind === "pane" && driver.pane.exit !== null && !QUIT_CODES.has(driver.pane.exit.code)
    ? driver.pane.exit.code
    : undefined

/** The driver's pane runs, or the terminal could not tell. */
export const driverRuns = (driver: DriverState): boolean =>
  driver.kind === "unknown" || driverKnownRuns(driver)

/** The terminal reports the driver's pane alive. */
export const driverKnownRuns = (driver: DriverState): boolean =>
  driver.kind === "pane" && driver.pane.alive

/**
 * The worktree status from `gtd next --json`, run in the worktree, and the
 * root OSC 7501 record and exit of its driver's pane.
 */
export const worktreeStatus = (outcome: SpawnOutcome, driver: DriverState): WorktreeStatus => {
  const next = parseNext(outcome)
  if (!next.ok) return next.status
  const rest = {
    ...(next.lease === undefined ? restStatus(next, driver) : legStatus(next, next.lease, driver)),
    ...(typeof next.state === "string" ? { state: next.state } : {}),
  }
  const status =
    next.idle !== true && next.initial !== true && typeof next.workflow === "string"
      ? { ...rest, workflow: next.workflow }
      : rest
  return next.actor === "human" && typeof next.file === "string"
    ? { ...status, gated: true }
    : status
}

/** Until the hand-back every rest is the leg's to leave; only its crash or its agent's question needs a person. */
const legStatus = (
  next: NextFields,
  leg: NonNullable<WorktreeStatus["leg"]>,
  driver: DriverState,
): WorktreeStatus => {
  const status = restStatus(next, driver)
  const asks = status.status === "needsYou" && status.humanRest !== true
  return status.errorKind === "crashed" || asks
    ? { ...status, leg }
    : { status: "working", label: status.label, leg }
}

/** A person's rest no driver asks about: idle before a process starts, a gate, or a stall. */
const personRest = (
  next: NextFields,
  label: string,
  reported: string | undefined,
): WorktreeStatus => {
  // `initial` without `idle`: local changes that no process has captured.
  if (next.initial === true) return { status: "idle", label, humanRest: true }
  if (offersDecision(next)) return { status: "needsYou", label, humanRest: true }
  const message = reported || firstLine(next.content)
  return {
    status: "error",
    errorKind: "stalled",
    label,
    ...(message ? { message } : {}),
    humanRest: true,
  }
}

// fallow-ignore-next-line complexity
const restStatus = (next: NextFields, driver: DriverState): WorktreeStatus => {
  const label =
    typeof next.label === "string" ? next.label : typeof next.state === "string" ? next.state : ""
  if (next.kind === "stalled") {
    const message = firstLine(next.content)
    return {
      status: "error",
      errorKind: "stalled",
      label,
      ...(message ? { message } : {}),
    }
  }
  if (next.idle === true) return { status: "idle", label }
  const signal = signalOf(next)
  if (next.actor === "signal" && !signalDelivered(next) && signal !== undefined) {
    return { status: "waiting", label, signal }
  }
  const record = driver.kind === "pane" ? driver.pane.record : undefined
  const code = crashed(driver)
  if (code !== undefined) {
    const message =
      record?.state === "error" && record.msg ? record.msg : `the driver exited with ${code}`
    return {
      status: "error",
      errorKind: "crashed",
      label,
      message,
      ...(driven(next) ? {} : { humanRest: true }),
    }
  }
  if (record?.state === "error") {
    return {
      status: "error",
      errorKind: "driver",
      label,
      ...(record.msg ? { message: record.msg } : {}),
    }
  }
  // The signal waits for a drive, and holds none, until a driver is known to run.
  if (next.actor === "signal" && signalDelivered(next) && !driverKnownRuns(driver))
    return {
      status: "waiting",
      label,
      message: "signal delivered, waits for a drive",
      delivered: true,
    }
  // A pane that ended may still hold its last working/blocked record.
  const live = driverRuns(driver)
  if (live && record?.state === "working")
    return { status: "working", label: record.title ?? label }
  // A driver at a text-only stop reports blocked too, with no kind: only a kind is a question.
  const asks =
    record?.kind !== undefined || driven(next) || (next.initial !== true && offersDecision(next))
  if (live && record?.state === "blocked" && asks) {
    return {
      status: "needsYou",
      label: record.title ?? label,
      ...(record.kind ? { kind: record.kind } : {}),
      ...(record.msg ? { message: record.msg } : {}),
      ...(driven(next) ? {} : { humanRest: true }),
    }
  }
  if (!driven(next)) return personRest(next, label, live ? record?.msg : undefined)
  if (live) return { status: "working", label }
  return { status: "waiting", label, message: "waits for a drive", awaitsDrive: true }
}

/** How long a gtd step may wait for a drive before it is a fault. */
export const DRIVE_GRACE_MS = 120_000

/** A wait for a drive that lasted past the grace: the driver is gone, not on its way. */
export const noDriver = (status: WorktreeStatus): WorktreeStatus => {
  const { awaitsDrive: _awaitsDrive, ...rest } = status
  return { ...rest, status: "error", errorKind: "driver", message: "no driver runs" }
}

/**
 * A worktree whose process waits for an agent or a check while no driver
 * runs. A driver that crashed is not an orphan: it waits for Retry.
 */
export const isOrphan = (outcome: SpawnOutcome, driver: DriverState): boolean => {
  const next = parseNext(outcome)
  return (
    next.ok &&
    next.lease === undefined &&
    next.kind !== "stalled" &&
    next.idle !== true &&
    driven(next) &&
    !driverRuns(driver) &&
    crashed(driver) === undefined
  )
}

/** The worktree has no process mid-flow: `gtd next` answered `idle`, or `initial` (a dirty tree is not idle). */
export const processEnded = (outcome: SpawnOutcome): boolean => {
  const next = parseNext(outcome)
  return next.ok && (next.idle === true || next.initial === true)
}
