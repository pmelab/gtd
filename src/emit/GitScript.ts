import type { GitWrite, LandStep, Outcome } from "../step/index.js"

// POSIX single-quote escaping for a shell command; every builder below routes its interpolated values through this.
export const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`

export const pathspec = (paths: ReadonlyArray<string>): string => paths.map(shellQuote).join(" ")

/**
 * `--allow-empty` because gtd's workflow commits may be empty on purpose.
 * Mirrors `Git.ts`'s retry: only re-tries without hooks on the specific
 * "empty git commit" rejection message, discriminated from the captured
 * output rather than the exit code, so a genuinely rejected commit (a lint
 * error, a commit-msg hook) still fails.
 */
const commitAllowEmpty = (message: string, only?: string): string =>
  commitWordAllowEmpty(shellQuote(message), only === undefined ? "" : ` -- ${shellQuote(only)}`)

/** `commitAllowEmpty` over a message that is already a shell word. */
const commitWordAllowEmpty = (m: string, paths = ""): string => {
  return [
    `if ! out=$(git commit --allow-empty -m ${m}${paths} 2>&1); then`,
    `  case "$out" in`,
    `    *"empty git commit"*) git commit --allow-empty --no-verify -m ${m}${paths} || exit 1 ;;`,
    `    *) printf '%s\\n' "$out" >&2; exit 1 ;;`,
    `  esac`,
    `fi`,
  ].join("\n")
}

/** Shadows `git` for the whole landing: a step that fails on a busy `*.lock` changed nothing, so it runs again (5 tries, 2s apart). */
export const GIT_LOCK_RETRY = [
  `git() {`,
  `  gtd_try=1`,
  `  while :; do`,
  `    gtd_rc=0`,
  `    { gtd_err=$(command git "$@" 2>&1 >&3 3>&-) || gtd_rc=$?; } 3>&1`,
  `    if [ -n "$gtd_err" ]; then printf '%s\\n' "$gtd_err" >&2; fi`,
  `    gtd_lock=$(printf '%s\\n' "$gtd_err" | sed -nE "s/^(fatal|error): Unable to create '(.*\\.lock)': File exists.*/\\2/p" | head -n 1)`,
  `    if [ "$gtd_rc" = 0 ] || [ -z "$gtd_lock" ] || [ "$gtd_try" -ge 5 ]; then return "$gtd_rc"; fi`,
  `    gtd_try=$((gtd_try + 1))`,
  `    echo "gtd: git lock busy: $gtd_lock, retry $gtd_try of 5" >&2`,
  `    sleep 2`,
  `  done`,
  `}`,
].join("\n")

export const CHANGED_SINCE_LAND =
  "gtd: the working tree changed since `gtd land` — revert the edits and run `gtd land` again to approve"

/** Where a run step's log lives in its landing commit. */
export const RUN_LOG_DIR = ".gtd/run"

// A run step's own landing keeps its log; every landing after it drops it, so no tree after the run's own has one.
const DROP_RUN_LOGS = `git rm -q -r -f --ignore-unmatch -- ${RUN_LOG_DIR} || exit 1`

/** Sets `$<name>` to the tree of `$gtd_head` without the run logs, built in a scratch index. */
const treeWithoutRunLogs = (name: string): string[] => [
  `gtd_scratch=$(git rev-parse --git-path gtd-scratch-index) || exit 1`,
  `rm -f -- "$gtd_scratch"`,
  `(GIT_INDEX_FILE="$gtd_scratch"; export GIT_INDEX_FILE; git read-tree "$gtd_head" && git rm -r -q --cached --ignore-unmatch -- ${RUN_LOG_DIR}) || exit 1`,
  `${name}=$(GIT_INDEX_FILE="$gtd_scratch"; export GIT_INDEX_FILE; git write-tree) || exit 1`,
  `rm -f -- "$gtd_scratch"`,
]

/** `git add -A || exit 1` (an `&&` left side would not abort under `set -e`) then `commitAllowEmpty`. */
export const commitAll = (message: string, exit = false, noHooks = false): string => {
  const commit = (word: string): string =>
    noHooks
      ? `git commit --allow-empty --no-verify -m ${word} || exit 1`
      : commitWordAllowEmpty(word)
  return exit
    ? `git add -A || exit 1\n${exitMessage(message, false)}\n${commit(`"$gtd_message"`)}`
    : `git add -A || exit 1\n${DROP_RUN_LOGS}\n${commit(shellQuote(message))}`
}

// A run body leaves its exit status here, inside `.git`, for the landing to
// read as `Gtd-Exit`; a ship step has no body, so it defaults to 0.
// Absolute: a body that runs `cd` would otherwise lose a relative path.
const EXIT_FILE = `gtd_exit_file=$(cd "$(git rev-parse --git-dir)" && pwd -P)/gtd-exit || exit 1`

/** Sets `$gtd_message` to `message` plus a `Gtd-Exit` trailer from the exit file. */
const exitMessage = (message: string, shipping: boolean): string =>
  [
    `gtd_message=${shellQuote(message)}`,
    EXIT_FILE,
    ...(shipping ? [`gtd_exit=0`] : []),
    `if [ -s "$gtd_exit_file" ]; then gtd_exit=$(tr -dc '0-9' <"$gtd_exit_file"); fi`,
    `rm -f -- "$gtd_exit_file"`,
    `if [ -n "\${gtd_exit:-}" ]; then gtd_message=$(printf '%s\\nGtd-Exit: %s' "$gtd_message" "$gtd_exit"); fi`,
  ].join("\n")

/**
 * A `run()` body that records its exit status, however it ends, for the landing,
 * and its stdout and stderr, merged in order, in `logPath` for the landing to commit.
 */
export const recordExitScript = (body: string, logPath: string): string =>
  [
    EXIT_FILE,
    `rm -f -- "$gtd_exit_file"`,
    `gtd_log=$(git rev-parse --show-toplevel)/${shellQuote(logPath)} || exit 1`,
    `rm -rf -- "$(dirname -- "$gtd_log")"`,
    `mkdir -p -- "$(dirname -- "$gtd_log")"`,
    `exec 3>&1 4>&2 >"$gtd_log" 2>&1`,
    `trap 'gtd_rc=$?; exec >&3 2>&4; cat "$gtd_log"; printf "%s\\n" "$gtd_rc" | tee "$gtd_exit_file" >"$gtd_log.exit"' EXIT`,
    "",
    body,
  ].join("\n")

/** Commits `path` alone, as the worktree has it; every other pending change stays pending. */
export const commitPath = (path: string, message: string): string =>
  [
    `git add -A -- ${shellQuote(path)} || exit 1`,
    DROP_RUN_LOGS,
    `if git cat-file -e HEAD:${RUN_LOG_DIR} 2>/dev/null; then gtd_logs=${RUN_LOG_DIR}; else gtd_logs=; fi`,
    commitWordAllowEmpty(shellQuote(message), ` -- ${shellQuote(path)} $gtd_logs`),
  ].join("\n")

/** A pin beat's script. A failed `gtd bundle` leaves no half-written pin behind. */
export const pinScript = (path: string): string => {
  const p = shellQuote(path)
  const slash = path.lastIndexOf("/")
  const mkdir = slash === -1 ? "" : `mkdir -p ${shellQuote(path.slice(0, slash))}\n`
  return `${mkdir}gtd bundle >${p} || { rm -f -- ${p}; exit 1; }`
}

/** `gtd repin`'s pin write: a failed `gtd bundle` leaves the committed pin in place. */
export const repinScript = (path: string): string => {
  const p = shellQuote(path)
  const next = shellQuote(`${path}.new`)
  return `gtd bundle >${next} || { rm -f -- ${next}; exit 1; }\nmv -f -- ${next} ${p}`
}

/** An unpin beat's script, and `gtd abandon`'s removal of the pin. */
export const unpinScript = (path: string): string => `rm -f -- ${shellQuote(path)}`

/**
 * An approval records exactly the judged tree: HEAD is pinned before the
 * clean check and the commit is built over its tree with `commit-tree`, so no
 * hook runs and none can add to it. A HEAD that moved fails the guarded
 * `update-ref`. `commit-tree` ignores `commit.gpgSign`, so it is read here. The squash carries the ship's message
 * alone; its process tip goes to a local ref (ADR 0011).
 */
export const commitClean = (message: string): string =>
  [
    `gtd_head=$(git rev-parse --verify HEAD) || exit 1`,
    `if [ -n "$(git --no-optional-locks status --porcelain --untracked-files=all --ignore-submodules=none)" ]; then`,
    `  printf '%s\\n' ${shellQuote(CHANGED_SINCE_LAND)} >&2`,
    `  exit 1`,
    `fi`,
    `gtd_sign_cfg=$(git config --type=bool --default=false commit.gpgSign) || exit 1`,
    `if [ "$gtd_sign_cfg" = true ]; then gtd_sign=-S; else gtd_sign=--no-gpg-sign; fi`,
    DROP_RUN_LOGS,
    ...treeWithoutRunLogs("gtd_clean_tree"),
    `gtd_tip=$(git commit-tree "$gtd_sign" "$gtd_clean_tree" -p "$gtd_head" -m ${shellQuote(message)}) || exit 1`,
    `git update-ref -m ${shellQuote(`commit: ${message}`)} HEAD "$gtd_tip" "$gtd_head" || exit 1`,
  ].join("\n")

/** No current caller — see `Git.ts`'s `GitWriterOperations.commitAsIs` for why it's kept anyway. */
export const commitAsIs = (message: string): string => commitAllowEmpty(message)

/** No current caller — see `Git.ts`'s `GitWriterOperations.softResetTo` for why it's kept anyway. */
export const softResetTo = (ref: string): string => `git reset --soft ${shellQuote(ref)}`

export const mixedResetTo = (ref: string): string => `git reset --mixed ${shellQuote(ref)}`

export const hardResetTo = (ref: string): string => `git reset --hard ${shellQuote(ref)}`

/**
 * `git add -A` then `git reset --hard HEAD` — discards every pending change,
 * tracked or untracked. Joined with `&&`: a failed stage must not reach the
 * hard reset, or untracked survivors remain — the exact outcome this builder
 * exists to avoid. No current caller — see `Git.ts`'s
 * `GitWriterOperations.discardPending` for why it's kept anyway.
 */
export const discardPending = (): string => `git add -A && git reset --hard HEAD`

/**
 * POSIX sh (runs under dash). The marker is a `commit-tree` over HEAD's own
 * tree, so no hook runs on it and its tree is the pre-turn tree by
 * construction; `commit-tree` ignores `commit.gpgSign`, hence the explicit
 * `-S`, read (and failing closed) before any object or ref is written; the
 * index is already staged by then, so an early exit leaves the turn staged.
 * The kept ref is deleted only after `reset -q` succeeds: it is then the
 * turn's only handle.
 * The branch moves before the final hard reset, so if that reset fails the
 * marker has landed and the turn is still in the working tree (kept ref
 * present); every other failure leaves the branch untouched.
 */
export const keepTurn = (refPrefix: string, message: string): string => {
  const keptRef = `${shellQuote(`${refPrefix}/`)}"$gtd_kept"`
  return [
    `git add -A || exit 1`,
    DROP_RUN_LOGS,
    `gtd_sign_cfg=$(git config --type=bool --default=false commit.gpgSign) || exit 1`,
    `if [ "$gtd_sign_cfg" = true ]; then gtd_sign=-S; else gtd_sign=--no-gpg-sign; fi`,
    `gtd_head=$(git rev-parse --verify HEAD) || exit 1`,
    `gtd_tree=$(git write-tree) || exit 1`,
    ...treeWithoutRunLogs("gtd_pre_tree"),
    `gtd_kept=$(git commit-tree "$gtd_tree" -p "$gtd_head" -m ${shellQuote(message)}) || exit 1`,
    `git update-ref ${keptRef} "$gtd_kept" || exit 1`,
    `gtd_marker=$(printf '%s\\nGtd-Kept: %s' ${shellQuote(message)} "$gtd_kept")`,
    `if ! gtd_tip=$(git commit-tree "$gtd_sign" "$gtd_pre_tree" -p "$gtd_head" -m "$gtd_marker") || ! git update-ref -m ${shellQuote(`commit: ${message}`)} HEAD "$gtd_tip" "$gtd_head"; then`,
    `  git reset -q && git update-ref -d ${keptRef}`,
    `  exit 1`,
    `fi`,
    `git reset --hard HEAD`,
  ].join("\n")
}

const carryFailure = (hash: string): string =>
  `  printf '%s\\n' ${shellQuote(`gtd: kept pass ${hash} does not apply to the working tree — restore it by hand or steer`)} >&2`

const keptDiff = (hash: string): string =>
  `git diff --binary ${shellQuote(`${hash}^`)} ${shellQuote(hash)}`

/**
 * Puts a kept tip's changes (against its parent) back into the working tree; names the tip when they do not apply.
 * `check` only tests the apply: against the working tree, or against HEAD through a scratch index.
 */
export const carryPass = (hash: string, check?: "worktree" | "head"): string =>
  check === "head"
    ? [
        `gtd_carry_index=$(git rev-parse --git-path gtd-carry-index) || exit 1`,
        `if ! { GIT_INDEX_FILE="$gtd_carry_index" git read-tree HEAD && ${keptDiff(hash)} | GIT_INDEX_FILE="$gtd_carry_index" git apply --cached --check; }; then`,
        `  rm -f "$gtd_carry_index"`,
        carryFailure(hash),
        `  exit 1`,
        `fi`,
        `rm -f "$gtd_carry_index"`,
      ].join("\n")
    : [
        `if ! ${keptDiff(hash)} | git apply${check === "worktree" ? " --check" : ""}; then`,
        carryFailure(hash),
        `  exit 1`,
        `fi`,
      ].join("\n")

/** `git switch -C <branch> [<start>]`: create or reset the branch, carrying pending changes over. */
export const switchBranchTo = (branch: string, start?: string): string =>
  `git switch -q -C ${shellQuote(branch)}${start === undefined ? "" : ` ${shellQuote(start)}`}`

/** `git switch <branch>`: an existing branch, carrying pending changes over. */
export const switchTo = (branch: string): string => `git switch -q ${shellQuote(branch)}`

/** `switchTo` that, when pending changes block it, stays put and says so: the landing already happened. */
export const switchBack = (branch: string): string =>
  [
    `if ! git switch -q ${shellQuote(branch)} 2>/dev/null; then`,
    `  printf '%s\\n' ${shellQuote(`gtd: pending changes keep HEAD off ${branch}; switch to it once they are committed or stashed`)}`,
    `fi`,
  ].join("\n")

export const deleteBranch = (branch: string): string => `git branch -q -D ${shellQuote(branch)}`

/**
 * Force-pushes one ref to a remote. A failed push exits non-zero with the retry
 * on stderr: it runs after the closing commit has landed, so the commit stands.
 */
export const pushRef = (remote: string, ref: string): string => {
  const retry = `git push --force ${shellQuote(remote)} ${shellQuote(`${ref}:${ref}`)}`
  return [
    `if ! ${retry}; then`,
    `  printf '%s\\n' ${shellQuote(`gtd: pushing ${ref} failed — retry: ${retry}`)} >&2`,
    `  exit 1`,
    `fi`,
  ].join("\n")
}

/**
 * A ship step's landing, in one block because the landing commit's second
 * parent is the squash it makes first. The squash carries
 * the staged tree with `.gtd/` as `<branch>` has it, built in a scratch index; `<branch>` moves by
 * compare-and-swap against `parent`, so a branch moved since the decision
 * fails the script before the landing commits. `commit-tree` ignores
 * `commit.gpgSign`, so it is read here.
 */
export const shipCommit = (
  branch: string,
  parent: string,
  shipMessage: string,
  message: string,
): string =>
  [
    `gtd_ship_parent=${shellQuote(parent)}`,
    `gtd_ship_branch=${shellQuote(branch)}`,
    `gtd_ship_message=${shellQuote(shipMessage)}`,
    `git add -A || exit 1`,
    DROP_RUN_LOGS,
    `gtd_sign_cfg=$(git config --type=bool --default=false commit.gpgSign) || exit 1`,
    `if [ "$gtd_sign_cfg" = true ]; then gtd_sign=-S; else gtd_sign=--no-gpg-sign; fi`,
    `gtd_head=$(git rev-parse --verify HEAD) || exit 1`,
    `gtd_tree=$(git write-tree) || exit 1`,
    `gtd_index=$(git rev-parse --git-path gtd-ship-index) || exit 1`,
    `rm -f -- "$gtd_index"`,
    // Subshells: `git` is a function, and a prefix assignment may outlive a function call in POSIX mode.
    `(GIT_INDEX_FILE="$gtd_index"; export GIT_INDEX_FILE; git read-tree "$gtd_tree") || exit 1`,
    `(GIT_INDEX_FILE="$gtd_index"; export GIT_INDEX_FILE; git rm -r -q --cached --ignore-unmatch -- .gtd) || exit 1`,
    `git ls-tree -r "$gtd_ship_parent" -- .gtd | (GIT_INDEX_FILE="$gtd_index"; export GIT_INDEX_FILE; git update-index --index-info) || exit 1`,
    `gtd_ship_tree=$(GIT_INDEX_FILE="$gtd_index"; export GIT_INDEX_FILE; git write-tree) || exit 1`,
    `rm -f -- "$gtd_index"`,
    `gtd_shipped=$(git commit-tree "$gtd_sign" "$gtd_ship_tree" -p "$gtd_ship_parent" -m "$gtd_ship_message") || exit 1`,
    `git update-ref -m "gtd: ship" "refs/heads/$gtd_ship_branch" "$gtd_shipped" "$gtd_ship_parent" || exit 1`,
    exitMessage(message, true),
    // MERGE_HEAD makes the landing commit a merge whose second parent is the ship.
    `gtd_merge_head=$(git rev-parse --git-path MERGE_HEAD) || exit 1`,
    `printf '%s\\n' "$gtd_shipped" >"$gtd_merge_head" || exit 1`,
    commitWordAllowEmpty(`"$gtd_message"`),
  ].join("\n")

export const updateRef = (ref: string, hash: string): string =>
  `git update-ref ${shellQuote(ref)} ${shellQuote(hash)}`

/** `git update-ref -d <ref>` — idempotent: deleting a missing ref is already a no-op in real git. */
export const deleteRef = (ref: string): string => `git update-ref -d ${shellQuote(ref)}`

/**
 * No `+` on the refspec: a local ref the remote's tip does not descend from
 * fails the fetch instead of being overwritten (a fast-forward still applies).
 */
export const fetchHistoryRefs = (remote: string): string =>
  [
    `set -eu`,
    `before=$(git for-each-ref --format='x' 'refs/gtd/history/' | wc -l)`,
    `git fetch ${shellQuote(remote)} 'refs/gtd/history/*:refs/gtd/history/*'`,
    `after=$(git for-each-ref --format='x' 'refs/gtd/history/' | wc -l)`,
    `printf '%s history refs arrived\\n' "$((after - before))"`,
  ].join("\n")

// ── ScriptSurface: LandStep[] → shell ────────────────────────────────────────
//
// The sole place `src/step/`'s `LandStep` data becomes runnable shell text.
// Deliberately does NOT import `src/emit/OutcomeScript.ts`/`src/emit/Emit.ts` (both
// import `shellQuote` from this file already) — a reverse import back into
// either would be a real cycle, not just a lint nit, so the two `printf`
// builders below are a small, load-bearing duplication of
// `OutcomeScript.ts`'s `transitionOutcome`/`commitOutcome`, not shared code.
// No test asserts the two stay byte-identical; a drift between them is a
// review-time risk this boundary accepts.

/** Marks an emitted block as print-only — mirrors `OutcomeScript.ts`'s `OUTCOME_MARKER` verbatim, so `src/twins/EmittedScriptRecognizer.ts` recognizes either path's output identically. */
const OUTCOME_MARKER = "# gtd: outcome (print-only)"

const printfLine = (fmt: string, args: readonly string[]): string =>
  `${OUTCOME_MARKER}\nprintf ${shellQuote(fmt.replace(/\n/g, "\\n"))} ${args.join(" ")}`

const renderOutcome = (outcome: Outcome): string => {
  switch (outcome.kind) {
    case "transition":
      return printfLine("%s %s → %s\n", ["'->'", shellQuote(outcome.from), shellQuote(outcome.to)])
    case "commit":
      return printfLine("%s %s\n", ["'[commit]'", shellQuote(outcome.subject)])
    case "note":
      return printfLine("%s\n", [shellQuote(outcome.text)])
  }
}

type Renderers = {
  readonly [K in GitWrite["kind"]]: (write: Extract<GitWrite, { kind: K }>) => string
}

const GIT_WRITES: Renderers = {
  commitAll: (w) => commitAll(w.message, w.exit === true, w.noHooks === true),
  discardPending: () => discardPending(),
  commitPath: (w) => commitPath(w.path, w.message),
  commitClean: (w) => commitClean(w.message),
  updateRef: (w) => updateRef(w.ref, w.target),
  keepTurn: (w) => keepTurn(w.ref, w.message),
  carryCheck: (w) => carryPass(w.hash, w.against ?? "worktree"),
  carryPass: (w) => carryPass(w.hash),
  switchBranch: (w) => switchBranchTo(w.branch),
  switchTo: (w) => switchBack(w.branch),
  pushRef: (w) => pushRef(w.remote, w.ref),
  ship: (w) => shipCommit(w.branch, w.parent, w.shipMessage, w.message),
}

const renderGitWrite = (write: GitWrite): string =>
  (GIT_WRITES[write.kind] as (write: GitWrite) => string)(write)

/**
 * Wraps `command` so a non-zero exit prints `prompt` plus the command's
 * captured output before propagating that exit code — mirrors `Emit.ts`'s
 * `failurePromptWrapper` (same reverse-import concern as `renderOutcome`
 * above: `Emit.ts` imports `shellQuote` from here already).
 */
const failurePromptWrapper = (command: string, prompt: string): string => {
  const promptQ = shellQuote(prompt)
  return [
    `gtd_validate_status=0`,
    `gtd_validate_out="$( {`,
    command,
    `} 2>&1 )" || gtd_validate_status=$?`,
    `if [ "$gtd_validate_status" -ne 0 ]; then`,
    `  printf '%s\\n\\n%s\\n' ${promptQ} "$gtd_validate_out"`,
    `  exit "$gtd_validate_status"`,
    `fi`,
  ].join("\n")
}

const renderLandStep = (step: LandStep): string => {
  if (step.kind === "gitWrite") return renderGitWrite(step.write)
  if (step.kind === "outcome") return renderOutcome(step.outcome)
  // Its findings were decided before the script; here it only rewrites the file.
  if (step.kind === "format")
    return `gtd check --write ${shellQuote(step.file)} >/dev/null 2>&1 || :`
  return step.onFailure !== undefined
    ? failurePromptWrapper(step.command, step.onFailure)
    : step.command
}

/**
 * A rendered landing script — a plain `string` at runtime, constructible only
 * by `ScriptSurface.render`, so a bare string cannot reach `gtd land`'s
 * emitted output by construction.
 */
export type RunnableScript = string & { readonly guarded: unique symbol }

export const ScriptSurface = {
  render: (steps: readonly LandStep[]): RunnableScript => {
    const rendered = steps.map(renderLandStep)
    return (
      rendered.length === 0 ? "" : ["set -eu", GIT_LOCK_RETRY, ...rendered].join("\n\n")
    ) as RunnableScript
  },
}
