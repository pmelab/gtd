import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Effect } from "effect"
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest"
import { SupervisorHost } from "./Ports.js"

const live = Effect.runSync(
  Effect.gen(function* () {
    return yield* SupervisorHost
  }).pipe(Effect.provide(SupervisorHost.Live)),
)

const until = async (done: () => boolean): Promise<void> => {
  for (let waited = 0; !done(); waited += 20) {
    if (waited > 10_000) throw new Error("timed out")
    await delay(20)
  }
}

// Longer than the save settle time, so a call it would make has come.
const SETTLE = 600

let dir = ""
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gtd-ports-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe("watchGtd", () => {
  let calls = 0
  let stop = (): void => {}
  const watch = (worktree = dir): void => {
    calls = 0
    stop = live.watchGtd(worktree, () => calls++)
  }
  afterEach(() => stop())

  it("calls once after a burst of writes in .gtd/ settles", async () => {
    mkdirSync(join(dir, ".gtd"))
    watch()
    for (const text of ["a", "b", "c"]) writeFileSync(join(dir, ".gtd", "STATE"), text)
    await until(() => calls > 0)
    await delay(SETTLE)
    expect(calls).toBe(1)
  })

  it("ignores changes in the worktree outside .gtd/", async () => {
    mkdirSync(join(dir, ".gtd"))
    watch()
    writeFileSync(join(dir, "README.md"), "x")
    await delay(SETTLE)
    expect(calls).toBe(0)
  })

  it("picks up a .gtd/ made after it started, and one made again after removal", async () => {
    watch()
    mkdirSync(join(dir, ".gtd"))
    await until(() => calls === 1)
    writeFileSync(join(dir, ".gtd", "STATE"), "a")
    await until(() => calls === 2)
    rmSync(join(dir, ".gtd"), { recursive: true })
    await until(() => calls === 3)
    mkdirSync(join(dir, ".gtd"))
    await until(() => calls === 4)
    writeFileSync(join(dir, ".gtd", "STATE"), "b")
    await until(() => calls === 5)
  })

  it("makes no call once stopped, even for a change it already saw", async () => {
    mkdirSync(join(dir, ".gtd"))
    watch()
    writeFileSync(join(dir, ".gtd", "STATE"), "a")
    await delay(20)
    stop()
    writeFileSync(join(dir, ".gtd", "STATE"), "b")
    await delay(SETTLE)
    expect(calls).toBe(0)
  })

  it("does not throw for a worktree that does not exist", () => {
    expect(() => watch(join(dir, "gone"))).not.toThrow()
  })
})

// The target picks what the fake ssh does; its first line echoes its argv.
const FAKE_SSH = `#!/bin/sh
echo "argv $*"
case "$1" in
  echo) while IFS= read -r line; do echo "got $line"; done ;;
  fail) echo "  boom  " >&2; exit 1 ;;
  quiet) exit 3 ;;
  long) printf 'HEAD%2500sTAIL\\n' '' | tr ' ' . >&2; exit 1 ;;
  deaf) exec 0<&-; echo ready; exec sleep 30 ;;
  hold) exec sleep 30 ;;
esac
`

