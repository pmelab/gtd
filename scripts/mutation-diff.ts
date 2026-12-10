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
  readonly location: { readonly start: { readonly line: number } }
}

/** The mutants no test kills, from Stryker's JSON report: `file:line mutator → replacement`. */
export const survivors = (report: {
  readonly files: Readonly<Record<string, { readonly mutants: readonly ReportMutant[] }>>
}): string[] =>
  Object.entries(report.files).flatMap(([file, { mutants }]) =>
    mutants
      .filter((m) => m.status === "Survived" || m.status === "NoCoverage")
      .map(
        (m) =>
          `${file}:${m.location.start.line} ${m.mutatorName} (${m.status})` +
          (m.replacement === undefined ? "" : ` → ${m.replacement.split("\n")[0]}`),
      ),
  )
