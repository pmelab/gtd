import { execFileSync } from "node:child_process"
import {
  chmodSync,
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
import { PassThrough } from "node:stream"
import { setImmediate as settle } from "node:timers/promises"
import { Effect, Fiber, Layer } from "effect"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { WatchHint } from "../workspace/index.js"
import {
  HOST_PROTOCOL,
  runHostCommand,
  serveHost,
  type HostHello,
  type HostServices,
  type HostMessage,
  type HostSide,
} from "./HostServer.js"
import { SupervisorHost } from "./index.js"
import { UiHost } from "../ui/index.js"

const worktree = (path: string) => ({ path, branch: "b", head: "0", main: false })

const serve = (side: Partial<HostSide> = {}) => {
  const messages: HostMessage[] = []
  const opened: HostHello[] = []
  const served = serveHost(
    (hello) => {
      opened.push(hello)
      return { watchGtd: () => () => {}, worktrees: {}, ...side } as HostSide
    },
    (message) => messages.push(message),
  )
  const send = async (request: unknown): Promise<HostMessage[]> => {
    served.line(typeof request === "string" ? request : JSON.stringify(request))
    await settle()
    return messages
  }
  const hello = () => send({ id: 0, kind: "hello", args: [{ version: HOST_PROTOCOL }] })
  return { messages, opened, send, hello, close: served.close }
}

const failing = async (error: unknown) => {
  const host = serve({
    reads: {
      readFile: () => Promise.reject(error),
    } as unknown as HostSide["reads"],
  })
  await host.hello()
  return (await host.send({ id: 1, kind: "readFile", args: ["/f"] })).at(-1)
}

describe("serveHost", () => {
  it("opens the side with no roots when hello names none", async () => {
    const host = serve()
    expect(await host.hello()).toEqual([
      { id: 0, ok: true, value: { version: HOST_PROTOCOL, watches: false } },
    ])
    expect(host.opened).toEqual([{ version: HOST_PROTOCOL, roots: [] }])
  })

  it("says in its hello reply that its worktrees adapter watches", async () => {
    const host = serve({ worktrees: { watch: () => [] } as unknown as HostSide["worktrees"] })
    expect(await host.hello()).toEqual([
      { id: 0, ok: true, value: { version: HOST_PROTOCOL, watches: true } },
    ])
  })

  it("calls a method with no arguments when the request has none", async () => {
    const projects = vi.fn(async () => [])
    const host = serve({ worktrees: { projects } as unknown as HostSide["worktrees"] })
    await host.hello()
    await host.send({ id: 1, kind: "worktrees.projects" })
    expect(projects).toHaveBeenCalledWith()
  })

  it.each([
    ['{"kind":"hello"}', "without an id"],
    ['{"id":1}', "without a kind"],
  ])("refuses %s as a request %s", async (text) => {
    const host = serve()
    expect(await host.send(text)).toEqual([
      { id: null, ok: false, error: { message: `not a request: ${text}` } },
    ])
  })

  it.each(["nope.list", ".readFile"])("answers the unknown kind %s with an error", async (kind) => {
    const host = serve({ reads: { readFile: async () => "text" } as unknown as HostSide["reads"] })
    await host.hello()
    expect((await host.send({ id: 1, kind, args: ["/f"] })).at(-1)).toEqual({
      id: 1,
      ok: false,
      error: { message: `unknown request kind: ${kind}` },
    })
  })

  it.each([
    ["boom", { message: "boom" }],
    [null, { message: "null" }],
    [
      { message: "gone", adapter: "worktrunk", op: "list" },
      { message: "gone", adapter: "worktrunk", op: "list" },
    ],
  ])("replies to the failure %j with %j", async (error, failure) => {
    expect(await failing(error)).toEqual({ id: 1, ok: false, error: failure })
  })

  it("watches each listed worktree's .gtd once and hints its project", async () => {
    const changed: (() => void)[] = []
    const watchGtd = vi.fn((_path: string, onChange: () => void) => {
      changed.push(onChange)
      return () => {}
    })
    const host = serve({
      watchGtd,
      worktrees: {
        list: async () => [worktree("/p/a")],
        watch: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }),
      } as unknown as HostSide["worktrees"],
    })
    await host.hello()
    await host.send({ id: 1, kind: "worktrees.watch" })
    await host.send({ id: 2, kind: "worktrees.list", args: ["p"] })
    await host.send({ id: 3, kind: "worktrees.list", args: ["p"] })
    expect(watchGtd).toHaveBeenCalledTimes(1)
    changed[0]!()
    expect(host.messages.at(-1)).toEqual({ id: 1, event: { project: "p" } })
  })

  describe("prunes the .gtd watches", () => {
    const pruning = () => {
      const stops: string[] = []
      const watchGtd = vi.fn((path: string) => () => void stops.push(path))
      let listed = [worktree("/p/a"), worktree("/p/b")]
      const host = serve({
        watchGtd,
        worktrees: {
          list: async () => listed,
          remove: async () => {},
        } as unknown as HostSide["worktrees"],
      })
      return {
        host,
        watchGtd,
        stops,
        list: (paths: string[]) => (listed = paths.map(worktree)),
      }
    }

    it("of a worktree gone from its project's list, and watches it afresh when it is back", async () => {
      const { host, watchGtd, stops, list } = pruning()
      await host.hello()
      await host.send({ id: 1, kind: "worktrees.list", args: ["p"] })
      list(["/p/a"])
      await host.send({ id: 2, kind: "worktrees.list", args: ["p"] })
      expect(stops).toEqual(["/p/b"])
      list(["/p/a", "/p/b"])
      await host.send({ id: 3, kind: "worktrees.list", args: ["p"] })
      expect(watchGtd.mock.calls.map(([path]) => path)).toEqual(["/p/a", "/p/b", "/p/b"])
    })

    it("of a worktree it removed, and watches one made again at its path afresh", async () => {
      const { host, watchGtd, stops } = pruning()
      await host.hello()
      await host.send({ id: 1, kind: "worktrees.list", args: ["p"] })
      await host.send({
        id: 2,
        kind: "worktrees.remove",
        args: ["p", "/p/b", { force: false }],
      })
      expect(stops).toEqual(["/p/b"])
      await host.send({ id: 3, kind: "worktrees.list", args: ["p"] })
      expect(watchGtd.mock.calls.map(([path]) => path)).toEqual(["/p/a", "/p/b", "/p/b"])
    })

    it("of another project never", async () => {
      const { host, stops, list } = pruning()
      await host.hello()
      await host.send({ id: 1, kind: "worktrees.list", args: ["p"] })
      list([])
      await host.send({ id: 2, kind: "worktrees.list", args: ["q"] })
      expect(stops).toEqual([])
    })
  })

  it("runs gtd signal with the signal's data in a file on the host", async () => {
    const runs: { argv: readonly string[]; data?: string }[] = []
    const host = serve({
      reads: {
        oneShot: async (argv: readonly string[]) => {
          const at = argv.indexOf("--data")
          runs.push({
            argv,
            ...(at < 0 ? {} : { data: readFileSync(argv[at + 1]!, "utf8") }),
          })
          return { status: 0, stdout: "written", stderr: "" }
        },
      } as unknown as HostSide["reads"],
    })
    await host.hello()
    const delivery = { kind: "person", fingerprint: "f", data: { note: "go" } }
    expect((await host.send({ id: 1, kind: "signal", args: ["/p/a", delivery] })).at(-1)).toEqual({
      id: 1,
      ok: true,
      value: { status: 0, stdout: "written", stderr: "" },
    })
    expect(runs).toEqual([
      {
        argv: [
          "gtd",
          "signal",
          "/p/a",
          "person",
          "--data",
          expect.any(String),
          "--fingerprint",
          "f",
        ],
        data: '{"note":"go"}',
      },
    ])
  })

  it("serves a gate page's reads and writes", async () => {
    const writes: string[][] = []
    const host = serve({
      ui: {
        run: async (cwd: string, command: string) => ({
          status: 0,
          stdout: `${cwd} ${command}`,
          stderr: "",
        }),
        writeFile: async (path: string, content: string) => void writes.push([path, content]),
      } as unknown as HostSide["ui"],
    })
    await host.hello()
    await host.send({
      id: 1,
      kind: "ui.run",
      args: ["/p/a", "gtd next --json"],
    })
    await host.send({
      id: 2,
      kind: "ui.writeFile",
      args: ["/p/a/.gtd/f", "x"],
    })
    expect(host.messages.slice(1)).toEqual([
      {
        id: 1,
        ok: true,
        value: { status: 0, stdout: "/p/a gtd next --json", stderr: "" },
      },
      { id: 2, ok: true },
    ])
    expect(writes).toEqual([["/p/a/.gtd/f", "x"]])
  })

  it("sends the hints of the adapter's watch as events", async () => {
    const host = serve({
      worktrees: {
        watch: async function* (): AsyncGenerator<WatchHint> {
          yield { project: "p" }
        },
      } as unknown as HostSide["worktrees"],
    })
    await host.hello()
    await host.send({ id: 1, kind: "worktrees.watch" })
    await settle()
    expect(host.messages).toContainEqual({ id: 1, event: { project: "p" } })
  })

  it.each([
    ["ends", async function* (): AsyncGenerator<WatchHint> {}],
    [
      "fails",
      async function* (): AsyncGenerator<WatchHint> {
        throw new Error("watch failed")
      },
    ],
  ])("sends a null event when the adapter's watch %s", async (_how, watch) => {
    const host = serve({ worktrees: { watch } as unknown as HostSide["worktrees"] })
    await host.hello()
    await host.send({ id: 1, kind: "worktrees.watch" })
    await settle()
    expect(host.messages).toContainEqual({ id: 1, event: null })
  })

  it("sends no null event for a watch the box ended", async () => {
    let finish = (): void => {}
    const host = serve({
      worktrees: {
        watch: () => ({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              new Promise<IteratorResult<WatchHint>>(
                (resolve) => (finish = () => resolve({ value: undefined, done: true })),
              ),
            return: async () => ({ value: undefined, done: true as const }),
          }),
        }),
      } as unknown as HostSide["worktrees"],
    })
    await host.hello()
    await host.send({ id: 1, kind: "worktrees.watch" })
    await host.send({ id: 2, kind: "unwatch", args: [1] })
    finish()
    await settle()
    expect(host.messages.some((m) => "event" in m)).toBe(false)
  })

  it("sends no hint to a watch after unwatch", async () => {
    const changed: (() => void)[] = []
    const host = serve({
      watchGtd: (_path, onChange) => {
        changed.push(onChange)
        return () => {}
      },
      worktrees: { list: async () => [worktree("/p/a")] } as unknown as HostSide["worktrees"],
    })
    await host.hello()
    await host.send({ id: 1, kind: "worktrees.watch" })
    await host.send({ id: 2, kind: "worktrees.list", args: ["p"] })
    await host.send({ id: 3, kind: "unwatch", args: [1] })
    const before = host.messages.length
    changed[0]!()
    expect(host.messages.length).toBe(before)
  })

  it("sends an event when a watched file changes and stops it once on unwatch", async () => {
    const stop = vi.fn()
    let changed = async (): Promise<void> => {}
    const host = serve({
      reads: {
        watchFile: (_file: string, onChange: () => Promise<void>) => {
          changed = onChange
          return stop
        },
      } as unknown as HostSide["reads"],
    })
    await host.hello()
    await host.send({ id: 1, kind: "watchFile", args: ["/f"] })
    await changed()
    expect(host.messages).toContainEqual({ id: 1, event: null })
    await host.send({ id: 2, kind: "unwatch", args: [1] })
    host.close()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it("stops every subscription and .gtd watch on close", async () => {
    const stopFile = vi.fn()
    const stopGtd = vi.fn()
    const host = serve({
      watchGtd: () => stopGtd,
      worktrees: {
        list: async () => [worktree("/p/a")],
      } as unknown as HostSide["worktrees"],
      reads: { watchFile: () => stopFile } as unknown as HostSide["reads"],
    })
    await host.hello()
    await host.send({ id: 1, kind: "watchFile", args: ["/f"] })
    await host.send({ id: 2, kind: "worktrees.list", args: ["p"] })
    host.close()
    expect(stopFile).toHaveBeenCalledTimes(1)
    expect(stopGtd).toHaveBeenCalledTimes(1)
  })
})

