import { existsSync, readdirSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { CORE_SETUP_FILES, SETUP_FILES } from "../../tests/integration/support/setup-files.js"
import vitestConfig from "../../vitest.config.js"
import strykerVitestConfig from "../../vitest.stryker.config.js"

describe("setup-files invariants", () => {
  it("every SETUP_FILES entry exists on disk", () => {
    for (const path of SETUP_FILES) {
      expect(existsSync(new URL(`../../${path}`, import.meta.url)), path).toBe(true)
    }
  })

  it("vitest.stryker.config.ts uses the shared SETUP_FILES list", () => {
    const projects = (strykerVitestConfig.test?.projects ?? []) as {
      test?: { setupFiles?: unknown }
    }[]
    expect(projects.map((p) => p.test?.setupFiles)).toEqual([undefined, SETUP_FILES])
  })

  it("registers every step file once: workspace steps in all.setup.ts, the rest in core.setup.ts", () => {
    const imports = (file: string) =>
      [
        ...readFileSync(
          new URL(`../integration/support/${file}`, import.meta.url),
          "utf8",
        ).matchAll(/^import "\.\/steps\/(.+)\.js"$/gm),
      ].map((m) => `${m[1]}.ts`)
    const steps = readdirSync(new URL("../integration/support/steps/", import.meta.url)).filter(
      (f) => f.endsWith(".steps.ts"),
    )
    const workspace = (f: string) => /^workspace[-.]/.test(f)
    expect(imports("core.setup.ts").sort()).toEqual(steps.filter((f) => !workspace(f)).sort())
    expect(imports("all.setup.ts").sort()).toEqual(steps.filter(workspace).sort())
  })

  it("every e2e-* project in vitest.config.ts uses one of the shared lists", () => {
    const projects = vitestConfig.test?.projects ?? []
    const e2eProjects = projects.filter(
      (project) =>
        typeof project === "object" &&
        project !== null &&
        "test" in project &&
        typeof project.test === "object" &&
        project.test !== null &&
        "name" in project.test &&
        typeof project.test.name === "string" &&
        project.test.name.startsWith("e2e-"),
    )
    expect(e2eProjects.length).toBeGreaterThan(0)
    for (const project of e2eProjects) {
      // @ts-expect-error narrowed above at runtime
      expect([SETUP_FILES, CORE_SETUP_FILES]).toContainEqual(project.test.setupFiles)
    }
  })
})
