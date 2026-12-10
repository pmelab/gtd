import { describe, expect, it } from "vitest"
import { blockNodesOf, blockRunInline } from "./Blocks.js"
import { parseMarkdown } from "./Blocks.fixture.js"

describe("blockNodesOf — T1 blast-radius: blockTitle is byte-identical for a list item containing ~~strike~~ and a bare URL", () => {
  it("a list item's own title keeps the literal markers, unaffected by wiring the two new GFM extensions", () => {
    const content = ["- A ~~gone~~ item https://example.com/x", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes[0]?.title).toBe("A ~~gone~~ item https://example.com/x")
    expect(nodes[0]?.block?.items?.[0]?.text).toBe("A ~~gone~~ item https://example.com/x")
  })
})

describe("blockRunInline — spec-feedback regression: a nested list item's own text is not dropped", () => {
  it("a nested item's own run joins the flattened detailInline path, unlike a hand-picked top-level-only walk", () => {
    const content = ["- outer", "  - inner deep text", ""].join("\n")
    const tree = parseMarkdown(content)
    const inline = blockRunInline(content, tree.children)
    const joined = inline.map((n) => ("value" in n ? n.value : "")).join("")
    expect(joined).toBe("outer inner deep text")
  })

  it("still recurses at three levels deep, in document order", () => {
    const content = ["- a", "  - b", "    - c", ""].join("\n")
    const tree = parseMarkdown(content)
    const inline = blockRunInline(content, tree.children)
    const joined = inline.map((n) => ("value" in n ? n.value : "")).join("")
    expect(joined).toBe("a b c")
  })

  it("a nested item's own text still stays OUT of its parent's structural BlockListItem.inline — only the flattened detailInline path recurses", () => {
    const content = ["- outer", "  - inner", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    const topItem = nodes[0]?.block?.items?.[0]
    expect(topItem?.inline).toEqual([{ kind: "text", value: "outer" }])
    expect(topItem?.items).toEqual([
      { text: "inner", inline: [{ kind: "text", value: "inner" }], line: 1 },
    ])
  })
})

describe("blockNodesOf — default walk, no skip predicates", () => {
  it("yields every top-level block, in document order, when called with no options", () => {
    const content = [
      "# Heading",
      "",
      "- Item one",
      "  - Nested item",
      "",
      "```",
      "line one",
      "line two",
      "```",
      "",
      "> A blockquote.",
      "",
      "Paragraph one.",
      "",
      "Paragraph two.",
      "",
    ].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes.map((n) => n.block?.kind)).toEqual([
      "heading",
      "list",
      "code",
      "blockquote",
      "paragraph",
      "paragraph",
    ])
  })

  it("excludes a footnoteDefinition node unconditionally", () => {
    const content = ["Paragraph with a marker[^fn1].", "", "[^fn1]: The note body.", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes.map((n) => n.block?.kind)).toEqual(["paragraph"])
  })

  it("carries a {kind:'paragraph', line} anchor for every node, at its own start line", () => {
    const content = ["# Heading", "", "Paragraph.", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes.map((n) => n.anchor)).toEqual([
      { kind: "paragraph", line: 0 },
      { kind: "paragraph", line: 2 },
    ])
  })

  it("surfaces a footnote marker anchored at a block's own start line as that block's own note", () => {
    const content = ["# Heading[^fn1]", "", "[^fn1]: A note on the heading.", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes[0]?.note).toBe("A note on the heading.")
  })

  it("strips the '> ' continuation marker from a soft-broken blockquote's title and block.text", () => {
    const content = ["> quoted line", "> more", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes[0]?.title).not.toContain(">")
    expect(nodes[0]?.block).toMatchObject({ kind: "blockquote", text: "quoted line more" })
  })

  it("keeps a two-paragraph blockquote's title unchanged (blank '>' line between paragraphs)", () => {
    const content = ["> First line.", ">", "> Second para.", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes[0]?.title).toBe("First line. Second para.")
  })

  it("keeps each paragraph of a blockquote as its own inline run, formatting intact", () => {
    const content = ["> **Problem:** a `x`", ">", "> **Severity:** medium", ""].join("\n")
    const tree = parseMarkdown(content)
    const block = blockNodesOf(content, tree)[0]?.block
    expect(block?.paragraphs).toHaveLength(2)
    expect(block?.paragraphs?.[0]?.[0]).toMatchObject({ kind: "strong" })
    expect(block?.paragraphs?.[1]?.[0]).toMatchObject({ kind: "strong" })
  })

  it("gives a one-paragraph blockquote a single run equal to its inline", () => {
    const content = ["> one **two**", ""].join("\n")
    const tree = parseMarkdown(content)
    const block = blockNodesOf(content, tree)[0]?.block
    expect(block?.paragraphs).toEqual([block?.inline])
  })

  it("keeps a literal '>' typed mid-prose inside a blockquote", () => {
    const content = ["> a > b", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes[0]?.title).toBe("a > b")
  })

  it("keeps an inline link's [label](url) syntax intact across a multi-line blockquote", () => {
    const content = ["> see [label](url)", "> more text", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes[0]?.title).toBe("see [label](url) more text")
  })

  it("keeps a line-leading '>' inside a list item's own fenced code block — the blockquote strip is scoped to blockquotes only", () => {
    const content = ["- item", "", "  ```", "  a", "  > b", "  ```", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes[0]?.block).toMatchObject({ kind: "list", items: [{ text: "item ``` a > b ```" }] })
  })
})

