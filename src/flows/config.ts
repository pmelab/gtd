import type { GtdConfig } from "./api.js"

export interface ConfigProblem {
  readonly path: readonly string[]
  readonly message: string
}

/** Keys that once meant something, and what replaced them. */
const REMOVED: Readonly<Record<string, string>> = {
  modes: "was removed: every steering file is a widget document gtd checks itself",
  skills: "was removed: skills belong to the environment, not to gtd",
  access:
    "was removed: gtd enforces no access control — see docs/adr/0025-gtd-enforces-no-access-control.md",
  ui: "was removed: only `gtd workspace` serves gate pages, at /<project>/<worktree>/gate — see docs/adr/0017-gate-pages-only-in-the-workspace.md",
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const unknownKeys = (
  value: Record<string, unknown>,
  known: readonly string[],
  path: readonly string[],
): ConfigProblem[] =>
  Object.keys(value)
    .filter((key) => !known.includes(key))
    .map((key) => ({
      path: [...path, key],
      message: REMOVED[[...path, key].join(".")] ?? "is not a known key",
    }))

const CONFIG_CHECKS = {
  historyRemote: (v) =>
    typeof v === "string" && v.trim() !== "" ? undefined : "must be a non-empty remote name",
  agent: (v) =>
    isRecord(v) && typeof v.run === "function"
      ? undefined
      : "must be an agent adapter: an object with a run() method",
} satisfies Record<keyof GtdConfig, (v: unknown) => string | undefined>

/** Every way `value` is not a `GtdConfig`; an unknown key is one, so a removed key fails loudly. */
export const configProblems = (value: unknown): readonly ConfigProblem[] => {
  if (!isRecord(value)) return [{ path: [], message: "must be an object" }]
  return [
    ...unknownKeys(value, Object.keys(CONFIG_CHECKS), []),
    ...Object.entries(CONFIG_CHECKS).flatMap(([key, check]) => {
      const message = value[key] === undefined ? undefined : check(value[key])
      return message === undefined ? [] : [{ path: [key], message }]
    }),
  ]
}

// The loader's diagnostic format, so a problem reads the same whether
// `defineConfig` throws it or the loader finds it in a plain object.
const formatConfigProblem = ({ path, message }: ConfigProblem): string =>
  `${["config", ...path].join(".")}: ${message}`

/**
 * Type and check the `config` export. Not generic on purpose: a literal argument
 * then gets TypeScript's excess-property check at every depth, so an unknown key
 * is a type error — and it throws at runtime too.
 */
export const defineConfig = (config: GtdConfig): GtdConfig => {
  const problems = configProblems(config)
  if (problems.length > 0) throw new Error(problems.map(formatConfigProblem).join("; "))
  return config
}
