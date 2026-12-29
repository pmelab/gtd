import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const root = resolve(import.meta.dirname, "../..")
const adrDir = resolve(root, "docs/adr")
const adrs = readdirSync(adrDir)
  .filter((f) => f.endsWith(".md"))
  .map((file) => ({ file, n: file.slice(0, 4), text: readFileSync(resolve(adrDir, file), "utf8") }))

describe("ADRs", () => {
  it("every `ADR nnnn` reference names an existing ADR", () => {
    const sources = [
      ...adrs.map((a) => ({ file: `docs/adr/${a.file}`, text: a.text })),
      ...["GLOSSARY.md", "docs/workspace.md"].map((file) => ({
        file,
        text: readFileSync(resolve(root, file), "utf8"),
      })),
    ]
    const missing = sources.flatMap(({ file, text }) =>
      [...text.matchAll(/ADR (\d{4})/g)]
        .map((m) => m[1]!)
        .filter((n) => !adrs.some((a) => a.n === n))
        .map((n) => `${file}: ADR ${n}`),
    )
    expect(missing).toEqual([])
  })

  it("an `Amended by ADR nnnn` note points at an ADR that names it back", () => {
    const unmatched = adrs.flatMap((a) =>
      [...a.text.matchAll(/Amended by ADR (\d{4})/g)]
        .map((m) => m[1]!)
        .filter((n) => !adrs.some((b) => b.n === n && b.text.includes(`ADR ${a.n}`)))
        .map((n) => `${a.file} → ADR ${n}`),
    )
    expect(unmatched).toEqual([])
  })
})

describe("GLOSSARY.md", () => {
  it("every Workspace term has an _Avoid_ line", () => {
    const section = readFileSync(resolve(root, "GLOSSARY.md"), "utf8").split(
      /^### Workspace\n/m,
    )[1]!
    const terms = section.split(/^### /m)[0]!.split(/\n\n(?=\*\*)/)
    const withoutAvoid = terms
      .filter((t) => t.startsWith("**"))
      .filter((t) => !t.includes("_Avoid_"))
      .map((t) => t.split("\n")[0])
    expect(withoutAvoid).toEqual([])
  })
})
