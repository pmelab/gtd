import type { Duration, WorkspaceProblem, WorkspaceSettings } from "./api.js"

type Check = (value: unknown, path: readonly string[]) => WorkspaceProblem[]

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const rule =
  (ok: (v: unknown) => boolean, message: string): Check =>
  (value, path) =>
    ok(value) ? [] : [{ path, message }]

const DURATION = /^\d+(ms|s|m|h)$/
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const

/** A `Duration` in milliseconds. */
export const durationMs = (duration: Duration): number => {
  const [, amount, unit] = /^(\d+)(ms|s|m|h)$/.exec(duration)!
  return Number(amount) * UNIT_MS[unit as keyof typeof UNIT_MS]
}

const isPositiveInt = (v: unknown): boolean => Number.isInteger(v) && (v as number) > 0
const isNonEmptyStrings = (v: unknown): boolean =>
  Array.isArray(v) && v.length > 0 && v.every((entry) => typeof entry === "string" && entry !== "")

const positiveInt = rule(isPositiveInt, "must be a positive integer")
const duration = rule(
  (v) => typeof v === "string" && DURATION.test(v),
  'must be a duration like "30s", "5m" or "1h"',
)
const flag = rule((v) => typeof v === "boolean", "must be true or false")
const text = rule((v) => typeof v === "string", "must be a string")

/** An object whose every key is known; an absent key is fine. */
const object =
  (keys: Readonly<Record<string, Check>>, required: readonly string[] = []): Check =>
  (value, path) => {
    if (!isRecord(value)) return [{ path, message: "must be an object" }]
    return [
      ...Object.keys(value)
        .filter((key) => !Object.hasOwn(keys, key))
        .map((key) => ({ path: [...path, key], message: "is not a known key" })),
      ...required
        .filter((key) => value[key] === undefined)
        .map((key) => ({ path: [...path, key], message: "is required" })),
      ...Object.entries(keys).flatMap(([key, check]) =>
        value[key] === undefined ? [] : check(value[key], [...path, key]),
      ),
    ]
  }

const recordOf =
  (entry: Check): Check =>
  (value, path) =>
    isRecord(value)
      ? Object.entries(value).flatMap(([key, v]) => entry(v, [...path, key]))
      : [{ path, message: "must be an object" }]

/** An adapter is any object with the interface's methods; extra members are its own business. */
const adapter =
  (methods: readonly string[]): Check =>
  (value, path) => {
    if (!isRecord(value)) return [{ path, message: "must be an adapter object" }]
    return methods
      .filter((method) => typeof value[method] !== "function")
      .map((method) => ({ path: [...path, method], message: "must be a function" }))
  }

const notify = object(
  Object.fromEntries(
    ["needsYou", "error", "feedFailing", "configError", "mainStale"].map((k) => [k, flag]),
  ),
)