describe("blockNodesOf — caller-supplied skip predicates", () => {
  it("skipNode excludes a top-level node the caller identifies by content", () => {
    const content = ["# Skip me", "", "Paragraph.", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree, {
      skipNode: (_content, node) => node.type === "heading",
    })
    expect(nodes.map((n) => n.block?.kind)).toEqual(["paragraph"])
  })

  it("skipLine excludes a top-level node by its own start line", () => {
    const content = ["# Heading", "", "Paragraph.", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree, { skipLine: (line) => line === 0 })
    expect(nodes.map((n) => n.block?.kind)).toEqual(["paragraph"])
  })
})

describe("blockNodesOf — block.text", () => {
  it("omits block.text entirely for heading/list/paragraph", () => {
    const content = ["# A heading", "", "Plain paragraph.", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes.map((n) => n.block?.text)).toEqual([undefined, undefined])
  })

  it("omits block entirely for a thematicBreak — unchanged from qa/review's own behaviour", () => {
    const content = ["Above.", "", "---", "", "Below.", ""].join("\n")
    const tree = parseMarkdown(content)
    const nodes = blockNodesOf(content, tree)
    expect(nodes.map((n) => n.block?.kind)).toEqual(["paragraph", undefined, "paragraph"])
  })
})

describe("blockNodesOf — footnote marker anywhere in a block", () => {
  it("AC-1: a marker on line 2 of a paragraph gives that paragraph its note", () => {
    const content = ["First line.", "The[^fn1] second.", "", "[^fn1]: late note", ""].join("\n")
    const nodes = blockNodesOf(content, parseMarkdown(content))
    expect(nodes).toHaveLength(1)
    expect(nodes[0]?.note).toBe("late note")
  })

  it("AC-2: two markers in one block show both notes, in marker order", () => {
    const content = ["A[^b] and", "B[^a].", "", "[^a]: second", "", "[^b]: first", ""].join("\n")
    expect(blockNodesOf(content, parseMarkdown(content))[0]?.note).toBe("first\nsecond")
  })

  it("AC-3: a list item with its marker on a continuation line shows the note", () => {
    const content = ["- one", "  more[^fn1]", "- two", "", "[^fn1]: item note", ""].join("\n")
    const items = blockNodesOf(content, parseMarkdown(content))[0]?.block?.items
    expect(items?.[0]?.note).toBe("item note")
    expect(items?.[1]?.note).toBeUndefined()
  })

  it("AC-4: a definition without a marker is shown as an orphan node", () => {
    const content = ["Text.", "", "[^lost]: orphan body", ""].join("\n")
    const nodes = blockNodesOf(content, parseMarkdown(content))
    expect(nodes.map((n) => n.note)).toEqual([undefined, "orphan body"])
  })
})

describe("blockNodesOf — a GFM pipe table", () => {
  const content = [
    "| Name | Kind | Size |",
    "| :--- | :---: | ---: |",
    "| `a\\|b` | [docs](https://example.com) | *big* |",
    "",
  ].join("\n")

  it("projects a header row, the body rows and each column's alignment", () => {
    const block = blockNodesOf(content, parseMarkdown(content))[0]?.block
    expect(block?.kind).toBe("table")
    expect(block?.align).toEqual(["left", "center", "right"])
    expect(block?.rows?.[0]).toEqual([
      [{ kind: "text", value: "Name" }],
      [{ kind: "text", value: "Kind" }],
      [{ kind: "text", value: "Size" }],
    ])
  })

  it("keeps inline markdown in a cell, and an escaped pipe as a literal pipe", () => {
    const block = blockNodesOf(content, parseMarkdown(content))[0]?.block
    expect(block?.rows?.[1]).toEqual([
      [{ kind: "code", value: "a|b" }],
      [
        {
          kind: "link",
          href: "https://example.com",
          children: [{ kind: "text", value: "docs" }],
        },
      ],
      [{ kind: "emphasis", children: [{ kind: "text", value: "big" }] }],
    ])
  })
})
