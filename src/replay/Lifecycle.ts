import type { StateName, StepDef } from "../workflow/index.js"
import { pinScript, unpinScript } from "../emit/index.js"
import { PIN_PATH } from "../wire/index.js"
import type { EpisodeCommit, ReachedStep, ReplayOutcome } from "./Replay.js"
import {
  formatCommitMessage,
  LEG_STATE,
  LEGACY_PIN_STATES,
  parseCommitMessage,
  PIN_STATES,
  pinStateIn,
  type CommitMessage,
  type LegMark,
  type PinChange,
} from "./Trailers.js"

const ACTORS: ReadonlySet<string> = new Set([
  "agent",
  "human",
  "check",
  "commit",
  "judge",
  "signal",
])

/** Whether a subject's actor is one gtd writes. */
export const isGtdActor = (actor: string): boolean => ACTORS.has(actor)

/**
 * Where a process starts after the commit at `base` that bounds it: a hand-back
 * right after that commit belongs to the process before, not to this one.
 */
export const processStartAfter = (
  commits: readonly { readonly message: string }[],
  base: number,
): number => {
  const next = commits[base + 1]
  const handedBack = next !== undefined && parseCommitMessage(next.message).leg?.kind === "handback"
  return handedBack ? base + 2 : base + 1
}

/** A pin commit is no turn: it carries the pin alone. */
export const isPinCommit = ({ pin }: Pick<CommitMessage, "pin">): boolean => pin === "add"

/**
 * The one rule: a commit that is not a gtd step commit, or one entering the
 * flow's first step, bounds an episode from below. A pin commit's subject may
 * name the first step; it bounds nothing, nor does a lease or a hand-back.
 */
export const boundsEpisode = (
  initial: StateName,
  message: Pick<CommitMessage, "parsed" | "pin" | "leg">,
): boolean =>
  !isPinCommit(message) &&
  message.leg === undefined &&
  (message.parsed === undefined ||
    !isGtdActor(message.parsed.actor) ||
    message.parsed.to === initial)

/**
 * `boundsEpisode` read off a subject alone. A bare `gtd(human): <x>` subject
 * is never a boundary: it may be an opening, which takes priority over the
 * first-step check, and only the `Gtd-Step` trailer could tell it apart from
 * a self-loop. So this may only walk a few commits further back than needed,
 * never stop short of a real boundary.
 */
export const subjectBoundsEpisode = (initial: StateName, subject: string): boolean => {
  const { parsed } = parseCommitMessage(subject)
  if (parsed?.actor === "human" && parsed.from === undefined) return false
  if (parsed?.actor === "check" && (parsed.from === LEG_STATE || parsed.to === LEG_STATE))
    return false
  // The subject carries no format, so either spelling of the pin state counts.
  const pinned =
    parsed?.actor === "check" &&
    (parsed.from === PIN_STATES.add || parsed.from === LEGACY_PIN_STATES.add)
  return boundsEpisode(initial, {
    parsed,
    pin: pinned ? "add" : undefined,
    leg: undefined,
  })
}

/** The lease a leg holds on a process: whom a driver must be to drive it. */
export interface Lease {
  readonly id: string
  readonly machine: string
  /** The lease commit. */
  readonly hash: string
}

const short = (hash: string): string => hash.slice(0, 7)

const handBackFault = (
  hash: string,
  leg: LegMark,
  lease: Lease | undefined,
): string | undefined => {
  if (lease === undefined)
    return `gtd: commit ${short(hash)} hands leg ${leg.id} back, but no lease is open`
  if (leg.id !== lease.id || leg.machine !== lease.machine)
    return `gtd: commit ${short(hash)} hands leg ${leg.id} on ${leg.machine} back, but leg ${lease.id} on ${lease.machine} holds the lease of ${short(lease.hash)}`
  return undefined
}

/**
 * The lease still open after a process's commits, oldest first. A hand-back
 * that closes no open lease, or a lease while one is open, is a fault in the
 * history.
 */
export const openLease = (
  commits: readonly {
    readonly hash: string
    readonly leg: LegMark | undefined
  }[],
): { readonly lease: Lease | undefined } | { readonly fault: string } => {
  let lease: Lease | undefined
  for (const { hash, leg } of commits) {
    if (leg === undefined) continue
    if (leg.kind === "lease") {
      if (lease !== undefined)
        return {
          fault: `gtd: commit ${short(hash)} leases the process to leg ${leg.id}, but leg ${lease.id} still holds the lease of ${short(lease.hash)} — no hand-back closed it`,
        }
      lease = { id: leg.id, machine: leg.machine, hash }
    } else {
      const fault = handBackFault(hash, leg, lease)
      if (fault !== undefined) return { fault }
      lease = undefined
    }
  }
  return { lease }
}

/** The commit that leases a process to a leg. */
export const leaseMessage = (leg: { readonly id: string; readonly machine: string }): string =>
  formatCommitMessage({
    actor: "check",
    from: LEG_STATE,
    to: leg.machine,
    leg: { kind: "lease", id: leg.id, machine: leg.machine },
  })

/** The commit that hands back the lease `message` gave to leg `id`; `undefined` when it gave that leg none. */
export const handBackMessage = (message: string, id: string): string | undefined => {
  const { leg } = parseCommitMessage(message)
  if (leg?.kind !== "lease" || leg.id !== id) return undefined
  return formatCommitMessage({
    actor: "check",
    from: leg.machine,
    to: LEG_STATE,
    leg: { kind: "handback", id: leg.id, machine: leg.machine },
  })
}

