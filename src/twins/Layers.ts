// `testLayers` is the ONE full layer-set builder every `@inmem` scenario and
// `src/**/*.test.ts` unit test provides. Git writes go through the fake
// `GitService`; the few shell scripts gtd runs (a pin or unpin) and a run
// step's commands go through the script recognizer, with `ScriptedCommand`
// declaring what each command does.

import { Effect, Layer, Path } from "effect"
import { Narrator, Host, RepoFiles, CommandRunner } from "../platform/index.js"
import {
  ConfigDiscovery,
  ConfigService,
  EngineCore,
  LEGACY_RC_FILES,
  legacyRcDirs,
  WORKFLOW_MODULE,
  walkUp,
} from "../workflow/index.js"
import type { InMemRepo } from "./InMemRepo.js"
import {
  ambientFlagEnv,
  type CommandTable,
  gitTestLayer,
  inMemPath as paths,
  inMemoryHost,
  makeInMemoryRepoFilesOps,
  toError,
} from "./Ports.js"
import { applyEmittedScript } from "./EmittedScriptRecognizer.js"

// Read off the CLI's own port rather than imported from the composition root.
type CommandRequirements = Layer.Success<ReturnType<CliIo["layers"]>>
import { ToolCommands, type CliIo } from "../cli/index.js"

/** The in-memory counterpart to `ConfigDiscovery.Live` (`src/workflow/discovery.ts`) — shares its `LEGACY_RC_FILES`/`legacyRcDirs`/`walkUp` exactly (see `Layers.test.ts`), reading through the fake `RepoFiles` instead of real `fs`. */
const makeInMemoryConfigDiscovery = (
  repo: InMemRepo,
  root: string,
): Layer.Layer<ConfigDiscovery> => {
  const repoFiles = makeInMemoryRepoFilesOps(repo, root)
  return Layer.succeed(ConfigDiscovery, {
    legacyRcFiles: (levelRoot, levelHome) =>
      Effect.try({
        try: () =>
          legacyRcDirs(paths, levelRoot, levelHome).flatMap((dir) =>
            LEGACY_RC_FILES.map((name) => paths.join(dir, name))
              .filter((filepath) => repoFiles.atPath(filepath) !== undefined)
              .map((path) => ({ path, owned: true })),
          ),
        catch: toError,
      }),
    workflowModule: (levelRoot, levelHome) =>
      Effect.try({
        try: () => {
          for (const dir of walkUp(paths, levelRoot, levelHome)) {
            const filepath = paths.join(dir, WORKFLOW_MODULE)
            const source = repoFiles.atPath(filepath)
            if (source !== undefined) return { filepath, source, read: repoFiles.atPath }
          }
          return undefined
        },
        catch: toError,
      }),
  })
}

/** The in-memory counterpart to the shipped `gtd.core.mjs`: an ES module that needs nothing but Node. */
const IN_MEMORY_ENGINE = `#!/usr/bin/env node
import "node:process"
`

export interface TestWorldOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly root?: string
  /** Defaults to `root` — a real cwd→home chain has no natural counterpart in the fake, so a test not exercising it sees exactly one config level, same as before. */
  readonly home?: string
  /**
   * Captures every narrated line — absent (the default) means the
   * `Narrator` this builds is a no-op, exactly like a real invocation with no
   * `--verbose`. A test asserting on narration passes its own sink here and
   * gets every line regardless of `verbose` (see `verbose` below) — a direct
   * Effect test has no `--verbose` flag of its own to gate on.
   */
  readonly narrate?: (line: string) => void
  /** Gates `narrate` above — defaults to `true` (fires whenever a sink is given) since these tests aren't exercising `Cli.ts`'s own `--verbose` gate. `src/twins/cliIo.ts` overrides this with the real decoded flag. */
  readonly verbose?: boolean
  /** The commands a script may run, by the exact command: those a step's `run` body or a landing's `gtd check` names. */
  readonly commands?: CommandTable
  /** Real or fake driver and tool commands — each one left out fails when called. */
  readonly tools?: Partial<ToolCommands["Service"]>
  /** What gtd reads on stdin; empty by default, like a closed pipe. */
  readonly stdin?: string
}

const missingTool = (name: string) => () =>
  Effect.fail(new Error(`gtd ${name}: ToolCommands has no test double wired into testLayers()`))

const missingToolCommands: ToolCommands["Service"] = {
  workspace: missingTool("workspace"),
  workspaceControl: missingTool("workspace"),
  workspaceNow: missingTool("workspace"),
  workspaceServe: missingTool("workspace"),
  lsp: missingTool("lsp"),
  judge: () =>
    Promise.reject(new Error("gtd drive: ToolCommands has no test double wired into testLayers()")),
  drive: () =>
    Promise.reject(new Error("gtd drive: ToolCommands has no test double wired into testLayers()")),
  legStack: () =>
    Promise.reject(new Error("gtd drive: ToolCommands has no test double wired into testLayers()")),
  assist: () =>
    Promise.reject(
      new Error("gtd triage: ToolCommands has no test double wired into testLayers()"),
    ),
}

/** Every layer `makeProgram` needs — `CommandRequirements`'s return type here IS the guarantee: a new port added there fails this function's typecheck instead of silently under-providing. */
export function testLayers(
  repo: InMemRepo,
  opts: TestWorldOptions = {},
): Layer.Layer<CommandRequirements> {
  const root = opts.root ?? "/repo"
  const home = opts.home ?? root

  return Layer.mergeAll(
    gitTestLayer(repo, root),
    Layer.succeed(RepoFiles, makeInMemoryRepoFilesOps(repo, root)),
    Layer.succeed(Host, inMemoryHost(root, home, { ...ambientFlagEnv(), ...opts.env }, opts.stdin)),
    ConfigService.Live,
    makeInMemoryConfigDiscovery(repo, root),
    Layer.succeed(EngineCore, { source: Effect.succeed(IN_MEMORY_ENGINE) }),
    Narrator.layer(opts.narrate ?? (() => {}), opts.verbose ?? true),
    Path.layer,
    // Drivers and tools are unit-tested in their own folders; a call reaching
    // one of these is a test gap, not silence. A test opts into one via `tools`.
    Layer.succeed(ToolCommands, { ...missingToolCommands, ...opts.tools }),
    // A pin or unpin script: in memory, the contract-tested script recognizers apply it.
    CommandRunner.layer((script) =>
      Effect.suspend(() => {
        const applied = applyEmittedScript(repo, opts.commands ?? new Map(), script)
        return applied.error?.startsWith("unrecognized script block:") === true
          ? Effect.fail(
              new Error(
                `the in-memory tier could not apply a script — ${applied.error}\nTeach src/twins/EmittedScriptRecognizer.ts about it.\nScript:\n${script}`,
              ),
            )
          : Effect.succeed({ status: applied.status, output: applied.output })
      }),
    ),
  )
}
