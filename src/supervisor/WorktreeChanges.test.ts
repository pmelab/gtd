import { describe, expect, it } from "vitest"
import type { PaneStatus, Worktree, WorktreesAdapter } from "../workspace/index.js"
import { driverPanes, drivers } from "./index.js"
import {
  worktreeChanges,
  confirmations,
  protections,
  type RemovalFacts,
} from "./WorktreeChanges.js"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const free: RemovalFacts = {
  main: false,
  processEnded: true,
  driverRuns: false,
  paneBusy: false,
  starting: false,
  errorNote: false,
  errored: false,
}

describe("protections", () => {
  it("lets a free worktree go", () => {
    expect(protections(free)).toEqual([])
  })

  it.each([
    [{ main: true }, "it is the main checkout"],
    [{ processEnded: false }, "its process has not ended"],
    [{ driverRuns: true }, "its driver runs"],
    [{ paneBusy: true }, "a pane runs a command"],
    [{ starting: true }, "an item is starting in it"],
    [{ errorNote: true }, "it has an error note"],
  ])("keeps a worktree when %j", (fact, reason) => {
    expect(protections({ ...free, ...fact })).toEqual([reason])
  })
})

describe("confirmations", () => {
  const worktree = { path: "/w", branch: "b", head: "h", main: false }

  it("asks nothing for a clean, integrated worktree", () => {
    expect(confirmations({ ...worktree, integrated: true, dirty: false })).toEqual([])
  })

  it("asks when the adapter cannot tell", () => {
    expect(confirmations({ ...worktree, integrated: undefined })).toEqual([
      "the tree has uncommitted changes",
      "the branch is not integrated",
    ])
  })
})

describe("the end of a process", () => {
  const dead: PaneStatus = {
    record: undefined,
    alive: false,
    busy: false,
    exit: { code: 0 },
  }
  const base: Worktree = {
    path: "/w",
    branch: "gtd/b",
    foreground: "b",
    head: "h",
    main: false,
    integrated: false,
    dirty: false,
    owned: true,
  }

  const setup = (worktree: Partial<Worktree> = {}, unpushed = false) => {
    const idle = worktree.dirty !== true
    const log: string[] = []
    const panes = driverPanes(mkdtempSync(join(tmpdir(), "gtd-end-")))
    const terminal = {
      run: async () => `tab${panes.all("/w").length + 1}`,
      status: async () => dead,
      close: async (handle: string) => void log.push(`close ${handle}`),
    }
    const driverRuns = drivers(terminal, panes)
    const adapter: WorktreesAdapter = {
      projects: async () => [],
      list: async () => [{ ...base, ...worktree }],
      unpushed: async () => unpushed,
      remove: async (_project, path, options) =>
        void log.push(
          `remove ${path} force=${String(options.force)} keepBranch=${String(options.keepBranch)}`,
        ),
    }
    const opened = { of: () => [{ handle: "action1" }], forget: () => {} }
    const notes: string[] = []
    const changes = worktreeChanges({
      worktrees: adapter,
      services: {
        up: async () => {},
        down: async () => void log.push("services down"),
        list: async () => [],
      },
      terminal,
      drivers: driverRuns,
      next: async () => ({
        status: 0,
        stdout: JSON.stringify({ idle, initial: true }),
        stderr: "",
      }),
      panes: opened,
      noteError: (_path, message) => void notes.push(message),
      refresh: async () => {},
      audit: { write: () => {} } as never,
      now: () => 0,
    })
    return { log, notes, changes, driverRuns }
  }

  it("removes an owned worktree with its branch, and closes every tab; a new driver run closes the finished one first", async () => {
    const { log, changes, driverRuns } = setup()
    await driverRuns.start("p", "/w", [])
    await driverRuns.start("p", "/w", [])
    expect(driverRuns.panes("/w")).toEqual(["tab2"])
    await changes.end("p", "/w")
    expect(log).toEqual([
      "close tab1",
      "services down",
      "close tab2",
      "close action1",
      "remove /w force=true keepBranch=undefined",
    ])
  })

  it("keeps a worktree gtd does not own, and its tabs", async () => {
    const { log, changes, driverRuns } = setup({ owned: undefined })
    await driverRuns.start("p", "/w", [])
    await changes.end("p", "/w")
    expect(log).toEqual([])
  })

  it.each([
    ["a squash merge git does not see as merged, its remote branch deleted", {}, true],
    ["a closed, unmerged PR", {}, false],
    ["an unknown merge state", { integrated: undefined }, true],
  ])("removes an owned worktree with its branch after %s", async (_, w, unpushed) => {
    const { log, notes, changes } = setup(w, unpushed)
    await changes.end("p", "/w")
    expect(notes).toEqual([])
    expect(log).toContain("remove /w force=true keepBranch=undefined")
  })

  it("keeps the worktree and its tabs with uncommitted changes, and notes an error", async () => {
    const { log, notes, changes, driverRuns } = setup({ dirty: true })
    await driverRuns.start("p", "/w", [])
    await changes.end("p", "/w")
    expect(log).toEqual([])
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("the tree has uncommitted changes")
  })
})
