import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { terminalContract, type TerminalHarness } from "../workspace-testkit/index.js"
import { changedPane, rex } from "./rex.js"

const which = (command: string): string | undefined => {
  try {
    return execFileSync("sh", ["-c", `command -v ${command}`], {
      encoding: "utf8",
    }).trim()
  } catch {
    return undefined
  }
}

const REX = which("rex")
const BASH = which("bash")

// The probe is a node script: it records what it sees, prints the OSC 7501
// records it was given, and ends as told.
const PROBE = `
const fs = require("node:fs")
const [spec, ...args] = process.argv.slice(2)
const { out, end, report } = JSON.parse(spec)
fs.writeFileSync(out + ".tmp", JSON.stringify({ pid: process.pid, env: process.env, args }))
fs.renameSync(out + ".tmp", out)
const b64 = (s) => Buffer.from(s).toString("base64")
const osc = (fields) => process.stdout.write("\\u001b]7501;" + fields + "\\u001b\\\\")
if (report) {
  osc(["state=" + report.state, report.kind && "kind=" + report.kind, report.title && "title=" + b64(report.title), report.msg && "msg=" + b64(report.msg)].filter(Boolean).join(":"))
  osc("id=probe:state=working")
}
const finish = () => {
  if (end === "hold") {
    if (fs.existsSync(out + ".release")) process.exit(0)
    return setTimeout(finish, 50)
  }
  if (end.signal) return process.kill(process.pid, end.signal)
  process.exit(end.exit)
}
setTimeout(finish, 100)
`

let workspace = ""
let server: ChildProcess | undefined
let address = ""
let sessions = 0

const rexCli = (...args: string[]): string =>
  execFileSync(REX!, ["-S", address, "--autostart=false", ...args], {
    encoding: "utf8",
  })

const harness: TerminalHarness = {
  setup: async () => {
    const project = `contract-${++sessions}`
    const worktree = join(workspace, project)
    mkdirSync(worktree, { recursive: true })
    const probeFile = join(workspace, "probe.cjs")
    let probes = 0
    return {
      adapter: rex({ server: address, shell: BASH! }),
      project,
      worktree,
      login: { name: "GTD_CONTRACT_LOGIN", value: "from the startup files" },
      probe: (spec) => {
        const out = join(worktree, `probe-${++probes}.json`)
        const config = JSON.stringify({
          out,
          end: spec.end,
          report: spec.report,
        })
        return {
          argv: [process.execPath, probeFile, config, ...(spec.args ?? [])],
          sight: async () =>
            existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as never) : undefined,
          release: async () => writeFileSync(`${out}.release`, ""),
        }
      },
      topProcess: async (handle) =>
        (
          JSON.parse(rexCli("block", "call", "-b", handle, "process")) as {
            child?: { pid: number }
          }
        ).child?.pid,
      dispose: async () => {
        try {
          rexCli("kill", project)
        } catch {
          // A case that failed before its first pane has no session.
        }
      },
    }
  },
}

