import { Effect, Path } from "effect"
import {
  GtdError,
  Host,
  SKILLS_MANIFEST,
  SkillsError,
  checkSkills,
  installSkills,
  prepareSkills,
  readManifest,
  skillStore,
} from "../platform/index.js"
import { LEG_SKILLS_ENV } from "../wire/index.js"
import { ConfigDiscovery, WORKFLOW_MODULE } from "../workflow/index.js"
import type { ArtifactOut } from "./Output.js"

/** The manifest next to the innermost `gtd.config.ts`; `undefined` without a config. */
const manifestFile = Effect.gen(function* () {
  const host = yield* Host
  const module = yield* (yield* ConfigDiscovery).workflowModule(host.root, host.home)
  if (module === undefined) return undefined
  return (yield* Path.Path).join((yield* Path.Path).dirname(module.filepath), SKILLS_MANIFEST)
})

const attempt = <A>(command: string, run: () => A): Effect.Effect<A, GtdError> =>
  Effect.try({
    try: run,
    catch: (e) =>
      new GtdError(e instanceof SkillsError ? `gtd skills ${command}: ${e.message}` : String(e)),
  })

/** `gtd skills install|check`. */
export const runSkillsCommand = (
  command: { readonly action: "install" | "check"; readonly worktree?: string },
  out: ArtifactOut,
): Effect.Effect<void, Error, ConfigDiscovery | Host | Path.Path> =>
  Effect.gen(function* () {
    const host = yield* Host
    const path = yield* Path.Path
    const file = yield* manifestFile
    if (file === undefined) {
      return yield* Effect.fail(
        new GtdError(`gtd skills ${command.action}: no ${WORKFLOW_MODULE} here or above`),
      )
    }
    const skills = yield* attempt(command.action, () => readManifest(file))
    if (skills === undefined) {
      return yield* Effect.fail(new GtdError(`gtd skills ${command.action}: no ${file}`))
    }
    const store = skillStore(host.env, host.home)
    if (command.action === "install") {
      const lines = yield* attempt("install", () => installSkills(skills, store))
      for (const line of lines) out.write(`${line}\n`)
      return
    }
    const worktree =
      command.worktree === undefined ? undefined : path.resolve(host.root, command.worktree)
    const problems = checkSkills(skills, store, host.home, worktree)
    if (problems.length > 0) return yield* Effect.fail(new GtdError(problems.join("\n")))
    out.write(`every skill ${file} pins matches\n`)
  })

/** What `gtd drive` runs before each agent turn: the workflow's pinned skills, copied into the worktree. */
export const skillsPreparation = Effect.gen(function* () {
  const host = yield* Host
  const legSkills = host.env[LEG_SKILLS_ENV]
  const file =
    legSkills === undefined
      ? yield* manifestFile
      : (yield* Path.Path).join(legSkills, SKILLS_MANIFEST)
  const store = legSkills ?? skillStore(host.env, host.home)
  return (): string | undefined => {
    try {
      const skills = file === undefined ? undefined : readManifest(file)
      if (skills === undefined && legSkills !== undefined) return `no ${file}`
      if (skills === undefined || skills.length === 0) return undefined
      return prepareSkills(skills, store, host.home, host.root)
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }
})
