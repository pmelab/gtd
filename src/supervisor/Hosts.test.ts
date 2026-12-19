import { describe, expect, it, vi } from "vitest"
import {
  AdapterError,
  type ActionsAdapter,
  type ServicesAdapter,
  type WatchHint,
  type WorkspaceSettings,
  type WorktreesAdapter,
} from "../workspace/index.js"
import { hostedWorkspace, type HostLink } from "./Hosts.js"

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
    readonly ssh: string,
    private readonly answer: (request: Request, link: Link) => void,
  ) {}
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

/** A local watch stream the test feeds. */
const channel = () => {
  const queue: WatchHint[] = []
  let wake: (() => void) | undefined
  let ended = false
  let returns = 0
  const iterator: AsyncIterator<WatchHint> = {
    next: async () => {
      for (;;) {
        const hint = queue.shift()
        if (hint !== undefined) return { value: hint, done: false }
        if (ended) return { value: undefined, done: true }
        await new Promise<void>((resolve) => (wake = resolve))
      }
    },
    return: async () => {
      returns++
      ended = true
      wake?.()
      return { value: undefined, done: true }
    },
  }
  return {
    stream: { [Symbol.asyncIterator]: () => iterator },
    push: (hint: WatchHint) => {
      queue.push(hint)
      wake?.()
    },
    end: () => {
      ended = true
      wake?.()
    },
    returns: () => returns,
  }
}

const twoProjects: WorkspaceSettings = {
  hosts: { mbp: { ssh: "me@mbp", rex: "mbp" } },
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
    readonly watch?: () => AsyncIterable<WatchHint>
  } = {},
) => {
  const links: Link[] = []
  const timers: { ms: number; run: () => void; cancelled: boolean }[] = []
  const logs: string[] = []
  const local = (name: string) => vi.fn(async (...args: unknown[]) => ({ local: name, args }))
  const worktrees = {
    projects: vi.fn(async () => [
      { id: "here", path: "/l/here" },
      { id: "remote", path: "/l/remote" },
    ]),
    list: local("list"),
    create: local("create"),
    switch: local("switch"),
    unpushed: local("unpushed"),
    claim: local("claim"),
    own: local("own"),
    disown: local("disown"),
    branches: local("branches"),
    claims: local("claims"),
    remove: local("remove"),
    refresh: local("refresh"),
    ...(options.watch === undefined ? {} : { watch: options.watch }),
  } as unknown as WorktreesAdapter
  const services = {
    list: local("services.list"),
    up: local("services.up"),
    down: local("services.down"),
    idle: local("services.idle"),
    hold: local("services.hold"),
    held: local("services.held"),
  } as unknown as ServicesAdapter
  const actions = {
    list: local("actions.list"),
    argv: local("actions.argv"),
  } as unknown as ActionsAdapter
  const reads = {
    next: local("next"),
    branchHistory: local("branchHistory"),
    fingerprint: local("fingerprint"),
    oneShot: local("oneShot"),
    readFile: local("readFile"),
    watchFile: vi.fn(() => () => {}),
  } as unknown as Parameters<typeof hostedWorkspace>[0]["reads"]
  const hosted = hostedWorkspace({
    settings: options.settings ?? twoProjects,
    root: "/ws",
    connect: (ssh) => {
      const link = new Link(ssh, options.answer ?? answering())
      links.push(link)
      return link
    },
    after: (ms, run) => {
      const timer = { ms, run, cancelled: false }
      timers.push(timer)
      return () => void (timer.cancelled = true)
    },
    log: (line) => void logs.push(line),
    worktrees,
    services,
    actions,
    reads,
  })
  return { hosted, links, timers, logs, worktrees, services, actions, reads }
}

const offline = (adapter: string, op: string) =>
  new AdapterError({ adapter, op, message: "host mbp is offline" })

