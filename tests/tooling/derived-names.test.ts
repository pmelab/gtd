import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { build, type PackUserConfig } from "vite-plus/pack"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import viteConfig from "../../vite.config.ts"

const entrypoints = (viteConfig.pack as PackUserConfig[]).find(
  (config) => config.name === "entrypoints",
)!

let outDir: string

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), "gtd-flows-"))
  await build({
    ...entrypoints,
    config: false,
    outDir,
    clean: false,
    logLevel: "error",
  })
}, 120_000)

afterAll(() => rmSync(outDir, { recursive: true, force: true }))

// The bundled runtime has no `/flows/runtime.ts` frame to skip: a derived name must still be
// the caller's.
describe("derived step names in the built flows entry", () => {
  it("name the calling function, not the runtime", async () => {
    const flows = (await import(
      pathToFileURL(resolve(outDir, "flows.mjs")).href
    )) as typeof import("../../src/flows/index.js")
    const names: string[] = []
    Object.assign(globalThis, {
      [Symbol.for("@pmelab/gtd/flow-context")]: {
        head: () => "h1",
        changes: () => [],
        step: async (request: { name?: string }) => {
          if (request.name !== undefined) names.push(request.name)
        },
        pushScope: () => undefined,
        popScope: () => undefined,
      },
      [Symbol.for("@pmelab/gtd/flow-protocol")]: flows.FLOWS_PROTOCOL,
    })
    const build = async (): Promise<void> => void (await flows.check("t", "r"))
    const review = async (): Promise<void> => void (await flows.check("t2", "r"))
    await build()
    await review()
    await build()
    expect(names).toEqual(["build:check", "review:check", "build:check-2"])
  })
})
