// Turns a diff into Stryker `mutate` entries: each changed source file with the
// line ranges the diff added, so a run mutates only the change under review.

/** A source file the mutation suite can kill mutants in: browser code runs in no vitest project Stryker uses. */
export const inScope = (file: string): boolean =>
  /^src\/.+\.ts$/.test(file) && !/\.(test|fixture)\.ts$/.test(file) && !file.startsWith("src/web/")

interface Range {
  readonly start: number
  readonly end: number
}

/** The added line ranges per file of a `git diff --unified=0` output; a pure deletion adds none. */
export const addedRanges = (diff: string): Map<string, Range[]> => {
  const out = new Map<string, Range[]>()
  let file: string | undefined
  for (const line of diff.split("\n")) {
    const target = /^\+\+\+ (?:b\/(.+)|\/dev\/null)$/.exec(line)
    if (target) file = target[1]
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!hunk || file === undefined) continue
    const start = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    if (count > 0) out.set(file, [...(out.get(file) ?? []), { start, end: start + count - 1 }])
  }
  return out
}

const merged = (ranges: readonly Range[]): Range[] =>
  [...ranges]
    .sort((a, b) => a.start - b.start)
    .reduce<Range[]>((acc, r) => {
      const last = acc.at(-1)
      if (last && r.start <= last.end + 1)
        acc[acc.length - 1] = { ...last, end: Math.max(last.end, r.end) }
      else acc.push(r)
      return acc
    }, [])

/** `file:start-end` per added range of each in-scope file, and each new in-scope file whole. */
export const mutateEntries = (diff: string, untracked: readonly string[] = []): string[] => [
  ...[...addedRanges(diff)]
    .filter(([file]) => inScope(file))
    .flatMap(([file, ranges]) => merged(ranges).map((r) => `${file}:${r.start}-${r.end}`)),
  ...untracked.filter(inScope),
]

interface ReportMutant {
  readonly mutatorName: string
  readonly status: string
  readonly replacement?: string
  readonly location: {
    readonly start: { readonly line: number }
    readonly end: { readonly line: number }
  }
}

const entryFile = (entry: string): string => entry.replace(/:\d+-\d+$/, "")

/** Whether a mutant lies inside one of the `mutate` entries, whole files included. */
const inEntries = (entries: readonly string[], file: string, m: ReportMutant): boolean =>
  entries.some((entry) => {
    if (entry === file) return true
    const range = /^(.+):(\d+)-(\d+)$/.exec(entry)
    return (
      range !== null &&
      range[1] === file &&
      m.location.start.line >= Number(range[2]) &&
      m.location.end.line <= Number(range[3])
    )
  })

/**
 * The mutants of the current `entries` no test kills, from Stryker's JSON report:
 * `file:line mutator → replacement`. The incremental report also carries earlier
 * runs' mutants outside the entries; those are not this run's to judge.
 */
export const survivors = (
  report: {
    readonly files: Readonly<Record<string, { readonly mutants: readonly ReportMutant[] }>>
  },
  entries: readonly string[],
): string[] =>
  Object.entries(report.files).flatMap(([file, { mutants }]) =>
    mutants
      .filter((m) => m.status === "Survived" || m.status === "NoCoverage")
      .filter((m) => inEntries(entries, file, m))
      .map(
        (m) =>
          `${file}:${m.location.start.line} ${m.mutatorName} (${m.status})` +
          (m.replacement === undefined ? "" : ` → ${m.replacement.split("\n")[0]}`),
      ),
  )

/**
 * The files a mutant's result depends on that Stryker's incremental mode does not
 * compare: it diffs only the mutated files and the test files (`*.test.ts`,
 * `*.feature`), not step definitions, test helpers or unmutated source.
 */
export const untrackedInputs = (files: readonly string[], entries: readonly string[]): string[] => {
  const mutated = new Set(entries.map(entryFile))
  return files.filter((f) => !mutated.has(f) && !/\.(test\.ts|feature)$/.test(f))
}

/** Workers per run when neither `--concurrency` nor GTD_MUTATION_CONCURRENCY sets it: each is a vitest of ~2 GB, and several runs share one box. */
export const DEFAULT_CONCURRENCY = 2

/**
 * The `stryker run` arguments for a diff run. Incremental mode keeps results in
 * reports/, so a re-check after a kill round runs only the mutants whose code or
 * covering tests changed.
 */
export const strykerArgs = (
  entries: readonly string[],
  strict: boolean,
  extra: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): string[] => [
  "run",
  "--mutate",
  entries.join(","),
  "--incremental",
  ...(extra.some((a) => /^(--concurrency|-c)(=|$)/.test(a))
    ? []
    : ["--concurrency", env.GTD_MUTATION_CONCURRENCY || String(DEFAULT_CONCURRENCY)]),
  ...(strict ? ["--reporters", "clear-text,json"] : []),
  ...extra,
]