describe("connectSpace", () => {
  const path = process.env.PATH
  beforeEach(() => {
    writeFileSync(join(dir, "ssh"), FAKE_SSH)
    chmodSync(join(dir, "ssh"), 0o755)
    process.env.PATH = `${dir}:${path}`
  })
  afterEach(() => {
    process.env.PATH = path
  })

  const connect = (target: string) => {
    const link = live.connectSpace({ name: "work", machine: "mbp", ssh: target })
    const lines: string[] = []
    const reasons: string[] = []
    link.listen(
      (text) => lines.push(text),
      (reason) => reasons.push(reason),
    )
    return { link, lines, reasons }
  }

  it("runs `ssh <target> gtd workspace serve` and exchanges lines over its stdio", async () => {
    const { link, lines, reasons } = connect("echo")
    link.send("hello")
    link.send("world")
    await until(() => lines.length === 3)
    expect(lines).toEqual(["argv echo gtd workspace serve", "got hello", "got world"])
    link.close()
    await until(() => reasons.length > 0)
  })

  it("runs `gtd workspace serve` as a child process of this gtd on the box, without ssh", async () => {
    const gtd = join(dir, "fake-gtd.mjs")
    writeFileSync(
      gtd,
      `console.log("argv " + process.argv.slice(2).join(" "))
let rest = ""
for await (const chunk of process.stdin) {
  const lines = (rest + chunk).split("\\n")
  rest = lines.pop()
  for (const line of lines) console.log("got " + line)
}
`,
    )
    const script = process.argv[1]
    process.argv[1] = gtd
    onTestFinished(() => void (process.argv[1] = script!))
    // No ssh on PATH: the box never reaches itself through it.
    process.env.PATH = join(dir, "empty")
    const link = live.connectSpace({ name: "gtd:box", machine: "box" })
    const lines: string[] = []
    const reasons: string[] = []
    link.listen(
      (text) => lines.push(text),
      (reason) => reasons.push(reason),
    )
    link.send("hello")
    await until(() => lines.length === 2)
    expect(lines).toEqual(["argv workspace serve", "got hello"])
    link.close()
    await until(() => reasons.length > 0)
    expect(reasons).toEqual(["gtd workspace serve exited null"])
  })

  it("runs a machine's command, such as a tunnel's, and names its program when it ends", async () => {
    const link = live.connectSpace({ name: "work", machine: "mbp", command: ["cat"] })
    const lines: string[] = []
    const reasons: string[] = []
    link.listen(
      (text) => lines.push(text),
      (reason) => reasons.push(reason),
    )
    link.send("hello")
    await until(() => lines.length === 1)
    expect(lines).toEqual(["hello"])
    link.close()
    await until(() => reasons.length > 0)
    expect(reasons).toEqual(["cat exited null"])
  })

  it("ends with the trimmed stderr of an ssh that fails", async () => {
    const { reasons } = connect("fail")
    await until(() => reasons.length > 0)
    expect(reasons).toEqual(["boom"])
  })

  it("ends with the last 2000 characters of a long stderr, trimmed", async () => {
    const { reasons } = connect("long")
    await until(() => reasons.length > 0)
    expect(reasons).toEqual([`${".".repeat(1995)}TAIL`])
  })

  it("ends with the exit code of an ssh that fails silently", async () => {
    const { reasons } = connect("quiet")
    await until(() => reasons.length > 0)
    expect(reasons).toEqual(["ssh exited 3"])
  })

  it("ends when closed", async () => {
    const { link, lines, reasons } = connect("hold")
    await until(() => lines.length === 1)
    link.close()
    await until(() => reasons.length > 0)
    expect(reasons).toEqual(["ssh exited null"])
  })

  it("survives a send to an ssh that stopped reading", async () => {
    const uncaught: unknown[] = []
    const record = (error: unknown): void => void uncaught.push(error)
    process.on("uncaughtException", record)
    onTestFinished(() => void process.off("uncaughtException", record))
    const { link, lines, reasons } = connect("deaf")
    await until(() => lines.includes("ready"))
    link.send("lost")
    await delay(100)
    link.close()
    await until(() => reasons.length > 0)
    expect(uncaught).toEqual([])
    expect(reasons).toEqual(["ssh exited null"])
  })

  it("ends with the spawn error when there is no ssh", async () => {
    process.env.PATH = join(dir, "empty")
    const { reasons } = connect("echo")
    await until(() => reasons.length > 0)
    expect(reasons[0]).toBe("spawn ssh ENOENT")
  })
})

describe("runAction", () => {
  it("runs argv in the worktree with env added and ends with its exit and output", async () => {
    const result = await live.runAction(
      ["sh", "-c", 'pwd; printf "%s\\n" "$GTD_WORKSPACE_STATUS" >&2; exit 3'],
      dir,
      { GTD_WORKSPACE_STATUS: "idle" },
    )
    expect(result).toEqual({
      status: 3,
      stdout: `${realpathSync(dir)}\n`,
      stderr: "idle\n",
    })
  })

  it("reports a command killed by a signal as 128 + signal", async () => {
    const result = await live.runAction(["sh", "-c", "kill -TERM $$"], dir, {})
    expect(result.status).toBe(143)
  })

  it("keeps only the start of a chatty action's output", async () => {
    const result = await live.runAction(["sh", "-c", "yes | head -c 200000"], dir, {})
    expect(result.stdout).toHaveLength(64 * 1024)
  })

  it("kills the running actions when told to stop them", async () => {
    const action = live.runAction(["sleep", "30"], dir, {})
    await delay(50)
    live.stopActions()
    expect((await action).status).toBe(143)
  })

  it("fails when the program does not exist", async () => {
    await expect(live.runAction(["gtd-no-such-program"], dir, {})).rejects.toThrow("ENOENT")
  })
})
