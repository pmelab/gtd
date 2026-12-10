import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { debarrelSource, exportMap } from "../vitest.debarrel.js"

const root = mkdtempSync(join(tmpdir(), "debarrel-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const write = (path: string, content: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

write("src/a/One.ts", "export const one = 1\nexport type T = string\n")
write("src/a/Two.ts", "const local = 2\nexport { local as two }\n")
write("src/a/Deep.ts", "export function deep() {}\n")
write("src/a/More.ts", 'export * from "./Deep.js"\n')
write(
  "src/a/index.ts",
  'export { one, type T } from "./One.js"\nexport { two as zwei } from "./Two.js"\nexport * from "./More.js"\nexport const own = 0\n',
)
write("src/a/internal.ts", 'export * from "./index.js"\n')

const run = (code: string, from = "src/b/X.ts") =>
  debarrelSource(code, join(root, from), exportMap())

describe("debarrel", () => {
  it("imports each name from the module that declares it", () => {
    expect(run('import { one, zwei, deep } from "../a/index.js"\n')).toBe(
      'import { one } from "../a/One.js"; import { two as zwei } from "../a/Two.js"; import { deep } from "../a/Deep.js";\n',
    )
  })

  it("resolves through internal.ts and keeps type modifiers", () => {
    expect(run('import { one, type T } from "../a/internal.js"\n')).toBe(
      'import { one, type T } from "../a/One.js";\n',
    )
  })

  it("keeps a name the barrel declares itself on the barrel", () => {
    expect(run('import { own, one } from "../a/index.js"')).toBe(
      'import { own } from "../a/index.js"; import { one } from "../a/One.js";',
    )
    expect(run('import { own } from "../a/index.js"')).toBeUndefined()
  })

  it("keeps the line count of a multi-line import", () => {
    const out = run('import {\n  one,\n  deep,\n} from "../a/index.js"\nconst x = 1\n')!
    expect(out.split("\n")).toHaveLength(6)
    expect(out.split("\n")[4]).toBe("const x = 1")
  })

  it("leaves type-only, namespace, default, side-effect and non-barrel imports alone", () => {
    for (const code of [
      'import type { T } from "../a/index.js"',
      'import * as a from "../a/index.js"',
      'import "../a/index.js"',
      'import { one } from "../a/One.js"',
      'import { Effect } from "effect"',
    ])
      expect(run(code)).toBeUndefined()
  })
})
