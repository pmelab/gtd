import { Effect, Option } from "effect"
import { GtdUsageError, Narrator, GitService, Host, RepoFiles } from "../platform/index.js"
import {
  ConfigDiscovery,
  ConfigService,
  multilineSetting,
  ownFlagRefusal,
  resolveStartVars,
  StartFlags,
  type ResolvedWorkflow,
} from "../workflow/index.js"
import { formatCommitMessage, formatSubject } from "../replay/index.js"
import type { LandStep } from "./LandStep.js"
import { startBranchFor } from "./startBranch.js"

/** Just enough of the current rest for `planStart`'s checks. */
export interface StartCurrent {
  /** The step the process rests at. */
  readonly state: string
  /** Whether no process is underway: the default workflow's first step, first visit. */
  readonly idle: boolean
}

export type StartOutcome =
  | { readonly kind: "refusal"; readonly message: string }
  | {
      readonly kind: "start"
      readonly workflow: string
      readonly subject: string
      /** The `LandStep`s a driver runs to write the opening commit — data, never shell text. */
      readonly steps: readonly LandStep[]
    }

type Refused = Extract<StartOutcome, { kind: "refusal" }>

const refusal = (message: string): Refused => ({ kind: "refusal", message })

const checkOverrides = (
  commandLabel: string,
  varOverrides: Record<string, string>,
  declaredNames: readonly string[],
  envNames: readonly string[],
): Effect.Effect<void, GtdUsageError> =>
  Effect.gen(function* () {
    const environmentOnly = Object.keys(varOverrides).filter(
      (n) => !declaredNames.includes(n) && envNames.includes(n),
    )
    if (environmentOnly.length > 0) {
      return yield* Effect.fail(
        new GtdUsageError(
          `${commandLabel}: --param pins parameters only; ${environmentOnly.join(", ")} ${
            environmentOnly.length === 1 ? "is an environment setting" : "are environment settings"
          } — set it as a workflow option in gtd.config.ts or with a GTD_<NAME> environment variable`,
        ),
      )
    }
    const undeclared = Object.keys(varOverrides).filter((n) => !declaredNames.includes(n))
    if (undeclared.length > 0) {
      return yield* Effect.fail(
        new GtdUsageError(
          `${commandLabel}: --param name(s) not declared by this workflow: ${undeclared.join(
            ", ",
          )} — declared: ${declaredNames.length > 0 ? declaredNames.join(", ") : "(none)"}`,
        ),
      )
    }
  })

/** Why a parameter's value is rejected by its check, or undefined when it passes. */
const checkFailure = (check: "number" | readonly string[], value: string): string | undefined => {
  const bad =
    check === "number" ? value.trim() === "" || Number.isNaN(Number(value)) : !check.includes(value)
  if (!bad) return undefined
  return check === "number" ? "a number" : `one of ${check.join(", ")}`
}

/** A start precondition: every required parameter is set and every checked one passes. */
const checkParams = (
  commandLabel: string,
  params: Readonly<Record<string, string>>,
  workflow: ResolvedWorkflow,
): Effect.Effect<void, GtdUsageError> => {
  const required = workflow.required ?? []
  const missing = required.find((name) => params[name] === "")
  if (missing !== undefined) {
    return Effect.fail(
      new GtdUsageError(
        `${commandLabel}: parameter "${missing}" is required — pass --param ${missing}=<value>`,
      ),
    )
  }
  for (const [name, check] of Object.entries(workflow.checks ?? {})) {
    const value = params[name]!
    // An empty optional parameter is unset, so no check applies.
    if (value === "" && !required.includes(name)) continue
    const expected = checkFailure(check, value)
    if (expected !== undefined) {
      return Effect.fail(
        new GtdUsageError(
          `${commandLabel}: parameter "${name}" must be ${expected}; got "${value}"`,
        ),
      )
    }
  }
  return Effect.void
}

/**
 * `gtd start <name>`: start a brand NEW process on a workflow, writing an
 * opening commit that names the workflow's first step and carries a
 * `Gtd-Workflow:` trailer, every parameter as a `Gtd-Param:` trailer, plus
 * and a `Gtd-Review-Base:` trailer when the workflow fixes the process's diff base.
 * All validation is a REFUSAL, not an Effect failure.
 */
