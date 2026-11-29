import type { AgentAdapter, AgentTurn } from "../flows/index.js"
import type { AgentHarness } from "./contract.js"

/** One scripted turn: what the in-memory agent does to the tree, and how it ends. */
export interface FakeTurn {
  readonly ok?: boolean
  readonly cost?: number
  /** What the agent does to the working tree. */
  readonly effect?: (turn: AgentTurn) => void | Promise<void>
}

/** An agent adapter in memory: each turn takes the next scripted outcome, or `fallback`. */
export interface FakeAgent extends AgentAdapter {
  /** Queue the outcome of the next turn. */
  enqueue(turn: FakeTurn): void
  /** Every turn it ran, oldest first. */
  readonly turns: readonly AgentTurn[]
}

export const fakeAgent = (fallback: FakeTurn = {}): FakeAgent => {
  const queue: FakeTurn[] = []
  const turns: AgentTurn[] = []
  return {
    enqueue: (turn) => void queue.push(turn),
    turns,
    run: async (turn) => {
      turns.push(turn)
      const next = queue.shift() ?? fallback
      if (turn.signal.aborted)
        return { ok: false, cost: undefined, model: turn.model, failure: "aborted" }
      await next.effect?.(turn)
      const ok = next.ok ?? true
      return {
        ok,
        cost: next.cost,
        model: turn.model,
        failure: ok ? undefined : "the in-memory agent failed",
      }
    },
  }
}

/** The contract harness for the in-memory agent. */
export const fakeAgentHarness = (): AgentHarness => {
  const agent = fakeAgent()
  return {
    adapter: agent,
    succeed: (cost) => agent.enqueue({ ok: true, cost }),
    fail: () => agent.enqueue({ ok: false }),
    lastPrompt: () => agent.turns.at(-1)?.prompt ?? "",
  }
}
