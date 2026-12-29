import { describe, expect, it, vi } from "vitest"
import { defineWorkspace, durationMs, workspaceProblems } from "./config.js"

const terminal = { run: async () => "h", status: async () => undefined, close: async () => {} }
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
        adapters: { terminal, notifications },
        limits: { maxDrives: 3, wip: 2 },
        machines: {
          mbp: { ssh: "me@mbp", rex: "unix:///mbp", maxDrives: 2 },
          mini: { command: ["socat", "-", "UNIX-CONNECT:/run/gtd/mini.sock"], rex: "unix:///mini" },
          box: { rex: "unix:///box" },
          ios: {
            rex: "unix:///ios",
            maxDrives: 1,
            capabilities: ["xcode"],
            leg: {
              gitSocket: "~/.local/state/gtd/git.sock",
              supervisorSocket: "/run/gtd/supervisor.sock",
              root: "~/.local/share/gtd",
            },
          },
        },
        box: "box",
        spaces: {
          work: { machine: "mbp", maxDrives: 1, roots: ["~/Workbench/*/main"] },
          play: { machine: "mbp", rex: "unix:///play" },
        },
        pollEvery: "30s",
        autotriage: 2,
        workflows: { lean: { label: "Lean", color: "#2e7d32", kind: "own" } },
        projects: {
          portal: {
            name: "Portal",
            wip: 4,
            space: "work",
            notify: { error: false },
            services: { template: "~/stacks/portal.toml" },
            kit: "~/stacks",
            needs: ["xcode"],
            workflows: { lean: { needs: [] } },
          },
          shop: { services: {} },
        },
        services: { publicPort: 443, setupTask: "bench:setup", teardownTask: "bench:teardown" },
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
        adapters: { terminal: { run: async () => "h" } },
        projects: { portal: { wip: 0 } },
        autotriage: 0,
        workflows: { lean: { kind: 1 } },
        ui: { publicUrl: "bench.internal" },
      }),
    ).toEqual([
      { path: ["adapters", "terminal", "status"], message: "must be a function" },
      { path: ["adapters", "terminal", "close"], message: "must be a function" },
      { path: ["pollEvery"], message: 'must be a duration like "30s", "5m" or "1h"' },
      { path: ["projects", "portal", "wip"], message: "must be a positive integer" },
      { path: ["workflows", "lean", "kind"], message: "must be a string" },
      { path: ["autotriage"], message: "must be a positive integer" },
      { path: ["ui", "publicUrl"], message: "must be an http: or https: URL" },
    ])
  })

  it("rejects an unknown space or machine, a space without machine, a machine without rex, a non-positive maxDrives and empty roots", async () => {
    vi.resetModules()
    const fresh = await import("./config.js")
    expect(
      fresh.workspaceProblems({
        machines: { mbp: { ssh: "me@mbp", maxDrives: 0 } },
        spaces: { work: { machine: "mini", roots: [] }, play: { maxDrives: 1 } },
        projects: { portal: { space: "leyden" }, shop: { space: "work" } },
      }),
    ).toEqual([
      { path: ["machines", "mbp", "rex"], message: "is required" },
      { path: ["machines", "mbp", "maxDrives"], message: "must be a positive integer" },
      { path: ["spaces", "work", "roots"], message: "must be a non-empty array of paths" },
      { path: ["spaces", "play", "machine"], message: "is required" },
      { path: ["projects", "portal", "space"], message: "names no entry of `spaces`: leyden" },
      { path: ["spaces", "work", "machine"], message: "names no entry of `machines`: mini" },
    ])
  })

  it("accepts a machine with only rex, maxDrives and capabilities beside the box", () => {
    expect(
      workspaceProblems({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", maxDrives: 1, capabilities: ["xcode", "ios-device"] },
        },
        projects: {
          leyden: { needs: ["xcode"], workflows: { "device-install": { needs: ["ios-device"] } } },
          portal: { needs: ["workbench"] },
          any: { needs: [] },
        },
      }),
    ).toEqual([])
  })

  it("rejects a need no machine has, and accepts needs that no one machine has together", () => {
    expect(
      workspaceProblems({
        machines: {
          mbp: { ssh: "me@mbp", rex: "r", capabilities: ["xcode"] },
          linux: { ssh: "me@linux", rex: "r" },
        },
        projects: {
          leyden: { needs: ["xcode", "linux"], workflows: { ship: { needs: ["ios-device"] } } },
          portal: { needs: ["gtd:box", "windows"] },
        },
      }),
    ).toEqual([
      {
        path: ["projects", "leyden", "workflows", "ship", "needs", "0"],
        message: "no machine has the capability ios-device",
      },
      {
        path: ["projects", "portal", "needs", "1"],
        message: "no machine has the capability windows",
      },
    ])
  })

  it("rejects a box that names no machine or one with a transport, and a space on a machine that holds none", () => {
    expect(workspaceProblems({ box: "mini", machines: {} })).toEqual([
      { path: ["box"], message: "names no entry of `machines`: mini" },
    ])
    expect(
      workspaceProblems({ box: "mbp", machines: { mbp: { ssh: "me@mbp", rex: "r" } } }),
    ).toEqual([{ path: ["box"], message: "names a machine with `ssh` or `command`" }])
    expect(
      workspaceProblems({
        box: "workbench",
        machines: { workbench: { rex: "b" }, mbp: { rex: "m" } },
        spaces: { leyden: { machine: "mbp" }, home: { machine: "workbench" } },
      }),
    ).toEqual([
      {
        path: ["spaces", "leyden", "machine"],
        message:
          "names a machine that holds no space: it has no `ssh` or `command` and is not the `box`",
      },
    ])
  })

  it("rejects capabilities and needs that are no names, and leg paths that are relative", () => {
    expect(
      workspaceProblems({
        machines: { mbp: { ssh: "me@mbp", rex: "r", capabilities: "xcode", leg: { root: "gtd" } } },
        projects: { p: { needs: [1] } },
      }),
    ).toEqual([
      { path: ["machines", "mbp", "capabilities"], message: "must be an array of names" },
      {
        path: ["machines", "mbp", "leg", "root"],
        message: "must be an absolute path or start with ~/",
      },
      { path: ["projects", "p", "needs"], message: "must be an array of names" },
    ])
  })

  it("accepts two spaces on one machine", () => {
    expect(
      workspaceProblems({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { work: { machine: "mbp" }, play: { machine: "mbp" } },
        projects: { portal: { space: "work" }, shop: { space: "play" } },
      }),
    ).toEqual([])
  })

  it("names where the keys of a former space and the removed adapters went", async () => {
    // The messages are built at import: a fresh import lets mutation testing see this test cover them.
    vi.resetModules()
    const fresh = await import("./config.js")
    const messages = fresh
      .workspaceProblems({
        adapters: { worktrees: {}, services: {}, actions: {} },
        spaces: { mbp: { machine: "mbp", ssh: "me@mbp", command: ["socat"] } },
        machines: { mbp: { rex: "unix:///mbp" } },
      })
      .map((p) => `${p.path.join(".")}: ${p.message}`)
    expect(messages).toEqual([
      expect.stringMatching(/^adapters\.worktrees: was removed: a space process runs the bundled/),
      expect.stringMatching(/^adapters\.services: was removed/),
      expect.stringMatching(/^adapters\.actions: was removed/),
      expect.stringMatching(/^spaces\.mbp\.ssh: moved to `machines`/),
      expect.stringMatching(/^spaces\.mbp\.command: moved to `machines`/),
    ])
  })

  it("names the keys renamed from host to space", () => {
    expect(
      workspaceProblems({
        hosts: { work: { machine: "mbp" } },
        machines: { mbp: { rex: "unix:///mbp" } },
        projects: { portal: { host: "work" } },
      }),
    ).toEqual([
      { path: ["hosts"], message: "renamed to `spaces`" },
      { path: ["projects", "portal", "host"], message: "renamed to `space`" },
    ])
  })

  it("keeps other problems at keys that look like removed ones", () => {
    expect(
      workspaceProblems({
        adapters: { bogus: {} },
        spaces: { mbp: { machine: "mbp", bogus: 1 } },
        machines: { mbp: { rex: "unix:///mbp" } },
        projects: { driver: 1, p: { ssh: "me@mbp" } },
        ui: { worktrees: 1, hosts: 1 },
      }),
    ).toEqual([
      { path: ["adapters", "bogus"], message: "is not a known key" },
      { path: ["spaces", "mbp", "bogus"], message: "is not a known key" },
      { path: ["projects", "driver"], message: expect.not.stringContaining("gtd drive") },
      { path: ["projects", "p", "ssh"], message: "is not a known key" },
      { path: ["ui", "worktrees"], message: "is not a known key" },
      { path: ["ui", "hosts"], message: "is not a known key" },
    ])
  })

  it("rejects machine and space names that start with gtd:, which gtd reserves for the box", () => {
    expect(
      workspaceProblems({
        machines: { "gtd:box": { ssh: "me@remote", rex: "r" } },
        spaces: { "gtd:box": { machine: "gtd:box" } },
      }),
    ).toEqual([
      { path: ["machines", "gtd:box"], message: "is reserved: gtd names its own `gtd:` entries" },
      { path: ["spaces", "gtd:box"], message: "is reserved: gtd names its own `gtd:` entries" },
    ])
  })

  it("accepts a machine's command, and rejects an empty one or one set with ssh", () => {
    expect(
      workspaceProblems({
        machines: { mbp: { command: ["socat", "-", "UNIX-CONNECT:/run/gtd/mbp.sock"], rex: "r" } },
      }),
    ).toEqual([])
    expect(
      workspaceProblems({
        machines: {
          mbp: { command: [], rex: "r" },
          box: { ssh: "me@box", command: ["socat", "-", "UNIX-CONNECT:/s"], rex: "r" },
        },
      }),
    ).toEqual([
      { path: ["machines", "mbp", "command"], message: "must be a non-empty argv" },
      { path: ["machines", "box", "command"], message: "cannot be set together with `ssh`" },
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

  it("leaves an adapter object's own extra members alone", () => {
    expect(workspaceProblems({ adapters: { terminal: { ...terminal, cache: 1 } } })).toEqual([])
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

describe("the services options", () => {
  it("rejects a relative template, a publicPort out of range and a task that is no string", () => {
    expect(
      workspaceProblems({
        projects: {
          portal: { services: { template: "stacks/portal.toml", start: true }, kit: "kit" },
        },
        services: { publicPort: 70000, setupTask: 1 },
      }),
    ).toEqual([
      { path: ["projects", "portal", "services", "start"], message: "is not a known key" },
      {
        path: ["projects", "portal", "services", "template"],
        message: "must be an absolute path or start with ~/",
      },
      {
        path: ["projects", "portal", "kit"],
        message: "must be an absolute path or start with ~/",
      },
      { path: ["services", "publicPort"], message: "must be an integer from 1 to 65535" },
      { path: ["services", "setupTask"], message: "must be a string" },
    ])
  })

  it("rejects a publicPort that is no integer or below 1", () => {
    for (const publicPort of [0, 8443.5, "443"]) {
      expect(workspaceProblems({ services: { publicPort } })).toEqual([
        { path: ["services", "publicPort"], message: "must be an integer from 1 to 65535" },
      ])
    }
  })
})
