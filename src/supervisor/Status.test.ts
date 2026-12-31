import { describe, expect, it } from "vitest"
import type { StatusRecord } from "../workspace/index.js"
import { isOrphan, worktreeStatus, type DriverState } from "./Status.js"

const agentRest = {
  status: 0,
  stdout: JSON.stringify({
    kind: "prompt",
    actor: "agent",
    idle: false,
    label: "Build",
  }),
  stderr: "",
}

const quitWith = (code: number, record: StatusRecord): DriverState => ({
  kind: "pane",
  pane: { record, alive: false, busy: false, exit: { code } },
})

describe("worktreeStatus", () => {
  it.each([0, 11, 130, 143])(
    "does not keep a quit driver (exit %i) working on its last record",
    (code) => {
      expect(worktreeStatus(agentRest, quitWith(code, { state: "working" }))).toEqual({
        status: "waiting",
        label: "Build",
        message: "waits for a drive",
        awaitsDrive: true,
      })
    },
  )

  describe("while a leg holds the process", () => {
    const lease = { id: "leg-1", machine: "mbp" }
    const leased = (rest: Record<string, unknown>) => ({
      status: 0,
      stdout: JSON.stringify({ idle: false, label: "Build", ...rest, lease }),
      stderr: "",
    })
    const agent = leased({ kind: "prompt", actor: "agent" })
    const working = { status: "working", label: "Build", leg: lease }

    it.each([
      ["no driver", agent, { kind: "none" } as const],
      ["a leg that quit at a gate", agent, quitWith(11, { state: "working" })],
      // The leg landed its way to the gate, and its hand-back is still to come.
      ["a gate", leased({ kind: "capture", actor: "human" }), { kind: "none" } as const],
    ])("works on, and is no orphan, with %s", (_, next, driver) => {
      expect(worktreeStatus(next, driver)).toEqual(working)
      expect(isOrphan(next, driver)).toBe(false)
    })

    it("shows its crash, and the question its agent asks", () => {
      expect(worktreeStatus(agent, quitWith(1, { state: "working" }))).toMatchObject({
        status: "error",
        errorKind: "crashed",
        leg: lease,
      })
      const record = { state: "blocked", kind: "permission" }
      const asks: DriverState = {
        kind: "pane",
        pane: { record, alive: true, busy: true, exit: null },
      }
      expect(worktreeStatus(agent, asks)).toMatchObject({ status: "needsYou", leg: lease })
    })
  })

  it("does not count a pane left as a bare login shell as a running driver", () => {
    const shell: DriverState = {
      kind: "pane",
      pane: { record: undefined, alive: false, busy: false, exit: null },
    }
    expect(worktreeStatus(agentRest, shell)).toEqual({
      status: "waiting",
      label: "Build",
      message: "waits for a drive",
      awaitsDrive: true,
    })
    expect(isOrphan(agentRest, shell)).toBe(true)
  })

  it("does not keep a quit driver blocked on its last record", () => {
    expect(worktreeStatus(agentRest, quitWith(0, { state: "blocked", kind: "question" }))).toEqual({
      status: "waiting",
      label: "Build",
      message: "waits for a drive",
      awaitsDrive: true,
    })
  })

  it.each([
    [{ idle: false }, "lean"],
    [{ idle: true }, undefined],
    [{ idle: false, initial: true }, undefined],
  ])("names the workflow of a running process only (%o)", (fields, workflow) => {
    const outcome = {
      status: 0,
      stdout: JSON.stringify({
        kind: "prompt",
        actor: "agent",
        label: "Build",
        workflow: "lean",
        ...fields,
      }),
      stderr: "",
    }
    expect(worktreeStatus(outcome, { kind: "none" }).workflow).toBe(workflow)
  })

  it("flags a human rest only", () => {
    const humanRest = {
      status: 0,
      stdout: JSON.stringify({
        kind: "prompt",
        actor: "human",
        idle: false,
        label: "Plan",
        file: ".gtd/PLAN.md",
      }),
      stderr: "",
    }
    const none: DriverState = { kind: "none" }
    expect(worktreeStatus(humanRest, none)).toMatchObject({
      status: "needsYou",
      humanRest: true,
    })
    expect(worktreeStatus(agentRest, none).humanRest).toBeUndefined()
    expect(
      worktreeStatus(humanRest, {
        kind: "pane",
        pane: {
          record: { state: "blocked", kind: "question" },
          alive: true,
          busy: true,
          exit: null,
        },
      }).humanRest,
    ).toBe(true)
    expect(
      worktreeStatus(agentRest, {
        kind: "pane",
        pane: {
          record: { state: "blocked", kind: "permission" },
          alive: true,
          busy: true,
          exit: null,
        },
      }).humanRest,
    ).toBeUndefined()
  })

  describe("a person's rest", () => {
    const none: DriverState = { kind: "none" }
    const at = (fields: Record<string, unknown>) => ({
      status: 0,
      stdout: JSON.stringify({
        kind: "message",
        actor: "human",
        idle: false,
        initial: false,
        label: "Stuck",
        state: "needs-you",
        content: "The ticket is missing.\nAdd it.",
        ...fields,
      }),
      stderr: "",
    })
    const blocked = (record: Partial<StatusRecord>): DriverState => ({
      kind: "pane",
      pane: { record: { state: "blocked", ...record }, alive: true, busy: true, exit: null },
    })
    const stalled = {
      status: "error",
      errorKind: "stalled",
      label: "Stuck",
      state: "needs-you",
      message: "The ticket is missing.",
      humanRest: true,
    }

    it.each([
      ["no driver", none],
      ["a driver that only waits there", blocked({ title: "Stuck" })],
      ["a driver that quit", quitWith(130, { state: "blocked", kind: "question" })],
    ])("is a stall with its reason when it is text only, with %s", (_, driver) => {
      expect(worktreeStatus(at({}), driver)).toEqual(stalled)
      expect(worktreeStatus(at({ file: "" }), driver)).toMatchObject({ status: "error" })
    })

    it("says why the driver could not land at a text-only stop", () => {
      expect(worktreeStatus(at({}), blocked({ msg: "gtd land: refused" }))).toEqual({
        ...stalled,
        message: "gtd land: refused",
      })
    })

    it.each([
      ["a steering file", { file: ".gtd/REVIEW.md" }, none],
      ["a judge's questions", { actor: "judge" }, none],
      ["a live question in the terminal", {}, blocked({ kind: "question" })],
      ["a live permission in the terminal", {}, blocked({ kind: "permission" })],
    ])("needs you with %s", (_, fields, driver: DriverState) => {
      expect(worktreeStatus(at(fields), driver)).toMatchObject({
        status: "needsYou",
        humanRest: true,
      })
    })

    it.each([
      ["no driver", {}, none],
      ["a steering file", { file: ".gtd/TODO.md" }, none],
      ["a driver that only waits there", {}, blocked({ title: "Idle" })],
    ])("is idle before a process starts, with local changes and %s", (_, fields, driver) => {
      const next = at({ kind: "capture", initial: true, label: "Idle", state: "idle", ...fields })
      expect(worktreeStatus(next, driver as DriverState)).toMatchObject({
        status: "idle",
        label: "Idle",
      })
    })
  })

  describe("a wait step", () => {
    const none: DriverState = { kind: "none" }
    const wait = (kind: string, path?: string) => ({
      status: 0,
      stdout: JSON.stringify({
        kind,
        actor: "signal",
        idle: false,
        label: "pr",
        changes: path === undefined ? [] : [{ status: "A", path }],
        signal: { kinds: ["review", "person"], timeout: "2d" },
      }),
      stderr: "",
    })

    it("shows waiting with the kinds it accepts, and needs no driver", () => {
      expect(worktreeStatus(wait("message"), none)).toEqual({
        status: "waiting",
        label: "pr",
        signal: { kinds: ["review", "person"], timeout: "2d" },
      })
      expect(isOrphan(wait("message"), none)).toBe(false)
    })

    it("keeps waiting when a stray edit, not a signal, is pending", () => {
      expect(worktreeStatus(wait("capture", "notes.md"), none).status).toBe("waiting")
      expect(isOrphan(wait("capture", "notes.md"), none)).toBe(false)
    })

    it.each([
      ["no driver", none],
      ["a driver the terminal cannot tell", { kind: "unknown" } as const],
    ])("waits for a drive once a signal is written and %s runs", (_, driver: DriverState) => {
      expect(worktreeStatus(wait("capture", ".gtd/SIGNAL.json"), driver)).toEqual({
        status: "waiting",
        label: "pr",
        message: "signal delivered, waits for a drive",
        delivered: true,
      })
    })

    it("does not treat a signal file at an agent step as a delivered signal", () => {
      const agentWithSignal = {
        status: 0,
        stdout: JSON.stringify({
          kind: "prompt",
          actor: "agent",
          idle: false,
          label: "Build",
          changes: [{ status: "A", path: ".gtd/SIGNAL.json" }],
        }),
        stderr: "",
      }
      expect(worktreeStatus(agentWithSignal, none)).toEqual({
        status: "waiting",
        label: "Build",
        message: "waits for a drive",
        awaitsDrive: true,
      })
    })

    it("needs a driver once a signal is written, to land it", () => {
      expect(isOrphan(wait("capture", ".gtd/SIGNAL.json"), none)).toBe(true)
    })

    it("works once a driver runs to land the written signal", () => {
      const alive: DriverState = {
        kind: "pane",
        pane: { record: undefined, alive: true, busy: false, exit: null },
      }
      expect(worktreeStatus(wait("capture", ".gtd/SIGNAL.json"), alive)).toEqual({
        status: "working",
        label: "pr",
      })
    })
  })
})