/** Whether a commit enters the unpin beat: the flow ended, no step follows. */
export const namesUnpin = (message: CommitMessage): boolean => {
  const unpin = pinStateIn(message.format, "remove")
  return unpin !== undefined && message.parsed?.to === unpin
}

/** What a process's bookend decisions read from its run. */
export interface LifecycleRun {
  readonly workflow: string | undefined
  readonly pinCommitted: boolean
}

export const underwayAt = (run: LifecycleRun, step: ReachedStep, initial: StateName): boolean =>
  run.workflow !== undefined || step.name !== initial || step.id.occurrence !== 1

// A default-workflow process back at the first step has ended, as a returned flow has.
const flowEnded = (outcome: ReplayOutcome, run: LifecycleRun, initial: StateName): boolean =>
  outcome.kind === "ended" ||
  (outcome.kind === "rest" &&
    run.workflow === undefined &&
    outcome.rest.name === initial &&
    underwayAt(run, outcome.rest, initial))

const bookendStepDef = (pin: PinChange): StepDef => ({
  actor: "check",
  kind: "script",
  content: pin === "add" ? pinScript(PIN_PATH) : unpinScript(PIN_PATH),
})

export interface Bookend {
  readonly pin: PinChange
  readonly stepDef: StepDef
  readonly state: string
  /** The step the process rests at — at an unpin, the flow's last step. */
  readonly step: ReachedStep
  readonly trace: readonly ReachedStep[]
}

/**
 * Whether the rest is a pin or an unpin beat. A started process pins first —
 * again, should a turn have deleted the pin; a pinned flow that ended unpins
 * before the closing commit. A bookend has its own script and no step's.
 */
export const bookendAt = (
  outcome: ReplayOutcome,
  run: LifecycleRun,
  initial: StateName,
  pinned: boolean,
): Bookend | undefined => {
  const of = (pin: PinChange, step: ReachedStep | undefined, trace: readonly ReachedStep[]) =>
    step === undefined
      ? undefined
      : { pin, stepDef: bookendStepDef(pin), state: PIN_STATES[pin], step, trace }
  if (outcome.kind !== "rest" && outcome.kind !== "ended") return undefined
  if (flowEnded(outcome, run, initial)) {
    if (!pinned && !run.pinCommitted) return undefined
    const step = outcome.kind === "rest" ? outcome.rest : outcome.trace.at(-1)
    return of("remove", step, outcome.trace)
  }
  if (outcome.kind !== "rest" || pinned || !underwayAt(run, outcome.rest, initial)) return undefined
  return of("add", outcome.rest, outcome.trace)
}

/** A run started with parameters has what it needs: its driver passes the gate after the opening pin. */
export const openingParams = (rest: {
  readonly pin: PinChange | undefined
  readonly run: LifecycleRun & { readonly pinnedVars: Readonly<Record<string, string>> }
}): Record<string, string> | undefined => {
  if (rest.pin !== "add" || rest.run.pinCommitted) return undefined
  const set = Object.entries(rest.run.pinnedVars).filter(([, value]) => value !== "")
  return set.length > 0 ? Object.fromEntries(set) : undefined
}

/** The step an ordinary repin rests at — the one the process rests at now. */
export const repinTarget = (
  rest: { readonly pin: PinChange | undefined; readonly step: { readonly name: string } },
  underway: boolean,
): { readonly to: string } | { readonly refusal: string } => {
  if (rest.pin === "add")
    return {
      refusal:
        "the next beat pins the process already — run it (`gtd next --json=content`), then land",
    }
  if (rest.pin === "remove")
    return { refusal: "the flow has ended — its unpin beat is next, so there is nothing to repin" }
  if (!underway) return { refusal: "no gtd process is underway — nothing to repin" }
  return { to: rest.step.name }
}

/**
 * Where `gtd repin` anchors a pinned process the live workflow no longer
 * replays: the commit replay last stood on, and the step the live workflow
 * reaches from there on HEAD's tree — the unpin when the flow ends instead.
 * `undefined` when there is nothing to anchor: no divergence, or no pin.
 */
export const repinAnchor = async (input: {
  readonly diverged: ReplayOutcome
  readonly pinned: boolean
  readonly workflow: string | undefined
  readonly initial: StateName
  /** HEAD's tree. */
  readonly tree: EpisodeCommit["tree"]
  /** Replays the episode with `trial` appended. */
  readonly replayWith: (trial: EpisodeCommit) => Promise<ReplayOutcome>
}): Promise<
  | { readonly at: string; readonly to: string }
  | { readonly unreplayed: ReplayOutcome }
  | { readonly error: string }
  | undefined
> => {
  const { diverged } = input
  if (diverged.kind !== "divergence" || !input.pinned) return undefined
  // A trial anchor naming the reserved pin state diverges at whatever step the
  // flow reaches once it stands on HEAD's tree.
  const outcome = await input.replayWith({
    hash: "",
    message: formatCommitMessage({
      actor: "check",
      from: PIN_STATES.add,
      to: PIN_STATES.add,
      pin: "add",
      anchor: diverged.at,
    }),
    tree: input.tree,
  })
  if (outcome.kind !== "divergence") return { unreplayed: outcome }
  const to = outcome.reached ?? PIN_STATES.remove
  if (input.workflow === undefined && to === input.initial) {
    return {
      error: `gtd repin: the live workflow continues this process at "${to}", the default workflow's first step, where a finished process waits — run \`gtd abandon\` to start over`,
    }
  }
  return { at: diverged.at, to }
}
