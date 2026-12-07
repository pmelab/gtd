import { describe, expect, it } from "vitest"
import { applySteeringEdits, type SteeringAnchor } from "./index.js"
import { widgetFormat } from "./widget.js"

const lines = (...ls: string[]): string => `${ls.join("\n")}\n`

const doc = lines(
  "# Plan",
  "",
  "Context.",
  "",
  "## 🔘 Store?",
  "",
  "Redis is deployed.",
  "",
  "- [x] Redis",
  "- [ ] Memory",
  "- [ ] ✏️",
  "",
  "## ☑️ Which?",
  "",
  "- [ ] a",
  "- [ ] b",
  "",
  "## 🔍 Chunk",
  "",
  "- [ ] ./src/a.ts#3-5 — the limiter",
  "- [ ] ./src/b.ts#9",
  "",
  "## ❔ Ship?",
  "",
  "- [ ] Yes",
)

const applied = (anchor: SteeringAnchor, opts: { checked?: boolean; text?: string }): string => {
  const result = widgetFormat.apply(doc, anchor, opts)
  if (!result.ok) throw new Error(result.reason)
  return applySteeringEdits(doc, result.edits)
}

describe("widgetFormat.view", () => {
  it("shows static blocks and one node per widget, in file order", () => {
    const { nodes } = widgetFormat.view(doc)
    expect(nodes.map((n) => [n.title, n.status ?? n.block?.kind])).toEqual([
      ["Plan", "heading"],
      ["Context.", "paragraph"],
      ["Store?", "single-select"],
      ["Which?", "multi-select"],
      ["Chunk", "review-checklist"],
      ["Ship?", "boolean"],
    ])
  })

  it("gives a select its description, options and custom answer", () => {
    const select = widgetFormat.view(doc).nodes[2]!
    expect(select).toMatchObject({
      detail: "Redis is deployed.",
      answered: true,
      anchor: { kind: "question", index: 0 },
      children: [
        {
          title: "Redis",
          checked: true,
          anchor: { kind: "option", questionIndex: 0, index: 0 },
        },
        { title: "Memory", checked: false },
        {
          title: "",
          status: "custom",
          checked: false,
          anchor: { kind: "option", questionIndex: 0, index: 2 },
        },
      ],
    })
  })

  it("gives a review checklist its hunks with paths and ranges", () => {
    const chunk = widgetFormat.view(doc).nodes[4]!
    expect(chunk).toMatchObject({
      answered: false,
      children: [
        {
          title: "./src/a.ts#3-5 — the limiter",
          path: "src/a.ts",
          line: 3,
          endLine: 5,
        },
        { title: "./src/b.ts#9", path: "src/b.ts", line: 9 },
      ],
    })
  })
})

describe("widgetFormat.view inline markdown", () => {
  const doc = [
    "# Findings",
    "",
    "## 🔘 F1: the `bucket` key",
    "",
    "**High** · [src/limit.ts#12](./src/limit.ts#12)",
    "",
    "Hash it first.",
    "",
    "- [ ] Fix it with `sha256`",
    "- [ ] Accept",
    "",
  ].join("\n")
  const select = widgetFormat.view(doc).nodes.find((n) => n.status === "single-select")!

  it("gives a widget's title and its options' labels their inline structure", () => {
    expect(select.titleInline).toEqual([
      { kind: "text", value: "F1: the " },
      { kind: "code", value: "bucket" },
      { kind: "text", value: " key" },
    ])
    expect(select.children?.[0]?.titleInline).toContainEqual({ kind: "code", value: "sha256" })
  })

  it("renders a widget's description as prose blocks anchored at their own lines", () => {
    expect(select.body?.map((b) => b.anchor)).toEqual([
      { kind: "paragraph", line: 4 },
      { kind: "paragraph", line: 6 },
    ])
    expect(select.body?.[0]?.block?.inline).toContainEqual({
      kind: "link",
      href: "./src/limit.ts#12",
      children: [{ kind: "text", value: "src/limit.ts#12" }],
    })
  })
})