describe.skipIf(REX === undefined || BASH === undefined)(
  "the rex adapter, on a private Rex server",
  () => {
    beforeAll(async () => {
      workspace = realpathSync(mkdtempSync(join(tmpdir(), "gtd-rex-")))
      const home = join(workspace, "home")
      mkdirSync(home)
      writeFileSync(join(home, ".bash_profile"), ". ~/.bashrc\n")
      writeFileSync(join(home, ".bashrc"), 'export GTD_CONTRACT_LOGIN="from the startup files"\n')
      writeFileSync(join(workspace, "probe.cjs"), PROBE)
      address = `unix://${join(workspace, "rex.sock")}`
      server = spawn(
        REX!,
        [
          "server",
          "run",
          "--listen",
          address,
          "--restore=false",
          "--state-dir",
          join(workspace, "state"),
        ],
        {
          env: {
            PATH: process.env["PATH"],
            HOME: home,
            SHELL: BASH,
            XDG_RUNTIME_DIR: workspace,
          },
          stdio: "ignore",
        },
      )
      for (let i = 0; i < 100 && !existsSync(join(workspace, "rex.sock")); i++) await delay(50)
    }, 30_000)

    afterAll(() => {
      server?.kill()
      rmSync(workspace, { recursive: true, force: true })
    })

    describe("passes the terminal contract", () => {
      for (const contractCase of terminalContract(harness)) {
        it(contractCase.name, contractCase.run, 30_000)
      }
    })

    const exitedPane = async (adapter: ReturnType<typeof rex>, handle: string) => {
      for (let i = 0; i < 300; i++) {
        const status = await adapter.status(handle)
        if (status?.exit !== null) return status
        await delay(50)
      }
      throw new Error("the command never exited")
    }

    it("exposes the fields focus() reads from block inspect and client ls", async () => {
      const fixture = await harness.setup()
      try {
        const probe = fixture.probe({ end: "hold" })
        const handle = await fixture.adapter.run(fixture.project, fixture.worktree, probe.argv, {})
        const inspected = JSON.parse(rexCli("block", "inspect", handle, "--json")) as {
          session_id?: unknown
        }
        expect(typeof inspected.session_id).toBe("string")
        const listed = JSON.parse(rexCli("client", "ls", "--all", "--json")) as {
          clients?: unknown
        }
        expect(Array.isArray(listed.clients)).toBe(true)
        await probe.release()
      } finally {
        await fixture.dispose()
      }
    }, 30_000)

    // The OSC 7501 spec: a terminal drops `working` and `blocked` when the
    // process exits, and keeps `done` and `error`. A kept pane starts no shell
    // after the exit, so no prompt clears what is left.
    it("keeps an error record after the command exits, with its message", async () => {
      const fixture = await harness.setup()
      try {
        const probe = fixture.probe({
          end: { exit: 3 },
          report: { state: "error", msg: "the build broke" },
        })
        const handle = await fixture.adapter.run(fixture.project, fixture.worktree, probe.argv, {})
        const status = await exitedPane(fixture.adapter as ReturnType<typeof rex>, handle)
        expect(status).toEqual({
          record: { state: "error", msg: "the build broke" },
          alive: false,
          busy: false,
          exit: { code: 3 },
        })
      } finally {
        await fixture.dispose()
      }
    }, 30_000)

    it("drops a working record when the command exits", async () => {
      const fixture = await harness.setup()
      try {
        const probe = fixture.probe({
          end: { exit: 0 },
          report: { state: "working", title: "Build" },
        })
        const handle = await fixture.adapter.run(fixture.project, fixture.worktree, probe.argv, {})
        const status = await exitedPane(fixture.adapter as ReturnType<typeof rex>, handle)
        expect(status?.record).toBeUndefined()
      } finally {
        await fixture.dispose()
      }
    }, 30_000)

    it("watch() names a pane whose command exits", async () => {
      const fixture = await harness.setup()
      try {
        const probe = fixture.probe({ end: "hold" })
        const handle = await fixture.adapter.run(fixture.project, fixture.worktree, probe.argv, {})
        const hints = fixture.adapter.watch!()[Symbol.asyncIterator]()
        const seen = (async () => {
          for (;;) {
            const hint = await hints.next()
            if (hint.done === true || hint.value === handle) return hint.value
          }
        })()
        await delay(500)
        await probe.release()
        expect(await seen).toBe(handle)
        await hints.return?.()
      } finally {
        await fixture.dispose()
      }
    }, 30_000)
  },
)

describe("changedPane", () => {
  const blockEvent = (name: string): string =>
    JSON.stringify({
      type: "session_event",
      payload: {
        session_id: "session:1",
        event: {
          type: "block_event",
          payload: { block_id: "block:1", name, payload: {} },
        },
      },
    })

  it("names the block of a status, process or exit event", () => {
    expect(
      ["program_status_changed", "program_status_removed", "process_changed", "child_exited"].map(
        (name) => changedPane(blockEvent(name)),
      ),
    ).toEqual(["block:1", "block:1", "block:1", "block:1"])
  })

  it("names a closed block", () => {
    const line = JSON.stringify({
      type: "session_event",
      payload: {
        event: { type: "block_closed", payload: { block_id: "block:2" } },
      },
    })
    expect(changedPane(line)).toBe("block:2")
  })

  it("ignores other events and lines that are not JSON", () => {
    expect(changedPane(blockEvent("pwd_changed"))).toBeUndefined()
    expect(changedPane(JSON.stringify({ type: "client_joined", payload: {} }))).toBeUndefined()
    expect(changedPane("Error: no Rex server")).toBeUndefined()
  })
})

