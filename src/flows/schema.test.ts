import { describe, expect, it } from "vitest"
import type { Widget } from "./api.js"
import {
  describeSchema,
  documentOf,
  many,
  reviewChecklist,
  schemaFindings,
  section,
  singleSelect,
  steeringFile,
} from "./schema.js"

const base = { line: 1, annotations: [], answered: true }
const heading = (title: string): Widget => ({
  ...base,
  kind: "static",
  title,
  markdown: `## ${title}\n\ntext`,
})
const question = (title: string): Widget => ({
  ...base,
  kind: "single-select",
  title,
  description: "",
  options: [{ label: "a", checked: true }],
})
const review = (...pointers: string[]): Widget => ({
  ...base,
  kind: "review-checklist",
  title: "Review",
  description: "",
  hunks: pointers.map((p) => {
    const [path, range] = p.split("#") as [string, string]
    const [start, end] = range.split("-").map(Number) as [number, number]
    return {
      pointer: p,
      path,
      start,
      end: end ?? start,
      note: "",
      checked: true,
    }
  }),
})

const plan = steeringFile(".gtd/PLAN.md", {
  sections: [section("Plan"), section("Questions", many(singleSelect()))],
})

describe("steering schema", () => {
  it("accepts a fixed section and any number of questions", () => {
    const widgets = [heading("Plan"), heading("Questions"), question("A"), question("B")]
    expect(schemaFindings(plan, widgets)).toEqual([])
  })

  it("flags an edited heading as a missing section", () => {
    const findings = schemaFindings(plan, [heading("The plan"), heading("Questions")])
    expect(findings).toEqual([`missing section "Plan" (headings are matched by their text)`])
  })

  it("matches a heading without its footnote marker", () => {
    const widgets = [
      { ...heading("Plan"), markdown: "## Plan[^1]\n\ntext" },
      heading("Questions"),
      question("A"),
    ]
    expect(schemaFindings(plan, widgets)).toEqual([])
  })

  it("flags a widget the section does not allow", () => {
    const findings = schemaFindings(plan, [heading("Plan"), question("A"), heading("Questions")])
    expect(findings).toEqual([
      `section "Plan": "A" is a single select the schema does not allow here`,
    ])
  })

  it("flags a missing fixed widget", () => {
    const one = steeringFile("f.md", {
      sections: [section("Pick", singleSelect())],
    })
    expect(schemaFindings(one, [heading("Pick")])).toEqual([
      `section "Pick": missing 🔘 single select widget`,
    ])
  })

  it("describes the schema for the prompt and the gate page", () => {
    expect(describeSchema(plan)).toContain("- ## Questions\n  - any number of 🔘 single select")
  })

  it("reads a typed document by section", () => {
    const doc = documentOf(plan, [heading("Plan"), heading("Questions"), question("A")])
    expect(doc.sections["Questions"]!.map((w) => w.title)).toEqual(["A"])
    expect(doc.sections["Plan"]).toEqual([])
  })
})

describe("review checklist against `since`", () => {
  const schema = steeringFile("r.md", {
    sections: [section("Review", many(reviewChecklist({ since: "abc", coverage: true })))],
  })
  const ranges = () => [{ path: "src/a.ts", start: 10, end: 20 }]

  it("accepts pointers that cover the change", () => {
    expect(schemaFindings(schema, [heading("Review"), review("./src/a.ts#12-14")], ranges)).toEqual(
      [],
    )
  })

  it("refuses a pointer outside the change", () => {
    expect(
      schemaFindings(
        schema,
        [heading("Review"), review("./src/a.ts#12-14", "./src/b.ts#1")],
        ranges,
      ),
    ).toEqual(["./src/b.ts#1 is not part of the change since abc: point at lines the diff changes"])
  })

  it("refuses a changed range no pointer lists", () => {
    expect(schemaFindings(schema, [heading("Review"), review("./src/a.ts#30")], ranges)).toEqual([
      "./src/a.ts#30 is not part of the change since abc: point at lines the diff changes",
      "./src/a.ts#10-20 is changed but no 🔍 widget lists it",
    ])
  })

  it("skips the pointer check with `pointers: false`", () => {
    const loose = steeringFile("r.md", {
      sections: [section("Review", many(reviewChecklist({ since: "abc", pointers: false })))],
    })
    expect(schemaFindings(loose, [heading("Review"), review("./src/b.ts#1")], ranges)).toEqual([])
  })

  it("accepts several review widgets in one section", () => {
    const widgets = [heading("Review"), review("./src/a.ts#12-14"), review("./src/a.ts#15-20")]
    expect(schemaFindings(schema, widgets, ranges)).toEqual([])
  })
})