describe("widgetFormat.view base marker", () => {
  const SHA = "e9503c1a2b3c4d5e"
  it("reads the base, shortened to 7 characters, and hides the marker", () => {
    const v = widgetFormat.view(`<!-- base: ${SHA} -->\n\nHello\n`)
    expect(v.base).toBe("e9503c1")
    expect(JSON.stringify(v.nodes)).not.toContain("base:")
  })
  it("has no base without a marker", () => {
    expect(widgetFormat.view("Hello\n").base).toBeUndefined()
  })
  it("ignores a too-short or non-hex sha", () => {
    expect(widgetFormat.view("<!-- base: abc -->\n").base).toBeUndefined()
    expect(widgetFormat.view("<!-- base: zzzzzzzz -->\n").base).toBeUndefined()
  })
  it("takes the first of two markers", () => {
    const v = widgetFormat.view(`<!-- base: ${SHA} -->\n\n<!-- base: 1234567890 -->\n`)
    expect(v.base).toBe("e9503c1")
  })
  it("ignores a marker inside a code fence", () => {
    expect(widgetFormat.view(`\`\`\`\n<!-- base: ${SHA} -->\n\`\`\`\n`).base).toBeUndefined()
  })
})

describe("widgetFormat.apply", () => {
  it("ticks a single select's option and unticks the others", () => {
    expect(applied({ kind: "option", questionIndex: 0, index: 1 }, { checked: true })).toContain(
      "- [ ] Redis\n- [x] Memory\n- [ ] ✏️\n",
    )
  })

  it("writes a custom answer, unticking the options", () => {
    expect(
      applied({ kind: "option", questionIndex: 0, index: 2 }, { checked: true, text: "Postgres" }),
    ).toContain("- [ ] Redis\n- [ ] Memory\n- [x] ✏️ Postgres\n")
  })

  it("toggles a multi select option alone", () => {
    expect(applied({ kind: "option", questionIndex: 1, index: 1 }, { checked: true })).toContain(
      "- [ ] a\n- [x] b\n",
    )
  })

  it("ticks one hunk, or every hunk of a checklist", () => {
    expect(applied({ kind: "hunk", chunkIndex: 2, index: 1 }, { checked: true })).toContain(
      "- [ ] ./src/a.ts#3-5 — the limiter\n- [x] ./src/b.ts#9\n",
    )
    expect(applied({ kind: "question", index: 2 }, { checked: true })).toContain(
      "- [x] ./src/a.ts#3-5 — the limiter\n- [x] ./src/b.ts#9\n",
    )
  })

  it("ticks a boolean", () => {
    expect(applied({ kind: "option", questionIndex: 3, index: 0 }, { checked: true })).toContain(
      "- [x] Yes\n",
    )
  })

  it("refuses an anchor that names nothing", () => {
    expect(widgetFormat.apply(doc, { kind: "option", questionIndex: 9, index: 0 }, {})).toEqual({
      ok: false,
      reason: "anchor-not-found",
    })
  })
})

describe("widgetFormat.annotate", () => {
  it("adds a marker on the anchored line and the note at the end", () => {
    const result = widgetFormat.annotate(doc, { kind: "paragraph", line: 2 }, "Why?")
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const annotated = applySteeringEdits(doc, result.edits)
    expect(annotated).toContain("Context.[^fn1]\n")
    expect(annotated.endsWith("- [ ] Yes\n\n[^fn1]: Why?\n")).toBe(true)
    expect(widgetFormat.view(annotated).nodes[2]).toMatchObject({
      answered: true,
    })
  })

  it("puts a widget's note on the widget", () => {
    const result = widgetFormat.annotate(doc, { kind: "question", index: 1 }, "Neither.")
    if (!result.ok) throw new Error(result.reason)
    const annotated = applySteeringEdits(doc, result.edits)
    expect(annotated).toContain("## ☑️ Which?[^fn1]\n")
    expect(widgetFormat.view(annotated).nodes[3]).toMatchObject({
      note: "Neither.",
    })
  })
})