describe("focus", () => {
  const made: string[] = []
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const fakeRex = (script: string): { bin: string; log: string; dir: string } => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-rex-fake-"))
    const bin = join(dir, "rex")
    const log = join(dir, "args")
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" > ${log}\n${script}\n`, {
      mode: 0o755,
    })
    made.push(dir)
    return { bin, log, dir }
  }

  const clients = JSON.stringify({
    clients: [
      {
        client_id: "cli1",
        info: { kind: "cli" },
        connected_at: "2026-01-04T00:00:00Z",
        session_ids: ["A"],
      },
      {
        client_id: "appC",
        info: { kind: "app" },
        connected_at: "2026-01-02T00:00:00Z",
        session_ids: ["A"],
      },
      {
        client_id: "appA",
        info: { kind: "app" },
        connected_at: "2026-01-01T00:00:00Z",
        session_ids: ["A"],
      },
      {
        client_id: "appB",
        info: { kind: "app" },
        connected_at: "2026-01-03T00:00:00Z",
        session_ids: ["B"],
      },
    ],
  })
  const inspect = JSON.stringify({
    session_id: "S",
    block: { window_id: "W" },
  })
  const scripted = (clientJson: string): ReturnType<typeof fakeRex> => {
    const fake = fakeRex("")
    writeFileSync(
      fake.bin,
      `#!/bin/sh
printf '%s|%s|%s\n' "$REX_SESSION" "$REX_BLOCK" "$*" >> ${fake.log}
case "$*" in
  *"block inspect"*) echo '${inspect}' ;;
  *"client ls"*) echo '${clientJson}' ;;
  *"block call"*) echo '{}' ;;
esac
exit 0
`,
      { mode: 0o755 },
    )
    return fake
  }
  const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>) => {
    const saved = { s: process.env.REX_SESSION, b: process.env.REX_BLOCK }
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    try {
      await fn()
    } finally {
      for (const [k, v] of [
        ["REX_SESSION", saved.s],
        ["REX_BLOCK", saved.b],
      ] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }
  const lines = (log: string): string[] => readFileSync(log, "utf8").trim().split("\n")

  it("copies only from a machine's own server, which it never starts", async () => {
    const fake = fakeRex("")
    const space = { name: "mbp", machine: "mbp", rex: "unix:///mbp" }
    const adapter = rex({ bin: fake.bin, server: "unix:///s" })
    const script = (body: string): void =>
      writeFileSync(fake.bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${fake.log}\n${body}\n`)
    script('case "$*" in *"cp -r"*) ;; *) exit 1 ;; esac')
    await adapter.copy!(space, "/box/from", "~/to", "mark")
    expect(lines(fake.log)).toEqual([
      expect.stringMatching(/^-S unix:\/\/\/mbp --autostart=false cp :~\/to\/mark \/.*\/mark$/),
      "-S unix:///mbp --autostart=false cp -r /box/from :~/to",
    ])
    script("")
    await adapter.copy!(space, "/box/from", "~/to", "mark")
    expect(lines(fake.log)).toHaveLength(3)
    script("echo 'no route' >&2; exit 1")
    await expect(adapter.copy!(space, "/box/from", "~/to", "mark")).rejects.toMatchObject({
      op: "copy",
      message: "rex: no route",
    })
  })

  it("drops the caller's Rex scope and keeps the server flags on every call", async () => {
    const fake = scripted(clients)
    await withEnv({ REX_SESSION: "A", REX_BLOCK: "x" }, async () => {
      const a = rex({ bin: fake.bin, server: "unix:///s" })
      await a.focus!("blk-1")
      await a.status("blk-1")
      await a.close("blk-1")
    })
    for (const line of lines(fake.log)) {
      expect(line.startsWith("||-S unix:///s --autostart=false ")).toBe(true)
    }
  })

  it("switches the app clients attached to the caller's session, then focuses", async () => {
    const fake = scripted(clients)
    await withEnv({ REX_SESSION: "A" }, () => rex({ bin: fake.bin }).focus!("blk-1"))
    const calls = lines(fake.log).map((l) => l.split("|")[2])
    expect(calls).toEqual([
      "--autostart=false block inspect blk-1 --json",
      "--autostart=false client ls --all --json",
      "--autostart=false do -C appA session.select session_id=S window_id=W",
      "--autostart=false do -C appC session.select session_id=S window_id=W",
      "--autostart=false focus blk-1",
    ])
  })

  it("switches only the latest app client outside Rex or when none is attached", async () => {
    for (const session of [undefined, "Z"]) {
      const fake = scripted(clients)
      await withEnv({ REX_SESSION: session }, () => rex({ bin: fake.bin }).focus!("blk-1"))
      const selects = lines(fake.log).filter((l) => l.includes("session.select"))
      expect(selects).toHaveLength(1)
      expect(selects[0]).toContain("-C appB ")
    }
  })

  it("focuses without switching when no app client is connected", async () => {
    const fake = scripted(JSON.stringify({ clients: [] }))
    await rex({ bin: fake.bin }).focus!("blk-1")
    const log = lines(fake.log)
    expect(log.some((l) => l.includes("session.select"))).toBe(false)
    expect(log.at(-1)).toContain("focus blk-1")
  })

  it("still focuses when client ls or session.select fails", async () => {
    for (const failing of ["client ls", "session.select"]) {
      const fake = scripted(clients)
      const body = readFileSync(fake.bin, "utf8").replace(
        "exit 0\n",
        `case "$*" in *"${failing}"*) echo boom >&2; exit 1 ;; esac\nexit 0\n`,
      )
      writeFileSync(fake.bin, body, { mode: 0o755 })
      await rex({ bin: fake.bin }).focus!("blk-1")
      expect(lines(fake.log).at(-1)).toContain("focus blk-1")
    }
  })

  it("focuses without switching when block inspect gives no session_id", async () => {
    const fake = scripted(clients)
    const body = readFileSync(fake.bin, "utf8").replace(`echo '${inspect}'`, `echo '{}'`)
    writeFileSync(fake.bin, body, { mode: 0o755 })
    await rex({ bin: fake.bin }).focus!("blk-1")
    const calls = lines(fake.log).map((l) => l.split("|")[2])
    expect(calls).toEqual([
      "--autostart=false block inspect blk-1 --json",
      "--autostart=false focus blk-1",
    ])
  })

  it("fails with rex's message when focus fails", async () => {
    const fake = scripted(clients)
    const body = readFileSync(fake.bin, "utf8").replace(
      "exit 0\n",
      `case "$*" in *"focus blk-1"*) echo 'focus boom' >&2; exit 1 ;; esac\nexit 0\n`,
    )
    writeFileSync(fake.bin, body, { mode: 0o755 })
    await expect(rex({ bin: fake.bin }).focus!("blk-1")).rejects.toThrow("focus boom")
  })

  it("fails with rex's message when the block cannot be inspected", async () => {
    const fake = fakeRex("echo 'no such block' >&2; exit 1")
    await expect(rex({ bin: fake.bin }).focus!("blk-1")).rejects.toMatchObject({
      op: "focus",
      message: "rex: no such block",
    })
  })
})

describe("run labels the driver's window", () => {
  const made: string[] = []
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const setup = (
    renameFails: boolean,
    description?: string,
    branch = "feat/x",
    described = branch,
  ) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gtd-rex-run-")))
    made.push(dir)
    const worktree = join(dir, "feat-x")
    mkdirSync(worktree)
    execFileSync("git", ["init", "-q", "-b", branch], { cwd: worktree })
    if (description !== undefined) {
      execFileSync("git", ["config", `branch.${described}.description`, description], {
        cwd: worktree,
      })
    }
    const log = join(dir, "calls")
    const bin = join(dir, "rex")
    writeFileSync(
      bin,
      `#!/bin/sh
printf '%s\n' "$*" >> ${log}
case "$*" in
  *"session ls"*) echo '{"sessions":[{"label":"proj"}]}' ;;
  *"block inspect B1 --json"*) echo '{"block":{"window_id":"W1"}}' ;;
  *"window rename"*) ${renameFails ? "echo boom >&2; exit 1" : "exit 0"} ;;
  "run "*|*" run "*) echo '{"block_ids":["B1"]}' ;;
