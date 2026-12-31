import { Cause, Effect, Layer, Result } from "effect"
import {
  GtdError,
  GtdUsageError,
  Narrator,
  renderFailure,
  GitService,
  Host,
  RepoFiles,
  CommandRunner,
  NodeServices,
  nodeStdio,
  type Stdio,
} from "../platform/index.js"
import {
  flagSettings,
  flagSettingValue,
  resolveFlags,
  type FlagDeclaration,
} from "../flags/index.js"
import { GTD_VERSION } from "../install/index.js"
import {
  ConfigDiscovery,
  ConfigService,
  EngineCore,
  isSettingName,
  SETTING_NAME_RULE,
  StartFlags,
} from "../workflow/index.js"
// The shared command types live in `Program.ts`, which imports nothing from
// here, so this dependency stays one-directional.
import {
  inRepository,
  landBeat,
  nextBeat,
  runCommand,
  SelectorUsageError,
  type ArtifactOut,
  type Command,
  type CommandRequirements,
  type JsonMode,
} from "./Program.js"
import type { ToolCommands } from "./ToolCommands.js"
import { closest, definition, wrap } from "./Help.js"
import { EXIT_RUNTIME_ERROR, EXIT_USAGE_ERROR } from "../wire/index.js"
import type { DriveEngine } from "../drive/index.js"

export type { Command, CommandRequirements } from "./Program.js"
export { needsOf, standaloneKinds } from "./Program.js"

export type CliPlan =
  | { readonly kind: "output"; readonly stdout: string }
  | {
      readonly kind: "usage"
      readonly stdout: string
      readonly message: string
      readonly json: boolean
    }
  | {
      readonly kind: "command"
      readonly command: Command
      readonly json: JsonMode
      /** Whether `--verbose`/`-v` was present — gates the `Narrator` `Cli.ts` builds for this dispatch (see `runCli`). */
      readonly verbose: boolean
    }

// ---------------------------------------------------------------------------
// Flag table
// ---------------------------------------------------------------------------

// `token` tells apart the subcommands that share one kind.
type FlagScope = (kind: Command["kind"] | undefined, token?: string) => boolean

interface FlagRow {
  readonly name: string
  /**
   * `"optional"` is a third generic mode: a value only from the `=` form
   * (`--json=<path>`), never consuming a following token — bare `--json`
   * records presence with no value. See `tokenize`'s single generic branch.
   */
  readonly arity: 0 | 1 | "optional"
  readonly repeatable: boolean
  readonly scope: FlagScope
  /** All raw occurrences (already de-`=`-ed) → the decoded value, or an error message. */
  readonly decode: (raws: readonly string[]) => Result.Result<unknown, string>
  readonly scopeError: string
  readonly valueHint: string
  /** One sentence for a command's help, wrapped when rendered; `helpFor` overrides it for a command the flag means something else on. */
  readonly help: string
  readonly helpFor?: Partial<Record<Command["kind"], string>>
  /** Like `helpFor`, for one command whose kind it shares with others. Wins over `helpFor`. */
  readonly helpForToken?: Readonly<Record<string, string>>
  /** Flag names this one may never appear alongside — checked generically after parsing (see `conflictViolation`), never as a bespoke `if`. Defaults to none. */
  readonly conflicts?: readonly string[]
}

/** `<name>=<value>` occurrences of `flag` → one record, each name a setting name given at most once. */
const decodeAssignments = (
  flag: string,
  raws: readonly string[],
): Result.Result<Readonly<Record<string, string>>, string> => {
  const vars: Record<string, string> = {}
  for (const raw of raws) {
    const eq = raw.indexOf("=")
    if (eq <= 0) {
      return Result.fail(`gtd: ${flag} must be <name>=<value> with a non-empty name — got "${raw}"`)
    }
    const name = raw.slice(0, eq)
    const value = raw.slice(eq + 1)
    if (!isSettingName(name)) {
      return Result.fail(
        `gtd: ${flag} ${JSON.stringify(name)} is not a valid setting name — ${SETTING_NAME_RULE}`,
      )
    }
    if (/[\r\n]/.test(value)) return Result.fail(`gtd: ${flag} ${name} must be a single-line value`)
    if (Object.hasOwn(vars, name))
      return Result.fail(`gtd: ${flag} ${name} specified more than once`)
    if (!name.startsWith("flag_")) {
      vars[name] = value
      continue
    }
    const pinned = flagSettingValue(value)
    if (pinned === undefined) return Result.fail(`gtd: ${flag} ${name} must be 1, 0, true or false`)
    vars[name] = pinned
  }
  return Result.succeed(vars)
}

const nonNegativeNumber = (raw: string, flag: string): Result.Result<number, string> => {
  const n = Number(raw)
  if (raw.trim() === "" || !Number.isFinite(n) || n < 0) {
    return Result.fail(`gtd: ${flag} must be a non-negative number — got "${raw}"`)
  }
  return Result.succeed(n)
}

/** The commands that make a git write and report it: `--json` prints `{ schema, outcome }`. */
const SCRIPT_KINDS: ReadonlySet<Command["kind"]> = new Set<Command["kind"]>([
  "start",
  "abandon",
  "restore",
  "repin",
  "historyFetch",
])

const SCRIPT_JSON_HELP = "Print { schema, outcome }: what the command did"

const JSON_KINDS: ReadonlySet<Command["kind"] | undefined> = new Set<Command["kind"]>([
  ...SCRIPT_KINDS,
  "next",
  "land",
  "judge",
  "judgeAnswer",
  "historyList",
  "historyBranch",
  "historyShow",
  "strays",
  "drive",
])

const NOTE_FLAG_SCOPE = "gtd: --error, --notify and --clear are only valid for `gtd workspace note`"

