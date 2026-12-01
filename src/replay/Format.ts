// Bump only when what replay reads back out of git changes incompatibly — the
// package version must not stand in for it, since most majors leave history
// untouched. Format 2 adds pin commits, which format 1 would replay as turns;
// format 3 adds the anchor, whose set-aside commits format 2 would replay;
// format 4 renames the pin beats `gtd:pin`/`gtd:unpin`, which format 3 would
// read as steps; format 5 writes steering files as widgets, which no earlier
// gtd reads; format 6 links a ship to its process by a second parent on the
// landing, where earlier formats name it in a `Gtd-Shipped` trailer; format 7
// names a commit step's actor `commit` (earlier: `check`) and writes
// parameters as `Gtd-Param` (earlier: `Gtd-Var`).
export const HISTORY_FORMAT = 7
const OLDEST_READABLE_FORMAT = 1

const short = (hash: string): string => hash.slice(0, 7)

export const formatFault = (
  commits: readonly { readonly hash: string; readonly format: number }[],
): string | undefined => {
  const foreign = commits.find(
    (c) => c.format < OLDEST_READABLE_FORMAT || c.format > HISTORY_FORMAT,
  )
  if (foreign === undefined) return undefined
  return `gtd: commit ${short(foreign.hash)} is written in history format ${foreign.format}, but this gtd reads formats ${OLDEST_READABLE_FORMAT} to ${HISTORY_FORMAT} — run a gtd release that reads format ${foreign.format} to continue this process`
}
