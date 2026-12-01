import { changedRanges, changes, widgets, type ChangedRange } from "../flows/index.js"

const normalize = (path: string): string => path.replace(/^\.\//, "")

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }): boolean =>
  a.start <= b.end && b.start <= a.end

const hunksOf = (file: string) =>
  widgets(file).flatMap((w) => (w.kind === "review-checklist" ? w.hunks : []))

/** The ranges changed since `base`, `.gtd/` left out. */
const reviewRanges = (base: string): readonly ChangedRange[] =>
  changedRanges(changes({ since: base })).filter(
    (r) => r.path !== ".gtd" && !r.path.startsWith(".gtd/"),
  )

/** A `validate:` that refuses a 🔍 pointer in `file` outside the change since `base`. */
export const reviewPointers = (file: string, base: string) => async (): Promise<string[]> => {
  const ranges = reviewRanges(base)
  return hunksOf(file)
    .filter(
      (hunk) =>
        !ranges.some((range) => range.path === normalize(hunk.path) && overlaps(range, hunk)),
    )
    .map(
      (hunk) =>
        `${file}: ${hunk.pointer} is not part of the change under review: point at lines the diff changes`,
    )
}

/** A `validate:` that refuses a range changed since `base` that no 🔍 pointer in `file` lists. */
export const reviewCoverage = (file: string, base: string) => async (): Promise<string[]> => {
  const hunks = hunksOf(file)
  return reviewRanges(base)
    .filter(
      (range) =>
        !hunks.some((hunk) => normalize(hunk.path) === range.path && overlaps(range, hunk)),
    )
    .map(
      (range) =>
        `${file}: ./${range.path}#${range.start}-${range.end} is changed but no 🔍 widget lists it`,
    )
}
