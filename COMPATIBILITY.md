# Compatibility

gtd follows SemVer and cuts majors often. A major on its own says little, so
every user-facing surface sits in one of three tiers, and the tier decides what
counts as breaking.

| Tier                       | Breaking means                                                 |
| -------------------------- | -------------------------------------------------------------- |
| **Stable**                 | any change that bumps its own version (exit codes: any change) |
| **Follows package SemVer** | an incompatible change, shipped as a major                     |
| **No promise**             | nothing — it may change in any release, patch included         |

## Stable

These are read by programs you do not upgrade together with gtd: scripts that
read its exit codes and documents, and histories written by an older or newer
gtd.

- **Exit codes** — the set in [Exit codes](docs/cli.md#exit-codes). No version;
  the set is frozen, and adding, removing or re-meaning a code is a major
  release.
- **JSON documents** — every JSON document carrying a top-level `schema`, in
  [Schema](docs/cli.md#schema), except `gtd next --json` (see
  [No promise](#no-promise)). Versioned by that integer, bumped only when a
  field is removed or renamed. No read-back: gtd writes only the current
  `schema`, and a reader refuses one it does not read.
- **History format** — what replay reads back out of git, in
  [History format](docs/configuration.md#history-format). The retained
  `refs/gtd/history/<entry>` refs are part of it. Versioned by the `Gtd-Format`
  trailer on every commit gtd writes, bumped when an encoding replay reads
  changes incompatibly. Read-back covers the current format and, after a bump,
  at least the one before it; an unreadable format is refused with exit `1`. A
  new trailer is additive and does not bump `Gtd-Format` when an older gtd skips
  it as unknown and a newer gtd treats it as absent on older commits.
  `Gtd-Kept:` is one: only a step with the `keep` option writes it, and an older
  gtd refuses that workflow at load through its unknown-option check, so nothing
  is read wrongly. `Gtd-Approved:` is another: only a `human` step with the
  `approve` option writes it, and an older gtd refuses that workflow at load the
  same way. `Gtd-Mark:` is a third: additive, no `Gtd-Format` bump, written only
  by a workflow that calls `mark()`, and replay never reads it. `Gtd-Exit:` is a
  fourth: written on a `run` or `commit` landing, additive, and replay never
  reads it. Replay reads the kept object it names to answer `kept()`, which
  lives under `refs/gtd/kept/<entry>/<step>/<hash>` in the clone that landed it:
  a kept ref is local and its object is part of what replay needs there.
  `Gtd-Pin:` is not additive: replay steps over the pin and unpin commits it
  marks, which an older gtd would replay as turns, so it moved `Gtd-Format`
  to 2. `Gtd-Anchor:` is not additive either: replay sets aside the commits
  before a repin that carries it, which an older gtd would replay, so it moved
  `Gtd-Format` to 3. Renaming the pin beats to `gtd:pin` and `gtd:unpin` in
  commit subjects moved it to 4: an older gtd reads those names as steps. gtd no
  longer writes `Gtd-Config:` and ignores it on older commits. A commit step
  writes no gtd trailer on the user's branch; its landing on `gtd/<b>` is a
  merge whose second parent is that commit, which moved `Gtd-Format` to 6. gtd
  still reads `Gtd-Shipped:` on older landings, and `Gtd-Tip:` or the
  `refs/gtd/shipped/<ship>` ref on older commits. `ship()` is a deprecated alias
  of `commit()`; the persisted names did not change.
- **Pin format** — what the `gtd` on `PATH` reads to hand a pinned process over:
  the `gtdpin <format> gtd <version>` header line of `.gtd/process.gtdpin`, then
  one gzipped ES module, in [Pinned processes](docs/cli.md#pinned-processes).
  Versioned by `<format>`, bumped when a launcher could no longer run an older
  pin the same way. A launcher runs only the formats it knows and refuses any
  other with exit `1`, never guessing.

## Follows package SemVer

- **CLI** — every command (`next`, `drive`, `land`, `start`, `abandon`,
  `restore`, `repin`, `signal`, `check`, `bundle`, `summary`, `base`, `strays`,
  `history list`, `history show`, `history fetch`, `version`, `help`,
  `workspace`, `workspace proceed`, `workspace retry`, `workspace note`,
  `workspace pause`, `workspace resume`, `workspace paused`, `workspace now`,
  `lsp`, `judge`, `judge answer`), option and argument in
  [CLI reference](docs/cli.md) — the bare `gtd start --json` and
  `gtd history list --json` and `gtd workspace paused --json` arrays (bare
  arrays with no `schema`), and `gtd history show --json` (no `schema`).
- **The error envelope and stream discipline** — `{ "state": "error", … }` on
  stderr with `--json`, stdout byte-empty on failure. See
  [Error envelope](docs/cli.md#error-envelope).
- **Entrypoint exports** — every subpath of the one package, each export's name,
  type and behaviour, step functions' options included (`keep` among them, and
  the `kept()` and `mark()` helpers, which feature-detect an older engine rather
  than bumping `FLOWS_PROTOCOL`; see [Entrypoints](README.md#entrypoints)):
  - `@pmelab/gtd/flows`, including its `FLOWS_PROTOCOL` number
  - `@pmelab/gtd/agent`: `claude()` and the agent adapter contract test
  - `@pmelab/gtd/wire`
  - `@pmelab/gtd/steering`
  - `@pmelab/gtd/workflow-kit`
  - `@pmelab/gtd/testkit`: `testRepo`, `runsItsScript`, `verdict`,
    `whenPrompted`, `inTurn` and `verdictWhen`, with their types, the
    re-exported `BeatDocument` type, the `TestkitWorld` type, and the
    flow-context harness `installContext` with its `FlowContext` and
    `StepRequest` types, and `testFeed` and `testReaction` with their types
  - `@pmelab/gtd/testkit/gherkin`: its `TestkitWorld` and the wording of every
    step it registers (see [Testing a workflow](docs/testing.md#steps)), with
    its optional peers `vitest` and `quickpickle`
  - `@pmelab/gtd/workspace`: `defineWorkspace`, `feed`, `reaction`,
    `AdapterError` and the adapter interfaces — a change to an interface breaks
    userland adapters (ADR 0013)
  - `@pmelab/gtd/workspace/adapters`
  - `@pmelab/gtd/workspace/adapters/testkit`: the contract cases every adapter
    passes

  An export marked `@deprecated` keeps its name, type and behaviour until a
  major release removes it.

- **The `gtd.config.ts` shape** — every export passed through `workflow()` and
  every workflow factory (or call of one) is a workflow, the `default` export is
  the ordinary start, `config` is the repository config, and the options
  `workflow()` and a factory build take (`defaults`, `envDefaults`, `doors`,
  `base`, `skills`, `access`, `summary`) keep their meaning. See
  [Shape](docs/configuration.md#shape).
- **The steering file format** — the widget syntax, the rules gtd checks a
  steering file against and its canonical form. See
  [Steering files](docs/steering.md).
- **The `config` export** — the keys `defineConfig` accepts (`skills`, `access`,
  `historyRemote`, `agent`) and their values, and the agent adapter interface
  with the bundled `claude()`. See
  [The `config` export](docs/configuration.md#the-config-export).
- **Settings** — the `GTD_*` variables gtd itself reads (not `GTD_FLAG_*`, nor a
  `GTD_<NAME>` override of a workflow's setting), how a `flag_<name>` setting a
  workflow declares is pinned from `GTD_FLAG_<NAME>`, and the judge providers
  (`fixed`, `jev`, `llm`) with their variables and the user-level `judge.json`.

## No promise

Anything not listed above, e.g.:

- **Feature flags** — the `GTD_FLAG_*` variables; any feature flag may appear,
  flip or vanish in any release (see
  [Feature flags](docs/configuration.md#feature-flags)).
- **Prompts** — the text of every prompt gtd prints.
- **Plain output** — `gtd next` without `--json`, help layout, every message,
  narration and remediation line. See
  [Plain output is not a parsing surface](docs/cli.md#plain-output-is-not-a-parsing-surface).
- **`gtd next --json`** — the document gtd's own supervisor reads: its fields,
  its `kind` values and its `schema` number may change in any release.
- **UI** — the workspace gate page.
- **LSP features** — everything `gtd lsp` offers an editor.
- **Pin content** — the module `gtd bundle` prints after its header line; only
  the header's pin format says how to run it.

## Not gtd's to promise

**Workflows.** gtd ships none. A workflow's names, step names, the order its
steps are reached in, its settings, doors, prompts and steering files are not
gtd's public API: they belong to the repository that writes the workflow. gtd's
promise ends at the engine that replays them.

## Non-goals

- No CalVer, no return to `0.x`, no zero-padded versions.
- The package version never stands in for a format version: a stable surface is
  checked by its own number.
