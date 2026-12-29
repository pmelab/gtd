import { describe, expect, it } from "vitest"
import {
  bookendAt,
  boundsEpisode,
  namesUnpin,
  openingParams,
  repinAnchor,
  repinTarget,
  subjectBoundsEpisode,
} from "./Lifecycle.js"
import type { ReachedStep, ReplayOutcome } from "./Replay.js"
import { formatCommitMessage, parseCommitMessage, treeFromRecord } from "./index.js"

const INITIAL = "idle"

const message = (spec: Parameters<typeof formatCommitMessage>[0]) =>
  parseCommitMessage(formatCommitMessage(spec))

const step = (name: string, occurrence = 1) =>
  ({ name, id: { name, occurrence } }) as unknown as ReachedStep

const rest = (at: ReachedStep, trace: readonly ReachedStep[] = [at]): ReplayOutcome => ({
  kind: "rest",
  rest: at,
  trace,
  landed: undefined,
})

const ended = (trace: readonly ReachedStep[]): ReplayOutcome => ({
  kind: "ended",
  via: "return",
  trace,
  landed: undefined,
})

const named = { workflow: "feat", pinCommitted: false }
const unnamed = { workflow: undefined, pinCommitted: false }

describe("whether a commit bounds an episode", () => {
  it("bounds at a commit gtd did not write", () => {
    expect(boundsEpisode(INITIAL, parseCommitMessage("fix: a typo"))).toBe(true)
  })

  it("bounds at a step commit entering the first step", () => {
    expect(boundsEpisode(INITIAL, message({ actor: "agent", from: "work", to: INITIAL }))).toBe(
      true,
    )
  })

  it("does not bound at a step commit entering any other step", () => {
    expect(boundsEpisode(INITIAL, message({ actor: "agent", from: "work", to: "review" }))).toBe(
      false,
    )
  })

  it("does not bound at a pin commit naming the first step", () => {
    const pin = message({ actor: "check", from: "gtd:pin", to: INITIAL, pin: "add" })
    expect(boundsEpisode(INITIAL, pin)).toBe(false)
  })

  it("reads the same off a subject alone, with either pin spelling", () => {
    expect(subjectBoundsEpisode(INITIAL, "fix: a typo")).toBe(true)
    expect(subjectBoundsEpisode(INITIAL, `gtd(agent): work → ${INITIAL}`)).toBe(true)
    expect(subjectBoundsEpisode(INITIAL, "gtd(agent): work → review")).toBe(false)
    expect(subjectBoundsEpisode(INITIAL, `gtd(check): gtd:pin → ${INITIAL}`)).toBe(false)
    expect(subjectBoundsEpisode(INITIAL, `gtd(check): pin → ${INITIAL}`)).toBe(false)
    // A machine named like the first step must not end the episode.
    expect(subjectBoundsEpisode(INITIAL, `gtd(check): leg → ${INITIAL}`)).toBe(false)
    expect(subjectBoundsEpisode(INITIAL, "gtd(check): m1 → leg")).toBe(false)
  })

  it("never reads a bare human subject as a boundary off a subject alone", () => {
    expect(subjectBoundsEpisode(INITIAL, `gtd(human): ${INITIAL}`)).toBe(false)
  })
})

describe("whether a commit enters the unpin beat", () => {
  it("names the unpin state of the commit's format", () => {
    expect(namesUnpin(message({ actor: "agent", from: "work", to: "gtd:unpin" }))).toBe(true)
    expect(namesUnpin(message({ actor: "agent", from: "work", to: "review" }))).toBe(false)
  })
})

