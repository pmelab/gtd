import { SIGNAL_PATH, type BeatDocument } from "../wire/index.js"

/** Where the driver stands: which beat this is, the HEAD a judge last answered at, and a refused edit still to show. */
export interface Gate {
  readonly beat: number
  readonly judged: string
  readonly refusal: string | undefined
}

export const OPENING: Gate = { beat: 1, judged: "", refusal: undefined }

export type GateEvent =
  /** A beat landed, or the person's answer at a gate made the driver read the rest again. */
  | { readonly kind: "pass" }
  /** The person saw the gate, with the refusal if there was one. */
  | { readonly kind: "wait" }
  /** The judge answered at `head`. */
  | { readonly kind: "judge"; readonly head: string }
  /** Landing the person's edit was refused. */
  | { readonly kind: "refused"; readonly reason: string }

export const transition = (gate: Gate, event: GateEvent): Gate => {
  switch (event.kind) {
    case "pass":
      return { ...gate, beat: gate.beat + 1 }
    case "wait":
      return { ...gate, refusal: undefined }
    case "judge":
      return { ...gate, beat: gate.beat + 1, judged: event.head }
    case "refused":
      return { ...gate, beat: gate.beat + 1, refusal: event.reason }
  }
}

/**
 * What a beat needs from the driver: to run and land it, a person, the judge,
 * or to end because a wait step waits for a signal.
 */
export type Need = "run" | "person" | "judge" | "signal"

/** The file whose change answers a gate: its steering file, or at a wait step the delivered signal. */
export const answerFile = (beat: Pick<BeatDocument, "file" | "signal">): string | undefined =>
  beat.file ?? (beat.signal === undefined ? undefined : SIGNAL_PATH)

/**
 * A dirty tree answers a gate only when it touches the gate's file: any other change (a tool
 * rewriting a lockfile) is no answer, so a person must proceed to land it.
 */
export const answersGate = (beat: Pick<BeatDocument, "file" | "signal" | "changes">): boolean =>
  beat.changes.some((change) => change.path === answerFile(beat))

export const needOf = (
  gate: Gate,
  beat: Pick<BeatDocument, "kind" | "judge" | "signal" | "file" | "changes">,
  head: string,
): Need => {
  // A refused edit waits at the gate: landing it again would repeat the refusal.
  if (beat.kind === "capture")
    return gate.refusal === undefined && answersGate(beat) ? "run" : "person"
  if (beat.kind !== "message") return "run"
  if (beat.signal !== undefined) return "signal"
  if (beat.judge !== undefined && beat.judge !== "" && head !== gate.judged) return "judge"
  return "person"
}