describe("runHostCommand", () => {
  it("serves stdin's requests on stdout, and stops watching and kills its actions when stdin ends", async () => {
    const stopGtd = vi.fn()
    const stopActions = vi.fn()
    const defaultWorktrees = vi.fn((_roots: readonly string[]) => ({
      list: async () => [worktree("/p/a")],
    }))
    const host = Layer.succeed(SupervisorHost, {
      defaultWorktrees,
      defaultServices: () => ({}),
      defaultActions: () => ({}),
      watchGtd: () => stopGtd,
      stopActions,
    } as never)
    const input = new PassThrough()
    let output = ""
    const run = Effect.runPromise(
      runHostCommand(input, {
        write: (s: string) => (output += s),
      } as never).pipe(Effect.provide(host), Effect.provide(Layer.succeed(UiHost, {} as never))),
    )
    input.write(
      `${JSON.stringify({ id: 0, kind: "hello", args: [{ version: HOST_PROTOCOL, roots: ["/r"] }] })}\n`,
    )
    input.write(`${JSON.stringify({ id: 1, kind: "worktrees.list", args: ["p"] })}\n`)
    await vi.waitFor(() => expect(output.split("\n")).toHaveLength(3))
    input.end()
    await run
    expect(defaultWorktrees).toHaveBeenCalledWith(["/r"])
    expect(
      output
        .split("\n")
        .slice(0, 2)
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { id: 0, ok: true, value: { version: HOST_PROTOCOL, watches: false } },
      { id: 1, ok: true, value: [worktree("/p/a")] },
    ])
    expect(stopGtd).toHaveBeenCalledTimes(1)
    expect(stopActions).toHaveBeenCalledTimes(1)
  })

  it("kills its actions when interrupted before stdin ends, as by a signal", async () => {
    const stopActions = vi.fn()
    const host = Layer.succeed(SupervisorHost, { stopActions } as never)
    const fiber = Effect.runFork(
      runHostCommand(new PassThrough(), { write: () => true } as never).pipe(
        Effect.provide(host),
        Effect.provide(Layer.succeed(UiHost, {} as never)),
      ),
    )
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(stopActions).toHaveBeenCalledTimes(1)
  })
})

