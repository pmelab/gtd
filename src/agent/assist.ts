import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentAdapter } from "../flows/index.js"

/** `gtd triage` looks at a stuck process; `gtd resolve` rebases a branch whose ship failed. */
export type AssistTask = "triage" | "resolve"

const PROMPTS: Readonly<Record<AssistTask, (label: string, answer: string) => string>> = {
  triage: (label, answer) => `A gtd process in this worktree is stuck: ${label}.
Diagnose it at gtd level only. Read \`gtd next --json\`, the gtd log (\`gtd next --json=log\` names it,
relative to the repository root) and \`git log\`. Allowed fixes: edit files under .gtd/, \`gtd land\`,
reset gtd's own commits. Never edit source files, never push.
Write your answer to ${answer}, in at most 5 lines: the cause and what you changed.
If a fresh drive should now continue the process, end it with a line REDRIVE.
If it is a gtd bug, say so and include a one-line repro.`,
  resolve: (label, answer) => `Shipping the branch of this worktree failed: ${label}.
Fetch, rebase this branch onto the remote default branch (origin/HEAD; origin/main if unset) and
resolve every conflict, keeping the intent of both sides. Run the project's tests and fix what the
rebase broke. Touch nothing outside this worktree; do not push and do not open pull requests.
Write your answer to ${answer}, in at most 5 lines: what you did.
End it with a line RESOLVED only when the branch is rebased and the tests pass.`,
}

export interface AssistOutcome {
  readonly ok: boolean
  /** What the agent wrote as its answer; empty when it wrote none. */
  readonly answer: string
  readonly failure: string | undefined
}

/** One headless agent turn in `cwd` with gtd's prompt for `task`. */
export const assist = async (request: {
  readonly task: AssistTask
  readonly label: string
  readonly agent: AgentAdapter
  readonly cwd: string
}): Promise<AssistOutcome> => {
  // Outside the worktree: the answer must not show up as a change to the tree.
  const scratch = mkdtempSync(join(tmpdir(), `gtd-${request.task}-`))
  const answerPath = join(scratch, "answer.md")
  try {
    const result = await request.agent.run({
      prompt: PROMPTS[request.task](request.label, answerPath),
      fresh: null,
      session: undefined,
      model: undefined,
      system: undefined,
      log: join(scratch, "turn.log"),
      signal: new AbortController().signal,
      cwd: request.cwd,
    })
    let answer = ""
    try {
      answer = readFileSync(answerPath, "utf8").trim()
    } catch {
      // No answer file: the agent wrote no answer.
    }
    return { ok: result.ok, answer, failure: result.failure }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
