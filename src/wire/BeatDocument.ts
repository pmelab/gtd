import type { BeatKind, Demand, DemandSession } from "./Demand.js"
import type { BeatStatus, NextMatch, StatusChange } from "./BeatStatus.js"
import type {
  Actor,
  ApprovalEntry,
  LeaseHolder,
  SignalWait,
  ModelCost,
  PinMark,
  StateName,
} from "./types.js"
import { WIRE_SCHEMA } from "./constants.js"

/** `gtd next --json`'s `next` key — `null` when landing would commit nothing. */
const nextField = (next: NextMatch | null): { target: string } | null =>
  next === null ? null : { target: next.target }

/** Unreachable in a well-typed call — used as the `default` arm of an exhaustive switch over `Demand["kind"]`, so a future `BeatKind` member that isn't handled fails `tsc`, not just review. */
const assertNeverDemand = (demand: never): never => {
  throw new Error(`unreachable demand: ${JSON.stringify(demand)}`)
}

/**
 * The ONE exhaustive switch translating a `Demand` into its wire
 * `session` set — only the `prompt` variant carries
 * it, and every other member is listed explicitly (not a
 * `default:` fallthrough) so adding a sixth `BeatKind` without adding its
 * case here fails `tsc` at the `assertNeverDemand` call, not silently
 * falling through to "no session."
 */
const dispatchFieldsOf = (
  demand: Demand,
): {
  readonly session: DemandSession | undefined
  readonly fresh: string | null
  readonly pin: PinMark | undefined
} => {
  const none = {
    session: undefined,
    fresh: null,
    pin: undefined,
  }
  switch (demand.kind) {
    case "prompt":
      return {
        ...none,
        session: demand.session,
        fresh: demand.fresh,
      }
    case "script":
      return { ...none, pin: demand.pin }
    case "capture":
    case "message":
    case "commit":
    case "stalled":
      return none
    default:
      return assertNeverDemand(demand)
  }
}

/** One beat's whole field set, flattened — the ONE object `renderBeatJson` renders from, in the object's own key order (also the JSON key order). */
export interface BeatDocument {
  readonly schema: number
  readonly kind: BeatKind
  readonly content: string
  readonly idle: boolean
  readonly initial: boolean
  readonly session: DemandSession | undefined
  readonly model: string | undefined
  readonly system: string | undefined
  readonly skills: readonly string[] | undefined
  /** A validator retry with `session.resume`: the original prompt plus the correction, for a driver that starts a new session. `null` otherwise. */
  readonly fresh: string | null
  /** On a pin or unpin beat only: what its script does to `.gtd/process.gtdpin`. */
  readonly pin: PinMark | undefined
  readonly log: string
  readonly state: StateName
  readonly actor: Actor
  readonly workflow: string
  readonly label: string | undefined
  readonly memory: string | undefined
  readonly file: string | undefined
  readonly changes: readonly StatusChange[]
  readonly next: { readonly target: string } | null
  readonly cost: number | undefined
  readonly costByModel: readonly ModelCost[] | undefined
  readonly judge: string | undefined
  /** On a wait step only: the signal kinds it accepts and its timeout. */
  readonly signal: SignalWait | undefined
  readonly approvals: readonly ApprovalEntry[]
  /** The workflow's environment variables with their config defaults; omitted when it declares none. */
  readonly env: Readonly<Record<string, string>> | undefined
  /** On the opening pin beat only: the parameters the process started with, when any is set. A driver passes the next gate. */
  readonly params: Readonly<Record<string, string>> | undefined
  /** While a lease is open: the leg that holds it and the machine it runs on. */
  readonly lease: LeaseHolder | undefined
}

/**
 * Flatten a `Demand` plus its `BeatStatus` into the single 27-key document
 * `gtd next --json` emits — the ONLY place the two are joined. `cost`/
 * `costByModel` are omitted together, exactly when no cost was recorded
 * (`cost <= 0`).
 */
export const beatDocument = (demand: Demand, status: BeatStatus): BeatDocument => {
  const { session, fresh, pin } = dispatchFieldsOf(demand)
  const hasCost = status.cost > 0
  return {
    schema: WIRE_SCHEMA,
    kind: demand.kind,
    content: demand.content,
    idle: status.idle,
    initial: status.initial,
    session,
    model: status.model,
    system: status.system,
    skills: status.skills,
    fresh,
    pin,
    log: status.log,
    state: status.state,
    actor: status.actor,
    workflow: status.workflow,
    label: status.label,
    memory: status.memory,
    file: status.file,
    changes: status.changes,
    next: nextField(status.next),
    cost: hasCost ? status.cost : undefined,
    costByModel: hasCost ? status.costByModel : undefined,
    judge: status.judge,
    signal: status.signal,
    approvals: status.approvals,
    env: status.env,
    params: status.params,
    lease: status.lease,
  }
}

export const renderBeatJson = (document: BeatDocument): string => JSON.stringify(document) + "\n"
