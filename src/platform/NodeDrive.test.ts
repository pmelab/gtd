import { mkdtempSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { rawKeys, runScript } from "./NodeDrive.js"

describe("runScript", () => {
  it("writes an absolute log path outside the worktree", async () => {
    const root = mkdtempSync(join(tmpdir(), "gtd-script-"))
    const wt = join(root, "wt")
    const log = join(root, "git", "worktrees", "x", "gtd-loop.log")
    await runScript(root, {}, "mkdir wt; echo hi", log)
    expect(readFileSync(log, "utf8")).toBe("hi\n")
    expect(existsSync(join(wt, root))).toBe(false)
    expect(existsSync(join(root, root))).toBe(false)
  })

  it("puts a relative log path in the working directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "gtd-script-"))
    await runScript(root, {}, "echo hi", "logs/loop.log")
    expect(readFileSync(join(root, "logs/loop.log"), "utf8")).toBe("hi\n")
  })
})

describe("rawKeys", () => {
  // A pane whose terminal closed fails setRawMode with EIO.
  const closedTerminal = () => {
    const calls: string[] = []
    const stdin = {
      isTTY: true,
      setRawMode: (raw: boolean) => {
        calls.push(`raw ${raw}`)
        if (!raw) throw new Error("setRawMode EIO")
      },
      resume: () => calls.push("resume"),
      pause: () => calls.push("pause"),
      on: () => calls.push("on"),
      off: () => calls.push("off"),
    }
    return { stdin, calls }
  }

  it("lets go of a terminal that is gone without throwing", () => {
    const { stdin, calls } = closedTerminal()
    const keys = rawKeys(stdin, () => {})
    keys.on()
    expect(() => keys.off()).not.toThrow()
    expect(calls).toEqual(["raw true", "resume", "on", "off", "pause", "raw false"])
  })
})
