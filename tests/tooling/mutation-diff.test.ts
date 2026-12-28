import { describe, expect, it } from "vitest"
import {
  addedRanges,
  DEFAULT_CONCURRENCY,
  inScope,
  mutateEntries,
  strykerArgs,
  survivors,
  untrackedInputs,
} from "../../scripts/mutation-diff.ts"

const diff = `diff --git a/src/a/One.ts b/src/a/One.ts
index 1..2 100644
--- a/src/a/One.ts
+++ b/src/a/One.ts
@@ -3 +3 @@ x
-old
+new
@@ -10,0 +11,3 @@ y
+a
+b
+c
@@ -13,0 +14,2 @@ z
+d
+e
@@ -30,2 +32,0 @@ w
-gone
-gone
diff --git a/src/a/One.test.ts b/src/a/One.test.ts
--- a/src/a/One.test.ts
+++ b/src/a/One.test.ts
@@ -1 +1 @@
-x
+y
diff --git a/src/a/Gone.ts b/src/a/Gone.ts
--- a/src/a/Gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-x
-y
`

describe("mutation-diff", () => {
  it("reads the added line ranges and skips pure deletions", () => {
    expect(addedRanges(diff).get("src/a/One.ts")).toEqual([
      { start: 3, end: 3 },
      { start: 11, end: 13 },
      { start: 14, end: 15 },
    ])
    expect(addedRanges(diff).has("src/a/Gone.ts")).toBe(false)
  })

  it("merges adjacent ranges and mutates only source files, new ones whole", () => {
    expect(mutateEntries(diff, ["src/b/New.ts", "src/b/New.test.ts"])).toEqual([
      "src/a/One.ts:3-3",
      "src/a/One.ts:11-15",
      "src/b/New.ts",
    ])
  })

  it("keeps tests, fixtures and browser code out of scope", () => {
    expect(inScope("src/step/Lander.ts")).toBe(true)
    for (const file of [
      "src/a.test.ts",
      "src/a.fixture.ts",
      "src/web/App.ts",
      "tests/x.ts",
      "src/web/App.tsx",
    ])
      expect(inScope(file)).toBe(false)
  })
})

describe("survivors", () => {
  const mutant = (status: string, line: number, replacement?: string) => ({
    mutatorName: "ConditionalExpression",
    status,
    location: { start: { line }, end: { line } },
    ...(replacement === undefined ? {} : { replacement }),
  })

  it("lists the survived and uncovered mutants, never the killed, timed-out or ignored", () => {
    const report = {
      files: {
        "src/a.ts": {
          mutants: [
            mutant("Killed", 1),
            mutant("Survived", 2, "true\n&& x"),
            mutant("Timeout", 3),
            mutant("Ignored", 4),
          ],
        },
        "src/b.ts": {
          mutants: [mutant("NoCoverage", 9), mutant("CompileError", 10)],
        },
      },
    }
    expect(survivors(report, ["src/a.ts", "src/b.ts"])).toEqual([
      "src/a.ts:2 ConditionalExpression (Survived) → true",
      "src/b.ts:9 ConditionalExpression (NoCoverage)",
    ])
  })

  it("leaves out earlier runs' mutants outside the current entries", () => {
    const report = {
      files: {
        "src/a.ts": {
          mutants: [mutant("Survived", 2), mutant("Survived", 5), mutant("Survived", 9)],
        },
        "src/c.ts": { mutants: [mutant("Survived", 1)] },
      },
    }
    expect(survivors(report, ["src/a.ts:4-6"])).toEqual([
      "src/a.ts:5 ConditionalExpression (Survived)",
    ])
  })
})

describe("untrackedInputs", () => {
  it("keeps the files Stryker does not compare: step definitions, helpers, unmutated source", () => {
    const files = [
      "src/a.ts",
      "src/a.test.ts",
      "src/b.ts",
      "tests/integration/features/x.feature",
      "tests/integration/support/steps/x.steps.ts",
    ]
    expect(untrackedInputs(files, ["src/a.ts:1-3"])).toEqual([
      "src/b.ts",
      "tests/integration/support/steps/x.steps.ts",
    ])
  })
})

describe("strykerArgs", () => {
  const entries = ["src/a.ts:1-2", "src/b.ts"]

  it("mutates the entries incrementally with at most two workers by default", () => {
    expect(strykerArgs(entries, false, [], {})).toEqual([
      "run",
      "--mutate",
      "src/a.ts:1-2,src/b.ts",
      "--incremental",
      "--concurrency",
      String(DEFAULT_CONCURRENCY),
    ])
    expect(DEFAULT_CONCURRENCY).toBe(2)
  })

  it("takes the worker count from GTD_MUTATION_CONCURRENCY", () => {
    expect(strykerArgs(entries, false, [], { GTD_MUTATION_CONCURRENCY: "1" })).toContain("1")
  })

  it("leaves the worker count to a --concurrency or -c the caller passes", () => {
    for (const extra of [["--concurrency", "3"], ["--concurrency=3"], ["-c", "3"]]) {
      const args = strykerArgs(entries, false, extra, {
        GTD_MUTATION_CONCURRENCY: "1",
      })
      expect(args.filter((a) => /concurrency|^-c$/.test(a))).toHaveLength(1)
      expect(args.slice(-extra.length)).toEqual(extra)
    }
  })

  it("writes the JSON report --strict reads survivors from", () => {
    expect(strykerArgs(entries, true, [], {}).join(" ")).toContain("--reporters clear-text,json")
    expect(strykerArgs(entries, false, [], {})).not.toContain("--reporters")
  })
})
