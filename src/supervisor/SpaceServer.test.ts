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
  SPACE_PROTOCOL,
  runServeCommand,
  serveSpace,
  type SpaceHello,
  type SpaceServices,
  type SpaceMessage,
  type SpaceSide,
} from "./SpaceServer.js"
import { SupervisorHost } from "./index.js"
import { UiHost } from "../ui/index.js"

const worktree = (path: string) => ({ path, branch: "b", head: "0", main: false })

const serve = (side: Partial<SpaceSide> = {}) => {
  const messages: SpaceMessage[] = []
  const opened: SpaceHello[] = []
  const served = serveSpace(
    (hello) => {
      opened.push(hello)
      return { watchGtd: () => () => {}, worktrees: {}, ...side } as SpaceSide
    },
    (message) => messages.push(message),
  )
  const send = async (request: unknown): Promise<SpaceMessage[]> => {
    served.line(typeof request === "string" ? request : JSON.stringify(request))
    await settle()
    return messages
  }
  const hello = () => send({ id: 0, kind: "hello", args: [{ version: SPACE_PROTOCOL }] })
  return { messages, opened, send, hello, close: served.close }
}

const failing = async (error: unknown) => {
  const space = serve({
    reads: {
      readFile: () => Promise.reject(error),
    } as unknown as SpaceSide["reads"],
  })
  await space.hello()
  return (await space.send({ id: 1, kind: "readFile", args: ["/f"] })).at(-1)
}

