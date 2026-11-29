// The agent adapter: a TypeScript object with one method that runs one agent
// turn. Only the contract lives here; `@pmelab/gtd/agent` ships `claude()`.

/** The conversation a turn belongs to: gtd derives the id and says whether a turn already landed in it. */
export interface AgentSession {
  readonly id: string
  readonly resume: boolean
}

/** Everything one agent turn needs. */
export interface AgentTurn {
  /** The prompt, delivered on stdin: it embeds a diff and never fits argv. */
  readonly prompt: string
  /** After a validator retry: the original prompt plus the correction, for a session that cannot resume. */
  readonly fresh: string | null
  readonly session: AgentSession | undefined
  /** The step's model hint: a real model name, or a hint (`smart`, `base`) the adapter maps. */
  readonly model: string | undefined
  readonly system: string | undefined
  /** Given to every adapter; an adapter that cannot limit them ignores them. */
  readonly skills: readonly string[] | undefined
  readonly access:
    | { readonly read?: readonly string[]; readonly write?: readonly string[] }
    | undefined
  /** The loop's log file: the adapter appends the agent's raw output. */
  readonly log: string
  /** Aborts the turn (Ctrl+C for one step). */
  readonly signal: AbortSignal
  readonly cwd: string
}

export interface AgentResult {
  /** The turn did its work. A failed turn never lands as work. */
  readonly ok: boolean
  /** Cost in USD, when the agent reports one. */
  readonly cost: number | undefined
  /** The model that ran, when the adapter resolved one. */
  readonly model: string | undefined
  /** Why the turn failed. */
  readonly failure: string | undefined
}

export interface AgentAdapter {
  run(turn: AgentTurn): Promise<AgentResult>
}

export interface ClaudeOptions {
  /** Maps a model hint (`smart`, `base`) to a model name; an unmapped hint is dropped. Any other value is a real model name. */
  readonly models?: Readonly<Record<string, string>>
  /** Added to the child's environment, over the inherited one. */
  readonly env?: Readonly<Record<string, string | undefined>>
}