export const planStart = (
  current: StartCurrent,
  actor: string,
  start: {
    readonly workflow: ResolvedWorkflow
    /** The workflow's first step, or why it will not start a process. */
    readonly first: { readonly firstStep: string } | { readonly refusal: string }
    readonly commandLabel: string
    readonly vars: Record<string, string>
  },
): Effect.Effect<
  StartOutcome,
  Error,
  GitService | ConfigService | ConfigDiscovery | RepoFiles | Host | Narrator
> =>
  // fallow-ignore-next-line complexity
  Effect.gen(function* () {
    const { workflow, first, commandLabel, vars: varOverrides } = start
    const name = workflow.name

    if (!current.idle) {
      return refusal(
        `${commandLabel}: a process is already underway (resting at "${current.state}") — finish it, or run \`gtd abandon\`, before starting another`,
      )
    }

    if ("refusal" in first) return refusal(`${commandLabel}: ${first.refusal}`)
    const { firstStep } = first

    yield* checkOverrides(
      commandLabel,
      varOverrides,
      Object.keys(workflow.vars),
      Object.keys(workflow.env),
    )

    const baseOf = workflow.def.base
    const flags = yield* StartFlags
    const hostEnv = (yield* Host).env
    const badFlag = ownFlagRefusal(workflow.vars, flags, hostEnv)
    if (badFlag !== undefined) return refusal(`${commandLabel}: ${badFlag}`)
    const vars = resolveStartVars(workflow.vars, flags, varOverrides, hostEnv)
    yield* checkParams(commandLabel, vars, workflow)
    const multiline = multilineSetting(vars)
    if (multiline !== undefined) {
      return refusal(
        `${commandLabel}: process setting "${multiline}" spans several lines — a process setting is pinned in a commit trailer and must be a single line`,
      )
    }
    const template = yield* Effect.try({
      try: () => baseOf?.(name, vars),
      catch: (e) => new Error(`${commandLabel}: ${e instanceof Error ? e.message : String(e)}`),
    })
    const base = template === undefined ? undefined : yield* resolveBase(commandLabel, template)
    if (typeof base === "object") return base

    const subject = formatSubject(actor, firstStep)
    const message = formatCommitMessage({
      actor,
      to: firstStep,
      workflow: name,
      ...(base !== undefined ? { reviewBase: base } : {}),
      vars,
    })
    const onBranch = yield* startBranchFor(commandLabel)
    if (onBranch.kind === "refusal") return refusal(onBranch.message)
    const steps: readonly LandStep[] = [
      ...(onBranch.kind === "switch"
        ? [{ kind: "gitWrite", write: { kind: "switchBranch", branch: onBranch.branch } } as const]
        : []),
      { kind: "gitWrite", write: { kind: "commitAll", message } },
      { kind: "outcome", outcome: { kind: "commit", subject } },
    ]
    return { kind: "start", workflow: name, subject, steps } as const
  })

/**
 * The workflow's diff base: `git merge-base <base> HEAD`, where a blank base
 * means the default branch. The merge-base is what gets pinned, so a base on
 * another branch reviews exactly this branch's own commits.
 */
const resolveBase = (
  commandLabel: string,
  value: string,
): Effect.Effect<string | Refused, Error, GitService> =>
  Effect.gen(function* () {
    const git = yield* GitService
    const rendered = value.trim()
    const target = rendered === "" ? yield* git.defaultBranch() : rendered
    const resolvedBase = yield* Effect.result(git.resolveRef(target))
    if (resolvedBase._tag === "Failure") {
      return refusal(`${commandLabel}: "${target}" does not resolve to a commit`)
    }
    const mergeBase = yield* git.mergeBase(resolvedBase.success, "HEAD")
    if (Option.isNone(mergeBase)) {
      return refusal(`${commandLabel}: "${target}" shares no common ancestor with HEAD`)
    }
    if (mergeBase.value === (yield* git.resolveRef("HEAD"))) {
      return refusal(`${commandLabel}: nothing to review: HEAD has no commits beyond ${target}`)
    }
    return mergeBase.value
  })