const FLAGS: readonly FlagRow[] = [
  {
    name: "--json",
    arity: "optional",
    repeatable: false,
    scope: (kind, token) =>
      JSON_KINDS.has(kind) || token === "workspace paused" || token === "workspace status",
    decode: ([raw]) => Result.succeed(raw ?? ""),
    scopeError:
      "gtd: --json is only valid for `gtd next`/`gtd land`, the commands that make a git write, and the listings whose help names it (e.g. `gtd strays`) — " +
      "every other command prints plain text",
    valueHint: "<path>",
    help: "Print the JSON document, or with --json=<path> one field of it (e.g. --json=kind): a scalar bare, a list one entry per line, nothing for an absent field",
    helpFor: {
      strays: "Print one entry of the array (--json=0), nothing past its end",
      ...Object.fromEntries([...SCRIPT_KINDS].map((kind) => [kind, SCRIPT_JSON_HELP])),
      start: `${SCRIPT_JSON_HELP}. Bare, print the list as a JSON array of { kind, name }`,
    },
    helpForToken: {
      "workspace paused": "Print one entry of the array (--json=0), nothing past its end",
      "workspace status":
        "Print the status document, or with --json=<path> one field of it (e.g. --json=paused)",
    },
  },
  {
    name: "--port",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "workspace",
    decode: ([raw]) => {
      const n = Number(raw)
      return raw !== undefined && Number.isInteger(n) && n >= 0 && n <= 65535
        ? Result.succeed(n)
        : Result.fail(`gtd: --port must be an integer 0–65535 (got '${raw ?? ""}')`)
    },
    scopeError: "gtd: --port is only valid for `gtd workspace`",
    valueHint: "<n>",
    help: "The tailscale serve port (default: the first free of 8443, 10000, 443), or with --host or --http the port to bind (default: any free one)",
  },
  {
    name: "--host",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "workspace",
    decode: ([raw]) =>
      raw === undefined || raw.trim() === "" || /[\r\n]/.test(raw)
        ? Result.fail("gtd: --host must be a non-empty, single-line value")
        : Result.succeed(raw),
    scopeError: "gtd: --host is only valid for `gtd workspace`",
    valueHint: "<addr>",
    help: "Bind this address directly instead of publishing through tailscale serve",
  },
  {
    name: "--self-signed",
    arity: 0,
    repeatable: false,
    scope: (kind) => kind === "workspace",
    decode: () => Result.succeed(true),
    scopeError: "gtd: --self-signed is only valid for `gtd workspace`",
    valueHint: "",
    help: "Bind directly with a throwaway self-signed certificate instead of the configured ui.cert/ui.key",
  },
  {
    name: "--http",
    arity: 0,
    repeatable: false,
    scope: (kind) => kind === "workspace",
    decode: () => Result.succeed(true),
    scopeError: "gtd: --http is only valid for `gtd workspace`",
    valueHint: "",
    help: "Serve plain HTTP for a local TLS-terminating proxy; binds 127.0.0.1 unless a loopback --host is given",
  },
  {
    name: "--config",
    arity: 1,
    repeatable: false,
    // The space process reads no workspace file: the supervisor sends what it needs.
    scope: (kind, token) =>
      kind === "workspace" || (kind === "workspaceControl" && token !== "workspace serve"),
    decode: ([raw]) =>
      raw === undefined || raw === ""
        ? Result.fail("gtd: --config must be a non-empty path")
        : Result.succeed(raw),
    scopeError: "gtd: --config is only valid for `gtd workspace`",
    valueHint: "<path>",
    help: "Use this gtd.workspace.ts instead of the innermost one from the current directory",
  },
  {
    name: "--error",
    arity: 0,
    repeatable: false,
    scope: (_kind, token) => token === "workspace note",
    decode: () => Result.succeed(true),
    scopeError: NOTE_FLAG_SCOPE,
    valueHint: "",
    help: "Make it an error note: the worktree status becomes an error of kind note",
  },
  {
    name: "--notify",
    arity: 0,
    repeatable: false,
    scope: (_kind, token) => token === "workspace note",
    decode: () => Result.succeed(true),
    scopeError: NOTE_FLAG_SCOPE,
    valueHint: "",
    help: "Also send the note as a notification",
  },
  {
    name: "--clear",
    arity: 0,
    repeatable: false,
    scope: (_kind, token) => token === "workspace note",
    decode: () => Result.succeed(true),
    scopeError: NOTE_FLAG_SCOPE,
    valueHint: "",
    help: "Take the worktree's note off",
  },
  {
    name: "--wait",
    arity: 0,
    repeatable: false,
    scope: (kind, token) => kind === "drive" || token === "workspace pause",
    decode: () => Result.succeed(true),
    scopeError: "gtd: --wait is only valid for `gtd drive` and `gtd workspace pause`",
    valueHint: "",
    help: "Return once no driver runs in that scope",
    helpFor: {
      drive: "Wait at the gate for a key or a command instead of landing the opening beat",
    },
  },
  {
    name: "--now",
    arity: 0,
    repeatable: false,
    scope: (_kind, token) => token === "workspace proceed" || token === "workspace retry",
    decode: () => Result.succeed(true),
    scopeError: "gtd: --now is only valid for `gtd workspace proceed` and `gtd workspace retry`",
    valueHint: "",
    help: "Start the drive at once, even when the drive limits would queue it",
  },
  {
    name: "--proceed",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "drive",
    decode: ([raw]) =>
      raw === undefined || raw === ""
        ? Result.fail("gtd: --proceed must be a commit")
        : Result.succeed(raw),
    scopeError: "gtd: --proceed is only valid for `gtd drive`",
    valueHint: "<commit>",
    help: "Land the opening gate only when HEAD is <commit>",
    conflicts: ["--retry", "--wait"],
  },
  {
    name: "--retry",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "drive",
    decode: ([raw]) =>
      raw === undefined || raw === ""
        ? Result.fail("gtd: --retry must be a commit")
        : Result.succeed(raw),
    scopeError: "gtd: --retry is only valid for `gtd drive`",
    valueHint: "<commit>",
    help: "Retry the opening gate only when HEAD is <commit>",
    conflicts: ["--wait"],
  },
  {
    name: "--box",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "drive",
    decode: ([raw]) =>
      raw === undefined || raw === ""
        ? Result.fail("gtd: --box must not be empty")
        : Result.succeed(raw),
    scopeError: "gtd: --box is only valid for `gtd drive`",
    valueHint: "<url>",
    help: "Drive a leased process as a leg: the git URL of the box",
    conflicts: ["--wait"],
  },
  {
    name: "--mirror",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "drive",
    decode: ([raw]) =>
      raw === undefined || raw === ""
        ? Result.fail("gtd: --mirror must not be empty")
        : Result.succeed(raw),
    scopeError: "gtd: --mirror is only valid for `gtd drive`",
    valueHint: "<dir>",
    help: "With --box: the project's bare mirror on this machine, made when it is missing",
    conflicts: ["--wait"],
  },
  {
    name: "--branch",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "drive",
    decode: ([raw]) =>
      raw === undefined || raw === ""
        ? Result.fail("gtd: --branch must not be empty")
        : Result.succeed(raw),
    scopeError: "gtd: --branch is only valid for `gtd drive`",
    valueHint: "<b>",
    help: "With --box: the user branch; the leg drives gtd/<b>",
    conflicts: ["--wait"],
  },
  {
    name: "--working",
    arity: 0,
    repeatable: false,
    scope: (kind) => kind === "drive",
    decode: () => Result.succeed(true),
    scopeError: "gtd: --working is only valid for `gtd drive status`",
    valueHint: "",
    help: "With status: exit 0 only while a step runs",
  },
  {
    name: "--cost",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "land",
    decode: ([raw]) => nonNegativeNumber(raw ?? "", "--cost"),
    scopeError: "gtd: --cost is only valid for `gtd land` — a start is not a metered agent turn",
    valueHint: "<n>",
    help: "Record the token cost of the invocation that just finished on the commit",
  },
  {
    name: "--duration",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "land",
    decode: ([raw]) => nonNegativeNumber(raw ?? "", "--duration"),
    scopeError: "gtd: --duration is only valid for `gtd land`",
    valueHint: "<seconds>",
    help: "Record how long the turn that just finished took, in seconds, on the commit",
  },
  {
    name: "--model",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "land",
    decode: ([raw]) =>
      raw === undefined || raw.trim() === "" || /[\r\n]/.test(raw)
        ? Result.fail("gtd: --model must be a non-empty, single-line value")
        : Result.succeed(raw),
    scopeError:
      "gtd: --model is only valid for `gtd land` (with --cost: the model to record the cost against)",
    valueHint: "<name>",
    help: "With --cost: the model that cost was spent on — recorded on the commit, nothing runs on it",
  },
  {
    name: "--param",
    arity: 1,
    repeatable: true,
    scope: (kind) => kind === "start",
    decode: (raws) => decodeAssignments("--param", raws),
    scopeError: "gtd: --param is only valid for `gtd start <name>`",
    valueHint: "<name>=<value>",
    help: "Pin one of the workflow's declared parameters for the new process (repeatable)",
  },

  ...(
    [
      ["--project", "<id>", "Show only the worktrees of this project"],
      ["--workflow", "<name>", "Show only the worktrees whose process runs this workflow, or none"],
      ["--kind", "<kind>", "Show only the worktrees whose workflow is of this kind, or none"],
    ] as const
  ).map(
    ([name, valueHint, help]): FlagRow => ({
      name,
      arity: 1,
      repeatable: true,
      scope: (_kind, token) => token === "workspace now",
      decode: (raws) => Result.succeed(raws),
      scopeError: `gtd: ${name} is only valid for \`gtd workspace now\``,
      valueHint,
      help: `${help} (repeatable)`,
    }),
  ),

  {
    name: "--write",
    arity: 0,
    repeatable: false,
    scope: (kind) => kind === "check",
    decode: () => Result.succeed(true),
    scopeError: "gtd: --write is only valid for `gtd check`",
    valueHint: "",
    help: "Rewrite <file> in its canonical form before checking it",
  },

  {
    name: "--data",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "signal",
    decode: ([raw]) =>
      raw === undefined || raw === ""
        ? Result.fail("gtd: --data must be a non-empty path")
        : Result.succeed(raw),
    scopeError: "gtd: --data is only valid for `gtd signal`",
    valueHint: "<file>",
    help: "A JSON file holding the signal's data",
  },
  {
    name: "--fingerprint",
    arity: 1,
    repeatable: false,
    scope: (kind) => kind === "signal",
    decode: ([raw]) =>
      raw === undefined || raw === ""
        ? Result.fail("gtd: --fingerprint must be a non-empty value")
        : Result.succeed(raw),
    scopeError: "gtd: --fingerprint is only valid for `gtd signal`",
    valueHint: "<value>",
    help: "Identify the signal by this instead of a hash of its kind and data",
  },

  {
    name: "--verbose",
    arity: 0,
    repeatable: false,
    scope: () => true,
    decode: () => Result.succeed(true),
    scopeError: "gtd: --verbose is valid for every command — this error is unreachable",
    valueHint: "",
    help: "Narrate on stderr what gtd resolved and where its config came from",
  },
]

/**
 * `-v` is `--verbose`'s single-dash alias (the only one today) — resolved to
 * its canonical `--` name before flag-row lookup, so the rest of the
 * tokenizer never distinguishes how a flag was spelled. A `Map`, not a plain
 * object: an object literal inherits `Object.prototype`, so a positional
 * argument that happens to spell an inherited property name (`"valueOf"`,
 * `"toString"`, …) would otherwise resolve to that inherited FUNCTION instead
 * of `undefined`.
 */
const SINGLE_DASH_ALIASES: ReadonlyMap<string, string> = new Map([["-v", "--verbose"]])

const flagByToken = (token: string): FlagRow | undefined => {
  const eq = token.indexOf("=")
  const bareName = eq === -1 ? token : token.slice(0, eq)
  return FLAGS.find((f) => f.name === bareName)
}

// ---------------------------------------------------------------------------
// Command table
// ---------------------------------------------------------------------------

type Arity =
  | "none"
  | { readonly name: string }
  // One required leading positional, then any number the command itself judges.
  | { readonly name: string; readonly variadic: string }
  // The same, the leading one optional too.
  | { readonly name: string; readonly variadic: string; readonly bare: true }
  // At most one trailing positional.
  | { readonly name: string; readonly optional: true }
  // Exactly two positionals.
  | { readonly name: string; readonly second: string }
  // One or two positionals; the command itself judges when the second is missing.
  | { readonly name: string; readonly second: string; readonly optional: true }
  // None, one, or two positionals.
  | { readonly name: string; readonly second: string; readonly bare: true }

type Group = "Core loop" | "Start and stop" | "Inspect" | "Driver plumbing"

interface CommandRow {
  readonly token: string
  readonly kind: Command["kind"]
  readonly arity: Arity
  readonly group: Group
  /** The top-level help's one line — short enough for its column. */
  readonly summary: string
  /** The command's own help: prose paragraphs, wrapped when rendered (see `wrap`). */
  readonly details: string
}

