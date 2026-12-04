import { describe, expect, it } from "vitest"
import { agentFindings, answerFindings, landingFindings } from "./WidgetRules.js"
import { parseWidgets } from "./index.js"

const lines = (...ls: string[]): string => `${ls.join("\n")}\n`
const answers = (content: string): string[] =>
  answerFindings(parseWidgets(content)).map((f) => `${(f.line ?? -1) + 1}: ${f.message}`)
const agent = (content: string): string[] =>
  agentFindings(parseWidgets(content)).map(
    (f) => `${f.line === undefined ? "-" : f.line + 1}: ${f.message}`,
  )

describe("answerFindings", () => {
  it("requires an answer to a single select", () => {
    expect(answers(lines("## 🔘 Store?", "", "- [ ] Redis", "- [ ] ✏️"))).toEqual([
      '1: "Store?": pick one option or write a ✏️ answer, or add an annotation to send it back',
    ])
  })

  it("accepts a ticked option or a written custom answer", () => {
    expect(answers(lines("## 🔘 Store?", "", "- [x] Redis"))).toEqual([])
    expect(answers(lines("## 🔘 Store?", "", "- [ ] Redis", "- [ ] ✏️ none of these"))).toEqual([])
  })

  it("requires every hunk of a review checklist", () => {
    expect(answers(lines("## 🔍 Chunk", "", "- [x] ./a.ts#1-2", "- [ ] ./b.ts#3-4"))).toEqual([
      '1: "Chunk": tick every hunk (1 unticked), or add an annotation to send it back',
    ])
  })

  it("leaves multi selects and booleans optional", () => {
    expect(answers(lines("## ☑️ Which?", "", "- [ ] a", "", "## ❔ Ok?", "", "- [ ] Yes"))).toEqual(
      [],
    )
  })

  it("lifts every requirement once the file is annotated", () => {
    expect(
      answers(lines("Intro.[^1]", "", "## 🔘 Store?", "", "- [ ] Redis", "", "[^1]: Why at all?")),
    ).toEqual([])
  })
})

describe("agentFindings", () => {
  it("refuses an annotation left in the file", () => {
    expect(agent(lines("Intro.[^1]", "", "[^1]: Why?"))).toEqual([
      "3: annotation [^1] is still in the file: work what it says into the document, then remove the marker and its note",
    ])
  })

  it("accepts a hunk pointer wherever it points", () => {
    expect(agent(lines("## 🔍 Chunk", "", "- [ ] ./b.ts#10-12"))).toEqual([])
  })
})

describe("landingFindings", () => {
  const review = (intro: string, ...hunks: string[]): string =>
    lines(intro, "", "## 🔍 Chunk", "", ...hunks)
  const landing = (pending: string, committed?: string): string[] =>
    landingFindings(pending, committed).map((f) => `${(f.line ?? -1) + 1}: ${f.message}`)

  it("refuses unticked hunks when the landing changed only answers", () => {
    const committed = review("Intro.", "- [ ] ./a.ts#1-2", "- [ ] ./b.ts#3-4")
    expect(landing(review("Intro.", "- [x] ./a.ts#1-2", "- [ ] ./b.ts#3-4"), committed)).toEqual([
      '3: "Chunk": tick every hunk (1 unticked), or add an annotation to send it back',
    ])
  })

  it("accepts a landing once every hunk is ticked or its pointer deleted", () => {
    const committed = review("Intro.", "- [ ] ./a.ts#1-2", "- [ ] ./b.ts#3-4")
    expect(landing(review("Intro.", "- [x] ./a.ts#1-2"), committed)).toEqual([])
  })

  it("accepts a prose edit, which sends the file back to the agent", () => {
    const committed = review("Intro.", "- [ ] ./a.ts#1-2")
    expect(landing(review("Intro, but shorter.", "- [ ] ./a.ts#1-2"), committed)).toEqual([])
  })

  it("accepts a footnote, which sends the file back to the agent", () => {
    const committed = review("Intro.", "- [ ] ./a.ts#1-2")
    expect(landing(`${review("Intro.[^1]", "- [ ] ./a.ts#1-2")}\n[^1]: Why?\n`, committed)).toEqual(
      [],
    )
  })

  it("asks for answers in a file with no landed version", () => {
    expect(landing(review("Intro.", "- [ ] ./a.ts#1-2"))).toEqual([
      '3: "Chunk": tick every hunk (1 unticked), or add an annotation to send it back',
    ])
  })
})
