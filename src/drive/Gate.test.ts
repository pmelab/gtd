import { describe, expect, it } from "vitest"
import { OPENING, needOf, transition, type Gate, type GateEvent } from "./Gate.js"

const noFile = { file: undefined, changes: [] }
const gateFile = ".gtd/REVIEW.md"
const edited = { file: gateFile, changes: [{ status: "M", path: gateFile }] }
const elsewhere = { file: gateFile, changes: [{ status: "M", path: "pnpm-lock.yaml" }] }

const at = (gate: Partial<Gate>): Gate => ({ ...OPENING, ...gate })

describe("transition", () => {
  it.each<[string, Gate, GateEvent, Gate]>([
    ["pass moves to the next beat", at({}), { kind: "pass" }, at({ beat: 2 })],
    [
      "pass keeps a refusal not yet shown",
      at({ beat: 2, refusal: "r" }),
      { kind: "pass" },
      at({ beat: 3, refusal: "r" }),
    ],
    [
      "pass keeps the HEAD the judge answered at",
      at({ judged: "h" }),
      { kind: "pass" },
      at({ beat: 2, judged: "h" }),
    ],
    ["wait clears the refusal it showed", at({ refusal: "r" }), { kind: "wait" }, at({})],
    ["wait stays at the same beat", at({ beat: 3 }), { kind: "wait" }, at({ beat: 3 })],
    [
      "judge records the HEAD and moves on",
      at({}),
      { kind: "judge", head: "h" },
      at({ beat: 2, judged: "h" }),
    ],
    [
      "a refused edit is kept to show at the gate",
      at({ beat: 2 }),
      { kind: "refused", reason: "r" },
      at({ beat: 3, refusal: "r" }),
    ],
  ])("%s", (_, gate, event, expected) => {
    expect(transition(gate, event)).toEqual(expected)
  })
})

describe("needOf", () => {
  it.each<[string, Gate, Parameters<typeof needOf>[1], string, ReturnType<typeof needOf>]>([
    [
      "a script runs",
      at({}),
      { kind: "script", judge: undefined, signal: undefined, ...noFile },
      "h",
      "run",
    ],
    [
      "a prompt runs",
      at({}),
      { kind: "prompt", judge: undefined, signal: undefined, ...noFile },
      "h",
      "run",
    ],
    [
      "a commit runs",
      at({}),
      { kind: "commit", judge: undefined, signal: undefined, ...noFile },
      "h",
      "run",
    ],
    [
      "a capture that edits the gate file lands",
      at({}),
      { kind: "capture", judge: undefined, signal: undefined, ...edited },
      "h",
      "run",
    ],
    [
      "a capture outside the gate file waits for a person",
      at({}),
      { kind: "capture", judge: undefined, signal: undefined, ...elsewhere },
      "h",
      "person",
    ],
    [
      "a capture at a gate with no file waits for a person",
      at({}),
      { kind: "capture", judge: undefined, signal: undefined, ...noFile },
      "h",
      "person",
    ],
    [
      "a capture that edits the gate file and more lands",
      at({}),
      {
        kind: "capture",
        judge: undefined,
        signal: undefined,
        ...edited,
        changes: [...edited.changes, ...elsewhere.changes],
      },
      "h",
      "run",
    ],
    [
      "a delivered signal at a wait step lands",
      at({}),
      {
        kind: "capture",
        judge: undefined,
        signal: { kinds: ["checks"] },
        file: undefined,
        changes: [{ status: "A", path: ".gtd/SIGNAL.json" }],
      },
      "h",
      "run",
    ],
    [
      "a stray change at a wait step waits for a person",
      at({}),
      {
        kind: "capture",
        judge: undefined,
        signal: { kinds: ["checks"] },
        ...elsewhere,
        file: undefined,
      },
      "h",
      "person",
    ],
    [
      "a refused capture waits for a person",
      at({ refusal: "r" }),
      { kind: "capture", judge: undefined, signal: undefined, ...edited },
      "h",
      "person",
    ],
    [
      "a gate waits for a person",
      at({}),
      { kind: "message", judge: undefined, signal: undefined, ...noFile },
      "h",
      "person",
    ],
    [
      "a wait step ends the driver",
      at({}),
      { kind: "message", judge: undefined, signal: { kinds: ["ci"] }, ...noFile },
      "h",
      "signal",
    ],
    [
      "a judge gate asks the judge",
      at({}),
      { kind: "message", judge: "{}", signal: undefined, ...noFile },
      "h",
      "judge",
    ],
    [
      "a judge gate already answered at HEAD waits for a person",
      at({ judged: "h" }),
      { kind: "message", judge: "{}", signal: undefined, ...noFile },
      "h",
      "person",
    ],
    [
      "a judge gate answered at another HEAD asks again",
      at({ judged: "old" }),
      { kind: "message", judge: "{}", signal: undefined, ...noFile },
      "h",
      "judge",
    ],
    [
      "an empty judge waits for a person",
      at({}),
      { kind: "message", judge: "", signal: undefined, ...noFile },
      "h",
      "person",
    ],
  ])("%s", (_, gate, beat, head, need) => {
    expect(needOf(gate, beat, head)).toBe(need)
  })
})