describe("serveSpace", () => {
  it("opens the side with no roots when hello names none", async () => {
    const space = serve()
    expect(await space.hello()).toEqual([
      { id: 0, ok: true, value: { version: SPACE_PROTOCOL, watches: false } },
    ])
    expect(space.opened).toEqual([{ version: SPACE_PROTOCOL, roots: [] }])
  })

  it("says in its hello reply that its worktrees adapter watches", async () => {
    const space = serve({ worktrees: { watch: () => [] } as unknown as SpaceSide["worktrees"] })
    expect(await space.hello()).toEqual([
      { id: 0, ok: true, value: { version: SPACE_PROTOCOL, watches: true } },
    ])
  })

  it("calls a method with no arguments when the request has none", async () => {
    const projects = vi.fn(async () => [])
    const space = serve({ worktrees: { projects } as unknown as SpaceSide["worktrees"] })
    await space.hello()
    await space.send({ id: 1, kind: "worktrees.projects" })
    expect(projects).toHaveBeenCalledWith()
  })

  it.each([
    ['{"kind":"hello"}', "without an id"],
    ['{"id":1}', "without a kind"],
  ])("refuses %s as a request %s", async (text) => {
    const space = serve()
    expect(await space.send(text)).toEqual([
      { id: null, ok: false, error: { message: `not a request: ${text}` } },
    ])
  })

  it.each(["nope.list", ".readFile"])("answers the unknown kind %s with an error", async (kind) => {
    const space = serve({
      reads: { readFile: async () => "text" } as unknown as SpaceSide["reads"],
    })
    await space.hello()
    expect((await space.send({ id: 1, kind, args: ["/f"] })).at(-1)).toEqual({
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
    const space = serve({
      watchGtd,
      worktrees: {
        list: async () => [worktree("/p/a")],
        watch: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }),
      } as unknown as SpaceSide["worktrees"],
    })
    await space.hello()
    await space.send({ id: 1, kind: "worktrees.watch" })
    await space.send({ id: 2, kind: "worktrees.list", args: ["p"] })
    await space.send({ id: 3, kind: "worktrees.list", args: ["p"] })
    expect(watchGtd).toHaveBeenCalledTimes(1)
    changed[0]!()
    expect(space.messages.at(-1)).toEqual({ id: 1, event: { project: "p" } })
  })

  describe("prunes the .gtd watches", () => {
    const pruning = () => {
      const stops: string[] = []
      const watchGtd = vi.fn((path: string) => () => void stops.push(path))
      let listed = [worktree("/p/a"), worktree("/p/b")]
      const space = serve({
        watchGtd,
        worktrees: {
          list: async () => listed,
          remove: async () => {},
        } as unknown as SpaceSide["worktrees"],
      })
      return {
        space,
        watchGtd,
        stops,
        list: (paths: string[]) => (listed = paths.map(worktree)),
      }
    }

    it("of a worktree gone from its project's list, and watches it afresh when it is back", async () => {
      const { space, watchGtd, stops, list } = pruning()
      await space.hello()
      await space.send({ id: 1, kind: "worktrees.list", args: ["p"] })
      list(["/p/a"])
      await space.send({ id: 2, kind: "worktrees.list", args: ["p"] })
      expect(stops).toEqual(["/p/b"])
      list(["/p/a", "/p/b"])
      await space.send({ id: 3, kind: "worktrees.list", args: ["p"] })
      expect(watchGtd.mock.calls.map(([path]) => path)).toEqual(["/p/a", "/p/b", "/p/b"])
    })

    it("of a worktree it removed, and watches one made again at its path afresh", async () => {
      const { space, watchGtd, stops } = pruning()
      await space.hello()
      await space.send({ id: 1, kind: "worktrees.list", args: ["p"] })
      await space.send({
        id: 2,
        kind: "worktrees.remove",
        args: ["p", "/p/b", { force: false }],
      })
      expect(stops).toEqual(["/p/b"])
      await space.send({ id: 3, kind: "worktrees.list", args: ["p"] })
      expect(watchGtd.mock.calls.map(([path]) => path)).toEqual(["/p/a", "/p/b", "/p/b"])
    })

    it("of another project never", async () => {
      const { space, stops, list } = pruning()
      await space.hello()
      await space.send({ id: 1, kind: "worktrees.list", args: ["p"] })
      list([])
      await space.send({ id: 2, kind: "worktrees.list", args: ["q"] })
      expect(stops).toEqual([])
    })
  })

  it("runs gtd signal with the signal's data in a file on the space", async () => {
    const runs: { argv: readonly string[]; data?: string }[] = []
    const space = serve({
      reads: {
        oneShot: async (argv: readonly string[]) => {
          const at = argv.indexOf("--data")
          runs.push({
            argv,
            ...(at < 0 ? {} : { data: readFileSync(argv[at + 1]!, "utf8") }),
          })
          return { status: 0, stdout: "written", stderr: "" }
        },
      } as unknown as SpaceSide["reads"],
    })
    await space.hello()
    const delivery = { kind: "person", fingerprint: "f", data: { note: "go" } }
    expect((await space.send({ id: 1, kind: "signal", args: ["/p/a", delivery] })).at(-1)).toEqual({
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
    const space = serve({
      ui: {
        run: async (cwd: string, command: string) => ({
          status: 0,
          stdout: `${cwd} ${command}`,
          stderr: "",
        }),
        writeFile: async (path: string, content: string) => void writes.push([path, content]),
      } as unknown as SpaceSide["ui"],
    })
    await space.hello()
    await space.send({
      id: 1,
      kind: "ui.run",
      args: ["/p/a", "gtd next --json"],
    })
    await space.send({
      id: 2,
      kind: "ui.writeFile",
      args: ["/p/a/.gtd/f", "x"],
    })
    expect(space.messages.slice(1)).toEqual([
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
    const space = serve({
      worktrees: {
        watch: async function* (): AsyncGenerator<WatchHint> {
          yield { project: "p" }
        },
      } as unknown as SpaceSide["worktrees"],
    })
    await space.hello()
    await space.send({ id: 1, kind: "worktrees.watch" })
    await settle()
    expect(space.messages).toContainEqual({ id: 1, event: { project: "p" } })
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
    const space = serve({ worktrees: { watch } as unknown as SpaceSide["worktrees"] })
    await space.hello()
    await space.send({ id: 1, kind: "worktrees.watch" })
    await settle()
    expect(space.messages).toContainEqual({ id: 1, event: null })
  })

  it("sends no null event for a watch the box ended", async () => {
    let finish = (): void => {}
    const space = serve({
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
      } as unknown as SpaceSide["worktrees"],
    })
    await space.hello()
    await space.send({ id: 1, kind: "worktrees.watch" })
    await space.send({ id: 2, kind: "unwatch", args: [1] })
    finish()
    await settle()
    expect(space.messages.some((m) => "event" in m)).toBe(false)
  })

  it("sends no hint to a watch after unwatch", async () => {
    const changed: (() => void)[] = []
    const space = serve({
      watchGtd: (_path, onChange) => {
        changed.push(onChange)
        return () => {}
      },
      worktrees: { list: async () => [worktree("/p/a")] } as unknown as SpaceSide["worktrees"],
    })
    await space.hello()
    await space.send({ id: 1, kind: "worktrees.watch" })
    await space.send({ id: 2, kind: "worktrees.list", args: ["p"] })
    await space.send({ id: 3, kind: "unwatch", args: [1] })
    const before = space.messages.length
    changed[0]!()
    expect(space.messages.length).toBe(before)
  })

  it("sends an event when a watched file changes and stops it once on unwatch", async () => {
    const stop = vi.fn()
    let changed = async (): Promise<void> => {}
    const space = serve({
      reads: {
        watchFile: (_file: string, onChange: () => Promise<void>) => {
          changed = onChange
          return stop
        },
      } as unknown as SpaceSide["reads"],
    })
    await space.hello()
    await space.send({ id: 1, kind: "watchFile", args: ["/f"] })
    await changed()
    expect(space.messages).toContainEqual({ id: 1, event: null })
    await space.send({ id: 2, kind: "unwatch", args: [1] })
    space.close()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it("stops every subscription and .gtd watch on close", async () => {
    const stopFile = vi.fn()
    const stopGtd = vi.fn()
    const space = serve({
      watchGtd: () => stopGtd,
      worktrees: {
        list: async () => [worktree("/p/a")],
      } as unknown as SpaceSide["worktrees"],
      reads: { watchFile: () => stopFile } as unknown as SpaceSide["reads"],
    })
    await space.hello()
    await space.send({ id: 1, kind: "watchFile", args: ["/f"] })
    await space.send({ id: 2, kind: "worktrees.list", args: ["p"] })
    space.close()
    expect(stopFile).toHaveBeenCalledTimes(1)
    expect(stopGtd).toHaveBeenCalledTimes(1)
  })
})

describe("runServeCommand", () => {
  it("serves stdin's requests on stdout, and stops watching and kills its actions when stdin ends", async () => {
    const stopGtd = vi.fn()
    const stopActions = vi.fn()
    const defaultWorktrees = vi.fn((_roots: readonly string[]) => ({
      list: async () => [worktree("/p/a")],
    }))
    const space = Layer.succeed(SupervisorHost, {
      defaultWorktrees,
      defaultServices: () => ({}),
      defaultActions: () => ({}),
      watchGtd: () => stopGtd,
      stopActions,
    } as never)
    const input = new PassThrough()
    let output = ""
    const run = Effect.runPromise(
      runServeCommand(input, {
        write: (s: string) => (output += s),
      } as never).pipe(Effect.provide(space), Effect.provide(Layer.succeed(UiHost, {} as never))),
    )
    input.write(
      `${JSON.stringify({ id: 0, kind: "hello", args: [{ version: SPACE_PROTOCOL, roots: ["/r"] }] })}\n`,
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
      { id: 0, ok: true, value: { version: SPACE_PROTOCOL, watches: false } },
      { id: 1, ok: true, value: [worktree("/p/a")] },
    ])
    expect(stopGtd).toHaveBeenCalledTimes(1)
    expect(stopActions).toHaveBeenCalledTimes(1)
  })

  it("kills its actions when interrupted before stdin ends, as by a signal", async () => {
    const stopActions = vi.fn()
    const space = Layer.succeed(SupervisorHost, { stopActions } as never)
    const fiber = Effect.runFork(
      runServeCommand(new PassThrough(), { write: () => true } as never).pipe(
        Effect.provide(space),
        Effect.provide(Layer.succeed(UiHost, {} as never)),
      ),
    )
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(stopActions).toHaveBeenCalledTimes(1)
  })
})

// The bundled space process, with its pitchfork adapter, on fake `pitchfork` and `mise`.
describe("the space process's services", () => {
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
    dir = realpathSync(mkdtempSync(join(tmpdir(), "gtd-space-services-")))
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
    // The machine the space process runs on: its `~/` is not the box's.
    process.env["HOME"] = home
  })

  afterEach(() => {
    process.env["PATH"] = env.PATH
    process.env["HOME"] = env.HOME
    rmSync(dir, { recursive: true, force: true })
  })

  /** The bundled space process after a `hello` with `services`; `request` answers one request. */
  const spaceProcess = async (services: SpaceServices) => {
    const input = new PassThrough()
    let output = ""
    const run = Effect.runPromise(
      runServeCommand(input, { write: (s: string) => (output += s) } as never).pipe(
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
    await request("hello", { version: SPACE_PROTOCOL, roots: [`${dir}/*`], services })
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
  const managed: SpaceServices = { projects: { demo: { template: "~/stacks/demo.toml" } } }

  it("attaches the template from the space machine's home to a new worktree, runs bench:setup and starts nothing", async () => {
    const space = await spaceProcess(managed)
    await space.request("services.up", "demo", feat)
    await space.close()
    expect(readFileSync(config(feat), "utf8")).toBe("[daemons.web]\nrun = 'serve'\n")
    expect(calls("pitchfork")).toContain(
      `config add ${config(feat)} --dir ${feat} --namespace demo-feat`,
    )
    expect(calls("pitchfork").filter((c) => c.startsWith("start"))).toEqual([])
    expect(calls("mise")).toContain("run bench:setup")
  })

  it("stops the unheld services when the drive ends", async () => {
    const space = await spaceProcess(managed)
    daemons([{ namespace: "demo-feat", name: "web", status: "running", url: null }])
    await space.request("services.idle", "demo", feat)
    await space.close()
    expect(calls("pitchfork")).toContain("stop demo-feat/web")
  })

  it("holds the services up past the end of a drive, and releases them", async () => {
    const space = await spaceProcess(managed)
    daemons([{ namespace: "demo-feat", name: "web", status: "running", url: null }])
    await space.request("services.hold", "demo", feat, true)
    expect(await space.request("services.held", "demo", feat)).toBe(true)
    await space.request("services.idle", "demo", feat)
    expect(calls("pitchfork")).toContain("start demo-feat/web")
    expect(calls("pitchfork").filter((c) => c.startsWith("stop"))).toEqual([])
    await space.request("services.hold", "demo", feat, false)
    expect(await space.request("services.held", "demo", feat)).toBe(false)
    await space.close()
  })

  it("runs bench:teardown and detaches the template on removal", async () => {
    const space = await spaceProcess(managed)
    await space.request("services.up", "demo", feat)
    const file = config(feat)
    await space.request("services.down", "demo", feat)
    await space.close()
    expect(calls("mise")).toContain("run bench:teardown")
    expect(calls("pitchfork")).toContain(`config remove ${file}`)
    expect(existsSync(file)).toBe(false)
  })

  it("links the services with the publicPort", async () => {
    const space = await spaceProcess({ ...managed, publicPort: 443 })
    daemons([
      {
        namespace: "demo-feat",
        name: "web",
        status: "running",
        url: "https://web.feat.demo.localhost:8443/",
      },
    ])
    const listed = await space.request("services.list", "demo", feat)
    await space.close()
    expect(listed).toEqual([
      { name: "web", url: "https://web.feat.demo.localhost/", running: true },
    ])
  })

  it("starts the whole stack at up for a project without a stack", async () => {
    const space = await spaceProcess({ projects: {} })
    await space.request("services.up", "demo", feat)
    await space.close()
    expect(calls("pitchfork")).toEqual(["start --local --quiet"])
  })
})