// The bundled host process, with its pitchfork adapter, on fake `pitchfork` and `mise`.
describe("the host process's services", () => {
  let dir = ""
  let home = ""
  let main = ""
  let feat = ""
  let fakes = ""
  const env = { PATH: process.env["PATH"], HOME: process.env["HOME"] }

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

  const calls = (tool: string): string[] =>
    existsSync(join(fakes, `${tool}.log`))
      ? readFileSync(join(fakes, `${tool}.log`), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
      : []

  const daemons = (list: readonly object[]): void =>
    writeFileSync(join(fakes, "list.json"), JSON.stringify(list))

  const script = (name: string, lines: readonly string[]): void => {
    writeFileSync(join(fakes, name), ["#!/bin/sh", ...lines, ""].join("\n"))
    chmodSync(join(fakes, name), 0o755)
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "gtd-host-services-")))
    home = join(dir, "home")
    main = join(dir, "demo")
    feat = join(dir, "feat")
    fakes = join(dir, "fakes")
    mkdirSync(join(home, "stacks"), { recursive: true })
    mkdirSync(join(fakes, "tasks"), { recursive: true })
    mkdirSync(main)
    writeFileSync(join(home, "stacks", "demo.toml"), "[daemons.web]\nrun = 'serve'\n")
    git(main, "init", "-q", "-b", "main")
    git(
      main,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "i",
    )
    git(main, "worktree", "add", "-q", "-b", "feat", feat)
    daemons([])
    writeFileSync(join(fakes, "proxy.json"), "{}")
    script("pitchfork", [
      `echo "$*" >> '${fakes}/pitchfork.log'`,
      `[ "$1" = list ] && cat '${fakes}/list.json'`,
      `[ "$1" = proxy ] && cat '${fakes}/proxy.json'`,
      "exit 0",
    ])
    script("mise", [
      `echo "$*" >> '${fakes}/mise.log'`,
      `[ "$1" = tasks ] && { [ -e '${fakes}/tasks/'"$3" ]; exit $?; }`,
      "exit 0",
    ])
    writeFileSync(join(fakes, "tasks", "bench:setup"), "")
    writeFileSync(join(fakes, "tasks", "bench:teardown"), "")
    process.env["PATH"] = `${fakes}:${env.PATH}`
    // The machine the host process runs on: its `~/` is not the box's.
    process.env["HOME"] = home
  })

  afterEach(() => {
    process.env["PATH"] = env.PATH
    process.env["HOME"] = env.HOME
    rmSync(dir, { recursive: true, force: true })
  })

  /** The bundled host process after a `hello` with `services`; `request` answers one request. */
  const hostProcess = async (services: HostServices) => {
    const input = new PassThrough()
    let output = ""
    const run = Effect.runPromise(
      runHostCommand(input, { write: (s: string) => (output += s) } as never).pipe(
        Effect.provide(SupervisorHost.Live),
        Effect.provide(Layer.succeed(UiHost, {} as never)),
      ),
    )
    let id = 0
    const request = async (kind: string, ...args: unknown[]): Promise<unknown> => {
      const asked = ++id
      input.write(`${JSON.stringify({ id: asked, kind, args })}\n`)
      const reply = await vi.waitFor(() => {
        const found = output
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { id: number; ok: boolean; value?: unknown })
          .find((m) => m.id === asked)
        if (found === undefined) throw new Error(`no reply to ${kind}`)
        return found
      })
      if (!reply.ok) throw new Error(JSON.stringify(reply))
      return reply.value
    }
    await request("hello", { version: HOST_PROTOCOL, roots: [`${dir}/*`], services })
    return {
      request,
      close: async () => {
        input.end()
        await run
      },
    }
  }

  const gitDir = (worktree: string): string => git(worktree, "rev-parse", "--absolute-git-dir")
  const config = (worktree: string): string => join(gitDir(worktree), "gtd-pitchfork.toml")
  const managed: HostServices = { projects: { demo: { template: "~/stacks/demo.toml" } } }

  it("attaches the template from the host machine's home to a new worktree, runs bench:setup and starts nothing", async () => {
    const host = await hostProcess(managed)
    await host.request("services.up", "demo", feat)
    await host.close()
    expect(readFileSync(config(feat), "utf8")).toBe("[daemons.web]\nrun = 'serve'\n")
    expect(calls("pitchfork")).toContain(
      `config add ${config(feat)} --dir ${feat} --namespace demo-feat`,
    )
    expect(calls("pitchfork").filter((c) => c.startsWith("start"))).toEqual([])
    expect(calls("mise")).toContain("run bench:setup")
  })

  it("stops the unheld services when the drive ends", async () => {
    const host = await hostProcess(managed)
    daemons([{ namespace: "demo-feat", name: "web", status: "running", url: null }])
    await host.request("services.idle", "demo", feat)
    await host.close()
    expect(calls("pitchfork")).toContain("stop demo-feat/web")
  })

  it("holds the services up past the end of a drive, and releases them", async () => {
    const host = await hostProcess(managed)
    daemons([{ namespace: "demo-feat", name: "web", status: "running", url: null }])
    await host.request("services.hold", "demo", feat, true)
    expect(await host.request("services.held", "demo", feat)).toBe(true)
    await host.request("services.idle", "demo", feat)
    expect(calls("pitchfork")).toContain("start demo-feat/web")
    expect(calls("pitchfork").filter((c) => c.startsWith("stop"))).toEqual([])
    await host.request("services.hold", "demo", feat, false)
    expect(await host.request("services.held", "demo", feat)).toBe(false)
    await host.close()
  })

  it("runs bench:teardown and detaches the template on removal", async () => {
    const host = await hostProcess(managed)
    await host.request("services.up", "demo", feat)
    const file = config(feat)
    await host.request("services.down", "demo", feat)
    await host.close()
    expect(calls("mise")).toContain("run bench:teardown")
    expect(calls("pitchfork")).toContain(`config remove ${file}`)
    expect(existsSync(file)).toBe(false)
  })

  it("links the services with the publicPort", async () => {
    const host = await hostProcess({ ...managed, publicPort: 443 })
    daemons([
      {
        namespace: "demo-feat",
        name: "web",
        status: "running",
        url: "https://web.feat.demo.localhost:8443/",
      },
    ])
    const listed = await host.request("services.list", "demo", feat)
    await host.close()
    expect(listed).toEqual([
      { name: "web", url: "https://web.feat.demo.localhost/", running: true },
    ])
  })

  it("starts the whole stack at up for a project without a stack", async () => {
    const host = await hostProcess({ projects: {} })
    await host.request("services.up", "demo", feat)
    await host.close()
    expect(calls("pitchfork")).toEqual(["start --local --quiet"])
  })
})