describe("widgetFormat for the editor", () => {
  it("offers to pick an option, tick a hunk, and annotate", () => {
    const titles = (line: number) =>
      widgetFormat
        .actions(doc, {
          start: { line, character: 0 },
          end: { line, character: 0 },
        })
        .map((a) => a.title)
    expect(titles(9)).toEqual(["gtd: pick this option", "gtd: add an annotation"])
    expect(titles(8)).toEqual(["gtd: add an annotation"])
    expect(titles(10)).toEqual(["gtd: write a custom answer", "gtd: add an annotation"])
    expect(titles(17)).toEqual(["gtd: tick every hunk", "gtd: add an annotation"])
    expect(titles(19)).toEqual(["gtd: tick", "gtd: add an annotation"])
  })

  it("links each hunk pointer to its file", () => {
    expect(widgetFormat.documentLinks?.(doc)).toEqual([
      {
        range: {
          start: { line: 19, character: 6 },
          end: { line: 19, character: 20 },
        },
        path: "src/a.ts",
        line: 2,
      },
      {
        range: {
          start: { line: 20, character: 6 },
          end: { line: 20, character: 18 },
        },
        path: "src/b.ts",
        line: 8,
      },
    ])
  })

  it("outlines one symbol per widget", () => {
    expect(widgetFormat.outline(doc).map((n) => [n.name, n.children?.length])).toEqual([
      ["🔘 Store?", 3],
      ["☑️ Which?", 2],
      ["🔍 Chunk", 2],
      ["❔ Ship?", 1],
    ])
  })

  it("reports structural findings and unanswered required widgets", () => {
    expect(widgetFormat.validate(doc).map((f) => f.message)).toEqual([
      '"Chunk": tick every hunk (2 unticked), or add an annotation to send it back',
    ])
  })
})

describe("annotate — existing note on a block", () => {
  it("AC-5: rewrites the definition only when the marker is not on the first line", () => {
    const content = ["Line one.", "The[^fn1] two.", "", "[^fn1]: old", ""].join("\n")
    const result = widgetFormat.annotate(content, { kind: "paragraph", line: 0 }, "new text")
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(applySteeringEdits(content, result.edits)).toBe(
      ["Line one.", "The[^fn1] two.", "", "[^fn1]: new text", ""].join("\n"),
    )
  })

  it("adds a new note instead of rewriting when the block holds two notes", () => {
    const content = ["Text[^b] and[^a].", "", "[^b]: first", "[^a]: second", ""].join("\n")
    const result = widgetFormat.annotate(content, { kind: "paragraph", line: 0 }, "third")
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const out = applySteeringEdits(content, result.edits)
    expect(out).toContain("[^b]: first")
    expect(out).toContain("[^a]: second")
    expect(out).toContain("]: third")
  })

  it("view: a definition without a marker is on the page", () => {
    const view = widgetFormat.view("# T\n\nText.\n\n[^lost]: orphan\n")
    expect(view.nodes.map((n) => n.note)).toEqual([undefined, undefined, "orphan"])
  })

  it("view: a block with two notes reports how many", () => {
    const view = widgetFormat.view("Text[^b] and[^a].\n\n[^b]: first\n[^a]: second\n")
    expect(view.nodes[0]).toMatchObject({ note: "first\nsecond", noteCount: 2 })
  })
})

describe("annotate — a note on one reference of a list", () => {
  const refs = lines("# Changes", "", "- ./src/a.ts#1-2", "- ./src/b.ts#3-4", "- ./src/c.ts#5-6")
  const note = (content: string, line: number, text: string): string => {
    const result = widgetFormat.annotate(content, { kind: "paragraph", line }, text)
    if (!result.ok) throw new Error(result.reason)
    return applySteeringEdits(content, result.edits)
  }
  const items = (content: string) => {
    const block = widgetFormat.view(content).nodes[1]!
    expect(block.note).toBeUndefined()
    return block.block!.items!.map((i) => i.note)
  }

  it("puts the marker on the item's line and the note on that item", () => {
    const out = note(refs, 3, "too broad")
    expect(out).toBe(
      lines(
        "# Changes",
        "",
        "- ./src/a.ts#1-2",
        "- ./src/b.ts#3-4[^fn1]",
        "- ./src/c.ts#5-6",
        "",
        "[^fn1]: too broad",
      ),
    )
    expect(items(out)).toEqual([undefined, "too broad", undefined])
  })

  it("rewrites the same item's note and gives another item its own footnote", () => {
    const out = note(note(note(refs, 3, "first"), 3, "second"), 4, "third")
    expect(out).toContain("- ./src/b.ts#3-4[^fn1]\n- ./src/c.ts#5-6[^fn2]\n")
    expect(items(out)).toEqual([undefined, "second", "third"])
  })

  it("a note on the whole list still goes on the list's first line", () => {
    const view = widgetFormat.view(note(refs, 2, "whole list"))
    expect(view.nodes[1]!.note).toBe("whole list")
  })
})
