// Zero imports on purpose — this is the wire's own vocabulary tier, so
// `wire` stays a leaf every other module may import.

/** No closed vocabulary of "kinds" — any workflow-defined string. */
export type Actor = string

/** Defined by whatever keys `WorkflowDefinition.states` declares — not a closed vocabulary. */
export type StateName = string

/** The three content kinds a state can carry — exactly one per state. */
export type ContentKind = "script" | "prompt" | "message"

/** What a pin or unpin beat does to the pin; a driver may do it its own way instead of running the script. */
export type PinMark = "add" | "remove"

/** One model's summed token cost — the shape `gtd summary`'s template iterates as `it.processCostByModel`, and `gtd next --json`'s `costByModel` entries. */
export interface ModelCost {
  readonly model: string
  readonly cost: number
}

/** One approval commit of the process: `step` is the formatted `<name>#<n>`, `commit` the approving commit's hash. */
export interface ApprovalEntry {
  readonly step: string
  readonly name: string
  readonly email: string
  readonly commit: string
}

/** What a wait step accepts: the signal kinds, and the native timeout it carries. */
export interface SignalWait {
  readonly kinds: readonly string[]
  readonly timeout?: string
}

export interface RenderedDemandSource {
  readonly state: StateName
  readonly actor: Actor
  readonly content: string
  readonly model?: string
  readonly system?: string
  readonly skills?: readonly string[]
  readonly label?: string
  readonly memory?: string
  readonly file?: string
  readonly judge?: string
  readonly judgeFile?: string
  readonly pin?: PinMark
  /** A wait step's accepted kinds and timeout. */
  readonly signal?: SignalWait
  /** The recorded output of a failed `onFail: "rest"` run, shown at the stalled beat. */
  readonly failure?: string
  /** Why landing a ship step is refused, shown at the stalled beat. */
  readonly blocked?: string
}
