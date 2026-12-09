import { execFileSync, spawnSync } from "node:child_process"
import { mutateEntries } from "./mutation-diff.ts"

// Usage: npm run test:mutation:diff -- [--base <ref>] [stryker options…]
// Without --base, the change is everything since this branch left main.
const args = process.argv.slice(2)
const at = args.indexOf("--base")
const given = at === -1 ? undefined : args.splice(at, 2)[1]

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

if (entries.length === 0) {
  console.log(`mutation-diff: no source lines changed since ${base.slice(0, 12)}`)
} else {
  console.log(`mutation-diff: ${entries.length} ranges since ${base.slice(0, 12)}`)
  const run = spawnSync("npx", ["stryker", "run", "--mutate", entries.join(","), ...args], {
    stdio: "inherit",
  })
  process.exitCode = run.status ?? 1
}