esac
exit 0
`,
      { mode: 0o755 },
    )
    return { bin, log, worktree }
  }
  const rename = (log: string): string | undefined =>
    readFileSync(log, "utf8")
      .split("\n")
      .find((l) => l.includes("window rename"))

  it("renames the new window to the description's first line", async () => {
    const f = setup(false, "Mail safe links\nsecond line")
    expect(await rex({ bin: f.bin }).run("proj", f.worktree, ["true"], {})).toBe("B1")
    expect(rename(f.log)).toBe("--autostart=false window rename -s proj W1 Mail safe links")
  })

  it("takes the title gtd gives over the branch description", async () => {
    const f = setup(false, "Branch text")
    await rex({ bin: f.bin }).run("proj", f.worktree, ["true"], {}, { title: "Mail safe links" })
    expect(rename(f.log)).toBe("--autostart=false window rename -s proj W1 Mail safe links")
  })

  it("uses the directory name without a description", async () => {
    const f = setup(false)
    await rex({ bin: f.bin }).run("proj", f.worktree, ["true"], {})
    expect(rename(f.log)).toBe("--autostart=false window rename -s proj W1 feat-x")
  })

  it("still returns the block id when the rename fails", async () => {
    const f = setup(true, "Name")
    expect(await rex({ bin: f.bin }).run("proj", f.worktree, ["true"], {})).toBe("B1")
  })

  it("fails when rex names no block for the new pane, in a new or an existing session", async () => {
    const f = setup(false)
    writeFileSync(
      f.bin,
      `#!/bin/sh
