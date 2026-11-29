<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/gtd-wordmark-dark.svg">
  <img alt="gtd" src="docs/assets/gtd-wordmark-light.svg" width="160">
</picture>

# gi[t]hings.**done**

🤓: „Fix all the tests."  
🤖: „✅ All tests pass!"  
😡: „The E2E suite is red."  
🤖: „Ah, you mean _those_ tests."

**Chat is a terrible source of truth. Git isn't.**

**gtd** is a git-aware CLI that derives the entire agentic workflow — capture,
plan, build, check, review — from your repository state, and prints the next
prompt for whatever agent you point at it. Every turn is a commit, so the
process survives a crash, a reboot, or a week away, and travels with the branch
to any machine that checks it out.

## Install

gtd needs Node 22.19 or newer.

```bash
npm install -g @pmelab/gtd
```

That installs `latest`, which moves once a day to the newest release. Every
merge to `main` publishes to `next` first: `npm install -g @pmelab/gtd@next`
gets each one as it lands.

gtd bundles `gtd.config.ts` with [rolldown](https://rolldown.rs), whose native
binary npm installs for your platform. Where rolldown ships none, install its
WebAssembly build next to gtd:
`npm install -g --force @rolldown/binding-wasm32-wasi`.

Or run without installing (prefix every `gtd` below with `npx`) — see
[Configuration](https://github.com/pmelab/gtd/blob/main/docs/configuration.md)
for the settings most projects tune. A process setting's value is committed to
Git history; keep secrets in an environment setting (see
[Settings](https://github.com/pmelab/gtd/blob/main/docs/configuration.md#settings)).
`GTD_FLAG_<NAME>` variables toggle experimental features — see
[Feature flags](https://github.com/pmelab/gtd/blob/main/docs/configuration.md#feature-flags).

gtd ships no workflow: you write your own, as a plain TypeScript function in
`gtd.config.ts`. See
[Configuration](https://github.com/pmelab/gtd/blob/main/docs/configuration.md)
for its syntax and
[Testing a workflow](https://github.com/pmelab/gtd/blob/main/docs/testing.md)
for how to test it.

A workflow's scopes may also declare which files their agent turns may read and
write; `gtd land` refuses a turn that wrote outside its scope, and `gtd drive`
passes the read side to its agent adapter. `read` is not a security boundary
unless your agent adapter enforces it at the OS level. See
[Configuration](https://github.com/pmelab/gtd/blob/main/docs/configuration.md#file-access).

> **A repository's `gtd.config.ts` is code, and gtd runs it.** A custom workflow
> is a TypeScript module, and every gtd command that looks at workflow state —
> `gtd next`, `gtd lsp` and `gtd start` included, not just `gtd land` —
> evaluates it. Treat it like a Makefile or a `package.json` script: don't run
> gtd in a checkout you don't trust.

## Quick start

Put a `gtd.config.ts` at your repository's root (see [Install](#install)) and
commit it; gtd refuses to run without one. The repository need not be a
JavaScript project: gtd resolves the config's `@pmelab/gtd/*` imports itself, so
a Python, Rust or notes repository needs no `package.json` and no install. Then
start a process with `gtd start`, sketch what you want in `.gtd/TODO.md`, and
run `gtd drive`: it runs the agent turns and the scripts, lands each beat, and
stops at the gates that need you.

## Why

- **Durable & replayable.** The workflow state _is_ your git history — a pure
  fold over commit subjects and the working tree. Kill the session, reboot, come
  back next week: run `gtd drive` and it resumes exactly where it stopped.
- **Shareable.** Push the branch, and the workflow travels with it — the state
  lives in the commits, so another machine (or another person) picks up exactly
  where you left off. Each commit records the history format it was written in
  (`Gtd-Format:`), so a gtd that cannot read a history says so instead of
  misreading it — see
  [History format](https://github.com/pmelab/gtd/blob/main/docs/configuration.md#history-format).
- **Files, not chat.** Conversation lives in files like `REQUIREMENTS.md` or
  `REVIEW.md`. Request changes by editing them, approve by leaving the tree
  clean — all in your own editor. There is no chat UI that could flicker.
- **Harness agnostic.** gtd bundles an adapter for Claude Code and takes any
  other as a small TypeScript object. The workflow doesn't care which agent runs
  a turn.

## What gtd guarantees

- **Any process.** gtd ships no workflow and assumes no forge, review model or
  branching convention: pushing or opening a pull request is a step your
  workflow writes
  ([ADR 0006](https://github.com/pmelab/gtd/blob/main/docs/adr/0006-gtd-ships-no-workflow.md)).
- **Any agent.** Nothing gtd prints or records names an agent; an agent adapter
  maps the prompt, model and session onto one
  ([ADR 0012](https://github.com/pmelab/gtd/blob/main/docs/adr/0012-gtd-is-agent-agnostic.md)).
- **No trace.** A commit step puts a commit on your branch with your message and
  nothing else; gtd's own refs stay local unless you set `historyRemote`, and
  your `gtd.config.ts` can live outside the repository. Use gtd without your
  team noticing
  ([ADR 0011](https://github.com/pmelab/gtd/blob/main/docs/adr/0011-no-trace-on-shared-history.md)).
- **Your environment.** `gtd drive` runs in your shell and your git, so secrets,
  commit signing and your tools work as usual. Git hooks run on every landing
  except an approval, a commit step and a `keep: true` turn, which gtd builds
  with `git commit-tree`
  ([ADR 0019](https://github.com/pmelab/gtd/blob/main/docs/adr/0019-gtd-drives-its-own-processes.md)).

See [gtd --help](https://github.com/pmelab/gtd/blob/main/docs/cli.md) for the
full command/flag reference,
[Compatibility](https://github.com/pmelab/gtd/blob/main/COMPATIBILITY.md) for
which surfaces you can rely on across releases, and
[Configuration](https://github.com/pmelab/gtd/blob/main/docs/configuration.md)
for how to write or replace the workflow itself.

## Basic concept

Two commands make up the whole cycle. **`gtd next` says what to do now.
`gtd land` records that it is done — as a commit.** `gtd drive` runs that cycle
for you.

The fastest way to understand it is to take a few beats by hand. Take this
workflow — you sketch, an agent builds, you approve, gtd commits:

```ts
// gtd.config.ts
import { agent, human, commit } from "@pmelab/gtd/flows"

export default async () => {
  await human("idle", "Sketch the change in .gtd/TODO.md.", {
    file: ".gtd/TODO.md",
  })
  await agent("build", "Build what .gtd/TODO.md asks for.")
  await human("approve", "Review the build. Land a clean tree to approve it.", {
    approve: true,
  })
  await commit("commit", "feat: build the sketch")
}
```

Any git repository will do once this file is committed on a branch, here `main`.

### Beat 1 — `gtd next` says whose turn it is

```bash
gtd next
```

```
State: idle
Awaits: human
Workflow: default
File: .gtd/TODO.md
Pending: (clean)
Next: (nothing would land)

Sketch the change in .gtd/TODO.md.
```

`Awaits: human` means it is your turn. Write the sketch:

```bash
mkdir -p .gtd
echo "Add hello.sh that prints hello." > .gtd/TODO.md
```

Ask again, and gtd leads with what to do, then reports what it sees:

```
The edit is already made — run `gtd land` to land it.
State: idle
Awaits: human
Workflow: default
File: .gtd/TODO.md
Pending:
  A .gtd/TODO.md
Next: → build
```

At `idle`, any change at all starts a process. What you leave in the tree
decides what happens next.

### Beat 2 — `gtd land` records it as a commit

`gtd land` makes the commit itself, with the exact message, and reports what
landed:

```bash
gtd land
```

```
-> idle → build
```

```bash
$ git log --oneline
6b3eab6 gtd(human): idle → build
013003e chore: initial commit
```

One beat, one commit. That commit **is** the state — nothing is stored anywhere
else, which is why the process survives a reboot and travels with the branch.
The process runs on its own branch, `gtd/main`; `main` stays untouched until the
workflow ships.

### Beat 3 — `gtd drive` runs the rest

```bash
gtd next
```

```
Run this script:
State: gtd:pin
Awaits: check
Workflow: default
Pending: (clean)
Next: (nothing would land)

mkdir -p '.gtd'
gtd bundle >'.gtd/process.gtdpin' || { rm -f -- '.gtd/process.gtdpin'; exit 1; }
```

`Awaits: check` means this beat is not yours: it is a script. Every process
starts with this one — it pins the engine and workflow the process runs on, so
editing `gtd.config.ts` later does not change a process already underway. The
beat after it hands the work to an agent. You need not run any of that:

```bash
gtd drive
```

`gtd drive` runs each script, hands each agent turn to your agent (Claude Code
unless you configure another, see
[Configuration](https://github.com/pmelab/gtd/blob/main/docs/configuration.md#agent)),
lands whatever the agent left in the tree and goes on, until the process is idle
or a gate needs a person. Here it stops at your approval:

```
Review the build. Land a clean tree to approve it.
p proceed · e edit · s shell · r retry · q quit
```

`gtd next` never changes anything, so you can look at the state in another
terminal while it runs.

### Beat 4 — your approval, and the commit

An `approve` gate takes a clean tree as the answer: review the diff, change
nothing, and press `p`. (From another terminal, `gtd drive proceed <commit>`
does the same.) An edit here is refused:

```
gtd land: approval-gate: approve#1 approves exactly the judged diff — revert your edits and run `gtd land` on a clean tree to approve, or run `gtd abandon`
```

The approval commit records who approved in a `Gtd-Approved:` trailer. Two more
script beats follow, which `gtd drive` runs and lands: `commit` puts the
process's work on `main` as one commit, and `gtd:unpin` closes the process and
switches back to `main`:

```bash
$ git log --oneline
9a2ddf7 feat: build the sketch
013003e chore: initial commit
```

The commit carries your message and nothing else, so nobody reading `main` sees
that gtd made it. The beats are not lost: `gtd history list` lists them.

A long agent turn relies on the agent harness's own compaction. Size the work
before the sketch — a change too big for one process is several processes.

### The workflow

gtd decides nothing about _what_ a process does: the workflow in your
`gtd.config.ts` does. Its `human` steps are the moments for you — a sketch, a
question to answer, a review — and every exchange is a
[steering file](docs/steering.md) in `.gtd/`: a markdown document of widgets (🔘
pick one, ☑️ pick any, ❔ yes or no, 🔍 review these hunks) that you answer in
your own editor, every answer a commit. The agent writes it and says nothing
anywhere else; you tick its boxes, edit it, or add footnote annotations that
send it back. `gtd lsp` serves the same file to your editor with code actions
and live diagnostics; see
[Setup](https://github.com/pmelab/gtd/blob/main/docs/setup.md#editor-integration).

Prefer a phone or another device over your editor? `gtd workspace` serves the
file whose turn it is as a small web app, over Tailscale, at
`/<project>/<worktree>/gate`: its prose to read, and one control per widget —
radio buttons with an optional own answer, checkboxes, and a review checklist
that shows each hunk's diff. Double-tap any block, or tap a widget's Note, to
add an annotation. The page's Proceed saves your answers and moves the process
on. See the
[workspace](https://github.com/pmelab/gtd/blob/main/docs/workspace.md) for its
`ui` settings.

The workflow itself is a plain async TypeScript function, and the
`gtd.config.ts` at the repository root names it. A workflow may be a factory —
`feature({ testCommand: "npm run ci" })` — whose options gtd validates when it
loads the config: a misspelled or mistyped one fails every command, naming the
workflow, the key and what was expected. `gtd start` lists the workflows your
config exports and the doors they bring, and `gtd start <name> [args...]` starts
one by name; a door named like a workflow wins. See
[Configuration](https://github.com/pmelab/gtd/blob/main/docs/configuration.md) —
and remember gtd evaluates that file on every command. A shared workflow package
bundling its own `@pmelab/gtd` is checked against the running gtd and refused,
naming which side to upgrade, on a flows protocol mismatch.

Everything else a repository configures — per-scope skills and file access —
goes in the same file's `config` export, built with `defineConfig` from
`@pmelab/gtd/flows`, which rejects an unknown key. `gtd.config.ts` is the only
repository config: gtd 23 removed the `.gtdrc` files, and a leftover one — in
the repository, above it, or in your home directory — fails every command until
you delete it. See
[Migrating from `.gtdrc`](https://github.com/pmelab/gtd/blob/main/docs/configuration.md#migrating-from-gtdrc).

## Large untracked trees

`gtd next`, `gtd land`, `gtd judge answer` and `gtd start` refuse when the
worktree holds more than 1,000 untracked, un-ignored files (a landing would
commit them all). The error names the count and the largest untracked
directories; add them to `.gitignore` (or `.git/info/exclude`) or delete them,
then run again. Fixed limit, no config key. Every other command — read-only ones
like `gtd check`, `gtd judge` — never refuses.

## Checking a range for stray files

```sh
gtd strays main..HEAD 'src/**' '*.md'   # files the range touched outside the globs
```

Prints a sorted JSON array of every file the range's committed diff touched that
matches none of the globs, and exits `10` when there are any (`0` when none).
stderr gets a summary; `--verbose` adds one `stray:` line per path. `--json=<n>`
picks one entry (nothing when past the end). Symlinks count as paths and are
never followed; a submodule counts as its path, whatever `diff.ignoreSubmodules`
or `.gitmodules` `ignore` say. Works in any git repository, no process needed.

## Process history

Every process runs on the branch `gtd/<b>`, never on your branch `<b>`: starting
creates it (or reuses one whose commits are on `<b>` or in a kept history ref;
any other `gtd/<b>` is refused). A finished process switches HEAD back to `<b>`,
and gtd moves `<b>` only when the workflow calls `commit()`, which squashes the
process onto `<b>` as one commit (see
[Committing](docs/configuration.md#committing)); what it committed after its
last commit step stays on `gtd/<b>`. `gtd abandon` switches back to `<b>` with
the work after it uncommitted and deletes `gtd/<b>`; `gtd restore` recreates it,
also when `<b>` still sits on the abandoned commit step's commit. The closing
commit records `Gtd-Branch: <b>`.

When a process finishes, the landing that closes it also keeps the whole run
behind a ref, `refs/gtd/history/<entry>`, so a squash or a deleted branch
doesn't lose it. A `commit()` step writes the ref too; the commit it puts on
`<b>` does not name it. Recover the full trail with `gtd history fetch`, then
`gtd history show <ref>`.

`gtd abandon` keeps `refs/gtd/history/<entry>` at the abandoned tip too; history
lists and counts it like a finished one. Set `historyRemote` in the `config`
export to a remote name and every finish, commit step and abandon force-pushes
its ref there; a failed push exits non-zero after the commit landed and prints
the retry.

```sh
gtd history list                 # one line per kept process
gtd history show <ref>           # replay its steps, judge verdicts and approvals
gtd history fetch                # pull every kept ref from origin
```

Without `historyRemote`, refs are not pushed or fetched by default. The ref
holds every step commit, including steering files and code a later step removed,
so anyone who can fetch the remote can read it. To share the rest:

```sh
git push origin 'refs/gtd/history/*'
git config --add remote.origin.fetch 'refs/gtd/history/*:refs/gtd/history/*'
```

The second line makes every plain `git fetch` include them. It has no leading
`+`, so a conflicting local ref fails instead of being overwritten: after a
forced `historyRemote` push, a clone holding the old tip deletes its local ref
(`git update-ref -d <ref>`) and fetches again.

A step declared with `keep: true` files its turn under `refs/gtd/kept/` instead
of on the branch (see [Kept tips](docs/configuration.md#kept-tips)). Those refs
are not process history: `gtd history` does not list them, and the
`refs/gtd/history/*` refspecs above neither push nor fetch them.

A workflow can rest at an approval gate (`human(name, { approve: true })`; the
`seamGate` helper does this for a `refactor-first` diff-shape judgment). Only a
clean `gtd land` approves it, and the commit records who in a
`Gtd-Approved: {"step":"<step>#<n>","name":"<name>","email":"<email>"}` trailer;
a landing with any edit is refused (as is a landing after the tree changed —
revert and land again), and `gtd abandon` is the only other way out. `approve`
cannot be combined with `file` (refused when replay reaches the step). Git hooks
do not run on the approval commit; `commit.gpgSign` still applies, so a failing
signer refuses the approval. `gtd next --json` lists the process's approvals as
`approvals` (`[]` when none), and `gtd history show` prints each as
`approved <step>#<n> by <name> <<email>>`. See
[Step options](docs/configuration.md#step-options).

## Entrypoints

gtd is one package, `@pmelab/gtd`, and every entrypoint shares its version and
[SemVer promise](https://github.com/pmelab/gtd/blob/main/COMPATIBILITY.md).

| Import                                   | What it is                                                                                                                                                                                                                                                             |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pmelab/gtd/flows`                      | The flow API a workflow is written in: the steps (`agent`, `human`, `run`, …), `scope`, `workflow()`, workflow factories, `defineConfig` and `FLOWS_PROTOCOL`.                                                                                                         |
| `@pmelab/gtd/agent`                      | The bundled agent adapter `claude({ models, env })`, its in-memory twin and the contract test an agent adapter passes. `gtd drive` runs agent turns through the adapter set as `agent` in the `config` export.                                                         |
| `@pmelab/gtd/wire`                       | The wire types: `WIRE_SCHEMA`, the exit codes and the types of every `--json` document.                                                                                                                                                                                |
| `@pmelab/gtd/steering`                   | The [steering-file](https://github.com/pmelab/gtd/blob/main/docs/steering.md) format as plain functions: `parseWidgets`, `serialize`, the answer rules, and `sections`/`sectionBodies`.                                                                                |
| `@pmelab/gtd/workflow-kit`               | Policy-free building blocks to compose a workflow from: health checks, quality laps, scenario freezing, review tails. See [Workflow kit](https://github.com/pmelab/gtd/blob/main/docs/workflow-kit.md).                                                                |
| `@pmelab/gtd/testkit`                    | Runs any workflow against the real engine in an in-memory repository, under any test runner, plus a flow-context harness for rendering prompts. See [Testing a workflow](https://github.com/pmelab/gtd/blob/main/docs/testing.md). Also `testFeed` and `testReaction`. |
| `@pmelab/gtd/testkit/gherkin`            | The testkit as quickpickle steps for vitest. Needs `vitest` and `quickpickle`, optional peer dependencies.                                                                                                                                                             |
| `@pmelab/gtd/workspace`                  | `defineWorkspace`, `feed`, `reaction` and the adapter interfaces of a `gtd.workspace.ts`. See [Workspace](https://github.com/pmelab/gtd/blob/main/docs/workspace.md).                                                                                                  |
| `@pmelab/gtd/workspace/adapters`         | The bundled adapter factories, such as `worktrunk()`.                                                                                                                                                                                                                  |
| `@pmelab/gtd/workspace/adapters/testkit` | The adapter contract-test kits, such as `worktreesContract`, one per adapter, under any test runner.                                                                                                                                                                   |

Types come from the TypeScript sources the package ships. Configs never need an
install for any of these but the testkit's: gtd resolves a `gtd.config.ts`'s
`@pmelab/gtd/*` imports to its own copy.

The `gtd` bin's commands — `next`, `drive`, `land`, `start`, `abandon`,
`restore`, `repin`, `signal`, `check`, `bundle`, `summary`, `base`, `version`,
`help`, `history list`, `history show`, `history fetch`, `strays`, the tools
`workspace` (`workspace proceed`, `workspace retry`, `workspace note`,
`workspace pause`, `workspace resume`, `workspace paused`, `workspace now`),
`lsp`, `judge` (`judge answer`) — are listed in the
[CLI reference](https://github.com/pmelab/gtd/blob/main/docs/cli.md). Every
command that writes takes `--json`, and `--` ends the options.

`gtd bundle` prints a pin: gtd's engine and the current workflow, npm packages
included, as one gzipped ES module after a plain-text
`gtdpin <format> gtd <version>` line. A workflow using a package with a native
addon cannot be pinned.

Every process commits its pin: its first beat after it starts is a pin beat
writing `gtd bundle`'s output to `.gtd/process.gtdpin`, and its last, once the
flow has ended, an unpin beat removing it — the commit that closes the process.
Both are ordinary `script` beats that `gtd drive` runs unattended. Histories
with pin commits are history format 2 or later, which an older gtd refuses. The
beats rest at `gtd:pin` and `gtd:unpin`; a workflow step may not take a name
starting with `gtd:`.

While a process is pinned, the `gtd` on your `PATH` hands every command over to
the pin, so editing the workflow or upgrading gtd mid-process changes nothing;
gtd notes on stderr when the live config differs from the pinned one. `lsp`,
`bundle`, `repin`, `help`, `version` and the `history` commands always run live,
and `gtd --live <command>` runs the live engine for any other, at the risk of
misreading the process. To fix a workflow mid-process, edit it and run
`gtd repin`: it commits a fresh pin from the live engine and config, and the
process continues on it. Where the edited workflow no longer replays the
process, the repin continues from the divergence: the commits it cannot replay
stay as files, and the process rests at the step the edited workflow reached
(history format 3 or later). A pin in a format your gtd does not know is
refused: upgrade gtd. See
[Pinned processes](https://github.com/pmelab/gtd/blob/main/docs/cli.md#pinned-processes).

## License

MIT
