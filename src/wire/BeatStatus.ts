import type {
  ApprovalEntry,
  Actor,
  LeaseHolder,
  ModelCost,
  RenderedDemandSource,
  SignalWait,
  StateName,
} from "./types.js"

/** One pending change — `gtd next --json`'s `changes` entries. */
export interface StatusChange {
  readonly status: string
  readonly path: string
}

/** The step landing the pending change would leave the process at. */
export interface NextMatch {
  readonly target: string
}

/**
 * Everything a `gtd next` beat carries that no driver `case`-arm branches on
 * — the doc-tested minimal driver never reads any of these except
 * `model`/`system` (read unconditionally, not gated to a `kind`) and never
 * switches behavior on them. Ungated: `cost`/`costByModel`/`next` here carry
 * their raw values; `beatDocument` applies the wire's own
 * present-vs-omitted rules when flattening.
 */
export interface BeatStatus {
  readonly idle: boolean
  /** No process is underway, whatever the tree holds — `idle` additionally needs a clean tree. */
  readonly initial: boolean
  readonly model: string | undefined
  readonly system: string | undefined
  readonly skills: readonly string[] | undefined
  readonly log: string
  readonly state: StateName
  readonly actor: Actor
  /** The workflow the process runs: its pinned name, or the default's display name. */
  readonly workflow: string
  readonly label: string | undefined
  readonly memory: string | undefined
  readonly file: string | undefined
  readonly changes: readonly StatusChange[]
  readonly next: NextMatch | null
  readonly cost: number
  readonly costByModel: readonly ModelCost[]
  readonly judge: string | undefined
  readonly signal: SignalWait | undefined
  readonly approvals: readonly ApprovalEntry[]
  /** The workflow's environment variables with their config defaults — names a driver resolves, never host values. */
  readonly env: Readonly<Record<string, string>> | undefined
  /** On the opening pin beat only: the parameters the process started with, when any is set. */
  readonly params: Readonly<Record<string, string>> | undefined
  /** The leg that holds the process's open lease: only its driver may drive. */
  readonly lease: LeaseHolder | undefined
}

/**
 * Assemble one `BeatStatus`. `system` is omitted (not just falsy) when its
 * rendered value is the empty string, unlike `model`: an empty
 * `--system-prompt ""` would silently delete the harness's own default
 * instead of failing loudly.
 */
export const statusOf = (input: {
  readonly rendered: RenderedDemandSource
  readonly idle: boolean
  readonly initial: boolean
  readonly workflow: string
  readonly log: string
  readonly changes: readonly StatusChange[]
  readonly next: NextMatch | null
  readonly cost: number
  readonly costByModel: readonly ModelCost[]
  readonly approvals: readonly ApprovalEntry[]
  readonly env?: Readonly<Record<string, string>>
  readonly params?: Readonly<Record<string, string>> | undefined
  readonly lease?: LeaseHolder | undefined
}): BeatStatus => {
  const { rendered, idle, initial, workflow, log, changes, next, cost, costByModel, approvals } =
    input
  return {
    idle,
    initial,
    model: rendered.model,
    system: rendered.system !== undefined && rendered.system !== "" ? rendered.system : undefined,
    skills: rendered.skills,
    log,
    state: rendered.state,
    actor: rendered.actor,
    workflow,
    label: rendered.label,
    memory: rendered.memory,
    file: rendered.file,
    changes,
    next,
    cost,
    costByModel,
    judge: rendered.judge,
    signal: rendered.signal,
    approvals,
    env: input.env !== undefined && Object.keys(input.env).length > 0 ? input.env : undefined,
    params: input.params,
    lease:
      input.lease === undefined ? undefined : { id: input.lease.id, machine: input.lease.machine },
  }
}