case "$*" in
  *"session ls"*) echo '{"sessions":[{"label":"proj"}]}' ;;
  *) echo '{}' ;;
esac
`,
      { mode: 0o755 },
    )
    for (const project of ["proj", "other"]) {
      await expect(
        rex({ bin: f.bin }).run(project, f.worktree, ["true"], {}),
      ).rejects.toMatchObject({ op: "run", message: "rex: no block id" })
    }
  })
})

describe("panes of a project on a space", () => {
  const made: string[] = []
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const closed = (block: string): string =>
    JSON.stringify({
      type: "session_event",
      payload: { event: { type: "block_closed", payload: { block_id: block } } },
    })
  const setup = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gtd-rex-space-")))
    made.push(dir)
    const worktree = join(dir, "feat-x")
    mkdirSync(worktree)
    const log = join(dir, "calls")
    const pids = join(dir, "pids")
    const bin = join(dir, "rex")
    writeFileSync(
      bin,
      `#!/bin/sh
printf '%s\n' "$*" >> ${log}
case "$*" in
  *"session ls"*) echo '{"sessions":[]}' ;;
  *" new "*) echo '{"initial_windows":[{"block_ids":["B1"]}]}' ;;
  *"block call"*) echo '{}' ;;
  "-S unix:///gone --autostart=false events"*) until [ -s ${pids} ]; do sleep 0.01; done; exit 0 ;;
  "-S unix:///mbp --autostart=false events"*) echo $$ >> ${pids}; echo '${closed("B1")}'; exec sleep 600 ;;
  *events*) echo $$ >> ${pids}; exec sleep 600 ;;
