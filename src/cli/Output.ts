import { Effect, type Path } from "effect"
import { CommandRunner, GitService, Host, Narrator, RepoFiles } from "../platform/index.js"
import { renderScriptJson, scriptFields, selectPath } from "../wire/index.js"
import { ConfigDiscovery, ConfigService, EngineCore } from "../workflow/index.js"
import type { ToolCommands } from "./ToolCommands.js"

/**
 * A command-level failure that should exit like a CLI usage error (2), not a
 * generic runtime failure (1): an unknown `--json=<path>` selector, or a
 * `gtd judge answer` verdict that fails to decode — malformed JSON on stdin,
 * or one naming a question id the pending judgment never asked. Both are
 * caller-input errors per `docs/cli.md`'s exit-code table, not a refusal
 * about the resolved rest's own state.
 */
export class SelectorUsageError extends Error {}

/** The `--json=<path>` select branch, shared by the emitting commands so none drift on the unknown-selector message. `absent` writes nothing and lets the caller's success path continue. */
export const writeSelection = (
  out: ArtifactOut,
  fields: unknown,
  path: string,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const selection = selectPath(fields, path)
    if (selection.kind === "value") {
      out.write(`${selection.text}\n`)
    } else if (selection.kind === "unknown") {
      return yield* Effect.fail(
        new SelectorUsageError(
          `gtd: unknown --json selector "${selection.path}" — see \`gtd --help\``,
        ),
      )
    }
  })

/** Fails an unknown `--json=<path>` selector before a command writes git: its exit 2 must leave the repository untouched. */
export const refuseUnknownSelector = (
  json: JsonMode,
  fields: unknown,
): Effect.Effect<void, Error> =>
  json.kind === "select"
    ? writeSelection({ write: () => {}, flush: () => {} }, fields, json.path)
    : Effect.void

/**
 * `--json`'s three shapes: absent, bare (the whole document), or `--json=<path>`
 * (one reduced value). See `src/wire/Select.ts` for how `select` is later resolved.
 */
export type JsonMode =
  | { readonly kind: "off" }
  | { readonly kind: "document" }
  | { readonly kind: "select"; readonly path: string }

/**
 * The all-or-nothing stdout buffer every `run*Command` handler writes
 * through instead of `io.stdout` directly. `flush()` is called exactly once,
 * by `runCli`, after the command's Effect succeeds; on any failure `flush()`
 * is never reached, so the buffer is simply discarded and nothing reaches
 * `io.stdout`. `ui` is the one handler that calls `flush()` itself,
 * ahead of blocking on `Effect.never` — since it blocks forever, `runCli`'s
 * own flush-on-success would otherwise never fire and its output would never
 * reach stdout.
 */
export interface ArtifactOut {
  readonly write: (chunk: string | Uint8Array) => void
  readonly flush: () => void
}

export type CommandRequirements =
  | GitService
  | ConfigService
  | ConfigDiscovery
  | EngineCore
  | RepoFiles
  | Host
  | Path.Path
  | Narrator
  | CommandRunner
  | ToolCommands

/** A command's exit status when it succeeds: 0, or the status it reports (`strays` 10, `drive` 2 or 130). */
export type SuccessExit = number

/** Writes `document` per `json` (bare → whole, `=path` → one value); returns false for `off`. */
export const writeJson = (
  json: JsonMode,
  out: ArtifactOut,
  document: unknown,
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    if (json.kind === "off") return false
    if (json.kind === "document") out.write(`${JSON.stringify(document)}\n`)
    else yield* writeSelection(out, document, json.path)
    return true
  })

/** Exactly one trailing newline: a script handed to the shell is never re-normalized at its tail. */
export const normalizeScriptNewline = (script: string): string =>
  script.length === 0 ? script : `${script.replace(/\n+$/, "")}\n`

/**
 * A write command's git write: gtd runs the script itself and prints what it
 * reported (its outcome line), or `{ schema, outcome }` under `--json`. A
 * script that fails fails the command, with what it printed.
 */
export const runScript = (script: string): Effect.Effect<string, Error, CommandRunner> =>
  Effect.gen(function* () {
    const result = yield* (yield* CommandRunner).bash(script)
    if (result.status !== 0) {
      return yield* Effect.fail(
        new Error(result.output.trim() || `gtd: the git write exited with status ${result.status}`),
      )
    }
    return result.output
  })

export const performScript = (
  json: JsonMode,
  out: ArtifactOut,
  script: string,
): Effect.Effect<string, Error, CommandRunner> =>
  Effect.gen(function* () {
    yield* refuseUnknownSelector(json, scriptFields(""))
    const outcome = yield* runScript(script)
    if (json.kind === "off") out.write(outcome)
    else {
      const fields = scriptFields(outcome)
      if (json.kind === "document") out.write(renderScriptJson(fields))
      else yield* writeSelection(out, fields, json.path)
    }
    return outcome
  })
