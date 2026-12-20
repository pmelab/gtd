import { describe, expect, it, vi } from "vitest"
import { defineWorkspace, durationMs, workspaceProblems } from "./config.js"

const worktrees = { projects: async () => [], list: async () => [] }
const terminal = { run: async () => "h", status: async () => undefined, close: async () => {} }
const services = { list: async () => [], up: async () => {}, down: async () => {} }
const actions = { list: async () => [], argv: async () => [] }
const notifications = {
  init: async () => {},
  publicKey: async () => "key",
  subscribe: async () => {},
  unsubscribe: async () => {},
  device: async () => undefined,
  publish: async () => {},
}

describe("workspaceProblems", () => {
  // The schema is built at import: a fresh import lets mutation testing see this test cover it.
  it("accepts every documented key", async () => {
    vi.resetModules()
    const fresh = await import("./config.js")
    expect(
      fresh.workspaceProblems({
        adapters: { worktrees, terminal, services, actions, notifications },
        limits: { maxDrives: 3, wip: 2 },
        hosts: {
          mbp: { ssh: "me@mbp", rex: "unix:///mbp", maxDrives: 2, roots: ["~/Workbench/*/main"] },
          box: { command: ["socat", "-", "UNIX-CONNECT:/run/gtd/box.sock"], rex: "unix:///box" },
        },
        pollEvery: "30s",
        autotriage: 2,
        workflows: { lean: { label: "Lean", color: "#2e7d32", kind: "own" } },
        projects: {
          portal: { name: "Portal", wip: 4, host: "mbp", notify: { error: false } },
        },
        notify: {
          needsYou: true,
          error: true,
          feedFailing: true,
          configError: true,
          mainStale: true,
        },
        ui: {
          port: 8443,
          host: "127.0.0.1",
          cert: "c",
          key: "k",
          users: ["me@example.com"],
          publicUrl: "https://bench.internal",
        },
      }),
    ).toEqual([])
  })

  it("rejects an unknown key at every depth", () => {
    expect(
      workspaceProblems({
        drivr: [],
        limits: { maxDrive: 1 },
        projects: { portal: { notify: { needYou: true } } },
        workflows: { lean: { colour: "red" } },
        ui: { user: [] },
      }).map((p) => p.path.join(".")),
    ).toEqual([
      "drivr",
      "limits.maxDrive",
      "projects.portal.notify.needYou",
      "workflows.lean.colour",
      "ui.user",
    ])
  })

  it("names the path and the rule of a wrong value", () => {
    expect(
      workspaceProblems({
        pollEvery: "soon",
        adapters: {
          worktrees: { projects: async () => [] },
          terminal: { run: async () => "h" },
          actions: { list: async () => [] },
        },
        projects: { portal: { wip: 0 } },
        autotriage: 0,
        workflows: { lean: { kind: 1 } },
        ui: { publicUrl: "bench.internal" },
      }),
    ).toEqual([
      { path: ["adapters", "worktrees", "list"], message: "must be a function" },
      { path: ["adapters", "terminal", "status"], message: "must be a function" },
      { path: ["adapters", "terminal", "close"], message: "must be a function" },
      { path: ["adapters", "actions", "argv"], message: "must be a function" },
      { path: ["pollEvery"], message: 'must be a duration like "30s", "5m" or "1h"' },
      { path: ["projects", "portal", "wip"], message: "must be a positive integer" },
      { path: ["workflows", "lean", "kind"], message: "must be a string" },
      { path: ["autotriage"], message: "must be a positive integer" },
      { path: ["ui", "publicUrl"], message: "must be an http: or https: URL" },
    ])
  })

  it("rejects an unknown host, a host with no rex server, a non-positive maxDrives and empty roots", async () => {
    vi.resetModules()
    const fresh = await import("./config.js")
    expect(
      fresh.workspaceProblems({
        hosts: { mbp: { ssh: "me@mbp", maxDrives: 0, roots: [] } },
        projects: { portal: { host: "leyden" }, shop: { host: "mbp" } },
      }),
    ).toEqual([
      { path: ["hosts", "mbp", "rex"], message: "is required" },
      { path: ["hosts", "mbp", "maxDrives"], message: "must be a positive integer" },
      { path: ["hosts", "mbp", "roots"], message: "must be a non-empty array of paths" },
      { path: ["projects", "portal", "host"], message: "names no entry of `hosts`: leyden" },
    ])
  })

  it("accepts a host's command, and rejects an empty one or one set with ssh", () => {
    expect(
      workspaceProblems({
        hosts: { mbp: { command: ["socat", "-", "UNIX-CONNECT:/run/gtd/mbp.sock"], rex: "r" } },
      }),
    ).toEqual([])
    expect(
      workspaceProblems({
        hosts: {
          mbp: { command: [], rex: "r" },
          box: { ssh: "me@box", command: ["socat", "-", "UNIX-CONNECT:/s"], rex: "r" },
        },
      }),
    ).toEqual([
      { path: ["hosts", "mbp", "command"], message: "must be a non-empty argv" },
      { path: ["hosts", "box", "command"], message: "cannot be set together with `ssh`" },
    ])
  })

  it("names each operation a notifications adapter lacks", () => {
    expect(
      workspaceProblems({ adapters: { notifications: { publish: notifications.publish } } }),
    ).toEqual(
      ["init", "publicKey", "subscribe", "unsubscribe", "device"].map((op) => ({
        path: ["adapters", "notifications", op],
        message: "must be a function",
      })),
    )
  })

  it("names each method a services adapter lacks", () => {
    expect(workspaceProblems({ adapters: { services: { list: services.list } } })).toEqual([
      { path: ["adapters", "services", "up"], message: "must be a function" },
      { path: ["adapters", "services", "down"], message: "must be a function" },
    ])
  })

  it("leaves an adapter object's own extra members alone", () => {
    expect(workspaceProblems({ adapters: { worktrees: { ...worktrees, cache: 1 } } })).toEqual([])
  })
})

describe("defineWorkspace", () => {
  it("returns a valid workspace as given", () => {
    const workspace = { pollEvery: "5s" } as const
    expect(defineWorkspace(workspace)).toBe(workspace)
  })

  it("throws every problem in the config format", () => {
    expect(() => defineWorkspace({ limits: { maxDrives: -1 }, x: 1 } as never)).toThrow(
      "workspace.x: is not a known key; workspace.limits.maxDrives: must be a positive integer",
    )
  })
})

describe("durationMs", () => {
  it("reads each unit", () => {
    expect([durationMs("250ms"), durationMs("30s"), durationMs("5m"), durationMs("1h")]).toEqual([
      250, 30_000, 300_000, 3_600_000,
    ])
  })
})

describe("the removed driver key", () => {
  it("fails with an error naming gtd drive, in the workspace and in a project", () => {
    for (const value of [{ driver: ["d"] }, { projects: { p: { driver: ["d"] } } }]) {
      const [problem] = workspaceProblems(value)
      expect(problem?.message).toContain("gtd drive")
    }
  })
})