esac
exit 0
`,
      { mode: 0o755 },
    )
    return { bin, log, worktree, pids }
  }
  const calls = (log: string): string[] => readFileSync(log, "utf8").trim().split("\n")
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  // Every `rex events` child the watches started has exited. A watch may stop a
  // child before it logs its pid, so no file means none still runs.
  const allGone = async (pids: string): Promise<boolean> => {
    if (!existsSync(pids)) return true
    const started = readFileSync(pids, "utf8").trim().split("\n").map(Number)
    for (let i = 0; i < 100 && started.some(alive); i++) await delay(20)
    return !started.some(alive)
  }
  // The watch's next answer, or "still waiting" when it has none within a second.
  const within = <A>(next: Promise<A>): Promise<A | "still waiting"> =>
    Promise.race([next, delay(1000).then(() => "still waiting" as const)])
  const space = { name: "mbp", rex: "unix:///mbp", machine: "mbp" }

  it("opens the pane on the space's server, and asks that server for its status and close", async () => {
    const f = setup()
    const a = rex({ bin: f.bin, server: "unix:///own" })
    const handle = await a.run("proj", f.worktree, ["true"], {}, { title: "T", space })
    expect(handle).toBe("B1@unix:///mbp")
    await a.status(handle)
    await a.close(handle)
    expect(calls(f.log)).toEqual([
      "-S unix:///mbp --autostart=false session ls --json",
      expect.stringMatching(/^-S unix:\/\/\/mbp --autostart=false new proj --window T /),
      "-S unix:///mbp --autostart=false block call -b B1 process",
      "-S unix:///mbp --autostart=false block call -b B1 program_status",
      "-S unix:///mbp --autostart=false block close B1",
    ])
  })

  it("keeps the adapter's own server and a bare block id for a project with no space", async () => {
    const f = setup()
    const a = rex({ bin: f.bin, server: "unix:///own" })
    expect(await a.run("proj", f.worktree, ["true"], {}, { title: "T" })).toBe("B1")
    await a.status("B1")
    for (const line of calls(f.log)) expect(line.startsWith("-S unix:///own ")).toBe(true)
  })

  it("reads a bare handle from before a space's switch on the adapter's own server", async () => {
    const f = setup()
    const a = rex({ bin: f.bin, server: "unix:///own" })
    await a.run("proj", f.worktree, ["true"], {}, { space })
    await a.status("B0")
    await a.close("B0")
    expect(calls(f.log).slice(-3)).toEqual([
      "-S unix:///own --autostart=false block call -b B0 process",
      "-S unix:///own --autostart=false block call -b B0 program_status",
      "-S unix:///own --autostart=false block close B0",
    ])
  })

  it("keeps a bare block id for a space on the adapter's own server", async () => {
    const f = setup()
    const a = rex({ bin: f.bin, server: "unix:///own" })
    const handle = await a.run(
      "proj",
      f.worktree,
      ["true"],
      {},
      {
        space: { ...space, rex: "unix:///own" },
      },
    )
    expect(handle).toBe("B1")
  })

  it("keeps a running watch when a pane opens on a space it already watches", async () => {
    const f = setup()
    const a = rex({ bin: f.bin, server: "unix:///own" })
    const mini = { ...space, rex: "unix:///mini" }
    await a.run("proj", f.worktree, ["true"], {}, { space: mini })
    const iterator = a.watch!()[Symbol.asyncIterator]()
    try {
      const next = iterator.next()
      await a.run("proj", f.worktree, ["true"], {}, { space: mini })
      expect(await within(next)).toBe("still waiting")
    } finally {
      await iterator.return?.()
    }
    expect(await allGone(f.pids)).toBe(true)
  })

  it("watches the space's server too, naming its panes by their handle", async () => {
    const f = setup()
    const a = rex({ bin: f.bin, server: "unix:///own" })
    await a.status("B1@unix:///mbp")
    const iterator = a.watch!()[Symbol.asyncIterator]()
    try {
      expect(await iterator.next()).toEqual({ done: false, value: "B1@unix:///mbp" })
      // Wait before closing the watch: closing kills a `rex events` child that has not logged its call yet.
      await vi.waitFor(() =>
        expect(calls(f.log)).toEqual(
          expect.arrayContaining([
            "-S unix:///own --autostart=false events --all --json",
            "-S unix:///mbp --autostart=false events --all --json",
          ]),
        ),
      )
    } finally {
      await iterator.return?.()
    }
    expect(await allGone(f.pids)).toBe(true)
  })

  it("starts one rex events process per server for any number of watches, until the last watch ends", async () => {
    const f = setup()
    const a = rex({ bin: f.bin, server: "unix:///own" })
    await a.status("B1@unix:///mbp")
    const first = a.watch!()[Symbol.asyncIterator]()
    const second = a.watch!()[Symbol.asyncIterator]()
    try {
      expect(await first.next()).toEqual({ done: false, value: "B1@unix:///mbp" })
      expect(await second.next()).toEqual({ done: false, value: "B1@unix:///mbp" })
      await vi.waitFor(() =>
        expect(readFileSync(f.pids, "utf8").trim().split("\n")).toHaveLength(2),
      )
      await first.return?.()
      const pids = readFileSync(f.pids, "utf8").trim().split("\n").map(Number)
      await delay(100)
      expect(pids.every(alive)).toBe(true)
      expect(
        calls(f.log)
          .filter((line) => line.includes(" events "))
          .sort(),
      ).toEqual([
        "-S unix:///mbp --autostart=false events --all --json",
        "-S unix:///own --autostart=false events --all --json",
      ])
    } finally {
      await first.return?.()
      await second.return?.()
    }
    expect(await allGone(f.pids)).toBe(true)
  })

  it("ends a watch when one of its rex events processes ends, and stops the others", async () => {
    const f = setup()
    const a = rex({ bin: f.bin, server: "unix:///own" })
    await a.status("B1@unix:///gone")
    const iterator = a.watch!()[Symbol.asyncIterator]()
    expect(await within(iterator.next())).toEqual({ done: true, value: undefined })
    expect(await allGone(f.pids)).toBe(true)
  })

  it("ends a watch, and does not throw, when rex is not installed", async () => {
    const a = rex({ bin: "/nonexistent/rex" })
    const iterator = a.watch!()[Symbol.asyncIterator]()
    expect(await within(iterator.next())).toEqual({ done: true, value: undefined })
  })

  it("ends a running watch when a pane opens on a new space, so that gtd watches again", async () => {
    const f = setup()
    const a = rex({ bin: f.bin, server: "unix:///own" })
    const iterator = a.watch!()[Symbol.asyncIterator]()
    try {
      const next = iterator.next()
      await a.run("proj", f.worktree, ["true"], {}, { space })
      expect(await within(next)).toEqual({ done: true, value: undefined })
      expect(await allGone(f.pids)).toBe(true)
    } finally {
      await iterator.return?.()
    }
  })

  it("ends a watch that already named panes when a pane opens on a new space", async () => {
    const f = setup()
    const a = rex({ bin: f.bin, server: "unix:///own" })
    await a.status("B1@unix:///mbp")
    const iterator = a.watch!()[Symbol.asyncIterator]()
    try {
      expect(await iterator.next()).toEqual({ done: false, value: "B1@unix:///mbp" })
      const next = iterator.next()
      await a.run("proj", f.worktree, ["true"], {}, { space: { ...space, rex: "unix:///mini" } })
      expect(await within(next)).toEqual({ done: true, value: undefined })
    } finally {
      await iterator.return?.()
    }
  })
})

describe("status of a pane whose command never replaced the login shell", () => {
  const made: string[] = []
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const fakeRex = (child: string, foreground = child, records = "[]"): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gtd-rex-shell-")))
    made.push(dir)
    const bin = join(dir, "rex")
    writeFileSync(
      bin,
      `#!/bin/sh
