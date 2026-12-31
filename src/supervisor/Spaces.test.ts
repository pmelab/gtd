import { describe, expect, it, vi } from "vitest"
import { AdapterError, type WorkspaceSettings } from "../workspace/index.js"
import type { UiHostOps } from "../ui/index.js"
import { HELLO_TIMEOUT_MS, servedWorkspace, REQUEST_TIMEOUT_MS, type SpaceLink } from "./Spaces.js"
import type { ServedSpace } from "./Machines.js"
import type { SpaceHello } from "./SpaceServer.js"

interface Request {
  readonly id: number
  readonly kind: string
  readonly args: unknown[]
}

class Link implements SpaceLink {
  readonly sent: Request[] = []
  closed = false
  private line: (text: string) => void = () => {}
  private ended: (reason: string) => void = () => {}
  constructor(
    readonly space: ServedSpace,
    private readonly answer: (request: Request, link: Link) => void,
  ) {}
  /** What reaches the space process: its ssh target, its command, or `box`. */
  get ssh(): string {
    return this.space.ssh ?? this.space.command?.join(" ") ?? "box"
  }
  send = (text: string): void => {
    const request = JSON.parse(text) as Request
    this.sent.push(request)
    this.answer(request, this)
  }
  listen = (line: (text: string) => void, ended: (reason: string) => void): void => {
    this.line = line
    this.ended = ended
  }
  close = (): void => void (this.closed = true)
  raw = (text: string): void => this.line(text)
  write = (message: unknown): void => this.line(JSON.stringify(message))
  reply = (id: number, value?: unknown): void => this.write({ id, ok: true, value })
  fail = (id: number, error: unknown): void => this.write({ id, ok: false, error })
  end = (reason = ""): void => this.ended(reason)
  kinds = (): string[] => this.sent.map((r) => r.kind)
  last = (): Request => this.sent.at(-1)!
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

const twoProjects: WorkspaceSettings = {
  machines: { mbp: { ssh: "me@mbp", rex: "mbp" } },
  spaces: { mbp: { machine: "mbp" } },
  projects: { remote: { space: "mbp" }, here: {} },
}

type Answer = (request: Request, link: Link) => void

/** Answers `hello`, and each kind in `values` with its value; holds anything else. */
const answering =
  (values: Readonly<Record<string, unknown>> = {}): Answer =>
  (request, link) => {
    if (request.kind === "hello") link.reply(request.id, {})
    else if (Object.hasOwn(values, request.kind)) link.reply(request.id, values[request.kind])
  }

const setup = (
  options: {
    readonly settings?: WorkspaceSettings
    readonly answer?: Answer
  } = {},
) => {
  const links: Link[] = []
  const timers: { ms: number; run: () => void; cancelled: boolean }[] = []
  const logs: string[] = []
  const served = servedWorkspace({
    settings: options.settings ?? twoProjects,
    root: "/ws",
    connect: (space) => {
      const link = new Link(space, options.answer ?? answering())
      links.push(link)
      return link
    },
    after: (ms, run) => {
      const timer = { ms, run, cancelled: false }
      timers.push(timer)
      return () => void (timer.cancelled = true)
    },
    log: (line) => void logs.push(line),
  })
  /** The timers that open a space again, without the deadlines of requests. */
  const retries = () =>
    timers.filter((t) => t.ms !== HELLO_TIMEOUT_MS && t.ms !== REQUEST_TIMEOUT_MS)
  /** The space processes of mbp, one per time it was opened. */
  const mbp = () => links.filter((l) => l.ssh === "me@mbp")
  /** The space process on the box. */
  const box = () => links.find((l) => l.ssh === "box")!
  return { served, links, timers, retries, logs, mbp, box }
}

/** `onMbp` answers on mbp's space process, `onBox` on the box's. */
const split =
  (onMbp: Answer, onBox: Answer): Answer =>
  (request, link) =>
    (link.ssh === "box" ? onBox : onMbp)(request, link)

const offline = (adapter: string, op: string) =>
  new AdapterError({ adapter, op, message: "space mbp is offline" })

describe("servedWorkspace", () => {
  it("starts one space process per space a project names, and one on the box without ssh", () => {
    const { served, links } = setup({
      settings: {
        machines: { mbp: { ssh: "me@mbp", rex: "mbp" }, mini: { rex: "mini" } },
        spaces: { work: { machine: "mbp" }, play: { machine: "mbp" }, toy: { machine: "mini" } },
        projects: { a: { space: "work" }, b: { space: "play" }, c: { space: "toy" }, d: {} },
      },
      answer: () => {},
    })
    expect(links.map((l) => l.ssh)).toEqual(["me@mbp", "me@mbp", "box", "box"])
    expect(served.banners().map((b) => b.message)).toEqual([
      "space work is offline: ssh me@mbp gtd workspace serve does not answer",
      "space play is offline: ssh me@mbp gtd workspace serve does not answer",
      "space toy is offline: gtd workspace serve does not answer",
      "space gtd:box is offline: gtd workspace serve does not answer",
    ])
  })

  it("starts the box's space process alone without spaces", () => {
    const { links } = setup({ settings: {}, answer: () => {} })
    expect(links.map((l) => l.ssh)).toEqual(["box"])
  })

  it("says hello with the default roots under the workspace root, then is online", async () => {
    const { served, links, logs, timers } = setup()
    await flush()
    expect(links.map((l) => l.ssh)).toEqual(["me@mbp", "box"])
    expect(timers.filter((t) => t.ms === HELLO_TIMEOUT_MS).map((t) => t.cancelled)).toEqual([
      true,
      true,
    ])

    expect(links[0]!.sent).toEqual([
      {
        id: 1,
        kind: "hello",
        args: [{ version: expect.any(Number), roots: ["/ws/*"], services: { projects: {} } }],
      },
    ])
    expect(links[1]!.sent[0]!.args).toEqual([
      { version: expect.any(Number), roots: ["/ws/*"], services: { projects: {} } },
    ])
    expect(logs).toEqual([])
    expect(served.banners()).toEqual([])
  })

  it("says hello with the space's roots when it has some", () => {
    const { links } = setup({
      settings: {
        machines: { mbp: { ssh: "me@mbp", rex: "mbp" } },
        spaces: { mbp: { machine: "mbp", roots: ["/src/*"] } },
        projects: { p: { space: "mbp" } },
      },
    })
    expect(links[0]!.sent[0]!.args).toEqual([
      { version: expect.any(Number), roots: ["/src/*"], services: { projects: {} } },
    ])
  })

  it("says hello with the workspace's services options and the stacks of the space's own projects", () => {
    const { links } = setup({
      settings: {
        ...twoProjects,
        services: { publicPort: 443, setupTask: "setup" },
        projects: {
          remote: { space: "mbp", services: { template: "~/stacks/remote.toml" }, kit: "~/stacks" },
          here: { services: {} },
          plain: {},
        },
      },
    })
    expect(links.map((l) => [l.ssh, (l.sent[0]!.args[0] as SpaceHello).services])).toEqual([
      [
        "me@mbp",
        {
          publicPort: 443,
          setupTask: "setup",
          projects: { remote: { template: "~/stacks/remote.toml", kit: "~/stacks" } },
        },
      ],
      ["box", { publicPort: 443, setupTask: "setup", projects: { here: {} } }],
    ])
  })

  it("shows a banner while the space has not answered hello", () => {
    const { served } = setup({ answer: split(() => {}, answering()) })
    expect(served.banners()).toContainEqual({
      kind: "spaceOffline",
      message: "space mbp is offline: ssh me@mbp gtd workspace serve does not answer",
    })
  })

  it("runs a machine's command instead of ssh, and names it in the banner", async () => {
    const command = ["socat", "-", "UNIX-CONNECT:/run/gtd/mbp.sock"]
    const { served, links } = setup({
      settings: {
        machines: { mbp: { command, rex: "mbp" } },
        spaces: { mbp: { machine: "mbp" } },
        projects: { remote: { space: "mbp" } },
      },
      answer: split(() => {}, answering()),
    })
    await flush()
    expect(links.map((l) => [l.space.command, l.kinds()])).toEqual([
      [command, ["hello"]],
      [undefined, ["hello"]],
    ])
    expect(served.banners()).toEqual([
      {
        kind: "spaceOffline",
        message: "space mbp is offline: socat - UNIX-CONNECT:/run/gtd/mbp.sock does not answer",
      },
    ])
  })

  it("logs the space's refusal of hello and closes its process", async () => {
    const { links, logs, served, timers } = setup({
      answer: split(
        (r, link) => link.fail(r.id, { message: "protocol version 1 is not this space's 2" }),
        answering(),
      ),
    })
    await flush()
    expect(timers.find((t) => t.ms === HELLO_TIMEOUT_MS)!.cancelled).toBe(true)
    expect(logs).toEqual(["space mbp: protocol version 1 is not this space's 2\n"])
    expect(links[0]!.closed).toBe(true)
    expect(served.banners()).toHaveLength(1)
  })

  it.each([
    ["worktrees.list", (h: Served) => h.worktrees.list("remote"), ["remote"]],
    ["worktrees.create", (h: Served) => h.worktrees.create!("remote", "b"), ["remote", "b"]],
    ["worktrees.switch", (h: Served) => h.worktrees.switch!("remote", "b"), ["remote", "b"]],
    ["worktrees.unpushed", (h: Served) => h.worktrees.unpushed!("remote", "b"), ["remote", "b"]],
    [
      "worktrees.claim",
      (h: Served) => h.worktrees.claim!("remote", "b", "f/k"),
      ["remote", "b", "f/k"],
    ],
    ["worktrees.own", (h: Served) => h.worktrees.own!("remote", "b"), ["remote", "b"]],
    ["worktrees.disown", (h: Served) => h.worktrees.disown!("remote", "b"), ["remote", "b"]],
    ["worktrees.branches", (h: Served) => h.worktrees.branches!("remote"), ["remote"]],
    ["worktrees.claims", (h: Served) => h.worktrees.claims!("remote"), ["remote"]],
    [
      "worktrees.remove",
      (h: Served) => h.worktrees.remove!("remote", "/h/w", { force: true }),
      ["remote", "/h/w", { force: true }],
    ],
    ["worktrees.refresh", (h: Served) => h.worktrees.refresh!("remote"), ["remote"]],
    ["services.list", (h: Served) => h.services.list("remote", "/h/w"), ["remote", "/h/w"]],
    ["services.up", (h: Served) => h.services.up("remote", "/h/w"), ["remote", "/h/w"]],
    ["services.down", (h: Served) => h.services.down("remote", "/h/w"), ["remote", "/h/w"]],
    ["services.idle", (h: Served) => h.services.idle!("remote", "/h/w"), ["remote", "/h/w"]],
    [
      "services.hold",
      (h: Served) => h.services.hold!("remote", "/h/w", true),
      ["remote", "/h/w", true],
    ],
    ["services.held", (h: Served) => h.services.held!("remote", "/h/w"), ["remote", "/h/w"]],
  ] as const)("asks the space for %s of a project on it", async (kind, run, args) => {
    const { served, links } = setup({
      answer: answering({ [kind]: "/h/answer" }),
    })
    await flush()
    await expect(run(served)).resolves.toBe("/h/answer")
    expect(links[0]!.last()).toEqual({ id: 2, kind, args })
  })

  it("runs a project without a space on the box's space process", async () => {
    const { served, links } = setup({
      answer: answering({ "worktrees.branches": ["main"], "services.up": null }),
    })
    await flush()
    await expect(served.worktrees.branches!("here")).resolves.toEqual(["main"])
    await expect(served.services.up("here", "/l/w")).resolves.toBeNull()
    expect(links[0]!.kinds()).toEqual(["hello"])
    expect(links[1]!.sent.slice(1)).toEqual([
      { id: 2, kind: "worktrees.branches", args: ["here"] },
      { id: 3, kind: "services.up", args: ["here", "/l/w"] },
    ])
  })

  it("lists each space's own projects, and the box's space the projects of no space", async () => {
    const { served } = setup({
      answer: split(
        answering({
          "worktrees.projects": [
            { id: "remote", path: "/h/remote" },
            { id: "stray", path: "/h/stray" },
          ],
        }),
        answering({
          "worktrees.projects": [
            { id: "here", path: "/l/here" },
            { id: "remote", path: "/l/remote" },
          ],
        }),
      ),
    })
    await expect(served.worktrees.projects()).resolves.toEqual([
      { id: "remote", path: "/h/remote" },
      { id: "here", path: "/l/here" },
    ])
  })

  it("lists the box's projects when a space ends before it is online", async () => {
    const { served, mbp, timers } = setup({
      answer: split(
        () => {},
        answering({ "worktrees.projects": [{ id: "here", path: "/l/here" }] }),
      ),
    })
    mbp()[0]!.end()
    expect(timers.find((t) => t.ms === HELLO_TIMEOUT_MS)!.cancelled).toBe(true)
    await expect(served.worktrees.projects()).resolves.toEqual([{ id: "here", path: "/l/here" }])
  })

  it("keeps the space's projects it listed while the space is offline", async () => {
    const { served, links } = setup({
      answer: answering({
        "worktrees.projects": [{ id: "remote", path: "/h/remote" }],
      }),
    })
    await served.worktrees.projects()
    links[0]!.end()
    await expect(served.worktrees.projects()).resolves.toEqual([
      { id: "remote", path: "/h/remote" },
    ])
  })

  describe("routes reads by the paths the space reported", () => {
    const routed = async (learn: (h: Served) => Promise<unknown>, path: string) => {
      const answer = answering({
        "worktrees.projects": [{ id: "remote", path: "/h/remote" }],
        "worktrees.list": [{ path: "/h/remote.x" }],
        "worktrees.create": "/h/remote.created",
        "worktrees.switch": "/h/remote.switched",
        readFile: "on space",
      })
      const { served } = setup({ answer })
      await flush()
      await learn(served)
      return served.reads.readFile(path)
    }

    it.each([
      ["projects", (h: Served) => h.worktrees.projects(), "/h/remote/.gtd/notes"],
      ["list", (h: Served) => h.worktrees.list("remote"), "/h/remote.x/.gtd/notes"],
      ["create", (h: Served) => h.worktrees.create!("remote", "b"), "/h/remote.created"],
      ["switch", (h: Served) => h.worktrees.switch!("remote", "b"), "/h/remote.switched/a"],
    ] as const)("learned from %s", async (_name, learn, path) => {
      await expect(routed(learn, path)).resolves.toBe("on space")
    })

    it("and not a sibling path that shares the prefix, which no space process serves", async () => {
      await expect(
        routed((h) => h.worktrees.list("remote"), "/h/remote.xy/notes"),
      ).resolves.toBeUndefined()
    })

    it.each([
      ["actions.list", (h: Served) => h.actions.list("/h/w/sub"), ["/h/w/sub"]],
      ["actions.argv", (h: Served) => h.actions.argv("/h/w", "a", {}), ["/h/w", "a", {}]],
      ["next", (h: Served) => h.reads.next("/h/w"), ["/h/w"]],
      ["branchHistory", (h: Served) => h.reads.branchHistory("/h/w"), ["/h/w"]],
      ["fingerprint", (h: Served) => h.reads.fingerprint("/h/w"), ["/h/w"]],
      ["oneShot", (h: Served) => h.reads.oneShot(["ls"], "/h/w"), [["ls"], "/h/w"]],
      ["readFile", (h: Served) => h.reads.readFile("/h/w/f"), ["/h/w/f"]],
    ] as const)("asks the space for %s", async (kind, run, args) => {
      const { served, links } = setup({
        answer: answering({
          "worktrees.list": [{ path: "/h/w" }],
          [kind]: "answer",
        }),
      })
      await flush()
      await served.worktrees.list("remote")
      await expect(run(served)).resolves.toBe("answer")
      expect(links[0]!.last()).toMatchObject({ kind, args })
    })

    it("to the space that reported the path", async () => {
      const { served, links } = setup({
        settings: {
          machines: { mbp: { ssh: "me@mbp", rex: "mbp" }, mini: { ssh: "me@mini", rex: "mini" } },
          spaces: { mbp: { machine: "mbp" }, mini: { machine: "mini" } },
          projects: { remote: { space: "mbp" }, other: { space: "mini" } },
        },
        answer: answering({
          "worktrees.list": [{ path: "/b/other" }],
          readFile: "x",
        }),
      })
      await flush()
      await served.worktrees.list("other")
      await served.reads.readFile("/b/other/f")
      expect(links.map((l) => [l.ssh, l.kinds()])).toEqual([
        ["me@mbp", ["hello"]],
        ["me@mini", ["hello", "worktrees.list", "readFile"]],
        ["box", ["hello"]],
      ])
    })
  })

  it("names a project's space as offline only while it is", async () => {
    const { served, links } = setup()
    await flush()
    expect(served.offlineSpace("remote")).toBeUndefined()
    links[0]!.end()
    expect(served.offlineSpace("remote")).toBe("mbp")
    expect(served.offlineSpace("here")).toBeUndefined()
  })

  describe("while the space is offline", () => {
    /** Online long enough to report `/h/w`, then gone. */
    const dropped = async () => {
      let up = true
      const answer = answering({ "worktrees.list": [{ path: "/h/w" }] })
      const h = setup({ answer: (r, link) => up && answer(r, link) })
      await flush()
      await h.served.worktrees.list("remote")
      h.links[0]!.end()
      up = false
      return h
    }

    it("fails an adapter call as that adapter's", async () => {
      const { served } = await dropped()
      await expect(served.worktrees.list("remote")).rejects.toEqual(offline("worktrees", "list"))
      await expect(served.actions.list("/h/w")).rejects.toEqual(offline("actions", "list"))
    })

    it("answers each read for the space", async () => {
      const { served } = await dropped()
      await expect(served.reads.next("/h/w")).resolves.toEqual({
        status: null,
        stdout: "",
        stderr: "",
        spawnError: "space mbp is offline",
      })
      await expect(served.reads.branchHistory("/h/w")).resolves.toMatchObject({
        spawnError: "space mbp is offline",
      })
      await expect(served.reads.oneShot(["ls"], "/h/w")).resolves.toEqual({
        status: 255,
        stdout: "",
        stderr: "space mbp is offline\n",
      })
      await expect(served.reads.fingerprint("/h/w")).resolves.toBe("space mbp is offline")
      await expect(served.reads.readFile("/h/w/f")).resolves.toBeUndefined()
    })

    it("sends nothing before the space answers hello again", async () => {
      const h = await dropped()
      h.retries()[0]!.run()
      const link = h.links[1]!
      await expect(h.served.worktrees.list("remote")).rejects.toEqual(offline("worktrees", "list"))
      h.served.reads.watchFile("/h/w/f", async () => {})
      expect(link.kinds()).toEqual(["hello"])
    })
  })

  it("fails a call with the space's failure", async () => {
    const { served, links, timers } = setup({
      answer: answering({ "worktrees.list": [{ path: "/h/w" }] }),
    })
    await flush()
    await served.worktrees.list("remote")
    const link = links[0]!
    const call = served.actions.list("/h/w")
    link.fail(link.last().id, {
      message: "no such action",
      adapter: "actions",
      op: "list",
    })
    await expect(call).rejects.toEqual(
      new AdapterError({
        adapter: "actions",
        op: "list",
        message: "no such action",
      }),
    )
    const other = served.actions.argv("/h/w", "a", {})
    link.fail(link.last().id, { message: "boom" })
    const error = await other.catch((e: unknown) => e)
    expect(error).toEqual(new Error("boom"))
    expect(error).not.toBeInstanceOf(AdapterError)
    expect(timers.filter((t) => t.ms === REQUEST_TIMEOUT_MS).map((t) => t.cancelled)).toEqual([
      true,
      true,
      true,
    ])
  })

  it("ignores a line that is not JSON and a reply nobody waits for", async () => {
    const { served, links } = setup({
      answer: answering({ "worktrees.list": [] }),
    })
    await flush()
    links[0]!.raw("{not json")
    links[0]!.write({
      id: null,
      ok: false,
      error: { message: "not a request" },
    })
    links[0]!.reply(99, "late")
    await expect(served.worktrees.list("remote")).resolves.toEqual([])
  })

  it("fails a call in flight when the space ends, and logs why", async () => {
    const { served, links, logs } = setup()
    await flush()
    const call = served.worktrees.list("remote")
    links[0]!.end("ssh exited 255")
    const error = await call.catch((e: unknown) => e)
    expect(error).toEqual(new Error("space mbp is offline"))
    expect(error).not.toBeInstanceOf(AdapterError)
    expect(logs).toEqual(["space mbp: offline: ssh exited 255\n"])
    expect(served.banners()).toHaveLength(1)
  })

  it("logs an end without a reason as plain offline", () => {
    const { mbp, logs } = setup({ answer: () => {} })
    mbp()[0]!.end()
    expect(logs).toEqual(["space mbp: offline\n"])
  })

  it("opens the space again, waiting twice as long each time up to a minute", async () => {
    const { mbp, retries } = setup({ answer: () => {} })
    for (let i = 0; i < 9; i++) {
      mbp()[i]!.end()
      retries()[i]!.run()
    }
    expect(retries().map((t) => t.ms)).toEqual([
      1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000,
    ])
    expect(mbp()).toHaveLength(10)
  })

  it("waits a second again once the space was online, and logs that it is", async () => {
    const { mbp, retries, logs } = setup()
    await flush()
    mbp()[0]!.end()
    retries()[0]!.run()
    await flush()
    mbp()[1]!.end()
    expect(retries().map((t) => t.ms)).toEqual([1000, 1000])
    expect(logs).toEqual(["space mbp: offline\n", "space mbp: online\n", "space mbp: offline\n"])
  })

  it("counts a space's end once when its process reports it twice", () => {
    const { links, retries, logs } = setup({ answer: () => {} })
    links[0]!.end("spawn ssh ENOENT")
    links[0]!.end("ssh exited null")
    expect(retries()).toHaveLength(1)
    expect(logs).toEqual(["space mbp: offline: spawn ssh ENOENT\n"])
  })

  it("closes every space process and opens none again", () => {
    const { served, links, retries } = setup({
      settings: {
        machines: { mbp: { ssh: "me@mbp", rex: "mbp" }, mini: { ssh: "me@mini", rex: "mini" } },
        spaces: { mbp: { machine: "mbp" }, mini: { machine: "mini" } },
        projects: { remote: { space: "mbp" }, other: { space: "mini" } },
      },
      answer: () => {},
    })
    links[0]!.end()
    served.close()
    expect(retries()[0]!.cancelled).toBe(true)
    expect(links.slice(1).map((l) => l.closed)).toEqual([true, true])
    links[1]!.end()
    expect(retries()).toHaveLength(1)
  })

  describe("watchFile", () => {
    const watching = async (answer: Answer) => {
      const h = setup({
        answer: (r, link) =>
          r.kind === "worktrees.list" ? link.reply(r.id, [{ path: "/h/w" }]) : answer(r, link),
      })
      await flush()
      await h.served.worktrees.list("remote")
      return h
    }

    it("watches a space's file on the space until stopped", async () => {
      const { served, links } = await watching(answering({ watchFile: null, unwatch: null }))
      const link = links[0]!
      const changed = vi.fn(async () => {})
      const stop = served.reads.watchFile("/h/w/.gtd/f", changed)
      expect(link.last()).toEqual({
        id: 3,
        kind: "watchFile",
        args: ["/h/w/.gtd/f"],
      })
      link.write({ id: 3, event: null })
      expect(changed).toHaveBeenCalledTimes(1)
      stop()
      expect(link.last()).toEqual({ id: 4, kind: "unwatch", args: [3] })
      stop()
      expect(link.sent).toHaveLength(4)
    })

    it("sends no unwatch for a watch the space refused", async () => {
      const { served, links } = await watching((r, link) =>
        r.kind === "hello" ? link.reply(r.id) : link.fail(r.id, { message: "no" }),
      )
      const stop = served.reads.watchFile("/h/w/f", async () => {})
      await flush()
      stop()
      expect(links[0]!.kinds()).toEqual(["hello", "worktrees.list", "watchFile"])
    })

    it("sends no unwatch to the next space process for a watch the last one ended", async () => {
      const { served, mbp, retries } = await watching(answering({ watchFile: null }))
      const stop = served.reads.watchFile("/h/w/f", async () => {})
      mbp()[0]!.end()
      retries()[0]!.run()
      await flush()
      stop()
      expect(mbp()[1]!.kinds()).toEqual(["hello"])
    })
  })

  describe("watch", () => {
    const watching = (
      answer: Answer = answering({ "worktrees.watch": null }),
      pollEvery?: "3s",
    ) => {
      const h = setup({
        answer,
        ...(pollEvery === undefined ? {} : { settings: { ...twoProjects, pollEvery } }),
      })
      const watch = h.served.worktrees.watch!()[Symbol.asyncIterator]()
      return { ...h, watch }
    }
    const subscription = (link: Link) => link.sent.find((r) => r.kind === "worktrees.watch")!

    it("passes the hints of every online space, and ends when one drops", async () => {
      const { links, watch } = watching()
      await flush()
      expect(subscription(links[0]!).args).toEqual([])
      links[1]!.write({ id: subscription(links[1]!).id, event: { project: "here" } })
      links[0]!.write({ id: subscription(links[0]!).id, event: { project: "remote" } })
      await expect(watch.next()).resolves.toEqual({ value: { project: "here" }, done: false })
      await expect(watch.next()).resolves.toEqual({ value: { project: "remote" }, done: false })
      links[0]!.end()
      await expect(watch.next()).resolves.toEqual({ value: undefined, done: true })
    })

    it("passes a hint for every project each poll for a space whose adapter does not watch", async () => {
      const answer = answering({ "worktrees.watch": null })
      const h = watching(
        split(answer, (r, link) =>
          r.kind === "hello" ? link.reply(r.id, { watches: false }) : answer(r, link),
        ),
        "3s",
      )
      await flush()
      expect(h.timers.filter((t) => t.ms === 3000)).toHaveLength(1)
      h.timers.find((t) => t.ms === 3000)!.run()
      await expect(h.watch.next()).resolves.toEqual({ value: {}, done: false })
      expect(h.timers.filter((t) => t.ms === 3000)).toHaveLength(2)
      await h.watch.return!()
      expect(h.timers.filter((t) => t.ms === 3000).at(-1)!.cancelled).toBe(true)
    })

    it("polls once for all spaces whose adapters do not watch", async () => {
      const answer = answering({ "worktrees.watch": null })
      const h = watching(
        (r, link) => (r.kind === "hello" ? link.reply(r.id, { watches: false }) : answer(r, link)),
        "3s",
      )
      await flush()
      expect(h.timers.filter((t) => t.ms === 3000)).toHaveLength(1)
    })

    it("polls for no space that is offline, though its adapter did not watch", async () => {
      const answer = answering({ "worktrees.watch": null })
      const h = setup({
        answer: split(
          (r, link) =>
            r.kind === "hello" ? link.reply(r.id, { watches: false }) : answer(r, link),
          answer,
        ),
        settings: { ...twoProjects, pollEvery: "3s" },
      })
      await flush()
      h.mbp()[0]!.end()
      h.served.worktrees.watch!()[Symbol.asyncIterator]()
      await flush()
      expect(h.timers.filter((t) => t.ms === 3000)).toEqual([])
    })

    it("polls for no space whose adapter watches", async () => {
      const h = watching(answering({ "worktrees.watch": null }), "3s")
      await flush()
      expect(h.timers.filter((t) => t.ms === 3000)).toEqual([])
    })

    it("ends when a space's own watch ends", async () => {
      const { links, watch } = watching()
      await flush()
      links[1]!.write({ id: subscription(links[1]!).id, event: null })
      await expect(watch.next()).resolves.toEqual({ value: undefined, done: true })
    })

    it("ends when a space refuses to watch", async () => {
      const { watch } = watching((r, link) =>
        r.kind === "hello" ? link.reply(r.id) : link.fail(r.id, { message: "no" }),
      )
      await expect(watch.next()).resolves.toEqual({ value: undefined, done: true })
    })

    it("goes on while a space stays offline, and ends when it comes online", async () => {
      let up = false
      const h = setup({
        answer: split(
          (r, link) => {
            if (up) link.reply(r.id)
          },
          answering({ "worktrees.watch": null }),
        ),
      })
      h.mbp()[0]!.end()
      const watch = h.served.worktrees.watch!()[Symbol.asyncIterator]()
      await flush()
      h.retries()[0]!.run()
      h.mbp()[1]!.end()
      await flush()
      const box = h.box()
      box.write({ id: subscription(box).id, event: { project: "here" } })
      await expect(watch.next()).resolves.toEqual({ value: { project: "here" }, done: false })
      up = true
      h.retries()[1]!.run()
      await expect(watch.next()).resolves.toEqual({ value: undefined, done: true })
    })

    it("stops every space's watch, once, when returned", async () => {
      const { links, watch } = watching(answering({ "worktrees.watch": null, unwatch: null }))
      await flush()
      await expect(watch.return!()).resolves.toEqual({ value: undefined, done: true })
      await flush()
      expect(links.map((l) => l.last().kind)).toEqual(["unwatch", "unwatch"])
      links[0]!.end()
      await flush()
      expect(links.map((l) => l.kinds().filter((k) => k === "unwatch").length)).toEqual([1, 1])
      await expect(watch.next()).resolves.toEqual({ value: undefined, done: true })
    })

    it("asks no space to watch once returned", async () => {
      const h = setup({ answer: () => {} })
      const watch = h.served.worktrees.watch!()[Symbol.asyncIterator]()
      await watch.return!()
      h.links[0]!.reply(1)
      await flush()
      expect(h.links[0]!.kinds()).toEqual(["hello"])
    })
  })

  describe("a space that never answers", () => {
    const hello = (h: ReturnType<typeof setup>) => h.timers.find((t) => t.ms === HELLO_TIMEOUT_MS)!

    const boxProjects = answering({ "worktrees.projects": [{ id: "here", path: "/l/here" }] })

    it("is offline after the hello deadline: the box's projects are listed, and it is opened again", async () => {
      const h = setup({ answer: split(() => {}, boxProjects) })
      const listing = h.served.worktrees.projects()
      hello(h).run()
      await expect(listing).resolves.toEqual([{ id: "here", path: "/l/here" }])
      expect(h.mbp()[0]!.closed).toBe(true)
      expect(h.logs).toEqual(["space mbp: offline: no answer to hello within 10s\n"])
      expect(h.served.banners()).toHaveLength(1)
      h.retries()[0]!.run()
      expect(h.mbp()[1]!.kinds()).toEqual(["hello"])
    })

    it("lists the box's projects once a space's projects take longer than the hello deadline", async () => {
      const h = setup({ answer: split(answering(), boxProjects) })
      await flush()
      const listing = h.served.worktrees.projects()
      await flush()
      h.timers
        .filter((t) => t.ms === HELLO_TIMEOUT_MS && !t.cancelled)
        .at(-1)!
        .run()
      await expect(listing).resolves.toEqual([{ id: "here", path: "/l/here" }])
    })

    it("fails a request at its deadline as its adapter's, and the deadline ends with the reply", async () => {
      const h = setup()
      await flush()
      const call = h.served.worktrees.list("remote")
      h.timers.find((t) => t.ms === REQUEST_TIMEOUT_MS)!.run()
      await expect(call).rejects.toEqual(
        new AdapterError({
          adapter: "worktrees",
          op: "list",
          message: "space mbp did not answer worktrees.list within 600s",
        }),
      )
      h.links[0]!.reply(h.links[0]!.last().id, [])
      const answered = h.served.worktrees.list("remote")
      h.links[0]!.reply(h.links[0]!.last().id, [])
      await expect(answered).resolves.toEqual([])
      expect(h.timers.at(-1)!.cancelled).toBe(true)
    })

    it("follows an action on the space past the deadline, until it ends", async () => {
      const h = setup({
        answer: answering({ "worktrees.list": [{ path: "/h/w" }] }),
      })
      await flush()
      await h.served.worktrees.list("remote")
      const deadlines = h.timers.filter((t) => t.ms === REQUEST_TIMEOUT_MS).length
      const action = h.served.reads.runAction(["make"], "/h/w", { A: "1" })
      expect(h.links[0]!.last()).toMatchObject({
        kind: "runAction",
        args: [["make"], "/h/w", { A: "1" }],
      })
      expect(h.timers.filter((t) => t.ms === REQUEST_TIMEOUT_MS)).toHaveLength(deadlines)
      h.links[0]!.reply(h.links[0]!.last().id, {
        status: 0,
        stdout: "",
        stderr: "",
      })
      await expect(action).resolves.toEqual({
        status: 0,
        stdout: "",
        stderr: "",
      })
    })
  })

  it("routes a path to the space of its deepest listed project, as paths nest across machines", async () => {
    const h = setup({
      settings: {
        machines: { a: { ssh: "me@a", rex: "a" }, b: { ssh: "me@b", rex: "b" } },
        spaces: { a: { machine: "a" }, b: { machine: "b" } },
        projects: { team: { space: "a" }, app: { space: "b" }, here: {} },
      },
      answer: (r, link) => {
        if (r.kind === "hello") link.reply(r.id)
        else if (r.kind === "worktrees.projects")
          link.reply(
            r.id,
            {
              "me@a": [{ id: "team", path: "/src/team" }],
              "me@b": [{ id: "app", path: "/src/team/app" }],
              box: [{ id: "here", path: "/src/team/app/here" }],
            }[link.ssh],
          )
        else if (r.kind === "readFile") link.reply(r.id, link.ssh)
      },
    })
    await flush()
    await h.served.worktrees.projects()
    await expect(h.served.reads.readFile("/src/team/app/x")).resolves.toBe("me@b")
    await expect(h.served.reads.readFile("/src/team/x")).resolves.toBe("me@a")
    await expect(h.served.reads.readFile("/src/team/app/here/x")).resolves.toBe("box")
  })

  describe("reloadRefusal", () => {
    it.each([
      ["the same spaces", twoProjects, undefined],
      [
        "another project without a space",
        { ...twoProjects, projects: { ...twoProjects.projects, more: {} } },
        undefined,
      ],
      ["a project moved here", { ...twoProjects, projects: { remote: {}, here: {} } }, "moved"],
      [
        "a project moved to a space",
        {
          ...twoProjects,
          projects: { remote: { space: "mbp" }, here: { space: "mbp" } },
        },
        "moved",
      ],
      [
        "another ssh target",
        { ...twoProjects, machines: { mbp: { ssh: "me@other", rex: "mbp" } } },
        "moved",
      ],
      [
        "a command instead of the ssh target",
        { ...twoProjects, machines: { mbp: { command: ["socat", "-", "UNIX:/s"], rex: "mbp" } } },
        "moved",
      ],
    ] as const)("with %s", (_name, next, refused) => {
      expect(setup().served.reloadRefusal(next as WorkspaceSettings)).toBe(
        refused === undefined
          ? undefined
          : "a change to a project's space takes a restart of gtd workspace",
      )
    })

    it("refuses nothing for the same projects on spaces in another order", () => {
      const settings: WorkspaceSettings = {
        ...twoProjects,
        projects: { a: { space: "mbp" }, b: { space: "mbp" } },
      }
      const { served } = setup({ settings })
      expect(
        served.reloadRefusal({
          ...settings,
          projects: { b: { space: "mbp" }, a: { space: "mbp" } },
        }),
      ).toBeUndefined()
    })

    it.each([
      ["a publicPort", { ...twoProjects, services: { publicPort: 443 } }],
      [
        "a project's stack",
        { ...twoProjects, projects: { ...twoProjects.projects, here: { services: {} } } },
      ],
    ] as const)("refuses a change of %s, which the space processes got in hello", (_name, next) => {
      expect(setup().served.reloadRefusal(next as WorkspaceSettings)).toBe(
        "a change to the services options takes a restart of gtd workspace",
      )
    })

    it("refuses a first space when none had one", () => {
      const { served } = setup({ settings: { projects: { here: {} } } })
      expect(served.reloadRefusal(twoProjects)).toBe(
        "a change to a project's space takes a restart of gtd workspace",
      )
    })
  })

  describe("a worktree that is only on the space", () => {
    const onSpace = async () => {
      const h = setup({
        answer: answering({
          "worktrees.list": [{ path: "/h/w" }],
          oneShot: { status: 0, stdout: "on space", stderr: "" },
          signal: { status: 0, stdout: "written", stderr: "" },
          "ui.run": { status: 0, stdout: "on space", stderr: "" },
          "ui.headSha": "abc",
          "ui.readLocalGtdVersion": "1.0.0",
          "ui.readFile": { kind: "content", content: "on space" },
          "ui.readMedia": { size: 1, base64: "eA==" },
          "ui.writeFile": null,
        }),
      })
      await flush()
      await h.served.worktrees.list("remote")
      return h
    }
    const nowhere = async (): Promise<never> => {
      throw new Error("not on this machine")
    }

    it("refuses a command in a path no space process serves", async () => {
      const { served, links } = await onSpace()
      await expect(served.exec(["git", "log"], "/elsewhere")).rejects.toEqual(
        new Error("no space process serves /elsewhere"),
      )
      expect(links.map((l) => l.kinds().includes("oneShot"))).toEqual([false, false])
    })

    it("runs its commands on the space", async () => {
      const { served, links } = await onSpace()
      await expect(served.exec(["git", "log"], "/h/w")).resolves.toMatchObject({
        stdout: "on space",
      })
      expect(links[0]!.last()).toMatchObject({
        kind: "oneShot",
        args: [["git", "log"], "/h/w"],
      })
    })

    it("gets its signal on the space, the data with it", async () => {
      const { served, links } = await onSpace()
      const delivery = { kind: "person", data: { note: "go" } }
      await expect(served.signal("/h/w", delivery)).resolves.toMatchObject({
        stdout: "written",
      })
      expect(links[0]!.last()).toMatchObject({
        kind: "signal",
        args: ["/h/w", delivery],
      })
    })

    it("serves its gate page's reads and writes from the space", async () => {
      const { served, links } = await onSpace()
      const here = {
        run: nowhere,
        headSha: nowhere,
        readLocalGtdVersion: nowhere,
        readFile: nowhere,
        readMedia: nowhere,
        writeFile: nowhere,
        isPidAlive: () => true,
      } as unknown as UiHostOps
      const ui = served.ui(here)
      await expect(ui.run("/h/w", "gtd next --json")).resolves.toMatchObject({
        stdout: "on space",
      })
      await expect(ui.headSha("/h/w")).resolves.toBe("abc")
      await expect(ui.readLocalGtdVersion("/h/w")).resolves.toBe("1.0.0")
      await expect(ui.readFile("/h/w/.gtd/f")).resolves.toEqual({
        kind: "content",
        content: "on space",
      })
      await expect(ui.readMedia("/h/w", "a.png", 0, 1)).resolves.toEqual({
        size: 1,
        base64: "eA==",
      })
      await ui.writeFile("/h/w/.gtd/f", "x")
      expect(ui.isPidAlive).toBe(here.isPidAlive)
      expect(links[0]!.kinds().slice(2)).toEqual([
        "ui.run",
        "ui.headSha",
        "ui.readLocalGtdVersion",
        "ui.readFile",
        "ui.readMedia",
        "ui.writeFile",
      ])
    })

    it("reads its gate page as a failed read while the space is offline", async () => {
      const { served, links } = await onSpace()
      links[0]!.end()
      const ui = served.ui({} as UiHostOps)
      await expect(ui.run("/h/w", "gtd next --json")).resolves.toMatchObject({
        spawnError: "space mbp is offline",
      })
      await expect(ui.headSha("/h/w")).resolves.toBeUndefined()
      await expect(ui.readMedia("/h/w", "a.png", 0, 1)).resolves.toBeUndefined()
      await expect(ui.readFile("/h/w/f")).resolves.toEqual({
        kind: "unreadable",
      })
    })
  })
})

type Served = ReturnType<typeof servedWorkspace>
