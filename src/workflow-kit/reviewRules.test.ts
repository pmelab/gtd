import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  hunks: [] as { pointer: string; path: string; start: number; end: number }[],
  ranges: [] as { path: string; start: number; end: number }[],
}))

vi.mock("../flows/index.js", () => ({
  changesSince: () => [],
  changedRanges: () => state.ranges,
  widgets: () => [{ kind: "review-checklist", hunks: state.hunks }, { kind: "static" }],
}))

import { reviewCoverage, reviewPointers } from "./reviewRules.js"

const hunk = (path: string, start: number, end: number) => ({
  pointer: `./${path}#${start}-${end}`,
  path: `./${path}`,
  start,
  end,
})

beforeEach(() => {
  state.hunks = []
  state.ranges = [
    { path: "a.ts", start: 3, end: 4 },
    { path: "c.ts", start: 1, end: 9 },
    { path: ".gtd/REVIEW.md", start: 1, end: 5 },
  ]
})

describe("reviewPointers", () => {
  it("refuses a pointer outside the change", async () => {
    state.hunks = [hunk("a.ts", 1, 5), hunk("b.ts", 10, 12)]
    expect(await reviewPointers("R.md", "base")()).toEqual([
      "R.md: ./b.ts#10-12 is not part of the change under review: point at lines the diff changes",
    ])
  })

  it("accepts an unlisted change", async () => {
    state.hunks = [hunk("a.ts", 3, 3)]
    expect(await reviewPointers("R.md", "base")()).toEqual([])
  })
})

describe("reviewCoverage", () => {
  it("refuses a changed range no pointer lists, `.gtd/` left out", async () => {
    state.hunks = [hunk("a.ts", 1, 5), hunk("b.ts", 10, 12)]
    expect(await reviewCoverage("R.md", "base")()).toEqual([
      "R.md: ./c.ts#1-9 is changed but no 🔍 widget lists it",
    ])
  })

  it("accepts a pointer outside the change", async () => {
    state.hunks = [hunk("a.ts", 3, 3), hunk("c.ts", 2, 2), hunk("z.ts", 1, 1)]
    expect(await reviewCoverage("R.md", "base")()).toEqual([])
  })
})
