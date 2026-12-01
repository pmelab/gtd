import type { WorkflowBase, Flow, Summary } from "../flows/index.js"
import type { Actor, ContentKind, StateName } from "../wire/index.js"

export type { Actor, ContentKind, StateName }

export type ChangeStatus = "A" | "M" | "D"

export interface PendingChange {
  readonly status: ChangeStatus
  readonly path: string
}

/**
 * The rest a process waits at, described for the edge: who acts, its one
 * content kind, and the steering-file options the guards and the wire read.
 * Built from the step replay reached — never authored.
 */
export interface StepDef {
  readonly actor: Actor
  readonly kind: ContentKind
  readonly content: string
  readonly label?: string
  readonly file?: string
  readonly model?: string
  readonly system?: string
  readonly skills?: readonly string[]
  readonly judge?: string
  readonly judgeFile?: string
  readonly requireProgress?: boolean
  readonly answerGate?: boolean
  readonly requireRevert?: boolean
  readonly allowEmpty?: boolean
  /** The landing commit runs with no git hooks. */
  readonly noHooks?: boolean
  readonly keep?: boolean
  /** A validator retry: the step's original prompt, `content` being the correction. */
  readonly original?: string
  readonly onFail?: "rest"
  readonly acceptClean?: boolean
  readonly approve?: boolean
  /** A wait step: the signal kinds it accepts and its timeout. */
  readonly signal?: { readonly kinds: readonly string[]; readonly timeout?: string }
}

/**
 * The loaded workflow module: its default export is the flow, and `summary`
 * and `base` are the optional named exports the engine reads. Every other
 * export is the module's own business — helpers other workflows import.
 */
export interface WorkflowDefinition {
  readonly flow: Flow
  readonly summary?: Summary | undefined
  readonly base?: WorkflowBase | undefined
  /** The flow's first step on an ordinary start — where a finished episode waits. */
  readonly initial: StateName
}