const COMMAND_ROWS: readonly CommandRow[] = [
  {
    token: "next",
    kind: "next",
    arity: "none",
    group: "Core loop",
    summary: "Print what should happen next",
    details: `Print what should happen next in the process, changing nothing — safe to poll.

Plain output is for a person: a status header (the step, who acts, the pending changes, where landing them would go), then the step's content. At a prompt the header goes to stderr, so stdout is exactly the agent's input.

--json prints one JSON document for a driver: its kind (capture, message, script, prompt, commit or stalled) says what to do, its content what to run or show. --json=<path> prints one field of it; an unknown path is a usage error (exit 2).`,
  },
  {
    token: "drive",
    kind: "drive",
    arity: { name: "action", second: "commit", bare: true },
    group: "Core loop",
    summary: "Run the process: agent turns, scripts, landings",
    details: `Run the process in this worktree until it ends or reaches a gate that needs a person. gtd runs each script and each agent turn itself and lands each beat; no workspace and no supervisor are needed. It hands over to the process's pin, so a fix to the driver reaches a running process only through \`gtd repin\`; a pin with no driver is refused.

In a plain terminal the opening beat is landed. With --wait it is not: the driver waits at the gate. --proceed <commit> lands the gate only when HEAD is that commit, and --retry <commit> retries it. A process started with a parameter set does not wait at the gate after its pin beat. At a gate: p proceeds, e opens the steering file, s opens a shell, r reads the rest again, q quits; Ctrl+C stops one step. A refused landing gets two fix turns; at a gate, the driver shows the reasons and waits there. One driver runs for each worktree. Exit 0 only when the process is idle; quitting exits 130.

With --box, --mirror and --branch it drives as a leg: a leased process whose worktree is on another machine, the box. GTD_LEG names the leg that holds the lease. gtd fetches the process from the box into the mirror, drives it in a worktree of its own and removes that worktree at the end. It pushes to the box after each landing, tries again while the box does not answer, and stops when the box refuses a push. It never waits at a gate: at any rest it commits and pushes the hand-back and exits, with 11 at a human gate.

The agent is set with the \`agent\` key of the \`config\` export in gtd.config.ts; without it, \`claude()\` runs.

  gtd drive proceed <commit>   proceed from the gate at that commit
  gtd drive retry <commit>     retry that gate
  gtd drive quit <commit>      stop the driver
  gtd drive status             0 when a driver runs here, 2 when none does

status --working exits 0 only while a step runs; status --json prints { phase, commit }.

A one-shot command is refused (exit 1, with the reason) when HEAD is no longer that commit or the driver is busy.`,
  },
  {
    token: "land",
    kind: "land",
    arity: "none",
    group: "Core loop",
    summary: "Record what the tree now shows",
    details: `Record what the working tree now shows at the current step: a person's edit, an agent's or a check's turn, or an empty attempt when an agent changed nothing.

Makes the commit itself and prints its outcome line. --json prints what it did: whether the process settled or is idle, the step the process lands at, the commit subject, and the recorded cost and model. A refusal exits 1.`,
  },

  {
    token: "triage",
    kind: "assist",
    arity: { name: "label", optional: true },
    group: "Core loop",
    summary: "Ask the agent what is wrong with a stuck process",
    details: `Run one headless agent turn with gtd's triage prompt: the agent reads the process's history and log, may fix what is under .gtd/ and gtd's own commits, and answers in a few lines: the cause, and what it changed. A last line REDRIVE says a fresh drive should continue the process. <label> says what is stuck (default: the label of \`gtd next\`).

Prints the answer. The agent is the one \`gtd drive\` runs. A failed turn, or a turn that writes no answer, exits 1.`,
  },
  {
    token: "resolve",
    kind: "assist",
    arity: { name: "label", optional: true },
    group: "Core loop",
    summary: "Ask the agent to rebase a branch whose ship failed",
    details: `Run one headless agent turn with gtd's resolve prompt: the agent rebases the branch onto the remote default branch, resolves the conflicts, runs the tests and commits; it never pushes. It answers in a few lines what it did, with a last line RESOLVED when the branch is rebased and the tests pass. <label> says what failed (default: the label of \`gtd next\`).

Prints the answer. The agent is the one \`gtd drive\` runs. A failed turn, or a turn that writes no answer, exits 1.`,
  },
  {
    token: "start",
    kind: "start",
    arity: { name: "name", variadic: "args", bare: true },
    group: "Start and stop",
    summary: "Start a workflow; bare, list them",
    details: `Start a new process: make its first commit, which also commits whatever the working tree holds. The process runs on the branch \`gtd/<b>\` (created, or reused when nothing on it would be lost), never on \`<b>\`; a branch already named \`gtd/…\` and a detached HEAD start in place.

<name> is a workflow the config exports. It takes no positional args; --param pins one of its declared parameters.

With no <name>, list every workflow it can start. An unknown <name>, the wrong number of args, or a --param the workflow does not declare is a usage error (exit 2); a process already underway is a refusal (exit 1).`,
  },
  {
    token: "abandon",
    kind: "abandon",
    arity: "none",
    group: "Start and stop",
    summary: "Stop the process, keeping its changes",
    details: `Stop the process underway without finishing it. It moves HEAD back to the commit the process started from, or to its last commit step, and keeps everything it produced as uncommitted changes, switches back to \`<b>\` and deletes \`gtd/<b>\`; it keeps the abandoned tip at \`refs/gtd/history/<entry>\` (pushed to \`historyRemote\` when set). \`gtd restore\` undoes it. With no process underway it does nothing.`,
  },
  {
    token: "restore",
    kind: "restore",
    arity: "none",
    group: "Start and stop",
    summary: "Bring back the last abandoned process",
    details: `Bring back the process the last \`gtd abandon\` stopped: it puts that process's last commit back, on a recreated \`gtd/<b>\` when the process ran on one. Refuses on a dirty working tree, when nothing was abandoned, or when commits made since would be lost.`,
  },
  {
    token: "repin",
    kind: "repin",
    arity: "none",
    group: "Start and stop",
    summary: "Pin the process to the live gtd and workflow",
    details: `Switch the process underway to the live engine and workflow, the way out when the workflow needs a fix mid-process: it runs the pin beat again, writing \`gtd bundle\`'s output to .gtd/process.gtdpin and committing that file alone. Always runs on the gtd on PATH, never on the pin. When the live workflow no longer replays the process, the commit continues from the divergence: a Gtd-Anchor trailer names the last commit it replays, the later commits stay as files only, and the process rests at the step the live workflow reached there. Refuses when no process is underway, when the next beat is a pin or unpin beat already, when an unpinned process diverges, or when the live workflow would continue at the default workflow's first step.`,
  },
  {
    token: "base",
    kind: "base",
    arity: "none",
    group: "Inspect",
    summary: "Print the commit a review diff starts from",
    details: `Print the commit a review diff should start from, bare: the \`since\` of the resting step's review checklist, else the process's diff base. Writes nothing; refuses when no process is underway.`,
  },
  {
    token: "strays",
    kind: "strays",
    arity: { name: "range", variadic: "glob" },
    group: "Inspect",
    summary: "List changed files outside the globs",
    details: `List the files changed in <range> (<base>..<tip>, an empty side is HEAD) that match none of the globs. Globs are anchored at the repository root: * stays within one path segment, ** crosses them, everything else is literal — quote them in the shell.

Prints a sorted JSON array ([] when clean) and a summary on stderr; --verbose adds one stray: line per path. Runs in any git repository, no process needed. Exits 10 when strays were found, 1 on an unknown revision, 2 on a bad range.`,
  },
  {
    token: "history list",
    kind: "historyList",
    arity: "none",
    group: "Inspect",
    summary: "List finished processes",
    details: `List the finished processes this clone keeps, newest first: entry, branch, tip, date and subject. --json prints an array of { ref, entry, branch, tip, date, subject }. Writes nothing; with none kept it suggests \`gtd history fetch\`.`,
  },
  {
    token: "history branch",
    kind: "historyBranch",
    arity: "none",
    group: "Inspect",
    summary: "List the processes on this branch",
    details: `List every process on the current branch, newest first: the one underway at HEAD, and each one kept under refs/gtd/history that finished on this branch (gtd/<b> counts as <b>) or that HEAD contains. Reads the commits as recorded, without replaying them. --json prints { processes, total, byModel }: total and byModel sum the recorded costs in dollars, byModel keyed by model ("unknown" when none was recorded). Each process is { entry, finished, steps, total, byModel }, its steps oldest first, each { hash, actor, from?, to, time, gap?, costs, verdicts, approvedBy?, committed?, exit?, ticked, written, notes, todo? }: time is the commit's ISO 8601 committer date, gap the seconds since the previous step; costs lists { cost, model? }; verdicts lists { id, answer, p, sentBack }, sentBack when the judged step had run before; approvedBy is the approver's name; committed is { hash, subject? }, the commit a commit step made; exit is a check's exit code; ticked, written and notes are the options a person ticked, the text they wrote and the footnotes they added in .gtd/*.md; todo is the text the entry commit added (first step only). Writes nothing.`,
  },
  {
    token: "history show",
    kind: "historyShow",
    arity: { name: "ref" },
    group: "Inspect",
    summary: "Replay one finished process",
    details: `Replay one finished process under today's config and print its steps, judge verdicts, approvals and, at a commit step, the commit it made (short hash and subject; --json adds committed: { hash, subject } to that step). <ref> is a full ref, an entry hash or a unique prefix of one, or a branch name. Refuses when a config file changed since; a different gtd version only warns. --json prints the trail as one document. Writes nothing.`,
  },
  {
    token: "history fetch",
    kind: "historyFetch",
    arity: { name: "remote", optional: true },
    group: "Inspect",
    summary: "Fetch finished processes",
    details: `Fetch every finished process kept on <remote> (default: origin) and report how many arrived.`,
  },
  {
    token: "workspace",
    kind: "workspace",
    arity: "none",
    group: "Inspect",
    summary: "Serve the dashboard of a workspace",
    details: `Run the supervisor of the workspace whose gtd.workspace.ts is innermost from the current directory, or the one --config names, and serve its dashboard: every worktree of every project, each with its worktree status. It is published through \`tailscale serve\` by default, or bound directly with --host or --http. Only one supervisor runs for a workspace: a second one exits 1 and prints the pid and URL of the first. It runs until a signal ends it.`,
  },
  {
    token: "workspace new",
    kind: "workspaceControl",
    arity: { name: "project", second: "text" },
    group: "Inspect",
    summary: "Make a new worktree, as the dashboard's New worktree does",
    details: `Make a new worktree in the project <project> from <text>, as the dashboard's New worktree does, and print its path. With \`nameWorktree\` in gtd.workspace.ts, the hook names the branch and its description from <text>; without it, <text> is the branch. The worktrees adapter creates the worktree and the project's services start in it; services that do not start print a warning and leave the worktree. Then \`gtd start\` in that path starts a process, and \`gtd workspace proceed\` moves it on.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is innermost from the current directory, or the one --config names, through a unix socket only you may open. An unknown project, a refused name and a failed create exit 1 with the reason; so does a supervisor that is not running.`,
  },
  {
    token: "workspace proceed",
    kind: "workspaceControl",
    arity: { name: "worktree", second: "commit" },
    group: "Inspect",
    summary: "Press Proceed on a worktree",
    details: `Press Proceed on the worktree at the path <worktree>, as the dashboard does. <commit> is the full HEAD commit you saw: gtd refuses when the worktree's HEAD is now another commit, and else runs the driver's \`proceed <commit>\` in the worktree. When no driver runs at a person's gate, gtd lands the gate at once. The new drive starts when the drive limits allow it; until then the worktree waits in the queue. --now starts the drive at once.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is innermost from the current directory, or the one --config names, through a unix socket only you may open. A refusal exits 1 with the reason; so does a supervisor that is not running.`,
  },
  {
    token: "workspace retry",
    kind: "workspaceControl",
    arity: { name: "worktree", second: "commit" },
    group: "Inspect",
    summary: "Press Retry on a worktree",
    details: `Press Retry on the worktree at the path <worktree>, as the dashboard does. <commit> is the full HEAD commit you saw: gtd refuses when the worktree's HEAD is now another commit, and else runs the driver's \`retry <commit>\` in the worktree. When no driver runs and the drive limits hold a new drive, the worktree waits in the queue until a drive is free; --now starts the drive at once.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is innermost from the current directory, or the one --config names, through a unix socket only you may open. A refusal exits 1 with the reason; so does a supervisor that is not running.`,
  },
  {
    token: "workspace note",
    kind: "workspaceControl",
    arity: { name: "worktree", second: "message", optional: true },
    group: "Inspect",
    summary: "Put a note on a worktree",
    details: `Put <message> on the worktree at the path <worktree>, in place of its last note, for example the outcome of a merge or a deploy. With --error the worktree status becomes an error of kind note. With --notify the note is also sent as a notification. --clear takes the note off and needs no message.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is innermost from the current directory, or the one --config names, through a unix socket only you may open. When no supervisor runs, the note waits in the supervisor's state directory and applies when the supervisor starts. A path that is no worktree exits 1.`,
  },
  {
    token: "workspace pause",
    kind: "workspaceControl",
    arity: { name: "project", second: "feed", bare: true },
    group: "Inspect",
    summary: "Pause dispatch",
    details: `Pause dispatch in the workspace, in the project <project>, or for its feed <feed>, as the dashboard's Inbox does: no item in that scope starts until \`gtd workspace resume\` with the same words. An item a pause holds stays in the Inbox. Drivers that run go on; with --wait the command returns once no driver runs in that scope, for example before a deploy. Every driver counts: also one of a process that is idle, in error or waits for a person, which can run for days. The pause stays when the supervisor restarts.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is innermost from the current directory, or the one --config names, through a unix socket only you may open. An unknown project or feed exits 1; so does a supervisor that is not running.`,
  },
  {
    token: "workspace resume",
    kind: "workspaceControl",
    arity: { name: "project", second: "feed", bare: true },
    group: "Inspect",
    summary: "Resume dispatch",
    details: `Take off the pause that \`gtd workspace pause\` with the same words put on, and start the items it held that can start now. A pause of a wider scope still holds them.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is innermost from the current directory, or the one --config names, through a unix socket only you may open. An unknown project or feed exits 1; so does a supervisor that is not running.`,
  },
  {
    token: "workspace paused",
    kind: "workspaceControl",
    arity: "none",
    group: "Inspect",
    summary: "List the dispatch pauses",
    details: `List every pause the running supervisor holds, one line each: workspace for the workspace pause, <project> for a project, <project> <feed> for a feed, in that order. A project or feed line pastes after \`gtd workspace resume\`. Nothing paused prints nothing and exits 0. --json prints a bare array of { project?, feed? }: {} is the workspace pause, [] means none. It changes nothing.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is innermost from the current directory, or the one --config names, through a unix socket only you may open. It exits 1 when no supervisor runs, never 0 with an empty list.`,
  },
  {
    token: "workspace status",
    kind: "workspaceControl",
    arity: "none",
    group: "Inspect",
    summary: "Print the status of every worktree",
    details: `Print every worktree of every project, one line each: project, branch, status, workflow and the rest's label. Then one line for each feed whose last poll failed. It changes nothing.

--json prints one JSON document instead:

  { "projects": [ { "id", "name", "space"?, "offline"?, "failure"?,
      "worktrees": [ { "path", "branch"?, "main", "status", "label",
        "message"?, "workflow"?, "state"?, "gate"?, "errorKind"?, "claim"?,
        "queued"?: { "position", "reason" } } ] } ],
    "feeds": [ { "feed", "project", "every", "failing"? } ],
    "paused": [ { "project"?, "feed"? } ] }

status is one of needsYou, working, error, idle, waiting and queued. space is absent for a project on the box; offline is true while its space is offline, and its worktrees are the last ones listed. gate is the gate kind, such as Review, while the process rests at a gate. errorKind is one of stalled, crashed, driver and note. message is the reason, such as why a process stalled. claim is the <feed>/<key> of the item the worktree holds. paused is as \`gtd workspace paused --json\` prints it. A field marked ? is absent when it does not apply.

It reads the running supervisor of the workspace whose gtd.workspace.ts is innermost from the current directory, or the one --config names, through a unix socket only you may open. It exits 1 when no supervisor runs.`,
  },
  {
    token: "workspace now",
    kind: "workspaceControl",
    arity: "none",
    group: "Inspect",
    summary: "Show the Now view in the terminal",
    details: `Show every worktree that needs you or is in error, across all projects, as the dashboard's Now view does, and how many worktrees are working. The screen redraws as statuses change. Up, down, j and k move the selection; Enter, or a number key 1 to 9, brings the driver pane of that worktree to the front through the terminal adapter. q or Ctrl-C quits.

--project, --workflow and --kind narrow the view as the dashboard's filter bar does: each is repeatable and keeps a worktree that matches any of its values, and together they keep a worktree that matches all of them. none matches a worktree without a running process, which has no workflow and no kind.

It reads the running supervisor of the workspace whose gtd.workspace.ts is innermost from the current directory, or the one --config names, through a unix socket only you may open. It exits 1 when no supervisor is running or when stdin or stdout is not a terminal.`,
  },
  {
    token: "workspace serve",
    kind: "workspaceControl",
    arity: "none",
    group: "Inspect",
    summary: "Serve a space of a workspace to its supervisor",
    details: `Serve the projects of one space of a workspace to its supervisor: the supervisor runs \`ssh <target> gtd workspace serve\` for a space on a machine with \`machines.<name>.ssh\`, the argv in \`machines.<name>.command\` (such as a tunnel whose stdin and stdout reach this process) for one on a machine with \`command\`, and \`gtd workspace serve\` as its own child process for one on the box. It reads one JSON request per line on stdin and writes one reply or event per line on stdout, and runs the worktrees, services and actions adapters and the reads of gtd next, the branch history and the files of each worktree here, with this machine's paths. It ends when stdin ends.`,
  },
  {
    token: "bundle",
    kind: "bundle",
    arity: "none",
    group: "Driver plumbing",
    summary: "Print the pin of the current workflow",
    details: `Print a pin to stdout: gtd's engine and the current workflow — gtd.config.ts, every module it imports and every npm package they use — as one gzipped ES module, after a plain-text header line \`gtdpin <format> gtd <version>\`. Git diffs it as binary. Refuses a workflow gtd would refuse, and a package that loads a native addon (.node), naming it. Writes nothing.`,
  },
  {
    token: "judge",
    kind: "judge",
    arity: "none",
    group: "Driver plumbing",
    summary: "Print the pending judgment",
    details: `Print the current step's pending judgment: the prepared state, its questions and their criteria — the judge field \`gtd next --json\` carries. Writes nothing; refuses when the step declares no judge.`,
  },
  {
    token: "judge answer",
    kind: "judgeAnswer",
    arity: "none",
    group: "Driver plumbing",
    summary: "Land a verdict read from stdin",
    details: `Read a verdict from stdin — one { id, answer, p } entry per pending question — and land it the way \`gtd land\` does: plain output is the outcome line, --json prints what it did. Refuses when the step declares no judge; a verdict that is not JSON, or names a question that was not asked, is a usage error (exit 2).`,
  },
  {
    token: "signal",
    kind: "signal",
    arity: { name: "worktree", second: "kind" },
    group: "Driver plumbing",
    summary: "Deliver a signal to a resting process",
    details: `Deliver a signal of <kind> to the process resting at a wait step in <worktree>: write it to .gtd/SIGNAL.json, where the driver lands it as the wait step's turn. It delivers only when the process rests at a wait that accepts <kind> and the signal's fingerprint differs from the one last delivered to that wait; else it writes nothing and exits 1 (a repeat of the last signal exits 0). --data names a JSON file for the signal's data. --fingerprint replaces the default, a hash of the kind and the data. The workspace's supervisor, the dashboard and a person all deliver this way.`,
  },
  {
    token: "check",
    kind: "check",
    arity: { name: "file" },
    group: "Driver plumbing",
    summary: "Check a steering file",
    details: `Read <file> as widgets and print each structural finding on a line of its own; exits 1 when there are any, or when <file> does not exist. --write first rewrites <file> in its canonical form. Reads no workflow and runs from any directory — gtd calls it when it lands a steering file.`,
  },

  {
    token: "skills install",
    kind: "skills",
    arity: "none",
    group: "Driver plumbing",
    summary: "Fetch the workflow's pinned skills",
    details: `Fetch each skill that gtd.skills.json, next to gtd.config.ts, pins into the skill store ($XDG_CACHE_HOME/gtd/skills, else ~/.cache/gtd/skills), one folder per tree. A skill already in the store is skipped. A fetched tree that does not match its pin fails the command, names the skill and installs nothing for it. \`gtd drive\` copies the pinned skills from the store into the worktree's .claude/skills before each agent turn.`,
  },
  {
    token: "skills check",
    kind: "skills",
    arity: { name: "worktree", optional: true },
    group: "Driver plumbing",
    summary: "Check the pinned skills, offline",
    details: `Compare the skill store, and with <worktree> that worktree's .claude/skills, with gtd.skills.json, and report a copy of a pinned skill in ~/.claude/skills, which would shadow it. Makes no network call. Exits 1 and names the skill when one is missing, differs from its pin or is shadowed.`,
  },
  {
    token: "lsp",
    kind: "lsp",
    arity: "none",
    group: "Driver plumbing",
    summary: "Start the steering-file language server",
    details: `Start the language server for .gtd/ steering files on stdio.`,
  },
]

