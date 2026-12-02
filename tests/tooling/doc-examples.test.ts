import { readFileSync } from "node:fs"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const root = new URL("../../", import.meta.url).pathname
const DOCS = [
  "docs/configuration.md",
  "docs/workspace.md",
  "README.md",
  "skills/authoring/SKILL.md",
]

// A fragment has no imports of its own: it gets the runtime names and the root
// and scoped steps, as a flow body would have them.
const PRELUDE = `import { workflow, defineConfig, read, glob, changes, changedRanges, params, paramsOf, head, start, stop } from "@pmelab/gtd/flows"
import type { Steps } from "@pmelab/gtd/flows"
declare const agent: Steps["agent"], human: Steps["human"], wait: Steps["wait"], run: Steps["run"], commit: Steps["commit"], judge: Steps["judge"], scope: Steps["scope"]
`

const blocks = DOCS.flatMap((file) =>
  [...readFileSync(`${root}${file}`, "utf8").matchAll(/```(?:ts|typescript)\n(.*?)```/gs)].map(
    (m, i) => ({
      name: `${file} #${i + 1}`,
      text: m[1]!.includes("import ") ? m[1]! : PRELUDE + m[1]!,
    }),
  ),
)

describe("TypeScript examples in the docs", () => {
  it("type-check against the API files", () => {
    const dir = `${root}.doc-examples/`
    const virtual = new Map(blocks.map((b, i) => [`${dir}${i}.ts`, b.text + "\nexport {}\n"]))
    const names = [...virtual.keys()]
    // What the examples import from the author's own repository.
    virtual.set(
      `${dir}workflow.ts`,
      'import { workflow } from "@pmelab/gtd/flows"\nexport default workflow(async () => {})\n',
    )
    virtual.set(
      `${dir}gtd.workspace.ts`,
      'import { feed, reaction } from "@pmelab/gtd/workspace"\nexport const boardReady = feed({ project: "p", every: "1m", poll: () => [] })\nexport const autofix = reaction({ on: {}, run: () => {} })\n',
    )
    virtual.set(
      `${dir}globals.d.ts`,
      'declare const myHarness: Parameters<typeof import("@pmelab/gtd/workspace/adapters/testkit").worktreesContract>[0]\ndeclare const test: (name: string, run: () => unknown) => void\n',
    )
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      strict: true,
      exactOptionalPropertyTypes: true,
      noUncheckedIndexedAccess: true,
      skipLibCheck: true,
      noEmit: true,
      lib: ["lib.esnext.d.ts"],
      types: ["node"],
      typeRoots: [`${root}node_modules/@types`],
      baseUrl: root,
      paths: {
        "@pmelab/gtd/flows": ["src/flows/index.ts"],
        "@pmelab/gtd/workspace": ["src/workspace/index.ts"],
        "@pmelab/gtd/workspace/adapters": ["src/workspace-adapters/index.ts"],
        "@pmelab/gtd/agent": ["src/agent/index.ts"],
        "@pmelab/gtd/testkit": ["src/testkit/index.ts"],
        "@pmelab/gtd/workspace/adapters/testkit": ["src/workspace-testkit/index.ts"],
      },
    }
    const host = ts.createCompilerHost(options)
    const readFile = host.readFile.bind(host)
    const fileExists = host.fileExists.bind(host)
    const directoryExists = host.directoryExists?.bind(host)
    const original = host.getSourceFile.bind(host)
    host.readFile = (f) => virtual.get(f) ?? readFile(f)
    host.fileExists = (f) => virtual.has(f) || fileExists(f)
    host.directoryExists = (d) => `${d}/` === dir || (directoryExists?.(d) ?? false)
    host.getSourceFile = (f, lang, ...rest) =>
      virtual.has(f) ? ts.createSourceFile(f, virtual.get(f)!, lang) : original(f, lang, ...rest)
    const program = ts.createProgram([...virtual.keys()], options, host)
    const errors = names.flatMap((file, i) =>
      ts
        .getPreEmitDiagnostics(program, program.getSourceFile(file))
        .map((d) => `${blocks[i]!.name}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`),
    )
    expect(errors).toEqual([])
  }, 120_000)
})