describe("hostedWorkspace", () => {
  it("hands out the local adapters unchanged without a host that has an ssh target", () => {
    const { hosted, links, worktrees, services, actions, reads } = setup({
      settings: {
        hosts: { mbp: { rex: "mbp" } },
        projects: { remote: { host: "mbp" }, here: {} },
      },
    })
    expect(links).toEqual([])
    expect(hosted.worktrees).toBe(worktrees)
    expect(hosted.services).toBe(services)
    expect(hosted.actions).toBe(actions)
    expect(hosted.reads).toBe(reads)
    expect(hosted.banners()).toEqual([])
  })

  it("says hello with the default roots under the workspace root, then is online", async () => {
    const { hosted, links, logs } = setup()
    await flush()
    expect(links.map((l) => l.ssh)).toEqual(["me@mbp"])
    expect(links[0]!.sent).toEqual([
      {
        id: 1,
        kind: "hello",
        args: [{ version: expect.any(Number), roots: ["/ws/*"] }],
      },
    ])
    expect(logs).toEqual(["host mbp: online\n"])
    expect(hosted.banners()).toEqual([])
  })

  it("says hello with the host's roots when it has some", () => {
    const { links } = setup({
      settings: {
        hosts: { mbp: { ssh: "me@mbp", rex: "mbp", roots: ["/src/*"] } },
        projects: { p: { host: "mbp" } },
      },
    })
    expect(links[0]!.sent[0]!.args).toEqual([{ version: expect.any(Number), roots: ["/src/*"] }])
  })

  it("shows a banner while the host has not answered hello", () => {
    const { hosted } = setup({ answer: () => {} })
    expect(hosted.banners()).toEqual([
      {
        kind: "hostOffline",
        message: "host mbp is offline: ssh me@mbp gtd workspace host does not answer",
      },
    ])
  })

  it("logs the host's refusal of hello and closes its process", async () => {
    const { links, logs, hosted } = setup({
      answer: (r, link) => link.fail(r.id, { message: "protocol version 1 is not this host's 2" }),
    })
    await flush()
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

  it("runs a project without a host on the local adapters", async () => {
    const { hosted, links } = setup()
    await flush()
    await expect(hosted.worktrees.list("here")).resolves.toEqual({
      local: "list",
      args: ["here"],
    })
    await expect(hosted.services.up("here", "/l/w")).resolves.toEqual({
      local: "services.up",
      args: ["here", "/l/w"],
    })
    expect(links[0]!.kinds()).toEqual(["hello"])
  })

  it("lists the host's projects in place of the local ones it serves", async () => {
    const { hosted } = setup({
      answer: answering({
        "worktrees.projects": [
          { id: "remote", path: "/h/remote" },
          { id: "stray", path: "/h/stray" },
        ],
      }),
    })
    await expect(hosted.worktrees.projects()).resolves.toEqual([
      { id: "here", path: "/l/here" },
      { id: "remote", path: "/h/remote" },
    ])
  })

  it("lists the local projects when the host ends before it is online", async () => {
    const { hosted, links } = setup({ answer: () => {} })
    links[0]!.end()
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
      { id: "here", path: "/l/here" },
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

    it("and not a sibling path that shares the prefix", async () => {
      await expect(
        routed((h) => h.worktrees.list("remote"), "/h/remote.xy/notes"),
      ).resolves.toEqual({ local: "readFile", args: ["/h/remote.xy/notes"] })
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
          hosts: {
            mbp: { ssh: "me@mbp", rex: "mbp" },
            box: { ssh: "me@box", rex: "box" },
          },
          projects: { remote: { host: "mbp" }, other: { host: "box" } },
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
        ["me@box", ["hello", "worktrees.list", "readFile"]],
      ])
    })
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
      h.timers[0]!.run()
      const link = h.links[1]!
      await expect(h.hosted.worktrees.list("remote")).rejects.toEqual(offline("worktrees", "list"))
      h.hosted.reads.watchFile("/h/w/f", async () => {})
      expect(link.kinds()).toEqual(["hello"])
    })
  })

  it("fails a call with the host's failure", async () => {
    const { hosted, links } = setup({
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
    expect(logs).toEqual(["host mbp: online\n", "host mbp: offline: ssh exited 255\n"])
    expect(hosted.banners()).toHaveLength(1)
  })

  it("logs an end without a reason as plain offline", () => {
    const { links, logs } = setup({ answer: () => {} })
    links[0]!.end()
    expect(logs).toEqual(["host mbp: offline\n"])
  })

  it("opens the host again, waiting twice as long each time up to a minute", async () => {
    const { links, timers } = setup({ answer: () => {} })
    for (let i = 0; i < 9; i++) {
      links[i]!.end()
      timers[i]!.run()
    }
    expect(timers.map((t) => t.ms)).toEqual([
      1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000,
    ])
    expect(links).toHaveLength(10)
  })

  it("waits a second again once the host was online", async () => {
    const { links, timers } = setup()
    await flush()
    links[0]!.end()
    timers[0]!.run()
    await flush()
    links[1]!.end()
    expect(timers.map((t) => t.ms)).toEqual([1000, 1000])
  })

  it("counts a host's end once when its process reports it twice", () => {
    const { links, timers, logs } = setup({ answer: () => {} })
    links[0]!.end("spawn ssh ENOENT")
    links[0]!.end("ssh exited null")
    expect(timers).toHaveLength(1)
    expect(logs).toEqual(["host mbp: offline: spawn ssh ENOENT\n"])
  })

  it("closes every host process and opens none again", () => {
    const { hosted, links, timers } = setup({
      settings: {
        hosts: {
          mbp: { ssh: "me@mbp", rex: "mbp" },
          box: { ssh: "me@box", rex: "box" },
        },
        projects: { remote: { host: "mbp" }, other: { host: "box" } },
      },
      answer: () => {},
    })
    links[0]!.end()
    hosted.close()
    expect(timers[0]!.cancelled).toBe(true)
    expect(links[1]!.closed).toBe(true)
    links[1]!.end()
    expect(timers).toHaveLength(1)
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
      const { hosted, links, reads } = await watching(answering({ watchFile: null, unwatch: null }))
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
      expect(reads.watchFile).not.toHaveBeenCalled()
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
      const { hosted, links, timers } = await watching(answering({ watchFile: null }))
      const stop = hosted.reads.watchFile("/h/w/f", async () => {})
      links[0]!.end()
      timers[0]!.run()
      await flush()
      stop()
      expect(links[1]!.kinds()).toEqual(["hello"])
    })
  })

  describe("watch", () => {
    it("is absent when the local adapter has none", () => {
      expect(setup().hosted.worktrees.watch).toBeUndefined()
    })

    const watched = async (answer: Answer = answering({ "worktrees.watch": null })) => {
      const local = channel()
      const h = setup({ answer, watch: () => local.stream })
      const watch = h.hosted.worktrees.watch!()[Symbol.asyncIterator]()
      await flush()
      return { ...h, local, watch }
    }

    it("passes the local hints and ends with the local stream", async () => {
      const { local, watch } = await watched()
      local.push({ project: "here" })
      await expect(watch.next()).resolves.toEqual({
        value: { project: "here" },
        done: false,
      })
      local.end()
      await expect(watch.next()).resolves.toEqual({
        value: undefined,
        done: true,
      })
    })

    it("passes the hints of an online host and ends when it drops", async () => {
      const { links, watch } = await watched()
      const link = links[0]!
      const subscription = link.sent.find((r) => r.kind === "worktrees.watch")!
      expect(subscription.args).toEqual([])
      link.write({ id: subscription.id, event: { project: "remote" } })
      await expect(watch.next()).resolves.toEqual({
        value: { project: "remote" },
        done: false,
      })
      link.end()
      await expect(watch.next()).resolves.toEqual({
        value: undefined,
        done: true,
      })
    })

    it("ends when the host refuses to watch", async () => {
      const { watch } = await watched((r, link) =>
        r.kind === "hello" ? link.reply(r.id) : link.fail(r.id, { message: "no" }),
      )
      await expect(watch.next()).resolves.toEqual({
        value: undefined,
        done: true,
      })
    })

    it("goes on while a host stays offline, and ends when it comes online", async () => {
      let up = false
      const local = channel()
      const h = setup({
        answer: (r, link) => {
          if (up) link.reply(r.id)
        },
        watch: () => local.stream,
      })
      h.links[0]!.end()
      const watch = h.hosted.worktrees.watch!()[Symbol.asyncIterator]()
      await flush()
      h.timers[0]!.run()
      h.links[1]!.end()
      await flush()
      local.push({ project: "here" })
      await expect(watch.next()).resolves.toEqual({
        value: { project: "here" },
        done: false,
      })
      up = true
      h.timers[1]!.run()
      await expect(watch.next()).resolves.toEqual({
        value: undefined,
        done: true,
      })
    })

    it("stops the host's watch and the local stream, once, when returned", async () => {
      const { links, local, watch } = await watched(
        answering({ "worktrees.watch": null, unwatch: null }),
      )
      await expect(watch.return!()).resolves.toEqual({
        value: undefined,
        done: true,
      })
      await flush()
      expect(links[0]!.last()).toMatchObject({ kind: "unwatch" })
      links[0]!.end()
      await flush()
      expect(local.returns()).toBe(1)
      await expect(watch.next()).resolves.toEqual({
        value: undefined,
        done: true,
      })
    })

    it("asks no host to watch once returned", async () => {
      const local = channel()
      const h = setup({ answer: () => {}, watch: () => local.stream })
      const watch = h.hosted.worktrees.watch!()[Symbol.asyncIterator]()
      await watch.return!()
      h.links[0]!.reply(1)
      await flush()
      expect(h.links[0]!.kinds()).toEqual(["hello"])
    })
  })
})

type Hosted = ReturnType<typeof hostedWorkspace>