const commandByToken = (token: string): CommandRow | undefined =>
  COMMAND_ROWS.find((r) => r.token === token)

/** Every word that may follow `gtd`, for "did you mean". */
const COMMAND_WORDS: readonly string[] = [
  ...new Set([...COMMAND_ROWS.map((r) => r.token.split(" ")[0]!), "help", "version"]),
]

// ---------------------------------------------------------------------------
// Help rendering
// ---------------------------------------------------------------------------

const TOP_COLUMN = 28
const OPTION_COLUMN = 22

const synopsis = (row: CommandRow): string => {
  const { token, arity } = row
  if (arity !== "none" && "bare" in arity && "second" in arity) {
    return `${token} [${arity.name} [${arity.second}]]`
  }
  return pairlessSynopsis(token, arity)
}

const pairlessSynopsis = (token: string, arity: Arity): string => {
  if (arity === "none") return token
  if ("variadic" in arity) {
    const name = "bare" in arity ? `[${arity.name}]` : `<${arity.name}>`
    return `${token} ${name} [${arity.variadic}...]`
  }
  if ("second" in arity && "optional" in arity) {
    return `${token} <${arity.name}> [${arity.second}]`
  }
  if ("optional" in arity) return `${token} [${arity.name}]`
  if ("second" in arity) return `${token} <${arity.name}> <${arity.second}>`
  return `${token} <${arity.name}>`
}

