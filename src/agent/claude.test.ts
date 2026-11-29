import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { AgentTurn } from "../flows/index.js"
import { checkAgentAdapter, claude, fakeAgentHarness, type AgentHarness } from "./index.js"
import { resolveModel } from "./claude.js"

// A `claude` on PATH that records its argv and stdin, then answers as `mode` says.
const standIn = (
  options: { models?: Record<string, string> } = {},
): AgentHarness & { dir: string } => {
  const dir = mkdtempSync(join(tmpdir(), "gtd-claude-"))
  const bin = join(dir, "claude")
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$@" >> "${dir}/argv"
cat > "${dir}/stdin"
case "$(cat "${dir}/mode")" in
  ok) printf '{"type":"result","is_error":false,"total_cost_usd":%s}' "$(cat "${dir}/cost")" ;;
  fail) printf '{"type":"result","is_error":true}'; exit 0 ;;
  nosession) case "$*" in *--resume*) echo "no such session" >&2; exit 1 ;; esac
    printf '{"type":"result","is_error":false,"total_cost_usd":0.5}' ;;
esac
`,
  )
  chmodSync(bin, 0o755)
  writeFileSync(join(dir, "mode"), "ok")
  writeFileSync(join(dir, "cost"), "0")
  return {
    dir,
    adapter: claude({ ...options, env: { PATH: `${dir}:${process.env["PATH"] ?? ""}` } }),
    succeed: (cost) => {
      writeFileSync(join(dir, "mode"), "ok")
      writeFileSync(join(dir, "cost"), String(cost))
    },
    fail: () => writeFileSync(join(dir, "mode"), "fail"),
    lastPrompt: () => readFileSync(join(dir, "stdin"), "utf8"),
  }
}

const turn = (dir: string, overrides: Partial<AgentTurn> = {}): AgentTurn => ({
  prompt: "p",
  fresh: "p + correction",
  session: { id: "sid", resume: true },
  model: undefined,
  system: undefined,
  skills: undefined,
  access: undefined,
  log: join(dir, "log"),
  signal: new AbortController().signal,
  cwd: dir,
  ...overrides,
})

describe("the agent adapter contract", () => {
  it("holds for the in-memory twin", async () => {
    await checkAgentAdapter(fakeAgentHarness)
  })
  it("holds for claude()", async () => {
    await checkAgentAdapter(() => standIn())
  })
})

describe("claude()", () => {
  it("maps the model hints through options.models, drops an unmapped hint and passes a real name", () => {
    expect(resolveModel("smart", { smart: "opus" })).toBe("opus")
    expect(resolveModel("base", {})).toBeUndefined()
    expect(resolveModel("claude-x", {})).toBe("claude-x")
  })

  it("passes the mapped model and the system prompt, and logs the envelope", async () => {
    const h = standIn({ models: { smart: "big-model" } })
    await h.adapter.run(turn(h.dir, { model: "smart", system: "be brief" }))
    const argv = readFileSync(join(h.dir, "argv"), "utf8")
    expect(argv).toContain("--model big-model")
    expect(argv).toContain("--system-prompt be brief")
    expect(readFileSync(join(h.dir, "log"), "utf8")).toContain('"type":"result"')
  })

  it("tries the other session flag when the first never ran", async () => {
    const h = standIn()
    writeFileSync(join(h.dir, "mode"), "nosession")
    const result = await h.adapter.run(turn(h.dir))
    expect(result).toMatchObject({ ok: true, cost: 0.5 })
    const calls = readFileSync(join(h.dir, "argv"), "utf8").trim().split("\n")
    expect(calls[0]).toContain("--resume sid")
    expect(calls[1]).toContain("--session-id sid")
    expect(readFileSync(join(h.dir, "stdin"), "utf8")).toBe("p + correction")
  })

  it("does not retry a turn that ran and failed", async () => {
    const h = standIn()
    h.fail()
    const result = await h.adapter.run(turn(h.dir))
    expect(result.ok).toBe(false)
    expect(readFileSync(join(h.dir, "argv"), "utf8").trim().split("\n")).toHaveLength(1)
    expect(existsSync(join(h.dir, "log"))).toBe(true)
  })
})