case "$*" in
  *"session ls"*) echo '{"sessions":[]}' ;;
  "new "*) echo '{"initial_windows":[{"block_ids":["B1"]}]}' ;;
  *"block call -b B1 process"*) echo '{"last_exit":null,"child":${child},"foreground":${foreground}}' ;;
  *"block call -b B1 program_status"*) echo '{"records":${records}}' ;;
  *events*) exec sleep 60 ;;
esac
exit 0
`,
      { mode: 0o755 },
    )
    return bin
  }
  const shell = '{"pid":7,"name":"zsh","argv0":"-zsh"}'

  it("reports the pane's command as not running, and not exited", async () => {
    expect(await rex({ bin: fakeRex(shell) }).status("B1")).toEqual({
      record: undefined,
      alive: false,
      busy: false,
      exit: null,
    })
  })

  it("reports a pane running gtd as alive", async () => {
    const status = await rex({
      bin: fakeRex('{"pid":7,"name":"node","argv0":"node"}'),
    }).status("B1")
    expect(status?.alive).toBe(true)
  })

  it("reports a pane whose login shell runs gtd as its foreground job as alive and busy", async () => {
    const status = await rex({
      bin: fakeRex(shell, '{"pid":8,"name":"node","argv0":"node"}'),
    }).status("B1")
    expect(status).toMatchObject({ alive: true, busy: true, exit: null })
  })

  // Older gtd versions ran `gtd drive` inside the login shell; a newer supervisor must see it at work.
  it("reports an older gtd's driver at an agent turn as alive and working", async () => {
    const status = await rex({
      bin: fakeRex(
        shell,
        '{"pid":8,"name":"node","argv0":"node"}',
        '[{"id":"","state":"working","title":"implement.naive"}]',
      ),
    }).status("B1")
    expect(status).toEqual({
      record: { state: "working", title: "implement.naive" },
      alive: true,
      busy: true,
      exit: null,
    })
  })

  it("reports a pane it just opened as alive while its login shell starts", async () => {
    const adapter = rex({ bin: fakeRex(shell) })
    const handle = await adapter.run("proj", tmpdir(), ["gtd", "drive"], {})
    expect((await adapter.status(handle))?.alive).toBe(true)
  })

  it("reports the pane as not running once 30 seconds have passed since it opened", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000)
    try {
      const adapter = rex({ bin: fakeRex(shell) })
      const handle = await adapter.run("proj", tmpdir(), ["gtd", "drive"], {})
      now.mockReturnValue(1_000_000 + 30_000)
      expect((await adapter.status(handle))?.alive).toBe(false)
    } finally {
      now.mockRestore()
    }
  })

  it("names the pane to a watch once the 30 seconds have passed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    const adapter = rex({ bin: fakeRex(shell) })
    const handle = await adapter.run("proj", tmpdir(), ["gtd", "drive"], {})
    const iterator = adapter.watch!()[Symbol.asyncIterator]()
    try {
      const next = iterator.next()
      vi.advanceTimersByTime(29_999)
      vi.advanceTimersByTime(1)
      expect(await next).toEqual({ done: false, value: handle })
    } finally {
      vi.useRealTimers()
      await iterator.return!()
    }
  })
})

describe("status reads", () => {
  const made: string[] = []
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const exited = JSON.stringify({
    type: "session_event",
    payload: { event: { type: "block_event", payload: { block_id: "B1", name: "child_exited" } } },
  })
  // A rex whose `process` answer is the file `process`, and whose events are the lines of `events`.
  const setup = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gtd-rex-reads-")))
    made.push(dir)
    const log = join(dir, "calls")
    const events = join(dir, "events")
    const answer = join(dir, "process")
    writeFileSync(events, "")
    writeFileSync(answer, '{"last_exit":null,"child":{"pid":7,"argv0":"node"}}')
    const bin = join(dir, "rex")
    writeFileSync(
      bin,
      `#!/bin/sh