const SPACE_FORM_FLAGS = new Set(["--param"])

const flagHeader = (row: FlagRow): string => {
  if (row.valueHint === "") return row.name
  if (row.arity === "optional") return `${row.name}[=${row.valueHint}]`
  return SPACE_FORM_FLAGS.has(row.name)
    ? `${row.name} ${row.valueHint}`
    : `${row.name}=${row.valueHint}`
}

const GLOBAL_OPTIONS: readonly (readonly [string, string])[] = [
  ["-v, --verbose", "Narrate on stderr what gtd resolved"],
  ["--live", "Run this gtd, not the process's pin; it may misread the process"],
  ["-h, --help", "Print help; gtd <command> --help for one command"],
  ["-V, --version", "Print the version"],
  ["--", "End the options: every word after it is an argument"],
]

const EXTRA_TOPICS: readonly (readonly [string, string, string])[] = [
  [
    "help [command]",
    "Print help for gtd or one command",
    "Print gtd's overview, or with <command> that command's own help.",
  ],
  [
    "version",
    "Print the version",
    "Print gtd's version, and the version of a pinned process's gtd.",
  ],
]

const EXAMPLES = `  $ gtd start                                   list what can start
  $ gtd start <name>                            start a process
  $ gtd next                                    see what happens next
  $ gtd land                                    land the turn
  $ gtd help land                               one command's details`

const lines = (block: readonly string[]): string => block.map((l) => `${l}\n`).join("")

const GROUPS: readonly Group[] = ["Core loop", "Start and stop", "Inspect", "Driver plumbing"]

export const renderHelp = (): string => {
  const groups = GROUPS.map((group) => {
    const rows = COMMAND_ROWS.filter((r) => r.group === group).flatMap((r) =>
      definition(synopsis(r), r.summary, TOP_COLUMN),
    )
    const extra =
      group === "Driver plumbing"
        ? EXTRA_TOPICS.flatMap(([term, summary]) => definition(term, summary, TOP_COLUMN))
        : []
    return `${group}:\n${lines([...rows, ...extra])}`
  })
  return (
    "Usage: gtd <command> [options]\n\n" +
    lines(
      wrap(
        "gtd reads a repository's git state and decides what should happen next in its workflow. `gtd drive` runs each step and lands each beat itself.",
      ),
    ) +
    "\n" +
    groups.join("\n") +
    "\nOptions:\n" +
    lines(GLOBAL_OPTIONS.flatMap(([term, text]) => definition(term, text, TOP_COLUMN))) +
    `\nExamples:\n${EXAMPLES}\n\n` +
    lines(wrap("Run `gtd help <command>` for a command's details and options."))
  )
}

/** Shown on stderr above a bare `gtd`'s usage error — the overview stays one `gtd help` away. */
const SHORT_USAGE = `Usage: gtd <command> [options]

  gtd start <name>        start a process
  gtd next                print what should happen next
  gtd land                record what the tree now shows

`

const renderCommandHelp = (row: CommandRow): string => {
  const options = FLAGS.filter(
    (f) => f.name !== "--verbose" && f.scope(row.kind, row.token),
  ).flatMap((f) =>
    definition(
      flagHeader(f),
      f.helpForToken?.[row.token] ?? f.helpFor?.[row.kind] ?? f.help,
      OPTION_COLUMN,
    ),
  )
  const global = definition("-v, --verbose", "Narrate on stderr what gtd resolved", OPTION_COLUMN)
  return (
    `Usage: gtd ${synopsis(row)}${options.length > 0 ? " [options]" : ""}\n\n` +
    lines(wrap(row.details)) +
    `\nOptions:\n${lines([...options, ...global])}`
  )
}

/** `gtd help <topic…>`'s text: one command's help, every `history` subcommand's for `history`, or undefined for an unknown topic. */
const renderTopicHelp = (topic: readonly string[]): string | undefined => {
  const two = commandByToken(topic.slice(0, 2).join(" "))
  if (two !== undefined && topic.length >= 2) return renderCommandHelp(two)
  const [first = ""] = topic
  const one = commandByToken(first)
  if (one !== undefined) return renderCommandHelp(one)
  const extra = EXTRA_TOPICS.find(([term]) => term.split(" ")[0] === first)
  if (extra !== undefined) return `Usage: gtd ${extra[0]}\n\n${lines(wrap(extra[2]))}`
  const family = COMMAND_ROWS.filter((r) => r.token.startsWith(`${first} `))
  if (first !== "" && family.length > 0) return family.map(renderCommandHelp).join("\n")
  return undefined
}

