import type { StateName } from "../workflow/index.js"

/**
 * One git write, as data. The git port applies it (`GitService.applyWrites`);
 * no git write is ever shell text.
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
  | {
      readonly kind: "commitClean"
      readonly message: string
      /** Contents written into the clean tree and committed with it: a steering file's canonical form. */
      readonly files?: readonly { readonly path: string; readonly content: string }[]
    }
  | { readonly kind: "updateRef"; readonly ref: string; readonly target: string }
  | { readonly kind: "deleteRef"; readonly ref: string }
  | { readonly kind: "mixedReset"; readonly ref: string }
  | { readonly kind: "hardReset"; readonly ref: string }
  | { readonly kind: "switchBranch"; readonly branch: string; readonly start?: string }
  /** Fails when pending changes block it. */
  | { readonly kind: "switchTo"; readonly branch: string }
  /** Stays put and says so when pending changes block it: the landing already happened. */
  | { readonly kind: "switchBack"; readonly branch: string }
  | { readonly kind: "deleteBranch"; readonly branch: string }
  | { readonly kind: "pushRef"; readonly remote: string; readonly ref: string }
  | { readonly kind: "fetchHistory"; readonly remote: string }
  | ({ readonly kind: "ship"; readonly message: string } & ShipSpec)

/** A ship step's squash: `shipMessage` on `branch`, CAS against `parent`, the landing keeping the process history at `historyRef`. */
export interface ShipSpec {
  readonly branch: string
  readonly parent: string
  readonly shipMessage: string
  readonly historyRef: string
}

/** A landed step's trailing report. */
export type Outcome =
  | { readonly kind: "transition"; readonly from: StateName; readonly to: StateName }
  | { readonly kind: "commit"; readonly subject: string }
  | { readonly kind: "note"; readonly text: string }

/**
 * One step of a landing, as data. `"format"` writes the steering file in its
 * canonical form ahead of the commit; `"shell"` is a pin or unpin script.
 */
export type LandStep =
  | { readonly kind: "gitWrite"; readonly write: GitWrite }
  | { readonly kind: "format"; readonly file: string }
  | { readonly kind: "shell"; readonly script: string }
  | { readonly kind: "outcome"; readonly outcome: Outcome }
