import { describe, expect, it } from "vitest"
import { addedRanges, inScope, mutateEntries, survivors } from "../../scripts/mutation-diff.ts"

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
    location: { start: { line } },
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
        "src/b.ts": { mutants: [mutant("NoCoverage", 9), mutant("CompileError", 10)] },
      },
    }
    expect(survivors(report)).toEqual([
      "src/a.ts:2 ConditionalExpression (Survived) → true",
      "src/b.ts:9 ConditionalExpression (NoCoverage)",
    ])
  })
})
