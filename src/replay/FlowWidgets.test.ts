import { describe, expect, it } from "vitest"
import { onlyAnswers } from "../flows/internal.js"
import { flowWidgets } from "./FlowWidgets.js"

const only = (before: string, after: string): boolean =>
  onlyAnswers(flowWidgets, { path: "f", status: "modified", before, after })

describe("onlyAnswers", () => {
  const doc =
    "# R\n\nProse.\n\n### 🔘 Pick\n\n- [x] a\n- [ ] b\n- [ ] ✏️\n\n### ❔ Ship?\n\n- [ ] Yes\n\n### 🔍 F\n\n- [ ] ./a.ts#2 — note\n- [ ] ./a.ts#3 — nit\n"

  it("is true for no change, ticks, radio picks, an own answer and a deleted pointer", () => {
    expect(only(doc, doc)).toBe(true)
    expect(only(doc, doc.replace("- [x] a", "- [ ] a").replace("- [ ] b", "- [X] b"))).toBe(true)
    expect(only(doc, doc.replace("- [ ] Yes", "- [x] Yes"))).toBe(true)
    expect(only(doc, doc.replace("- [ ] ✏️", "- [x] ✏️ my own"))).toBe(true)
    expect(
      only(
        doc,
        doc.replace("- [ ] ./a.ts#2", "- [x] ./a.ts#2").replace("- [ ] ./a.ts#3 — nit\n", ""),
      ),
    ).toBe(true)
  })

  it("is true for a rewrap: whitespace alone is no edit", () => {
    const long = doc.replace("Prose.", "Some prose that runs on.")
    expect(only(long, long.replace("prose that runs", "prose\nthat  runs"))).toBe(true)
    expect(only(long, long.replace("runs on.", "runs on.  "))).toBe(true)
  })

  it("is false when a space between words goes: that is an edit, not a rewrap", () => {
    expect(only(doc, doc.replace("- [ ] Yes", "- [ ] Y es"))).toBe(false)
  })

  it("is false for a footnote, a prose edit, a renamed or deleted option, or a footnote in an own answer", () => {
    expect(only(doc, doc.replace("Prose.", "Prose.[^1]") + "\n[^1]: note\n")).toBe(false)
    expect(only(doc, doc + "\n[^1]: a note without a marker\n")).toBe(false)
    expect(only(doc, doc.replace("Prose.", "Better prose."))).toBe(false)
    expect(only(doc, doc.replace("- [ ] b", "- [ ] c"))).toBe(false)
    expect(only(doc, doc.replace("- [ ] ✏️", "- [x] ✏️ mine[^1]") + "\n[^1]: why\n")).toBe(false)
    expect(only(doc, doc.replace("- [ ] b\n", ""))).toBe(false)
    expect(only(doc, doc.replace("— nit", "— a nit"))).toBe(false)
  })

  it("is true when the landing created, deleted or left the file alone", () => {
    expect(onlyAnswers(flowWidgets, undefined)).toBe(true)
    expect(
      onlyAnswers(flowWidgets, { path: "f", status: "added", before: undefined, after: doc }),
    ).toBe(true)
    expect(
      onlyAnswers(flowWidgets, { path: "f", status: "deleted", before: doc, after: undefined }),
    ).toBe(true)
  })
})
