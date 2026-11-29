import { describe, expect, it } from "vitest"
import {
  landFields,
  noopText,
  renderLandJson,
  type LandFields,
  type LandResultSource,
} from "./Land.js"
import { WIRE_SCHEMA } from "./index.js"

describe("landFields / renderLandJson", () => {
  const sample: LandFields = {
    schema: WIRE_SCHEMA,
    settled: false,
    idle: false,
    state: "build.review.closing",
    subject: "gtd(agent): build.fixing",
    cost: 0.42,
    model: "smart",
  }

  it("renderLandJson emits exactly schema/settled/idle/state/subject/cost/model, newline-terminated", () => {
    const line = renderLandJson(landFields(sample))
    expect(line.endsWith("\n")).toBe(true)
    expect(JSON.parse(line)).toEqual(sample)
  })

  it("renderLandJson carries null subject/cost/model verbatim for a genuine no-op — never omitted", () => {
    const noop: LandFields = {
      schema: WIRE_SCHEMA,
      settled: true,
      idle: true,
      state: "idle",
      subject: null,
      cost: null,
      model: null,
    }
    expect(renderLandJson(landFields(noop))).toBe(JSON.stringify(noop) + "\n")
  })

  it("landFields is a real reorder, not an identity copy: takes a LandResultSource-shaped value (Program.ts's LandResult field order) and pins it into LandFields' own declared order", () => {
    // Written in `LandResultSource`'s (== `LandResult`'s) own field order —
    // state/subject/cost/model/settled/idle — the opposite of
    // `LandFields`' settled/idle/state/subject/cost/model, so this
    // test would fail if `landFields` stopped reordering.
    const resultShaped: LandResultSource = {
      state: "build.review.closing",
      subject: "gtd(agent): build.fixing",
      cost: 0.42,
      model: "smart",
      settled: false,
      idle: false,
    }
    expect(Object.keys(landFields(resultShaped))).toEqual([
      "schema",
      "settled",
      "idle",
      "state",
      "subject",
      "cost",
      "model",
    ])
  })
})

describe("noopText", () => {
  it("names the state", () => {
    expect(noopText("idle")).toBe('nothing to do at "idle"\n')
  })
})
