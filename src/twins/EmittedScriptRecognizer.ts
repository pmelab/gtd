// Each block is recognized by RE-RUNNING the builder that makes it against
// values extracted from it and comparing strings — never by duplicating a
// builder's template as a regex — so an unrecognized block fails loudly
// instead of silently passing through. Git writes never reach a script: the
// git port applies them.

import {
  recordExitScript,
  RUN_LOG_DIR,
  shellQuote,
  pinScript,
  repinScript,
  unpinScript,
} from "../emit/index.js"
import { PIN_PATH } from "../wire/index.js"
import { applyFlowScript, rewritten } from "./FlowScripts.js"
import type { InMemRepo } from "./InMemRepo.js"
import type { CommandTable } from "./Layers.js"

export interface AppliedScriptResult {
  readonly ok: boolean
  /** The exit status `sh` would report. */
  readonly status: number
  /** What the script printed, stdout and stderr together, as `sh` would. */
  readonly output: string
  /** Present exactly when `ok` is `false` — names the block/line that stopped the script. */
  readonly error?: string
}

/**
 * Reverses `GitScript.ts`'s `shellQuote`: extracts every `'...'` token from
 * `text`, in order, unescaping the `'\''` (close-literal-open) sequence back
 * to a plain `'`.
 */
const extractQuotedTokens = (text: string): string[] => {
  const tokens: string[] = []
  let i = 0
  while (i < text.length) {
    if (text[i] !== "'") {
      i += 1
      continue
    }
    i += 1
    let value = ""
    while (i < text.length) {
      if (text[i] === "'") {
        if (text.slice(i, i + 4) === "'\\''") {
          value += "'"
          i += 4
          continue
        }
        i += 1
        break
      }
      value += text[i]
      i += 1
    }
    tokens.push(value)
  }
  return tokens
}

type BlockOutcome =
  | { readonly kind: "noop"; readonly output?: string }
  | { readonly kind: "applied" }
  /** `error` is what the block printed on its way out; `status` defaults to 1. */
  | {
      readonly kind: "failed"
      readonly error: string
      readonly status?: number
    }

const SET_FLAGS_RE = /^set\s+-\S+(\s+\S+)*$/

const recognizeSetFlags = (block: string): BlockOutcome | undefined =>
  SET_FLAGS_RE.test(block) ? { kind: "noop" } : undefined

/** What the in-memory `gtd bundle` prints: a pin header, and no engine behind it. */
const IN_MEMORY_PIN = "gtdpin 1 gtd in-memory\n"

/** A pin or unpin beat's script, or `gtd repin`'s. */
const recognizePinScripts = (repo: InMemRepo, block: string): BlockOutcome | undefined => {
  if (block === pinScript(PIN_PATH) || block === repinScript(PIN_PATH)) {
    repo.writeFile(PIN_PATH, IN_MEMORY_PIN)
    return { kind: "applied" }
  }
  if (block === unpinScript(PIN_PATH)) {
    if (repo.readFile(PIN_PATH) !== undefined) repo.deleteFile(PIN_PATH)
    return { kind: "applied" }
  }
  return undefined
}

/** A block of nothing but comments is a no-op in `sh` too. */
const recognizeCommentBlock = (block: string): BlockOutcome | undefined =>
  block.split("\n").every((line) => line.startsWith("#")) ? { kind: "noop" } : undefined

/** Anything left over must be an EXACT hit in the scripted-command table — mirrors `ScriptedCommand`'s two `kind`s (`Layers.ts`). */
const recognizeScriptedCommand = (
  repo: InMemRepo,
  commands: CommandTable,
  block: string,
): BlockOutcome | undefined => {
  const scripted = commands.get(block)
  if (scripted === undefined) return undefined
  if (scripted.kind === "rewrite") {
    repo.writeFile(scripted.file, rewritten(repo, scripted))
    return { kind: "applied" }
  }
  if (scripted.kind === "missing") {
    return {
      kind: "failed",
      error: `sh: ${block.split(" ")[0]}: not found`,
      status: 127,
    }
  }
  scripted.effect?.()
  if (scripted.status !== 0) {
    return { kind: "failed", error: scripted.output, status: scripted.status }
  }
  return { kind: "noop", output: scripted.output }
}

/**
 * Splits on blank lines, IGNORING those inside a single-quoted string, so a
 * quoted multi-line value stays in its block.
 *
 * Quote depth toggles on every `'`, with one load-bearing correction: the `\`
 * in `'\''` escapes its following `'` OUTSIDE any quote, so that middle quote
 * must not toggle. Deliberately not a bash lexer — gtd's emission vocabulary
 * is closed, and no double-quoted string in it ever contains a `'`.
 */
const trackQuoteState = (line: string, quoted: boolean): boolean => {
  let inQuote = quoted
  let index = 0
  while (index < line.length) {
    const char = line[index]
    if (!inQuote && char === "\\") {
      index += 2
      continue
    }
    if (char === "'") inQuote = !inQuote
    index += 1
  }
  return inQuote
}