describe("the bookend a rest is", () => {
  it("pins a started process that has no pin", () => {
    const bookend = bookendAt(rest(step("work")), named, INITIAL, false)
    expect(bookend).toMatchObject({ pin: "add", state: "gtd:pin", step: { name: "work" } })
    expect(bookend?.stepDef).toMatchObject({ actor: "check", kind: "script" })
    expect(bookend?.stepDef.content).toContain("gtd bundle")
  })

  it("is no bookend on a pinned process mid-flow", () => {
    expect(bookendAt(rest(step("work")), named, INITIAL, true)).toBeUndefined()
  })

  it("is no bookend before a default-workflow process is underway", () => {
    expect(bookendAt(rest(step(INITIAL)), unnamed, INITIAL, false)).toBeUndefined()
  })

  it("unpins an ended pinned flow, resting on its last step", () => {
    const bookend = bookendAt(ended([step("work"), step("ship")]), named, INITIAL, true)
    expect(bookend).toMatchObject({ pin: "remove", state: "gtd:unpin", step: { name: "ship" } })
    expect(bookend?.stepDef.content).toContain("rm -f")
  })

  it("unpins a default-workflow process back at the first step once its pin was committed", () => {
    const outcome = rest(step(INITIAL, 2))
    const run = { workflow: undefined, pinCommitted: true }
    expect(bookendAt(outcome, run, INITIAL, false)).toMatchObject({ pin: "remove" })
  })

  it("is no bookend at an ended flow that was never pinned", () => {
    expect(bookendAt(ended([step("work")]), named, INITIAL, false)).toBeUndefined()
  })
})

describe("the opening params", () => {
  const run = { ...named, pinnedVars: { ticket: "42", empty: "" } }

  it("are the set parameters on the opening pin beat", () => {
    expect(openingParams({ pin: "add", run })).toEqual({ ticket: "42" })
  })

  it("are absent on a repin, off a pin beat, or without parameters", () => {
    expect(openingParams({ pin: "add", run: { ...run, pinCommitted: true } })).toBeUndefined()
    expect(openingParams({ pin: undefined, run })).toBeUndefined()
    expect(openingParams({ pin: "add", run: { ...named, pinnedVars: {} } })).toBeUndefined()
  })
})

describe("the repin target", () => {
  it("is the step the process rests at", () => {
    expect(repinTarget({ pin: undefined, step: { name: "work" } }, true)).toEqual({ to: "work" })
  })

  it("refuses at a bookend or with no process underway", () => {
    expect(repinTarget({ pin: "add", step: { name: "work" } }, true)).toHaveProperty("refusal")
    expect(repinTarget({ pin: "remove", step: { name: "work" } }, true)).toHaveProperty("refusal")
    expect(repinTarget({ pin: undefined, step: { name: INITIAL } }, false)).toHaveProperty(
      "refusal",
    )
  })
})

describe("the repin anchor", () => {
  const diverged: ReplayOutcome = { kind: "divergence", message: "", at: "abc", reached: "work" }
  const input = (reached: string | undefined) => ({
    diverged,
    pinned: true,
    workflow: "feat" as string | undefined,
    initial: INITIAL,
    tree: treeFromRecord({}),
    replayWith: async (trial: { readonly message: string }): Promise<ReplayOutcome> => {
      expect(parseCommitMessage(trial.message).pin).toBe("add")
      return { kind: "divergence", message: "", at: "abc", reached }
    },
  })

  it("anchors where replay diverged, at the step the trial reaches", async () => {
    expect(await repinAnchor(input("review"))).toEqual({ at: "abc", to: "review" })
  })

  it("anchors at the unpin when the flow ends instead", async () => {
    expect(await repinAnchor(input(undefined))).toEqual({ at: "abc", to: "gtd:unpin" })
  })

  it("refuses to continue a default-workflow process at its first step", async () => {
    expect(await repinAnchor({ ...input(INITIAL), workflow: undefined })).toHaveProperty("error")
  })

  it("anchors nothing without a divergence or a pin", async () => {
    expect(await repinAnchor({ ...input("review"), pinned: false })).toBeUndefined()
    expect(await repinAnchor({ ...input("review"), diverged: rest(step("work")) })).toBeUndefined()
  })
})