case "$*" in
  *events*) exec tail -n +1 -f ${events} ;;
esac
printf '%s\\n' "$*" >> ${log}
case "$*" in
  *"block call -b B1 process"*) cat ${answer} ;;
  *"block call -b B1 program_status"*) echo '{"records":[]}' ;;
esac
exit 0
`,
      { mode: 0o755 },
    )
    const reads = (): number =>
      existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0
    return { bin, events, answer, reads }
  }

  it("starts one read for statuses asked in the same moment", async () => {
    const { bin, reads } = setup()
    const adapter = rex({ bin })
    await Promise.all([adapter.status("B1"), adapter.status("B1"), adapter.status("B1")])
    expect(reads()).toBe(2)
  })

  it("does not ask rex again while a watch is open and names no change, until 30 seconds have passed", async () => {
    const { bin, reads } = setup()
    const adapter = rex({ bin })
    const iterator = adapter.watch!()[Symbol.asyncIterator]()
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000)
    try {
      await adapter.status("B1")
      now.mockReturnValue(1_000_000 + 29_999)
      await adapter.status("B1")
      expect(reads()).toBe(2)
      now.mockReturnValue(1_000_000 + 30_000)
      await adapter.status("B1")
      expect(reads()).toBe(4)
    } finally {
      now.mockRestore()
      await iterator.return!()
    }
  })

  it("reads a pane again once a rex event names it, and sees its exit", async () => {
    const { bin, events, answer } = setup()
    const adapter = rex({ bin })
    const iterator = adapter.watch!()[Symbol.asyncIterator]()
    try {
      expect((await adapter.status("B1"))?.exit).toBeNull()
      writeFileSync(answer, '{"last_exit":{"exit_code":3},"child":null}')
      appendFileSync(events, exited + "\n")
      expect(await iterator.next()).toEqual({ done: false, value: "B1" })
      expect((await adapter.status("B1"))?.exit).toEqual({ code: 3 })
    } finally {
      await iterator.return!()
    }
  })

  it("reads a pane again after one second when no watch is open", async () => {
    const { bin, reads } = setup()
    const adapter = rex({ bin })
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000)
    try {
      await adapter.status("B1")
      now.mockReturnValue(1_000_000 + 1_000)
      await adapter.status("B1")
      expect(reads()).toBe(4)
    } finally {
      now.mockRestore()
    }
  })
})
