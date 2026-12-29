// Zero imports on purpose: a leaf both `Edge.ts` and this module's siblings
// can import, so `"unspecified"` exists exactly once in the codebase.

/**
 * The top-level `schema` of every JSON document a driver reads. Bumped only
 * when a field is removed or renamed — never for an added one — and never tied
 * to the package version, since a driver can be installed apart from gtd.
 */
export const WIRE_SCHEMA = 6

/** The bucket a cost with no `--model` tag is grouped under, kept distinct so a mixed history still totals correctly. */
export const UNATTRIBUTED_MODEL = "unspecified"

/** Substitutes each `%s` in `fmt` with the next of `args`, in order. */
export const renderFormat = (fmt: string, ...args: readonly string[]): string => {
  let i = 0
  return fmt.replace(/%s/g, () => args[i++] ?? "")
}

/** Where a process keeps its pin: the engine and workflow it runs on, as `gtd bundle` prints them. */
export const PIN_PATH = ".gtd/process.gtdpin"

/** The directory, in a run step's landing commit, of its output log. */
export const RUN_LOG_PREFIX = ".gtd/run/"

/** Where a run step's output log lives in its landing commit: `.gtd/run/<step>#<n>.log`. */
export const runLogPath = (step: { readonly name: string; readonly occurrence: number }): string =>
  `${RUN_LOG_PREFIX}${step.name}#${step.occurrence}.log`

/** Where a delivered signal is written, and so what a wait step's turn lands: `{ kind, fingerprint, at, data }`. */
export const SIGNAL_PATH = ".gtd/SIGNAL.json"

/** Carried by every engine that has `gtd drive`; a pin without it has no driver. */
export const DRIVE_PROTOCOL = "gtd-drive-1"

/** The supervisor's driver socket, set in the environment of each driver it starts. */
export const SUPERVISOR_ENV = "GTD_SUPERVISOR"

/** The worktree a driver the supervisor starts reports for. */
export const SUPERVISOR_WORKTREE_ENV = "GTD_SUPERVISOR_WORKTREE"

/** The leg a driver drives as, set by the supervisor: while a lease is open, only that leg's driver drives. */
export const LEG_ENV = "GTD_LEG"

/** The box's git URL, set by the leg for the driver in its worktree: with it the driver pushes, hands back and exits at a gate. */
export const LEG_BOX_ENV = "GTD_LEG_BOX"

/** The directory the box copied the workflow's skills to for a leg: `gtd.skills.json`, and one folder per tree as in the skill store. */
export const LEG_SKILLS_ENV = "GTD_LEG_SKILLS"

/** The service stack a leg brings up around its driver, set by the supervisor: `LegStackSettings` as JSON. */
export const LEG_STACK_ENV = "GTD_LEG_STACK"
