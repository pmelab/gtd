import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentAdapter, AgentTurn } from "../flows/index.js"

/** What an adapter under test needs from its harness: the adapter, and the agent behind it made to behave. */
export interface AgentHarness {
  readonly adapter: AgentAdapter
  /** The next turn works and reports `cost` USD. */
  succeed(cost: number): void
  /** The next turn fails. */
  fail(): void
  /** What the agent saw of the last turn. */
  lastPrompt(): string
}

const turn = (overrides: Partial<AgentTurn> = {}): AgentTurn => ({
  prompt: "do the work",
  fresh: null,
  session: { id: "3f2b6a52-0000-4000-8000-000000000001", resume: false },
  model: undefined,
  system: undefined,
  skills: undefined,
  access: undefined,
  log: join(mkdtempSync(join(tmpdir(), "gtd-agent-contract-")), "turn.log"),
  signal: new AbortController().signal,
  cwd: process.cwd(),
  ...overrides,
})

const expect = (ok: boolean, what: string): void => {
  if (!ok) throw new Error(`agent adapter contract: ${what}`)
}

/** The behaviour the loop relies on, for any agent adapter. Throws on the first violation; runner agnostic. */
export const checkAgentAdapter = async (make: () => AgentHarness): Promise<void> => {
  const worked = make()
  worked.succeed(0.25)
  const ok = await worked.adapter.run(turn())
  expect(ok.ok, "a turn that works reports ok")
  expect(ok.cost === 0.25, "a turn reports the cost the agent reported")
  expect(worked.lastPrompt().includes("do the work"), "the turn's prompt reaches the agent")

  const failed = make()
  failed.fail()
  const bad = await failed.adapter.run(turn())
  expect(!bad.ok, "a turn that fails reports not ok")
  expect(typeof bad.failure === "string" && bad.failure.length > 0, "a failed turn says why")

  const resumed = make()
  resumed.succeed(0)
  const again = await resumed.adapter.run(turn({ session: { id: "x-1", resume: true } }))
  expect(again.ok, "a turn that resumes works, whichever session flag the agent accepts")

  const aborted = make()
  aborted.succeed(0)
  const controller = new AbortController()
  controller.abort()
  const stopped = await aborted.adapter.run(turn({ signal: controller.signal }))
  expect(!stopped.ok, "an aborted turn is not ok")
}
