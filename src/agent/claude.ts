import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
import type { AgentAdapter, ClaudeOptions } from "../flows/index.js"

const HINTS: ReadonlySet<string> = new Set(["smart", "base"])

/** The model name a hint resolves to; `undefined` drops the flag so the agent runs its default. */
export const resolveModel = (
  model: string | undefined,
  models: Readonly<Record<string, string>>,
): string | undefined => {
  if (model === undefined || model === "") return undefined
  if (Object.hasOwn(models, model)) return models[model]
  return HINTS.has(model) ? undefined : model
}

interface Ran {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** What a turn's output says: a `result` envelope means it ran; an error or a hook stop means it failed. */
const readEnvelope = (out: string): { ran: boolean; failed: boolean; cost: number | undefined } => {
  const ran = /"type":\s*"result"/.test(out)
  const failed = /"is_error":\s*true/.test(out) || /"terminal_reason":\s*"hook_stopped"/.test(out)
  const usd = [...out.matchAll(/"total_cost_usd":\s*([0-9.eE+-]+)/g)].at(-1)?.[1]
  return { ran, failed, cost: usd === undefined ? undefined : Number(usd) }
}

/**
 * The bundled adapter: `claude -p`, its prompt on stdin, its JSON envelope in
 * the log. A session id is tried under the flag `resume` points at, then under
 * the other: the id is derived, not remembered, so either guess can be wrong.
 */
export const claude = (options: ClaudeOptions = {}): AgentAdapter => ({
  // fallow-ignore-next-line complexity
  run: async (turn) => {
    const model = resolveModel(turn.model, options.models ?? {})
    const env = {
      ...process.env,
      // A turn ends when `claude -p` returns, so work it backgrounds dies unread.
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      BASH_DEFAULT_TIMEOUT_MS: "1800000",
      BASH_MAX_TIMEOUT_MS: "7200000",
      ...options.env,
    }
    const once = (flag: string | undefined, prompt: string): Promise<Ran> =>
      new Promise((resolve) => {
        const args = [
          "-p",
          ...(flag !== undefined && turn.session !== undefined ? [flag, turn.session.id] : []),
          ...(model !== undefined ? ["--model", model] : []),
          ...(turn.system ? ["--system-prompt", turn.system] : []),
          "--output-format",
          "json",
          "--dangerously-skip-permissions",
        ]
        const child = spawn("claude", args, {
          cwd: turn.cwd,
          env,
          signal: turn.signal,
          stdio: ["pipe", "pipe", "pipe"],
        })
        let stdout = ""
        let stderr = ""
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk))
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk))
        child.on("error", (error) =>
          resolve({ status: null, stdout, stderr: stderr + error.message }),
        )
        child.on("close", (status) => resolve({ status, stdout, stderr }))
        child.stdin.on("error", () => undefined)
        child.stdin.end(prompt)
      })
    const attempt = async (flag: string | undefined, prompt: string) => {
      const ran = await once(flag, prompt)
      appendFileSync(turn.log, `${ran.stderr}${ran.stdout}\n`)
      const envelope = readEnvelope(ran.stdout)
      return {
        ...envelope,
        ok: ran.status === 0 && !envelope.failed,
        failure: envelope.failed ? "the agent reported an error" : ran.stderr.trim() || undefined,
      }
    }
    const [first, second] =
      turn.session === undefined
        ? [undefined, undefined]
        : turn.session.resume
          ? ["--resume", "--session-id"]
          : ["--session-id", "--resume"]
    let result = await attempt(first, turn.prompt)
    // Only a turn that never ran (the session flag was refused) is worth the other flag.
    if (!result.ok && !result.ran && second !== undefined && !turn.signal.aborted) {
      const prompt = second === "--session-id" && turn.fresh ? turn.fresh : turn.prompt
      result = await attempt(second, prompt)
    }
    return {
      ok: result.ok,
      cost: result.cost,
      model,
      failure: result.ok ? undefined : (result.failure ?? "the agent failed"),
    }
  },
})