/** A usage error's tail: the nearest candidate when `word` looks like a typo of one, and where the full list is. */
const didYouMean = (
  word: string,
  candidates: readonly string[],
  prefix = "",
  pointer = "`gtd help` for every command",
): string => {
  const guess = closest(word, candidates)
  return guess === undefined
    ? ` — run ${pointer}`
    : ` — did you mean \`${prefix}${guess}\`? Run ${pointer}`
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

interface TokenizeError {
  readonly kind: "error"
  readonly message: string
  readonly jsonSeen: boolean
}

interface TokenizeOk {
  readonly kind: "ok"
  readonly positionals: readonly string[]
  readonly byFlag: ReadonlyMap<string, readonly string[]>
  readonly present: ReadonlySet<string>
  readonly jsonSeen: boolean
  /** The positional right after a bare `--json` — most likely a path meant as `--json=<path>`. */
  readonly afterBareJson?: string
}

const unknownOption = (tok: string, jsonSeen: boolean): TokenizeError => {
  const candidates = tok.startsWith("--") ? FLAGS.map((f) => f.name) : []
  return {
    kind: "error",
    message: `gtd: unknown option '${tok}'${didYouMean(tok.split("=")[0]!, candidates, "", "`gtd help <command>` for its options")}`,
    jsonSeen,
  }
}

// fallow-ignore-next-line complexity
const tokenize = (tail: readonly string[]): TokenizeError | TokenizeOk => {
  const positionals: string[] = []
  const byFlag = new Map<string, string[]>()
  const present = new Set<string>()
  let jsonSeen = false
  let afterBareJson: string | undefined
  const end = tail.indexOf("--")

  for (let i = 0; i < tail.length; i++) {
    const original = tail[i]!
    if (i === end) continue
    const tok = SINGLE_DASH_ALIASES.get(original) ?? original
    if ((end !== -1 && i > end) || !tok.startsWith("-") || tok === "-") {
      if (tail[i - 1] === "--json") afterBareJson ??= original
      positionals.push(original)
      continue
    }
    const row = tok.startsWith("--") ? flagByToken(tok) : undefined
    if (row === undefined) return unknownOption(tok, jsonSeen)
    const eq = tok.indexOf("=")
    const alreadyPresent = present.has(row.name)
    present.add(row.name)
    if (row.name === "--json") jsonSeen = true

    if (row.arity === 0) {
      if (eq !== -1) return unknownOption(tok, jsonSeen)
      if (!byFlag.has(row.name)) byFlag.set(row.name, [])
      continue
    }

    if (row.arity === "optional") {
      if (!row.repeatable && alreadyPresent) {
        return { kind: "error", message: `gtd: ${row.name} may be given at most once`, jsonSeen }
      }
      if (eq !== -1) {
        const value = tok.slice(eq + 1)
        if (value === "") {
          // Unlike arity-1, an "optional" flag's bare/space form is a
          // deliberate, DIFFERENT meaning (presence with no value) — never a
          // rejected value-missing form — so this message names only the
          // one legal way to supply a value, `=`, not the arity-1 template's
          // "or <name> <value>" (which would recommend the very space form
          // the settled decisions make a usage error on purpose).
          return {
            kind: "error",
            message: `gtd: ${row.name} requires a value — use ${row.name}=${row.valueHint}`,
            jsonSeen,
          }
        }
        byFlag.set(row.name, [value])
        continue
      }
      // Bare presence — never consumes the following token, unlike arity 1.
      if (!byFlag.has(row.name)) byFlag.set(row.name, [])
      continue
    }

    let raw: string
    if (eq !== -1) {
      raw = tok.slice(eq + 1)
    } else {
      const next = tail[i + 1]
      if (next === undefined || next.startsWith("--")) {
        raw = ""
      } else {
        raw = next
        i++
      }
    }
    if (raw === "") {
      return {
        kind: "error",
        message: `gtd: ${row.name} requires a value — use ${row.name}=${row.valueHint} or ${row.name} ${row.valueHint}`,
        jsonSeen,
      }
    }
    const existing = byFlag.get(row.name) ?? []
    if (!row.repeatable && existing.length >= 1) {
      return { kind: "error", message: `gtd: ${row.name} may be given at most once`, jsonSeen }
    }
    byFlag.set(row.name, [...existing, raw])
  }

  return {
    kind: "ok",
    positionals,
    byFlag,
    present,
    jsonSeen,
    ...(afterBareJson !== undefined ? { afterBareJson } : {}),
  }
}

// ---------------------------------------------------------------------------
// parseArgv
// ---------------------------------------------------------------------------

const usagePlan = (message: string, json: boolean, stdout = ""): CliPlan => ({
  kind: "usage",
  stdout,
  message,
  json,
})

const scopeViolation = (
  kind: Command["kind"] | undefined,
  present: ReadonlySet<string>,
  token?: string,
): string | undefined => {
  for (const row of FLAGS) {
    if (present.has(row.name) && !row.scope(kind, token)) return row.scopeError
  }
  return undefined
}

/** A table field, not an `if`: any row present alongside a flag it names in `conflicts` is a usage error — checked generically over every row, so a new conflicting pair is one table edit. */
const conflictViolation = (present: ReadonlySet<string>): string | undefined => {
  for (const row of FLAGS) {
    if (!present.has(row.name)) continue
    for (const other of row.conflicts ?? []) {
      if (present.has(other)) return `gtd: ${row.name} and ${other} are mutually exclusive`
    }
  }
  return undefined
}

const tooMany = (
  cmd: string,
  rest: readonly string[],
  expected: string,
  max: number,
): string | undefined =>
  rest.length > max
    ? `gtd ${cmd}: too many arguments — expected ${expected}, got: ${rest.join(", ")}`
    : undefined

const pairError = (
  cmd: string,
  rest: readonly string[],
  arity: Extract<Arity, { readonly second: string }>,
): string | undefined => {
  if (rest.length === 0) return `gtd ${cmd}: missing ${arity.name} argument`
  if ("optional" in arity) {
    return tooMany(cmd, rest, `a ${arity.name} and at most one ${arity.second}`, 2)
  }
  if (rest.length === 1) return `gtd ${cmd}: missing ${arity.second} argument`
  return tooMany(cmd, rest, `a ${arity.name} and a ${arity.second}`, 2)
}

const arityError = (cmd: string, rest: readonly string[], arity: Arity): string | undefined => {
  if (arity === "none") return tooMany(cmd, rest, "none", 0)
  if ("bare" in arity && "second" in arity) {
    return tooMany(cmd, rest, `at most a ${arity.name} and a ${arity.second}`, 2)
  }
  if ("bare" in arity) return undefined
  if ("second" in arity) return pairError(cmd, rest, arity)
  if ("optional" in arity) return tooMany(cmd, rest, `at most one ${arity.name}`, 1)
  if (rest.length === 0) return `gtd ${cmd}: missing ${arity.name} argument`
  return "variadic" in arity ? undefined : tooMany(cmd, rest, `one ${arity.name}`, 1)
}

/** Decode every present flag into a bag of values, or the first decode error encountered. */
const decodeFlags = (
  byFlag: ReadonlyMap<string, readonly string[]>,
): Result.Result<Readonly<Record<string, unknown>>, string> => {
  const bag: Record<string, unknown> = {}
  for (const row of FLAGS) {
    const raws = byFlag.get(row.name)
    if (raws === undefined) continue
    // A bare `"optional"`-arity flag (e.g. `--json` with no `=`) has nothing
    // to decode — presence alone is tracked via `present`, not the bag.
    if (row.arity === "optional" && raws.length === 0) continue
    const decoded = row.decode(raws)
    if (Result.isFailure(decoded)) return Result.fail(decoded.failure)
    bag[row.name] = decoded.success
  }
  return Result.succeed(bag)
}

/** Assembles a `land` `Command` from its already-scope-checked flag bag — split out of `parseArgv` so its two independent, omit-when-absent optional fields don't inflate that function's own branching. */
const buildLandCommand = (bag: {
  readonly "--cost"?: number
  readonly "--duration"?: number
  readonly "--model"?: string
}): Command => ({
  kind: "land",
  ...(bag["--duration"] !== undefined ? { duration: bag["--duration"] } : {}),
  ...(bag["--cost"] !== undefined ? { cost: bag["--cost"] } : {}),
  ...(bag["--model"] !== undefined ? { model: bag["--model"] } : {}),
})

const DRIVE_ACTIONS = ["proceed", "retry", "quit", "status"] as const

/** `gtd drive`'s plan: the loop itself, or one of its one-shot commands. */
// fallow-ignore-next-line complexity
const buildDrive = (
  positionals: readonly string[],
  bag: {
    readonly "--wait"?: boolean
    readonly "--proceed"?: string
    readonly "--retry"?: string
    readonly "--box"?: string
    readonly "--mirror"?: string
    readonly "--branch"?: string
    readonly "--working"?: boolean
  },
  json: JsonMode,
  verbose: boolean,
  jsonSeen: boolean,
): CliPlan => {
  const [action, commit] = positionals
  const common = {
    kind: "drive" as const,
    wait: bag["--wait"] === true,
    working: bag["--working"] === true,
  }
  const { "--box": box, "--mirror": mirror, "--branch": branch } = bag
  if (box !== undefined || mirror !== undefined || branch !== undefined) {
    if (action !== undefined || box === undefined || mirror === undefined || branch === undefined) {
      return usagePlan(
        "gtd drive: --box, --mirror and --branch start a leg — give all three, and no action",
        jsonSeen,
      )
    }
    return {
      kind: "command",
      command: {
        kind: "leg",
        box,
        mirror,
        branch,
        ...(bag["--proceed"] !== undefined ? { proceed: bag["--proceed"] } : {}),
        ...(bag["--retry"] !== undefined ? { retry: bag["--retry"] } : {}),
      },
      json,
      verbose,
    }
  }
  if (action === undefined) {
    return {
      kind: "command",
      command: {
        ...common,
        action: "run",
        ...(bag["--proceed"] !== undefined ? { proceed: bag["--proceed"] } : {}),
        ...(bag["--retry"] !== undefined ? { retry: bag["--retry"] } : {}),
      },
      json,
      verbose,
    }
  }
  const named = DRIVE_ACTIONS.find((a) => a === action)
  if (named === undefined) {
    return usagePlan(
      `gtd drive: unknown action '${action}' — expected proceed, retry, quit or status`,
      jsonSeen,
    )
  }
  if (named === "status" ? commit !== undefined : commit === undefined) {
    return usagePlan(
      named === "status"
        ? "gtd drive status: takes no commit"
        : `gtd drive ${named}: missing commit argument`,
      jsonSeen,
    )
  }
  if (
    bag["--proceed"] !== undefined ||
    bag["--retry"] !== undefined ||
    (named !== "status" && common.working) ||
    (named === "status" && common.wait)
  ) {
    return usagePlan(
      `gtd drive ${named}: --proceed, --retry and --wait start the driver; --working belongs to status`,
      jsonSeen,
    )
  }
  return {
    kind: "command",
    command: { ...common, action: named, ...(commit !== undefined ? { commit } : {}) },
    json,
    verbose,
  }
}

interface NoteFlags {
  readonly "--error"?: boolean
  readonly "--notify"?: boolean
  readonly "--clear"?: boolean
  readonly "--config"?: string
}

const noteProblem = (bag: NoteFlags, message: string | undefined): string | undefined => {
  if (bag["--clear"] !== true) return message === undefined ? "missing message argument" : undefined
  for (const flag of ["--error", "--notify"] as const) {
    if (bag[flag] === true) return `--clear and ${flag} cannot be combined`
  }
  return message !== undefined ? "--clear takes no message" : undefined
}

const buildNoteCommand = (
  [worktree = "", message]: readonly string[],
  bag: NoteFlags,
  json: JsonMode,
  verbose: boolean,
  jsonSeen: boolean,
): CliPlan => {
  const problem = noteProblem(bag, message)
  if (problem !== undefined) return usagePlan(`gtd workspace note: ${problem}`, jsonSeen)
  return {
    kind: "command",
    command: {
      kind: "workspaceControl",
      command: "note",
      worktree,
      note:
        message === undefined
          ? null
          : {
              message,
              error: bag["--error"] === true,
              ...(bag["--notify"] === true ? { notify: true } : {}),
            },
      ...(bag["--config"] !== undefined ? { config: bag["--config"] } : {}),
    },
    json,
    verbose,
  }
}

const HELP_FLAGS = new Set(["--help", "-h"])

/** The options part of argv: everything before a `--`, which ends the options. */
const optionsOf = (argv: readonly string[]): readonly string[] => {
  const end = argv.indexOf("--", 2)
  return end === -1 ? argv : argv.slice(0, end)
}

/** `--help`/`-h` anywhere before `--`: the named command's own help, else the overview — never a usage error, so a typo'd command still gets help. */
const helpPlan = (argv: readonly string[]): CliPlan => {
  const tokenized = tokenize(
    optionsOf(argv)
      .slice(2)
      .filter((tok) => !HELP_FLAGS.has(tok)),
  )
  const topic = tokenized.kind === "ok" ? tokenized.positionals : []
  return { kind: "output", stdout: renderTopicHelp(topic) ?? renderHelp() }
}

/** `gtd help [topic…]`: an unknown topic is a usage error naming the nearest command. */
const helpCommandPlan = (topic: readonly string[], json: boolean): CliPlan => {
  if (topic.length === 0) return { kind: "output", stdout: renderHelp() }
  const text = renderTopicHelp(topic)
  if (text !== undefined) return { kind: "output", stdout: text }
  return usagePlan(
    `gtd: help: no command '${topic.join(" ")}'${didYouMean(topic[0]!, COMMAND_WORDS, "gtd help ")}`,
    json,
  )
}

// fallow-ignore-next-line complexity
export const parseArgv = (argv: readonly string[]): CliPlan => {
  const options = optionsOf(argv)
  if (options.some((tok) => HELP_FLAGS.has(tok))) return helpPlan(argv)
  if (options.includes("--version") || options.includes("-V")) {
    return { kind: "output", stdout: `${GTD_VERSION}\n` }
  }

  const tokenized = tokenize(argv.slice(2))
  if (tokenized.kind === "error") return usagePlan(tokenized.message, tokenized.jsonSeen)
  const { positionals, byFlag, present, jsonSeen, afterBareJson } = tokenized

  const first = positionals[0]

  if (first === "version") return { kind: "output", stdout: `${GTD_VERSION}\n` }
  if (first === "help") return helpCommandPlan(positionals.slice(1), jsonSeen)

  const isHistory = first === "history"
  const isSkills = first === "skills"
  // `gtd workspace` alone is a command too; only a known second word makes a subcommand.
  const pair = `${first ?? ""} ${positionals[1] ?? ""}`
  const isSubcommand =
    isHistory || isSkills || (first === "workspace" && commandByToken(pair) !== undefined)
  const row = first === undefined ? undefined : commandByToken(isSubcommand ? pair : first)

  if ((isHistory || isSkills) && row === undefined) {
    const subcommands = COMMAND_ROWS.filter((r) => r.token.startsWith(`${first} `)).map(
      (r) => r.token.split(" ")[1]!,
    )
    const typo = closest(positionals[1] ?? "", subcommands)
    return usagePlan(
      typo !== undefined
        ? `gtd ${first}: unknown subcommand '${positionals[1]}' — did you mean \`gtd ${first} ${typo}\`?`
        : isHistory
          ? "gtd history: expected a subcommand — list, branch, show <ref> or fetch [remote]"
          : "gtd skills: expected a subcommand — install or check [worktree]",
      jsonSeen,
    )
  }

  // `gtd judge answer` — the CLI's one two-level verb. The NORMAL path is
  // "answer" arriving as `positionals[1]`, a second token after "judge" —
  // detected below via `judgeAnswer`, not through a second dispatchable
  // `COMMAND_ROWS` row: the `"judge answer"`-tokened row above exists for
  // its help. It CAN also be matched by
  // `commandByToken` directly, but only if a caller passes the single
  // (space-containing) argv token `"judge answer"` — an unusual shell quoting
  // choice, not the normal two-argv-token invocation `gtd judge answer` — and
  // `row.kind` is `"judgeAnswer"` either way, so nothing downstream branches
  // differently between the two paths. `row`'s own arity (still "none",
  // judge's own) applies to whatever follows "answer" below, so no bespoke
  // `Arity` variant is needed for this one verb.
  const judgeAnswer = row?.kind === "judge" && positionals[1] === "answer"

  if (row === undefined || first === undefined) {
    // No dispatchable row resolved (missing/unknown command) — a scoped flag
    // used here (e.g. a bare `gtd --param x=1`) is a more specific error than
    // "missing command"/"unknown command", so it takes priority.
    const violation = scopeViolation(undefined, present)
    if (violation !== undefined) return usagePlan(violation, jsonSeen)
    if (first === undefined) {
      return usagePlan(
        "gtd: missing command — run `gtd help` for every command",
        jsonSeen,
        SHORT_USAGE,
      )
    }
    return usagePlan(
      `gtd: unknown command '${first}'${didYouMean(first, COMMAND_WORDS, "gtd ")}`,
      jsonSeen,
    )
  }

  const kind: Command["kind"] = judgeAnswer ? "judgeAnswer" : row.kind

  // `judgeAnswer` consumes TWO leading positionals ("judge" and "answer"), everything else one.
  const restPositionals = positionals.slice(judgeAnswer || isSubcommand ? 2 : 1)

  const arityMsg = arityError(isSubcommand ? row.token : first, restPositionals, row.arity)
  if (arityMsg !== undefined) {
    const hint =
      afterBareJson !== undefined && restPositionals.includes(afterBareJson)
        ? ` — to print one field, write --json=${afterBareJson}`
        : ""
    return usagePlan(arityMsg + hint, jsonSeen)
  }

  const violation = scopeViolation(kind, present, row.token)
  if (violation !== undefined) return usagePlan(violation, jsonSeen)

  const conflict = conflictViolation(present)
  if (conflict !== undefined) return usagePlan(conflict, jsonSeen)

  const decoded = decodeFlags(byFlag)
  if (Result.isFailure(decoded)) return usagePlan(decoded.failure, jsonSeen)
  const bag = decoded.success as {
    readonly "--json"?: string
    readonly "--port"?: number
    readonly "--cost"?: number
    readonly "--duration"?: number
    readonly "--model"?: string
    readonly "--param"?: Readonly<Record<string, string>>
    readonly "--write"?: boolean
    readonly "--host"?: string
    readonly "--self-signed"?: boolean
    readonly "--http"?: boolean
    readonly "--config"?: string
    readonly "--project"?: readonly string[]
    readonly "--workflow"?: readonly string[]
    readonly "--kind"?: readonly string[]
    readonly "--error"?: boolean
    readonly "--notify"?: boolean
    readonly "--clear"?: boolean
    readonly "--wait"?: boolean
    readonly "--now"?: boolean
    readonly "--proceed"?: string
    readonly "--retry"?: string
    readonly "--box"?: string
    readonly "--mirror"?: string
    readonly "--branch"?: string
    readonly "--working"?: boolean
    readonly "--data"?: string
    readonly "--fingerprint"?: string
  }

  // `present.has("--json")` alone can't distinguish bare `--json` (no value
  // decoded) from `--json=<path>` (a value in the bag) — see `decodeFlags`'s
  // optional-arity skip above.
  const json: JsonMode = !present.has("--json")
    ? { kind: "off" }
    : bag["--json"] !== undefined
      ? { kind: "select", path: bag["--json"] }
      : { kind: "document" }
  const verbose = present.has("--verbose")

  if (kind === "land") {
    if (bag["--model"] !== undefined && bag["--cost"] === undefined) {
      return usagePlan(
        "gtd: --model requires --cost — it tags the recorded cost with the model that ran",
        jsonSeen,
      )
    }
    return { kind: "command", command: buildLandCommand(bag), json, verbose }
  }

  if (kind === "drive") {
    return buildDrive(restPositionals, bag, json, verbose, jsonSeen)
  }

  if (kind === "start") {
    const [name, ...args] = restPositionals
    if (name === undefined && bag["--param"] !== undefined) {
      return usagePlan(
        "gtd start: --param needs a <name> — run `gtd start` to list the workflows",
        jsonSeen,
      )
    }
    return {
      kind: "command",
      command: {
        kind: "start",
        ...(name !== undefined ? { name } : {}),
        args,
        vars: bag["--param"] ?? {},
      },
      json,
      verbose,
    }
  }

  if (kind === "workspace") {
    if (bag["--http"] === true && bag["--self-signed"] === true) {
      return usagePlan("gtd: --http and --self-signed cannot be combined", jsonSeen)
    }
    return {
      kind: "command",
      command: {
        kind: "workspace",
        ...(bag["--config"] !== undefined ? { config: bag["--config"] } : {}),
        ...(bag["--host"] !== undefined ? { host: bag["--host"] } : {}),
        ...(bag["--port"] !== undefined ? { port: bag["--port"] } : {}),
        selfSigned: bag["--self-signed"] ?? false,
        ...(bag["--http"] === true ? { http: true } : {}),
      },
      json,
      verbose,
    }
  }

  if (row.token === "workspace serve") {
    return {
      kind: "command",
      command: { kind: "workspaceControl", command: "serve" },
      json,
      verbose,
    }
  }

  if (row.token === "workspace now") {
    return {
      kind: "command",
      command: {
        kind: "workspaceControl",
        command: "now",
        ...(bag["--config"] !== undefined ? { config: bag["--config"] } : {}),
        filter: {
          space: [],
          project: bag["--project"] ?? [],
          workflow: bag["--workflow"] ?? [],
          kind: bag["--kind"] ?? [],
        },
      },
      json,
      verbose,
    }
  }

  if (kind === "workspaceControl" && row.token === "workspace note") {
    return buildNoteCommand(restPositionals, bag, json, verbose, jsonSeen)
  }

  if (row.token === "workspace paused" || row.token === "workspace status") {
    return {
      kind: "command",
      command: {
        kind: "workspaceControl",
        command: row.token === "workspace paused" ? "paused" : "status",
        ...(bag["--config"] !== undefined ? { config: bag["--config"] } : {}),
      },
      json,
      verbose,
    }
  }

  if (row.token === "workspace new") {
    const [project = "", text = ""] = restPositionals
    return {
      kind: "command",
      command: {
        kind: "workspaceControl",
        command: "new",
        project,
        text,
        ...(bag["--config"] !== undefined ? { config: bag["--config"] } : {}),
      },
      json,
      verbose,
    }
  }

  if (row.token === "workspace pause" || row.token === "workspace resume") {
    const [project, feed] = restPositionals
    return {
      kind: "command",
      command: {
        kind: "workspaceControl",
        command: row.token === "workspace pause" ? "pause" : "resume",
        ...(project !== undefined ? { project } : {}),
        ...(feed !== undefined ? { feed } : {}),
        ...(bag["--wait"] === true ? { wait: true } : {}),
        ...(bag["--config"] !== undefined ? { config: bag["--config"] } : {}),
      },
      json,
      verbose,
    }
  }

  if (kind === "workspaceControl") {
    const [worktree = "", commit = ""] = restPositionals
    return {
      kind: "command",
      command: {
        kind: "workspaceControl",
        command: row.token === "workspace proceed" ? "proceed" : "retry",
        worktree,
        commit,
        ...(bag["--now"] === true ? { now: true } : {}),
        ...(bag["--config"] !== undefined ? { config: bag["--config"] } : {}),
      },
      json,
      verbose,
    }
  }

  if (kind === "signal") {
    const [worktree = "", signalKind = ""] = restPositionals
    return {
      kind: "command",
      command: {
        kind: "signal",
        worktree,
        signalKind,
        ...(bag["--data"] !== undefined ? { data: bag["--data"] } : {}),
        ...(bag["--fingerprint"] !== undefined ? { fingerprint: bag["--fingerprint"] } : {}),
      },
      json,
      verbose,
    }
  }

  if (kind === "skills") {
    const [worktree] = restPositionals
    return {
      kind: "command",
      command: {
        kind: "skills",
        action: row.token === "skills install" ? "install" : "check",
        ...(worktree !== undefined ? { worktree } : {}),
      },
      json,
      verbose,
    }
  }

  if (kind === "check") {
    return {
      kind: "command",
      command: {
        kind: "check",
        file: restPositionals[0]!,
        ...(bag["--write"] !== undefined ? { write: bag["--write"] } : {}),
      },
      json,
      verbose,
    }
  }

  if (kind === "assist") {
    const [label] = restPositionals
    return {
      kind: "command",
      command: {
        kind: "assist",
        task: row.token === "triage" ? "triage" : "resolve",
        ...(label !== undefined ? { label } : {}),
      },
      json,
      verbose,
    }
  }

  if (kind === "historyShow") {
    return {
      kind: "command",
      command: { kind: "historyShow", ref: restPositionals[0]! },
      json,
      verbose,
    }
  }

  if (kind === "historyFetch") {
    return {
      kind: "command",
      command: { kind: "historyFetch", remote: restPositionals[0] ?? "origin" },
      json,
      verbose,
    }
  }

  if (kind === "strays") {
    const [range, ...globs] = restPositionals as [string, ...string[]]
    const at = range.indexOf("..")
    if (at < 0 || range.includes("...") || range.indexOf("..", at + 1) >= 0) {
      return usagePlan(
        `gtd strays: <range> must be <base>..<tip> (an empty side is HEAD) — got '${range}'`,
        jsonSeen,
      )
    }
    return {
      kind: "command",
      command: {
        kind: "strays",
        base: range.slice(0, at) || "HEAD",
        tip: range.slice(at + 2) || "HEAD",
        globs,
      },
      json,
      verbose,
    }
  }

  // Every other kind carries no extra fields.
  const command: Command = {
    kind: kind as
      | "lsp"
      | "abandon"
      | "restore"
      | "repin"
      | "next"
      | "bundle"
      | "base"
      | "judge"
      | "judgeAnswer"
      | "historyList"
      | "historyBranch",
  }
  return { kind: "command", command, json, verbose }
}

// ---------------------------------------------------------------------------
// runCli
// ---------------------------------------------------------------------------

export interface CliIo extends Stdio {
  /**
   * Deferred thunk — a layer is built only for a resolved `Command`, never
   * for `--version`/`--help`/a usage error. `verbose` (`--verbose`/`-v`,
   * decoded by `parseArgv`) gates the `Narrator` this builds — a no-op
   * writer when `false`.
   */
  readonly layers: (verbose: boolean) => Layer.Layer<CommandRequirements>
  /** Test seam: the shipped registry is empty, so a garbled-value test cannot reach the failure path without injecting one. Drop it when the first real flag ships. */
  readonly flags?: readonly FlagDeclaration[]
}

// `nodeCliIo` hands this one sink to both `stderr` (errors) and `layers`'s
// `Narrator` (narration), so a real invocation's narration and its
// remediation interleave on the same fd exactly as written.
const stdio = nodeStdio()

export type LiveToolCommands = Layer.Layer<
  ToolCommands,
  never,
  Exclude<CommandRequirements, ToolCommands> | NodeServices.NodeServices
>

export const nodeCliIo = (tools: LiveToolCommands): CliIo => ({
  ...stdio,
  // A Layer is a lazy description, not a running service — building this
  // object touches no filesystem/git; only `Effect.provide` running the
  // result does. `runCli` calls this thunk exactly when `plan.kind ===
  // "command"`, so --version/--help/a usage error never provoke it.
  layers: (verbose) =>
    // Dependency order matters: RepoFiles.Live needs GitService, both need
    // Host, and GitService needs NodeServices' ChildProcessSpawner. Each
    // `provideMerge` satisfies the layers above it AND stays in the output.
    tools.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ConfigService.Live,
          ConfigDiscovery.Live,
          EngineCore.Live,
          RepoFiles.Live,
          Narrator.layer(stdio.stderr, verbose),
          CommandRunner.Live,
        ).pipe(
          Layer.provideMerge(GitService.Live),
          Layer.provideMerge(Host.Live),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
})

/**
 * Normalizes an artifact's trailing newlines to exactly one — an emitted
 * script ends with none, plain text already ends with one, so this is the
 * single place both become uniform. A byte-empty artifact stays byte-empty
 * (never becomes a lone `\n`); several trailing newlines collapse to one.
 */
export const normalizeTrailingNewline = (artifact: string): string =>
  artifact.length === 0 ? artifact : `${artifact.replace(/\n+$/, "")}\n`

// Bytes are a binary artifact, written as they are.
const bufferedArtifactOut = (io: CliIo): ArtifactOut => {
  let buffer: string | Uint8Array = ""
  return {
    write: (chunk) => {
      buffer =
        typeof buffer === "string" && typeof chunk === "string"
          ? buffer + chunk
          : Buffer.concat([Buffer.from(buffer), Buffer.from(chunk)])
    },
    flush: () => {
      if (buffer.length > 0) {
        io.stdout(typeof buffer === "string" ? normalizeTrailingNewline(buffer) : buffer)
      }
      buffer = ""
    },
  }
}

/**
 * The single envelope writer: `{state:"error",prompt}` on **stderr** under
 * `--json`, `renderFailure` on stderr always, exit `EXIT_RUNTIME_ERROR`.
 * stdout is never touched here — the command's `ArtifactOut` buffer was never
 * flushed, so a `--json` driver reading stdout on a failed run reads nothing
 * — it must read stderr or the exit code instead. `Effect.sandbox` means this also
 * fires for a DEFECT, not just a typed error. Unreached by an ordinary usage
 * error (an unknown flag, bad arity, a scope violation) — those never build a
 * layer at all. Two exceptions map to `EXIT_USAGE_ERROR` instead, below:
 * `SelectorUsageError` (an unknown `--json=<path>` selector can only be
 * judged after the layer is built and the fields object it's reduced
 * against is fully resolved, so it fails HERE rather than in `parseArgv`)
 * and `GtdUsageError` (`gtd workspace` refusing a bad `--http` bind host —
 * see `Commentary.ts`).
 */
const report =
  (io: CliIo, json: boolean) =>
  (cause: Cause.Cause<Error>): Effect.Effect<void> =>
    Effect.sync(() => {
      const error = Cause.squash(cause)
      if (json) {
        const message = error instanceof Error ? error.message : String(error)
        io.stderr(`${JSON.stringify({ state: "error", prompt: message })}\n`)
      }
      io.stderr(`${renderFailure(error)}\n`)
      io.exit(
        error instanceof SelectorUsageError || error instanceof GtdUsageError
          ? EXIT_USAGE_ERROR
          : EXIT_RUNTIME_ERROR,
      )
    })

export const runCli = (argv: readonly string[], io: CliIo): Effect.Effect<void, Error> => {
  const plan = parseArgv(argv)

  if (plan.kind === "output") {
    return Effect.sync(() => io.stdout(plan.stdout))
  }

  if (plan.kind === "usage") {
    return Effect.sync(() => {
      // The short usage (missing-command only) and the `--json`
      // envelope both move to stderr — stdout stays byte-empty on a usage
      // error exactly like every other failure surface.
      if (plan.stdout.length > 0) io.stderr(plan.stdout)
      if (plan.json) {
        io.stderr(`${JSON.stringify({ state: "error", prompt: plan.message })}\n`)
      }
      io.stderr(`${renderFailure(plan.message)}\n`)
      io.exit(EXIT_USAGE_ERROR)
    })
  }

  const out = bufferedArtifactOut(io)
  return withFlags(io, runCommand(plan.command, plan.json, out)).pipe(
    // `flush()` fires here, on success, BEFORE `io.exit` — the one point
    // where the whole buffered artifact is known-complete and safe to hand
    // to stdout (a failure discards the buffer instead — see
    // `bufferedArtifactOut`).
    Effect.map((code) => {
      out.flush()
      io.exit(code)
    }),
    Effect.provide(io.layers(plan.verbose)),
    Effect.sandbox,
    // `sandbox` moves EVERY failure mode — a typed error, a defect, an
    // interruption — into this handler's `cause`. An interrupt-only cause
    // (Ctrl-C on `ui`/`lsp`'s blocking `Effect.never`) is passed
    // through untouched via `failCause` so `NodeRuntime.runMain` still sees a
    // real interruption; everything else gets the envelope.
    Effect.catch((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : report(io, plan.json.kind !== "off")(cause),
    ),
  )
}

const withFlags = <A>(
  io: CliIo,
  effect: Effect.Effect<A, Error, CommandRequirements>,
): Effect.Effect<A, Error, CommandRequirements> =>
  Effect.flatMap(Host, ({ env }) =>
    Effect.try({
      try: () => resolveFlags(env, io.flags),
      catch: (e) => new GtdError((e as Error).message),
    }),
  ).pipe(
    Effect.flatMap((flags) => effect.pipe(Effect.provideService(StartFlags, flagSettings(flags)))),
  )

/** The engine the bundled driver calls in-process: `gtd next` and `gtd land` without their encodings. */
export const driveEngine = (io: CliIo): DriveEngine => {
  const run = async <A>(effect: Effect.Effect<A, Error, CommandRequirements>): Promise<A> => {
    const result = await Effect.runPromise(
      Effect.result(withFlags(io, inRepository(effect))).pipe(Effect.provide(io.layers(false))),
    )
    if (result._tag === "Failure") throw result.failure
    return result.success
  }
  return {
    next: () => run(nextBeat),
    land: async ({ verdict, ...turn }) => {
      try {
        const outcome = await run(landBeat(turn, verdict))
        return outcome.kind === "refused"
          ? outcome
          : {
              kind: "landed",
              settled: outcome.kind === "landed" && outcome.settled,
              idle: outcome.idle,
            }
      } catch (error) {
        return { kind: "refused", reason: error instanceof Error ? error.message : String(error) }
      }
    },
    head: () => run(Effect.flatMap(GitService, (git) => git.resolveRef("HEAD"))),
    uncommit: (since) =>
      run(
        Effect.gen(function* () {
          const git = yield* GitService
          const count = (yield* git.commitHistory(since)).length
          if (count > 0) yield* git.softResetTo(since)
          return count
        }),
      ),
  }
}
