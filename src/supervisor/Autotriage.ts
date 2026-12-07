import { reaction, type Reaction } from "../workspace/index.js"
import type { Store } from "./Store.js"

/** Runs Triage when a worktree goes into error, at most `limit()` times until it is idle again. */
export const autotriage = (limit: () => number | undefined, store: Store): Reaction =>
  reaction({
    on: { to: ["error", "idle"] },
    run: async (change, ctx) => {
      const { [change.worktree]: kept, ...others } = store.triaged()
      const count = typeof kept === "number" ? kept : 0
      if (change.to === "idle") {
        if (kept !== undefined) store.saveTriaged(counted(others))
        return
      }
      const max = limit()
      if (max === undefined || count >= max) return
      // Counted before the run: a supervisor restart mid-triage does not triage again.
      store.saveTriaged({ ...counted(others), [change.worktree]: count + 1 })
      const outcome = await ctx.action("gtd:triage")
      if (!outcome.ok) ctx.log(`triage refused: ${outcome.message}`)
    },
  })

const counted = (counts: Readonly<Record<string, unknown>>): Record<string, number> =>
  Object.fromEntries(
    Object.entries(counts).filter(
      (entry): entry is [string, number] => typeof entry[1] === "number",
    ),
  )
