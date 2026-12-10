import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { mutateEntries, survivors } from "./mutation-diff.ts"

// Usage: npm run test:mutation:diff -- [--base <ref>] [--strict] [stryker options…]
// Without --base, the change is everything since this branch left main.
// --strict exits 1 while a mutant survives, for a workflow that loops until none does.
const args = process.argv.slice(2)
const at = args.indexOf("--base")
const given = at === -1 ? undefined : args.splice(at, 2)[1]
const strict = args.includes("--strict")
if (strict) args.splice(args.indexOf("--strict"), 1)

const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8" }).trim()
const mainRef = ["origin/main", "main"].find((ref) => {
  try {
    git("rev-parse", "--verify", "--quiet", ref)
    return true
  } catch {
    return false
  }
})
const base = given ?? git("merge-base", "HEAD", mainRef ?? "HEAD")

const diff = git("diff", "--unified=0", "--no-color", "--no-ext-diff", base, "--", "src")
const untracked = git("ls-files", "--others", "--exclude-standard", "--", "src")
  .split("\n")
  .filter(Boolean)
const entries = mutateEntries(diff, untracked)
const REPORT = "reports/mutation/mutation.json"

if (entries.length === 0) {
  console.log(`mutation-diff: no source lines changed since ${base.slice(0, 12)}`)
} else {
  console.log(`mutation-diff: ${entries.length} ranges since ${base.slice(0, 12)}`)
  rmSync(REPORT, { force: true })
  const reporters = strict ? ["--reporters", "clear-text,json"] : []
  const run = spawnSync(
    "npx",
    ["stryker", "run", "--mutate", entries.join(","), ...reporters, ...args],
    { stdio: "inherit" },
  )
  process.exitCode = run.status ?? 1
  if (strict && run.status === 0) {
    const left = existsSync(REPORT) ? survivors(JSON.parse(readFileSync(REPORT, "utf8"))) : []
    if (!existsSync(REPORT)) {
      console.error(`mutation-diff: Stryker wrote no ${REPORT}`)
      process.exitCode = 1
    } else if (left.length > 0) {
      console.error(`mutation-diff: ${left.length} mutant(s) survived:\n${left.join("\n")}`)
      process.exitCode = 1
    }
  }
}
