import type { StateName } from "../workflow/index.js"

/**
 * The core's git effect, as DATA — never shell text. `src/emit/GitScript.ts` is
 * the only place a `GitWrite` becomes a command; `src/step/` never imports
 * that module, which is what makes writing a live git call inside the core
 * impossible rather than merely discouraged.
 */
export type GitWrite =
  | {
      readonly kind: "commitAll"
      readonly message: string
      readonly exit?: true
      readonly noHooks?: true
    }
  | { readonly kind: "discardPending" }
  | { readonly kind: "commitPath"; readonly path: string; readonly message: string }
  | { readonly kind: "commitClean"; readonly message: string }
  | { readonly kind: "updateRef"; readonly ref: string; readonly target: "HEAD" }
  | { readonly kind: "keepTurn"; readonly ref: string; readonly message: string }
  | { readonly kind: "carryCheck"; readonly hash: string; readonly against?: "head" }
  | { readonly kind: "carryPass"; readonly hash: string }
  | { readonly kind: "switchBranch"; readonly branch: string }
  | { readonly kind: "switchTo"; readonly branch: string }
  | { readonly kind: "pushRef"; readonly remote: string; readonly ref: string }
  | ({ readonly kind: "ship"; readonly message: string } & ShipSpec)

/** A ship step's squash: `shipMessage` on `branch`, CAS against `parent`, the landing keeping the process history at `historyRef`. */
export interface ShipSpec {
  readonly branch: string
  readonly parent: string
  readonly shipMessage: string
  readonly historyRef: string
}

/** A landed step's trailing report, rendered by `GitScript.ts` into a `printf` line. */
export type Outcome =
  | { readonly kind: "transition"; readonly from: StateName; readonly to: StateName }
  | { readonly kind: "commit"; readonly subject: string }
  | { readonly kind: "note"; readonly text: string }

/**
 * One step of a landing script, as DATA — no step carries a literal shell
 * string; `GitScript.ts`'s `ScriptSurface` is the only place any of these
 * becomes shell text (and the only place a bare path becomes a quoted
 * argument). `"format"` writes the steering file in its canonical form
 * ahead of the commit; `"command"`'s own `command`
 * is a driver-facing shell fragment `src/step/` never constructs today (no
 * current emitter produces one) but the shape stays available for a future
 * step that genuinely needs an arbitrary command.
 */
export type LandStep =
  | { readonly kind: "gitWrite"; readonly write: GitWrite }
  | { readonly kind: "format"; readonly file: string }
  | { readonly kind: "command"; readonly command: string; readonly onFailure?: string }
  | { readonly kind: "outcome"; readonly outcome: Outcome }