const splitBlocks = (script: string): readonly string[] => {
  const blocks: string[] = []
  let current = ""
  let quoted = false
  for (const line of script.trim().split("\n")) {
    if (!quoted && line.trim().length === 0) {
      if (current.trim().length > 0) blocks.push(current.trim())
      current = ""
      continue
    }
    current += (current.length > 0 ? "\n" : "") + line
    quoted = trackQuoteState(line, quoted)
  }
  if (current.trim().length > 0) blocks.push(current.trim())
  return blocks
}

/** `mkdir -p <dir>` then `printf '%s\n' <quoted lines> > <path>`: a flow's one-file write. Re-rendered from what was extracted, so any other shape stays unrecognized. */
const recognizeWriteLines = (repo: InMemRepo, block: string): BlockOutcome | undefined => {
  const [mkdir, printf, ...rest] = block.split("\n")
  if (
    rest.length > 0 ||
    !mkdir?.startsWith("mkdir -p ") ||
    !printf?.startsWith("printf '%s\\n' ")
  ) {
    return undefined
  }
  const tokens = extractQuotedTokens(printf.slice("printf '%s\\n' ".length))
  const path = tokens.pop()
  if (path === undefined || !path.includes("/")) return undefined
  const dir = path.slice(0, path.lastIndexOf("/"))
  const rendered = `mkdir -p ${dir}\nprintf '%s\\n' ${tokens.map(shellQuote).join(" ")} > ${shellQuote(path)}`
  if (rendered !== block) return undefined
  repo.writeFile(path, `${tokens.join("\n")}\n`)
  return { kind: "applied" }
}

/** Every recognizer `applyEmittedScript` tries, first match wins — `recognizeScriptedCommand` stays last since it's the exact-hit fallback for anything the rest don't claim. */
const recognizersFor = (
  repo: InMemRepo,
  commands: CommandTable,
): ReadonlyArray<(block: string) => BlockOutcome | undefined> => [
  (block) => recognizeSetFlags(block),
  (block) => recognizeCommentBlock(block),
  (block) => recognizeWriteLines(repo, block),
  (block) => recognizePinScripts(repo, block),
  (block) => recognizeScriptedCommand(repo, commands, block),
]

const recognizeBlock = (
  recognizers: ReadonlyArray<(block: string) => BlockOutcome | undefined>,
  block: string,
): BlockOutcome | undefined => {
  for (const recognize of recognizers) {
    const outcome = recognize(block)
    if (outcome !== undefined) return outcome
  }
  return undefined
}

const unquote = (word: string): string => word.slice(1, -1)

/**
 * Applies `script` to `repo` block by block, stopping at the first failure —
 * an unrecognized block or a non-zero scripted-command exit — exactly like `set -euo pipefail` stops a
 * real script. No block after the failing one is applied.
 */
export const applyEmittedScript = (
  repo: InMemRepo,
  commands: CommandTable,
  script: string,
): AppliedScriptResult => {
  // The exit-recording prefix of a run body is no part of what the twin runs.
  const logPath = /^gtd_log=.*\/('\.gtd\/run\/[^\n]*')/m.exec(script)?.[1]
  const recording = logPath === undefined ? undefined : recordExitScript("", unquote(logPath))
  if (recording !== undefined && script.startsWith(recording)) {
    repo.runExit = undefined
    repo.removeDir(RUN_LOG_DIR)
    const result = applyEmittedScript(repo, commands, script.slice(recording.length))
    repo.runExit = result.status
    const path = unquote(logPath!)
    repo.writeFile(path, result.output)
    repo.writeFile(`${path}.exit`, `${result.status}\n`)
    return result
  }
  const flow = applyFlowScript(repo, commands, script)
  if (flow !== undefined) {
    return flow.ok
      ? { ok: true, status: 0, output: flow.output }
      : { ok: false, status: 1, output: flow.output, error: flow.error ?? "" }
  }
  return script.startsWith("#!") ? unrecognized(script) : applyBlocks(repo, commands, script)
}

const applyBlocks = (
  repo: InMemRepo,
  commands: CommandTable,
  script: string,
): AppliedScriptResult => {
  const recognizers = recognizersFor(repo, commands)
  let output = ""
  for (const block of splitBlocks(script)) {
    const outcome = recognizeBlock(recognizers, block)
    if (outcome === undefined) return unrecognized(block, output)
    if (outcome.kind === "noop") output += outcome.output ?? ""
    if (outcome.kind === "failed") return failedAt(outcome, output)
  }
  return { ok: true, status: 0, output }
}

const failedAt = (
  outcome: { readonly error: string; readonly status?: number },
  output: string,
): AppliedScriptResult => {
  const printed = outcome.error.length === 0 || outcome.error.endsWith("\n") ? "" : "\n"
  return {
    ok: false,
    status: outcome.status ?? 1,
    output: `${output}${outcome.error}${printed}`,
    error: outcome.error,
  }
}

const UNRECOGNIZED_PREFIX = "unrecognized script block: "

const unrecognized = (block: string, output = ""): AppliedScriptResult => ({
  ok: false,
  status: 1,
  output,
  error: `${UNRECOGNIZED_PREFIX}${block.split("\n")[0]}`,
})
