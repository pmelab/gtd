import { describe, expect, it, vi } from "vitest"
import { AdapterError, type WorkspaceSettings } from "../workspace/index.js"
import type { UiHostOps } from "../ui/index.js"
import { HELLO_TIMEOUT_MS, hostedWorkspace, REQUEST_TIMEOUT_MS, type HostLink } from "./Hosts.js"
import type { ServedHost } from "./Machines.js"
import type { HostHello } from "./HostServer.js"

interface Request {
  readonly id: number
  readonly kind: string
  readonly args: unknown[]
}

class Link implements HostLink {
  readonly sent: Request[] = []
  closed = false
  private line: (text: string) => void = () => {}
  private ended: (reason: string) => void = () => {}
  constructor(
    readonly host: ServedHost,
    private readonly answer: (request: Request, link: Link) => void,
  ) {}
  /** What reaches the host process: its ssh target, its command, or `box`. */
  get ssh(): string {
    return this.host.ssh ?? this.host.command?.join(" ") ?? "box"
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
  hosts: { mbp: { machine: "mbp" } },
  projects: { remote: { host: "mbp" }, here: {} },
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
  const hosted = hostedWorkspace({
    settings: options.settings ?? twoProjects,
    root: "/ws",
    connect: (host) => {
      const link = new Link(host, options.answer ?? answering())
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
  /** The timers that open a host again, without the deadlines of requests. */
  const retries = () =>
    timers.filter((t) => t.ms !== HELLO_TIMEOUT_MS && t.ms !== REQUEST_TIMEOUT_MS)
  /** The host processes of mbp, one per time it was opened. */
  const mbp = () => links.filter((l) => l.ssh === "me@mbp")
  /** The host process on the box. */
  const box = () => links.find((l) => l.ssh === "box")!
  return { hosted, links, timers, retries, logs, mbp, box }
}

/** `onMbp` answers on mbp's host process, `onBox` on the box's. */
const split =
  (onMbp: Answer, onBox: Answer): Answer =>
  (request, link) =>
    (link.ssh === "box" ? onBox : onMbp)(request, link)

const offline = (adapter: string, op: string) =>
  new AdapterError({ adapter, op, message: "host mbp is offline" })

describe("hostedWorkspace", () => {
  it("starts one host process per host a project names, and one on the box without ssh", () => {
    const { hosted, links } = setup({
      settings: {
        machines: { mbp: { ssh: "me@mbp", rex: "mbp" }, mini: { rex: "mini" } },
        hosts: { work: { machine: "mbp" }, play: { machine: "mbp" }, toy: { machine: "mini" } },
        projects: { a: { host: "work" }, b: { host: "play" }, c: { host: "toy" }, d: {} },
      },
      answer: () => {},
    })
    expect(links.map((l) => l.ssh)).toEqual(["me@mbp", "me@mbp", "box", "box"])
    expect(hosted.banners().map((b) => b.message)).toEqual([
      "host work is offline: ssh me@mbp gtd workspace host does not answer",
      "host play is offline: ssh me@mbp gtd workspace host does not answer",
      "host toy is offline: gtd workspace host does not answer",
      "host gtd:box is offline: gtd workspace host does not answer",
    ])
  })

  it("starts the box's host process alone without hosts", () => {
    const { links } = setup({ settings: {}, answer: () => {} })
    expect(links.map((l) => l.ssh)).toEqual(["box"])
  })

  it("says hello with the default roots under the workspace root, then is online", async () => {
    const { hosted, links, logs, timers } = setup()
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
    expect(hosted.banners()).toEqual([])
  })

  it("says hello with the host's roots when it has some", () => {
    const { links } = setup({
      settings: {
        machines: { mbp: { ssh: "me@mbp", rex: "mbp" } },
        hosts: { mbp: { machine: "mbp", roots: ["/src/*"] } },
        projects: { p: { host: "mbp" } },
      },
    })
    expect(links[0]!.sent[0]!.args).toEqual([
      { version: expect.any(Number), roots: ["/src/*"], services: { projects: {} } },
    ])
  })

  it("says hello with the workspace's services options and the stacks of the host's own projects", () => {
    const { links } = setup({
      settings: {
        ...twoProjects,
        services: { publicPort: 443, setupTask: "setup" },
        projects: {
          remote: { host: "mbp", services: { template: "~/stacks/remote.toml" } },
          here: { services: {} },
          plain: {},
        },
      },
    })
    expect(links.map((l) => [l.ssh, (l.sent[0]!.args[0] as HostHello).services])).toEqual([
      [
        "me@mbp",
        {
          publicPort: 443,
          setupTask: "setup",
          projects: { remote: { template: "~/stacks/remote.toml" } },
        },
      ],
      ["box", { publicPort: 443, setupTask: "setup", projects: { here: {} } }],
    ])
  })

  it("shows a banner while the host has not answered hello", () => {
    const { hosted } = setup({ answer: split(() => {}, answering()) })
    expect(hosted.banners()).toContainEqual({
      kind: "hostOffline",
      message: "host mbp is offline: ssh me@mbp gtd workspace host does not answer",
    })
  })

  it("runs a machine's command instead of ssh, and names it in the banner", async () => {
    const command = ["socat", "-", "UNIX-CONNECT:/run/gtd/mbp.sock"]
    const { hosted, links } = setup({
      settings: {
        machines: { mbp: { command, rex: "mbp" } },
        hosts: { mbp: { machine: "mbp" } },
        projects: { remote: { host: "mbp" } },
      },
      answer: split(() => {}, answering()),
    })
    await flush()
    expect(links.map((l) => [l.host.command, l.kinds()])).toEqual([
      [command, ["hello"]],
      [undefined, ["hello"]],
    ])
    expect(hosted.banners()).toEqual([
      {
        kind: "hostOffline",
        message: "host mbp is offline: socat - UNIX-CONNECT:/run/gtd/mbp.sock does not answer",
      },
    ])
  })

  it("logs the host's refusal of hello and closes its process", async () => {
    const { links, logs, hosted, timers } = setup({
      answer: split(
        (r, link) => link.fail(r.id, { message: "protocol version 1 is not this host's 2" }),
        answering(),
      ),
    })
    await flush()
    expect(timers.find((t) => t.ms === HELLO_TIMEOUT_MS)!.cancelled).toBe(true)
    expect(logs).toEqual(["host mbp: protocol version 1 is not this host's 2\n"])
    expect(links[0]!.closed).toBe(true)
    expect(hosted.banners()).toHaveLength(1)
  })

  it.each([
    ["worktrees.list", (h: Hosted) => h.worktrees.list("remote"), ["remote"]],
    ["worktrees.create", (h: Hosted) => h.worktrees.create!("remote", "b"), ["remote", "b"]],
    ["worktrees.switch", (h: Hosted) => h.worktrees.switch!("remote", "b"), ["remote", "b"]],
    ["worktrees.unpushed", (h: Hosted) => h.worktrees.unpushed!("remote", "b"), ["remote", "b"]],
    [
      "worktrees.claim",
      (h: Hosted) => h.worktrees.claim!("remote", "b", "f/k"),
      ["remote", "b", "f/k"],
    ],
    ["worktrees.own", (h: Hosted) => h.worktrees.own!("remote", "b"), ["remote", "b"]],
    ["worktrees.disown", (h: Hosted) => h.worktrees.disown!("remote", "b"), ["remote", "b"]],
    ["worktrees.branches", (h: Hosted) => h.worktrees.branches!("remote"), ["remote"]],
    ["worktrees.claims", (h: Hosted) => h.worktrees.claims!("remote"), ["remote"]],
    [
      "worktrees.remove",
      (h: Hosted) => h.worktrees.remove!("remote", "/h/w", { force: true }),
      ["remote", "/h/w", { force: true }],
    ],
    ["worktrees.refresh", (h: Hosted) => h.worktrees.refresh!("remote"), ["remote"]],
    ["services.list", (h: Hosted) => h.services.list("remote", "/h/w"), ["remote", "/h/w"]],
    ["services.up", (h: Hosted) => h.services.up("remote", "/h/w"), ["remote", "/h/w"]],
    ["services.down", (h: Hosted) => h.services.down("remote", "/h/w"), ["remote", "/h/w"]],
    ["services.idle", (h: Hosted) => h.services.idle!("remote", "/h/w"), ["remote", "/h/w"]],
    [
      "services.hold",
      (h: Hosted) => h.services.hold!("remote", "/h/w", true),
      ["remote", "/h/w", true],
    ],
    ["services.held", (h: Hosted) => h.services.held!("remote", "/h/w"), ["remote", "/h/w"]],
  ] as const)("asks the host for %s of a project on it", async (kind, run, args) => {
    const { hosted, links } = setup({
      answer: answering({ [kind]: "/h/answer" }),
    })
    await flush()
    await expect(run(hosted)).resolves.toBe("/h/answer")
    expect(links[0]!.last()).toEqual({ id: 2, kind, args })
  })

  it("runs a project without a host on the box's host process", async () => {
    const { hosted, links } = setup({
      answer: answering({ "worktrees.branches": ["main"], "services.up": null }),
    })
    await flush()
    await expect(hosted.worktrees.branches!("here")).resolves.toEqual(["main"])
    await expect(hosted.services.up("here", "/l/w")).resolves.toBeNull()
    expect(links[0]!.kinds()).toEqual(["hello"])
    expect(links[1]!.sent.slice(1)).toEqual([
      { id: 2, kind: "worktrees.branches", args: ["here"] },
      { id: 3, kind: "services.up", args: ["here", "/l/w"] },
    ])
  })

  it("lists each host's own projects, and the box's host the projects of no host", async () => {
    const { hosted } = setup({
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
    await expect(hosted.worktrees.projects()).resolves.toEqual([
      { id: "remote", path: "/h/remote" },
      { id: "here", path: "/l/here" },
    ])
  })

  it("lists the box's projects when a host ends before it is online", async () => {
    const { hosted, mbp, timers } = setup({
      answer: split(
        () => {},
        answering({ "worktrees.projects": [{ id: "here", path: "/l/here" }] }),
      ),
    })
    mbp()[0]!.end()
    expect(timers.find((t) => t.ms === HELLO_TIMEOUT_MS)!.cancelled).toBe(true)
    await expect(hosted.worktrees.projects()).resolves.toEqual([{ id: "here", path: "/l/here" }])
  })

  it("keeps the host's projects it listed while the host is offline", async () => {
    const { hosted, links } = setup({
      answer: answering({
        "worktrees.projects": [{ id: "remote", path: "/h/remote" }],
      }),
    })
    await hosted.worktrees.projects()
    links[0]!.end()
    await expect(hosted.worktrees.projects()).resolves.toEqual([
      { id: "remote", path: "/h/remote" },
    ])
  })

  describe("routes reads by the paths the host reported", () => {
    const routed = async (learn: (h: Hosted) => Promise<unknown>, path: string) => {
      const answer = answering({
        "worktrees.projects": [{ id: "remote", path: "/h/remote" }],
        "worktrees.list": [{ path: "/h/remote.x" }],
        "worktrees.create": "/h/remote.created",
        "worktrees.switch": "/h/remote.switched",
        readFile: "on host",
      })
      const { hosted } = setup({ answer })
      await flush()
      await learn(hosted)
      return hosted.reads.readFile(path)
    }

    it.each([
      ["projects", (h: Hosted) => h.worktrees.projects(), "/h/remote/.gtd/notes"],
      ["list", (h: Hosted) => h.worktrees.list("remote"), "/h/remote.x/.gtd/notes"],
      ["create", (h: Hosted) => h.worktrees.create!("remote", "b"), "/h/remote.created"],
      ["switch", (h: Hosted) => h.worktrees.switch!("remote", "b"), "/h/remote.switched/a"],
    ] as const)("learned from %s", async (_name, learn, path) => {
      await expect(routed(learn, path)).resolves.toBe("on host")
    })

    it("and not a sibling path that shares the prefix, which no host process serves", async () => {
      await expect(
        routed((h) => h.worktrees.list("remote"), "/h/remote.xy/notes"),
      ).resolves.toBeUndefined()
    })

    it.each([
      ["actions.list", (h: Hosted) => h.actions.list("/h/w/sub"), ["/h/w/sub"]],
      ["actions.argv", (h: Hosted) => h.actions.argv("/h/w", "a", {}), ["/h/w", "a", {}]],
      ["next", (h: Hosted) => h.reads.next("/h/w"), ["/h/w"]],
      ["branchHistory", (h: Hosted) => h.reads.branchHistory("/h/w"), ["/h/w"]],
      ["fingerprint", (h: Hosted) => h.reads.fingerprint("/h/w"), ["/h/w"]],
      ["oneShot", (h: Hosted) => h.reads.oneShot(["ls"], "/h/w"), [["ls"], "/h/w"]],
      ["readFile", (h: Hosted) => h.reads.readFile("/h/w/f"), ["/h/w/f"]],
    ] as const)("asks the host for %s", async (kind, run, args) => {
      const { hosted, links } = setup({
        answer: answering({
          "worktrees.list": [{ path: "/h/w" }],
          [kind]: "answer",
        }),
      })
      await flush()
      await hosted.worktrees.list("remote")
      await expect(run(hosted)).resolves.toBe("answer")
      expect(links[0]!.last()).toMatchObject({ kind, args })
    })

    it("to the host that reported the path", async () => {
      const { hosted, links } = setup({
        settings: {
          machines: { mbp: { ssh: "me@mbp", rex: "mbp" }, mini: { ssh: "me@mini", rex: "mini" } },
          hosts: { mbp: { machine: "mbp" }, mini: { machine: "mini" } },
          projects: { remote: { host: "mbp" }, other: { host: "mini" } },
        },
        answer: answering({
          "worktrees.list": [{ path: "/b/other" }],
          readFile: "x",
        }),
      })
      await flush()
      await hosted.worktrees.list("other")
      await hosted.reads.readFile("/b/other/f")
      expect(links.map((l) => [l.ssh, l.kinds()])).toEqual([
        ["me@mbp", ["hello"]],
        ["me@mini", ["hello", "worktrees.list", "readFile"]],
        ["box", ["hello"]],
      ])
    })
  })

  it("names a project's host as offline only while it is", async () => {
    const { hosted, links } = setup()
    await flush()
    expect(hosted.offlineHost("remote")).toBeUndefined()
    links[0]!.end()
    expect(hosted.offlineHost("remote")).toBe("mbp")
    expect(hosted.offlineHost("here")).toBeUndefined()
  })

  describe("while the host is offline", () => {
    /** Online long enough to report `/h/w`, then gone. */
    const dropped = async () => {
      let up = true
      const answer = answering({ "worktrees.list": [{ path: "/h/w" }] })
      const h = setup({ answer: (r, link) => up && answer(r, link) })
      await flush()
      await h.hosted.worktrees.list("remote")
      h.links[0]!.end()
      up = false
      return h
    }

    it("fails an adapter call as that adapter's", async () => {
      const { hosted } = await dropped()
      await expect(hosted.worktrees.list("remote")).rejects.toEqual(offline("worktrees", "list"))
      await expect(hosted.actions.list("/h/w")).rejects.toEqual(offline("actions", "list"))
    })

    it("answers each read for the host", async () => {
      const { hosted } = await dropped()
      await expect(hosted.reads.next("/h/w")).resolves.toEqual({
        status: null,
        stdout: "",
        stderr: "",
        spawnError: "host mbp is offline",
      })
      await expect(hosted.reads.branchHistory("/h/w")).resolves.toMatchObject({
        spawnError: "host mbp is offline",
      })
      await expect(hosted.reads.oneShot(["ls"], "/h/w")).resolves.toEqual({
        status: 255,
        stdout: "",
        stderr: "host mbp is offline\n",
      })
      await expect(hosted.reads.fingerprint("/h/w")).resolves.toBe("host mbp is offline")
      await expect(hosted.reads.readFile("/h/w/f")).resolves.toBeUndefined()
    })

    it("sends nothing before the host answers hello again", async () => {
      const h = await dropped()
      h.retries()[0]!.run()
      const link = h.links[1]!
      await expect(h.hosted.worktrees.list("remote")).rejects.toEqual(offline("worktrees", "list"))
      h.hosted.reads.watchFile("/h/w/f", async () => {})
      expect(link.kinds()).toEqual(["hello"])
    })
  })

  it("fails a call with the host's failure", async () => {
    const { hosted, links, timers } = setup({
      answer: answering({ "worktrees.list": [{ path: "/h/w" }] }),
    })
    await flush()
    await hosted.worktrees.list("remote")
    const link = links[0]!
    const call = hosted.actions.list("/h/w")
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
    const other = hosted.actions.argv("/h/w", "a", {})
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
    const { hosted, links } = setup({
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
    await expect(hosted.worktrees.list("remote")).resolves.toEqual([])
  })

  it("fails a call in flight when the host ends, and logs why", async () => {
    const { hosted, links, logs } = setup()
    await flush()
    const call = hosted.worktrees.list("remote")
    links[0]!.end("ssh exited 255")
    const error = await call.catch((e: unknown) => e)
    expect(error).toEqual(new Error("host mbp is offline"))
    expect(error).not.toBeInstanceOf(AdapterError)
    expect(logs).toEqual(["host mbp: offline: ssh exited 255\n"])
    expect(hosted.banners()).toHaveLength(1)
  })

  it("logs an end without a reason as plain offline", () => {
    const { mbp, logs } = setup({ answer: () => {} })
    mbp()[0]!.end()
    expect(logs).toEqual(["host mbp: offline\n"])
  })

  it("opens the host again, waiting twice as long each time up to a minute", async () => {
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

  it("waits a second again once the host was online, and logs that it is", async () => {
    const { mbp, retries, logs } = setup()
    await flush()
    mbp()[0]!.end()
    retries()[0]!.run()
    await flush()
    mbp()[1]!.end()
    expect(retries().map((t) => t.ms)).toEqual([1000, 1000])
    expect(logs).toEqual(["host mbp: offline\n", "host mbp: online\n", "host mbp: offline\n"])
  })

  it("counts a host's end once when its process reports it twice", () => {
    const { links, retries, logs } = setup({ answer: () => {} })
    links[0]!.end("spawn ssh ENOENT")
    links[0]!.end("ssh exited null")
    expect(retries()).toHaveLength(1)
    expect(logs).toEqual(["host mbp: offline: spawn ssh ENOENT\n"])
  })

  it("closes every host process and opens none again", () => {
    const { hosted, links, retries } = setup({
      settings: {
        machines: { mbp: { ssh: "me@mbp", rex: "mbp" }, mini: { ssh: "me@mini", rex: "mini" } },
        hosts: { mbp: { machine: "mbp" }, mini: { machine: "mini" } },
        projects: { remote: { host: "mbp" }, other: { host: "mini" } },
      },
      answer: () => {},
    })
    links[0]!.end()
    hosted.close()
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
      await h.hosted.worktrees.list("remote")
      return h
    }

    it("watches a host's file on the host until stopped", async () => {
      const { hosted, links } = await watching(answering({ watchFile: null, unwatch: null }))
      const link = links[0]!
      const changed = vi.fn(async () => {})
      const stop = hosted.reads.watchFile("/h/w/.gtd/f", changed)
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

    it("sends no unwatch for a watch the host refused", async () => {
      const { hosted, links } = await watching((r, link) =>
        r.kind === "hello" ? link.reply(r.id) : link.fail(r.id, { message: "no" }),
      )
      const stop = hosted.reads.watchFile("/h/w/f", async () => {})
      await flush()
      stop()
      expect(links[0]!.kinds()).toEqual(["hello", "worktrees.list", "watchFile"])
    })

    it("sends no unwatch to the next host process for a watch the last one ended", async () => {
      const { hosted, mbp, retries } = await watching(answering({ watchFile: null }))
      const stop = hosted.reads.watchFile("/h/w/f", async () => {})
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
      const watch = h.hosted.worktrees.watch!()[Symbol.asyncIterator]()
      return { ...h, watch }
    }
    const subscription = (link: Link) => link.sent.find((r) => r.kind === "worktrees.watch")!

    it("passes the hints of every online host, and ends when one drops", async () => {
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

    it("passes a hint for every project each poll for a host whose adapter does not watch", async () => {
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

    it("polls once for all hosts whose adapters do not watch", async () => {
      const answer = answering({ "worktrees.watch": null })
      const h = watching(
        (r, link) => (r.kind === "hello" ? link.reply(r.id, { watches: false }) : answer(r, link)),
        "3s",
      )
      await flush()
      expect(h.timers.filter((t) => t.ms === 3000)).toHaveLength(1)
    })

    it("polls for no host that is offline, though its adapter did not watch", async () => {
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
      h.hosted.worktrees.watch!()[Symbol.asyncIterator]()
      await flush()
      expect(h.timers.filter((t) => t.ms === 3000)).toEqual([])
    })

    it("polls for no host whose adapter watches", async () => {
      const h = watching(answering({ "worktrees.watch": null }), "3s")
      await flush()
      expect(h.timers.filter((t) => t.ms === 3000)).toEqual([])
    })

    it("ends when a host's own watch ends", async () => {
      const { links, watch } = watching()
      await flush()
      links[1]!.write({ id: subscription(links[1]!).id, event: null })
      await expect(watch.next()).resolves.toEqual({ value: undefined, done: true })
    })

    it("ends when a host refuses to watch", async () => {
      const { watch } = watching((r, link) =>
        r.kind === "hello" ? link.reply(r.id) : link.fail(r.id, { message: "no" }),
      )
      await expect(watch.next()).resolves.toEqual({ value: undefined, done: true })
    })

    it("goes on while a host stays offline, and ends when it comes online", async () => {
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
      const watch = h.hosted.worktrees.watch!()[Symbol.asyncIterator]()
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

    it("stops every host's watch, once, when returned", async () => {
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

    it("asks no host to watch once returned", async () => {
      const h = setup({ answer: () => {} })
      const watch = h.hosted.worktrees.watch!()[Symbol.asyncIterator]()
      await watch.return!()
      h.links[0]!.reply(1)
      await flush()
      expect(h.links[0]!.kinds()).toEqual(["hello"])
    })
  })

  describe("a host that never answers", () => {
    const hello = (h: ReturnType<typeof setup>) => h.timers.find((t) => t.ms === HELLO_TIMEOUT_MS)!

    const boxProjects = answering({ "worktrees.projects": [{ id: "here", path: "/l/here" }] })

    it("is offline after the hello deadline: the box's projects are listed, and it is opened again", async () => {
      const h = setup({ answer: split(() => {}, boxProjects) })
      const listing = h.hosted.worktrees.projects()
      hello(h).run()
      await expect(listing).resolves.toEqual([{ id: "here", path: "/l/here" }])
      expect(h.mbp()[0]!.closed).toBe(true)
      expect(h.logs).toEqual(["host mbp: offline: no answer to hello within 10s\n"])
      expect(h.hosted.banners()).toHaveLength(1)
      h.retries()[0]!.run()
      expect(h.mbp()[1]!.kinds()).toEqual(["hello"])
    })

    it("lists the box's projects once a host's projects take longer than the hello deadline", async () => {
      const h = setup({ answer: split(answering(), boxProjects) })
      await flush()
      const listing = h.hosted.worktrees.projects()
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
      const call = h.hosted.worktrees.list("remote")
      h.timers.find((t) => t.ms === REQUEST_TIMEOUT_MS)!.run()
      await expect(call).rejects.toEqual(
        new AdapterError({
          adapter: "worktrees",
          op: "list",
          message: "host mbp did not answer worktrees.list within 600s",
        }),
      )
      h.links[0]!.reply(h.links[0]!.last().id, [])
      const answered = h.hosted.worktrees.list("remote")
      h.links[0]!.reply(h.links[0]!.last().id, [])
      await expect(answered).resolves.toEqual([])
      expect(h.timers.at(-1)!.cancelled).toBe(true)
    })

    it("follows an action on the host past the deadline, until it ends", async () => {
      const h = setup({
        answer: answering({ "worktrees.list": [{ path: "/h/w" }] }),
      })
      await flush()
      await h.hosted.worktrees.list("remote")
      const deadlines = h.timers.filter((t) => t.ms === REQUEST_TIMEOUT_MS).length
      const action = h.hosted.reads.runAction(["make"], "/h/w", { A: "1" })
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

  it("routes a path to the host of its deepest listed project, as paths nest across machines", async () => {
    const h = setup({
      settings: {
        machines: { a: { ssh: "me@a", rex: "a" }, b: { ssh: "me@b", rex: "b" } },
        hosts: { a: { machine: "a" }, b: { machine: "b" } },
        projects: { team: { host: "a" }, app: { host: "b" }, here: {} },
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
    await h.hosted.worktrees.projects()
    await expect(h.hosted.reads.readFile("/src/team/app/x")).resolves.toBe("me@b")
    await expect(h.hosted.reads.readFile("/src/team/x")).resolves.toBe("me@a")
    await expect(h.hosted.reads.readFile("/src/team/app/here/x")).resolves.toBe("box")
  })

  describe("reloadRefusal", () => {
    it.each([
      ["the same hosts", twoProjects, undefined],
      [
        "another project without a host",
        { ...twoProjects, projects: { ...twoProjects.projects, more: {} } },
        undefined,
      ],
      ["a project moved here", { ...twoProjects, projects: { remote: {}, here: {} } }, "moved"],
      [
        "a project moved to a host",
        {
          ...twoProjects,
          projects: { remote: { host: "mbp" }, here: { host: "mbp" } },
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
      expect(setup().hosted.reloadRefusal(next as WorkspaceSettings)).toBe(
        refused === undefined
          ? undefined
          : "a change to a project's host takes a restart of gtd workspace",
      )
    })

    it("refuses nothing for the same projects on hosts in another order", () => {
      const settings: WorkspaceSettings = {
        ...twoProjects,
        projects: { a: { host: "mbp" }, b: { host: "mbp" } },
      }
      const { hosted } = setup({ settings })
      expect(
        hosted.reloadRefusal({
          ...settings,
          projects: { b: { host: "mbp" }, a: { host: "mbp" } },
        }),
      ).toBeUndefined()
    })

    it.each([
      ["a publicPort", { ...twoProjects, services: { publicPort: 443 } }],
      [
        "a project's stack",
        { ...twoProjects, projects: { ...twoProjects.projects, here: { services: {} } } },
      ],
    ] as const)("refuses a change of %s, which the host processes got in hello", (_name, next) => {
      expect(setup().hosted.reloadRefusal(next as WorkspaceSettings)).toBe(
        "a change to the services options takes a restart of gtd workspace",
      )
    })

    it("refuses a first host when none had one", () => {
      const { hosted } = setup({ settings: { projects: { here: {} } } })
      expect(hosted.reloadRefusal(twoProjects)).toBe(
        "a change to a project's host takes a restart of gtd workspace",
      )
    })
  })

  describe("a worktree that is only on the host", () => {
    const onHost = async () => {
      const h = setup({
        answer: answering({
          "worktrees.list": [{ path: "/h/w" }],
          oneShot: { status: 0, stdout: "on host", stderr: "" },
          signal: { status: 0, stdout: "written", stderr: "" },
          "ui.run": { status: 0, stdout: "on host", stderr: "" },
          "ui.headSha": "abc",
          "ui.readLocalGtdVersion": "1.0.0",
          "ui.readFile": { kind: "content", content: "on host" },
          "ui.writeFile": null,
        }),
      })
      await flush()
      await h.hosted.worktrees.list("remote")
      return h
    }
    const nowhere = async (): Promise<never> => {
      throw new Error("not on this machine")
    }

    it("refuses a command in a path no host process serves", async () => {
      const { hosted, links } = await onHost()
      await expect(hosted.exec(["git", "log"], "/elsewhere")).rejects.toEqual(
        new Error("no host process serves /elsewhere"),
      )
      expect(links.map((l) => l.kinds().includes("oneShot"))).toEqual([false, false])
    })

    it("runs its commands on the host", async () => {
      const { hosted, links } = await onHost()
      await expect(hosted.exec(["git", "log"], "/h/w")).resolves.toMatchObject({
        stdout: "on host",
      })
      expect(links[0]!.last()).toMatchObject({
        kind: "oneShot",
        args: [["git", "log"], "/h/w"],
      })
    })

    it("gets its signal on the host, the data with it", async () => {
      const { hosted, links } = await onHost()
      const delivery = { kind: "person", data: { note: "go" } }
      await expect(hosted.signal("/h/w", delivery)).resolves.toMatchObject({
        stdout: "written",
      })
      expect(links[0]!.last()).toMatchObject({
        kind: "signal",
        args: ["/h/w", delivery],
      })
    })

    it("serves its gate page's reads and writes from the host", async () => {
      const { hosted, links } = await onHost()
      const here = {
        run: nowhere,
        headSha: nowhere,
        readLocalGtdVersion: nowhere,
        readFile: nowhere,
        writeFile: nowhere,
        isPidAlive: () => true,
      } as unknown as UiHostOps
      const ui = hosted.ui(here)
      await expect(ui.run("/h/w", "gtd next --json")).resolves.toMatchObject({
        stdout: "on host",
      })
      await expect(ui.headSha("/h/w")).resolves.toBe("abc")
      await expect(ui.readLocalGtdVersion("/h/w")).resolves.toBe("1.0.0")
      await expect(ui.readFile("/h/w/.gtd/f")).resolves.toEqual({
        kind: "content",
        content: "on host",
      })
      await ui.writeFile("/h/w/.gtd/f", "x")
      expect(ui.isPidAlive).toBe(here.isPidAlive)
      expect(links[0]!.kinds().slice(2)).toEqual([
        "ui.run",
        "ui.headSha",
        "ui.readLocalGtdVersion",
        "ui.readFile",
        "ui.writeFile",
      ])
    })

    it("reads its gate page as a failed read while the host is offline", async () => {
      const { hosted, links } = await onHost()
      links[0]!.end()
      const ui = hosted.ui({} as UiHostOps)
      await expect(ui.run("/h/w", "gtd next --json")).resolves.toMatchObject({
        spawnError: "host mbp is offline",
      })
      await expect(ui.headSha("/h/w")).resolves.toBeUndefined()
      await expect(ui.readFile("/h/w/f")).resolves.toEqual({
        kind: "unreadable",
      })
    })
  })
})

type Hosted = ReturnType<typeof hostedWorkspace>
