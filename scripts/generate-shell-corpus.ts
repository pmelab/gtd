import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { applyScript, checkScript, restoreScript, revertScript } from "../src/flows/scripts.js"

const CORPUS_DIR = join(import.meta.dirname, "..", "tests", "shell", "corpus")

const SAMPLE_HEAD = "a".repeat(40)

const files: Record<string, string> = {}

const add = (name: string, content: string): void => {
  if (name in files) throw new Error(`generate-shell-corpus: duplicate corpus file name "${name}"`)
  files[name] = content.endsWith("\n") ? content : `${content}\n`
}

// The scripts a workflow step renders from flow values.

add(
  "flows.checkScript.sh",
  checkScript("npm test -- --reporter dot", {
    report: ".gtd/FEEDBACK.md",
    stamp: "abc1234",
    sweep: [".gtd/REVIEW_RAW.md", ".gtd/reviews"],
    sweepOnGreen: [".gtd/ESCALATION.md"],
  }),
)

add(
  "flows.checkScript.preamble.sh",
  checkScript("npm test", {
    report: ".gtd/FEEDBACK.md",
    stamp: "abc1234",
    preamble: ['if [ -z "$SKIP" ]; then', "  exit 0", "fi"],
  }),
)

add(
  "flows.revertScript.sh",
  revertScript(SAMPLE_HEAD, ".gtd/FEEDBACK.md", "gtd could not unwind it's sketch."),
)
add(
  "flows.applyScript.sh",
  applyScript(SAMPLE_HEAD, ".gtd/FEEDBACK.md", "gtd could not apply it's pass.", [".gtd"]),
)
add(
  "flows.restoreScript.sh",
  restoreScript(SAMPLE_HEAD, { restore: ["src/a.ts", "it's here.ts"], remove: ["src/new.ts"] }),
)

const writeInto = (dir: string): void => {
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
}

const committedNames = (): readonly string[] =>
  existsSync(CORPUS_DIR) ? readdirSync(CORPUS_DIR).filter((f) => f.endsWith(".sh")) : []

/** `undefined` when `name` matches the committed corpus, else the message to report. */
const driftMessage = (name: string): string | undefined => {
  const committedPath = join(CORPUS_DIR, name)
  const committed = existsSync(committedPath) ? readFileSync(committedPath, "utf8") : undefined
  const generated = files[name]
  if (generated === undefined) {
    return `tests/shell/corpus/${name} is stale — no emitter still produces this shape`
  }
  if (committed !== generated) {
    return `tests/shell/corpus/${name} is out of date — run "jiti scripts/generate-shell-corpus.ts" to regenerate`
  }
  return undefined
}

const checkAgainstCommitted = (): boolean => {
  const allNames = Array.from(new Set([...committedNames(), ...Object.keys(files)])).sort()
  const messages = allNames.map(driftMessage).filter((m): m is string => m !== undefined)
  messages.forEach((message) => console.error(message))
  return messages.length === 0
}

const checkMode = process.argv.includes("--check")

if (checkMode) {
  const upToDate = checkAgainstCommitted()
  if (!upToDate) process.exit(1)
  console.log(`tests/shell/corpus/ is up to date (${Object.keys(files).length} files)`)
} else {
  for (const name of committedNames()) {
    if (!(name in files)) rmSync(join(CORPUS_DIR, name))
  }
  writeInto(CORPUS_DIR)
  console.log(`wrote ${Object.keys(files).length} files to tests/shell/corpus/`)
}