const settings = object({
  adapters: object({
    terminal: adapter(["run", "status", "close"]),
    notifications: adapter(["init", "publicKey", "subscribe", "unsubscribe", "device", "publish"]),
  }),
  limits: object({ maxDrives: positiveInt, wip: positiveInt }),
  pollEvery: duration,
  priority: (value, path) =>
    Array.isArray(value)
      ? value.flatMap((rule, i) =>
          object({ project: text, feed: text, tag: text })(rule, [...path, String(i)]),
        )
      : [{ path, message: "must be an array of rules" }],
  machines: recordOf(
    object(
      {
        ssh: text,
        command: rule(isNonEmptyStrings, "must be a non-empty argv"),
        rex: text,
        maxDrives: positiveInt,
      },
      ["rex"],
    ),
  ),
  spaces: recordOf(
    object(
      {
        machine: text,
        rex: text,
        maxDrives: positiveInt,
        roots: rule(isNonEmptyStrings, "must be a non-empty array of paths"),
      },
      ["machine"],
    ),
  ),
  projects: recordOf(
    object({
      name: text,
      wip: positiveInt,
      space: text,
      notify,
      services: object({
        template: rule(
          (v) => typeof v === "string" && (v.startsWith("/") || v.startsWith("~/")),
          "must be an absolute path or start with ~/",
        ),
      }),
    }),
  ),
  services: object({
    publicPort: rule(
      (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535,
      "must be an integer from 1 to 65535",
    ),
    setupTask: text,
    teardownTask: text,
  }),
  notify,
  workflows: recordOf(object({ label: text, color: text, kind: text })),
  autotriage: positiveInt,
  nameWorktree: rule((v) => typeof v === "function", "must be a function"),
  ui: object({
    port: rule(Number.isInteger, "must be an integer"),
    host: text,
    cert: text,
    key: text,
    users: rule(isNonEmptyStrings, "must be a non-empty array of tailnet login names"),
    publicUrl: rule(
      (v) => typeof v === "string" && /^https?:\/\/[^/]/.test(v),
      "must be an http: or https: URL",
    ),
  }),
})

/** Every way `value` is not `WorkspaceSettings`, at any depth. */
export const workspaceProblems = (value: unknown): readonly WorkspaceProblem[] => [
  ...settings(value, []).map(removed).map(renamed),
  ...unknownNames(value, "projects", "space", "spaces"),
  ...unknownNames(value, "spaces", "machine", "machines"),
  ...twoTransports(value),
  ...reservedNames(value, "machines"),
  ...reservedNames(value, "spaces"),
]

/** gtd names its own box space and machine `gtd:…`; a configured one would replace them. */
const reservedNames = (value: unknown, section: string): WorkspaceProblem[] =>
  isRecord(value) && isRecord(value[section])
    ? Object.keys(value[section])
        .filter((name) => name.startsWith("gtd:"))
        .map((name) => ({
          path: [section, name],
          message: "is reserved: gtd names its own `gtd:` entries",
        }))
    : []

const twoTransports = (value: unknown): WorkspaceProblem[] => {
  if (!isRecord(value) || !isRecord(value.machines)) return []
  return Object.entries(value.machines).flatMap(([name, machine]) =>
    isRecord(machine) && machine.ssh !== undefined && machine.command !== undefined
      ? [{ path: ["machines", name, "command"], message: "cannot be set together with `ssh`" }]
      : [],
  )
}

/** A key that once existed gets the reason it is gone, not "is not a known key". */
const removed = (problem: WorkspaceProblem): WorkspaceProblem => {
  if (problem.message !== "is not a known key") return problem
  const [first, second] = problem.path
  if (problem.path.at(-1) === "driver") return { ...problem, message: REMOVED_DRIVER }
  // Stryker disable next-line StringLiteral: no listed adapter matches either fallback
  if (first === "adapters" && ["worktrees", "services", "actions"].includes(second ?? ""))
    return { ...problem, message: REMOVED_ADAPTER }
  if (first === "spaces" && ["ssh", "command"].includes(problem.path[2] ?? ""))
    return { ...problem, message: MOVED_TO_MACHINE }
  return problem
}

/** Keys renamed in gtd 99, by path with any project id as `*`. */
const RENAMED = new Map([
  ["hosts", "spaces"],
  ["projects.*.host", "space"],
])

const renamed = (problem: WorkspaceProblem): WorkspaceProblem => {
  const { path } = problem
  const to = RENAMED.get(path.length === 3 ? `${path[0]}.*.${path[2]}` : path.join("."))
  return problem.message === "is not a known key" && to !== undefined
    ? { ...problem, message: `renamed to \`${to}\`` }
    : problem
}

/** Each entry of `section` whose `key` names no entry of `target`. */
const unknownNames = (
  value: unknown,
  section: string,
  key: string,
  target: string,
): WorkspaceProblem[] => {
  if (!isRecord(value) || !isRecord(value[section])) return []
  const named = isRecord(value[target]) ? value[target] : {}
  return Object.entries(value[section]).flatMap(([id, entry]) =>
    isRecord(entry) && typeof entry[key] === "string" && !Object.hasOwn(named, entry[key])
      ? [
          {
            path: [section, id, key],
            message: `names no entry of \`${target}\`: ${entry[key]}`,
          },
        ]
      : [],
  )
}

const REMOVED_ADAPTER =
  "was removed: a space process runs the bundled worktrees, services and actions adapters for every project"

const MOVED_TO_MACHINE =
  "moved to `machines`: a space names its machine with `machine`, and the machine has `ssh` or `command`"

const REMOVED_DRIVER =
  "was removed: the supervisor starts `gtd drive` itself — configure the agent with the `agent` key of the `config` export in gtd.config.ts"

export const formatWorkspaceProblem = ({ path, message }: WorkspaceProblem): string =>
  `${["workspace", ...path].join(".")}: ${message}`

/**
 * Type and check the `workspace` export. A literal argument gets
 * TypeScript's excess-property check at every depth, and it throws at runtime
 * too.
 */
export const defineWorkspace = (workspace: WorkspaceSettings): WorkspaceSettings => {
  const problems = workspaceProblems(workspace)
  if (problems.length > 0) throw new Error(problems.map(formatWorkspaceProblem).join("; "))
  return workspace
}
