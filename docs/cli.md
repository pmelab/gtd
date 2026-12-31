# CLI reference

## Commands

```
Usage: gtd <command> [options]

gtd reads a repository's git state and decides what should happen next in its
workflow. `gtd drive` runs each step and lands each beat itself.

Core loop:
  next                      Print what should happen next
  drive [action [commit]]   Run the process: agent turns, scripts, landings
  land                      Record what the tree now shows
  triage [label]            Ask the agent what is wrong with a stuck process
  resolve [label]           Ask the agent to rebase a branch whose ship failed

Start and stop:
  start [name] [args...]    Start a workflow; bare, list them
  abandon                   Stop the process, keeping its changes
  restore                   Bring back the last abandoned process
  repin                     Pin the process to the live gtd and workflow

Inspect:
  base                      Print the commit a review diff starts from
  strays <range> [glob...]  List changed files outside the globs
  history list              List finished processes
  history branch            List the processes on this branch
  history show <ref>        Replay one finished process
  history fetch [remote]    Fetch finished processes
  workspace                 Serve the dashboard of a workspace
  workspace new <project> <text>
                            Make a new worktree, as the dashboard's New worktree
                            does
  workspace proceed <worktree> <commit>
                            Press Proceed on a worktree
  workspace retry <worktree> <commit>
                            Press Retry on a worktree
  workspace note <worktree> [message]
                            Put a note on a worktree
  workspace pause [project [feed]]
                            Pause dispatch
  workspace resume [project [feed]]
                            Resume dispatch
  workspace paused          List the dispatch pauses
  workspace status          Print the status of every worktree
  workspace now             Show the Now view in the terminal
  workspace serve           Serve a space of a workspace to its supervisor

Driver plumbing:
  bundle                    Print the pin of the current workflow
  judge                     Print the pending judgment
  judge answer              Land a verdict read from stdin
  signal <worktree> <kind>  Deliver a signal to a resting process
  check <file>              Check a steering file
  skills install            Fetch the workflow's pinned skills
  skills check [worktree]   Check the pinned skills, offline
  lsp                       Start the steering-file language server
  help [command]            Print help for gtd or one command
  version                   Print the version

Options:
  -v, --verbose             Narrate on stderr what gtd resolved
  --live                    Run this gtd, not the process's pin; it may misread
                            the process
  -h, --help                Print help; gtd <command> --help for one command
  -V, --version             Print the version
  --                        End the options: every word after it is an argument

Examples:
  $ gtd start                                   list what can start
  $ gtd start <name>                            start a process
  $ gtd next                                    see what happens next
  $ gtd land                                    land the turn
  $ gtd help land                               one command's details

Run `gtd help <command>` for a command's details and options.
```

`gtd help <command>` — or `gtd <command> --help` — prints one command's own
help; every one is under [Every command](#every-command).

### Plain output is not a parsing surface

`gtd next`'s plain encoding is for a human — never for scraping, and its shape
may change across releases with no warning. `gtd next --json` is what gtd's own
supervisor reads; it carries no promise to users, and may change in any release.
To run a process, use `gtd drive`.

### Exit codes

Frozen: adding a code is a format break, shipped as a major release (not a
`schema` bump). Whose turn is next lives in `kind`.

| Code      | Meaning                                        |
| --------- | ---------------------------------------------- |
| 0         | success                                        |
| 1         | runtime error                                  |
| 2         | usage error                                    |
| 10        | strays found (`gtd strays` only)               |
| 11        | a leg handed back at a gate (`gtd drive` only) |
| 130 / 143 | SIGINT / SIGTERM                               |

Stability tiers: see [COMPATIBILITY.md](../COMPATIBILITY.md).

Every command follows this table uniformly, `next`/`land` included: `0` on
success (`gtd strays` alone may exit `10`, `gtd drive` alone `11`), `1` on
refusal, `2` on usage error, `130`/`143` when gtd itself dies by that signal — a
parent's `wait` sees a real signal death (`WIFSIGNALED`), not a chosen exit code
that merely reuses the same number. No command's exit code carries a second
meaning.

A history written in a format this gtd does not read is a refusal like any
other: exit `1`, with a message naming the found and supported formats (see
[History format](./configuration.md#history-format)).

Plain `gtd next` prints a status header at every kind; at `prompt` it goes to
stderr, since stdout is exactly the agent's input.

Every usage mistake — an unknown option or command, missing/extra arguments, a
scope violation (e.g. `--cost` on a command other than `gtd land`), a bad flag
value, a `--param` the workflow does not declare, a stdin that
`gtd judge answer` cannot read — is a USAGE error (`2`), never a runtime error
(`1`): nothing was even attempted. `--help`/`--version` still exit `0`.

`--version` (`-V`) / `gtd version` and `--help` (`-h`) / `gtd help`
short-circuit before any git or repository-state work — they run outside a repo
and in any repo state, and print to **stdout** at exit 0. `--verbose` (`-v`) is
not a short-circuit — it gates narration for whatever command follows (see
[Narration and remediation](#narration-and-remediation) below). Bare `gtd` (no
subcommand) is a usage error that exits 2, printing a short usage to **stderr**,
not stdout: stdout stays byte-empty on every failure, a usage error included
(see [Error envelope](#error-envelope) below). Any other, truly unknown
subcommand is likewise a usage error exiting 2 without touching the repository;
its message names the nearest command when it looks like a typo of one. The
state commands (`land`, `start`, `abandon`, `restore`, `repin`, `next`, `judge`,
`judge answer`, `history list`, `history show`, `history fetch`) must run from
the **repository root** — gtd derives the workflow, pending changes, and process
history relative to cwd, so they refuse with a clear error from a subdirectory;
`lsp`, `check`, `skills install`, `skills check` and `strays` are standalone and
run from anywhere (see each command's own help entry).

Each long option is valid only on the commands whose help lists it; any other
`--` option (including a typo like `--jsn`) is rejected with a usage error
rather than silently ignored, so a mistyped flag can never degrade a JSON caller
to plain-text mode. A value takes the `--flag=value` form; `--param` also takes
the space-separated `--flag value` form, and `--json` takes only
`--json=<path>`. `--` ends the options: every word after it is an argument, even
one starting with `-`, and `--help`/`--version` after it are no short-circuit.

`--model` (with `--cost`) names the model to record that cost against, on
`gtd land` only. `--param` pins a process setting on `gtd start <name>` only. A
duplicate `--param` name, `--param` on bare `gtd start`, or `--cost`/`--model`
on a command they are not valid for are usage errors too — landing and starting
are different verbs.

### `gtd next`'s `Next:`/`next`

Both plain and `--json` output include a preview of where the pending changes
would take the process: gtd replays the workflow as if the working tree were
landed now and reports the step it would reach. Plain output prints a
`Next: → <step>` line (or `Next: (nothing would land)` when landing would commit
nothing); `--json`'s `next` key mirrors it as `{ target }`, or `null`. It is a
preview, not a landing: a guard can still turn the real `gtd land` away.

### `gtd next`'s `skills`

At an agent rest inside a `scope({ skills })`, `--json` carries `skills`: the
skill names, as an array of strings, the driver makes available to that turn. It
is absent at every other rest.

### Error envelope

**stdout is either the complete artifact or byte-empty — never a partial write
followed by an error.** Every command buffers everything it would print and
flushes that buffer to stdout exactly once, only after it succeeds; on any
failure the buffer is simply discarded, so stdout never carries a half-written
prompt/script alongside a message about why it stopped. `gtd workspace` is the
one exception worth knowing: it flushes its served-URL line immediately, before
blocking on `Ctrl-C`, since a flush-on-success would never otherwise fire.

Any invocation that carries `--json` (valid only for
`gtd next`/`gtd land`/`gtd strays` and the other commands whose help names it —
every other command usage-errors on it) reports a failure as a machine-readable
envelope on **stderr** — including the scope violation itself, so a driver that
always adds `--json` still gets a parseable envelope on every failure, not only
`gtd next`'s/`gtd land`'s own:

```json
{ "state": "error", "prompt": "<message>" }
```

This covers every failure mode, not just a command's own refusal (exit 1): a
**usage error** (an unknown flag, a missing argument, `gtd start nope`'s "no
workflow is named" — exit 2) and a **defect** (a layer throwing outside the
ordinary error channel — exit 1) both get the same envelope shape — there is no
failure path that reaches `--json` without one — but a usage error's exit code
is 2, never 1, so a driver can tell "you invoked gtd wrong" apart from "gtd
refused/broke" (see [Exit codes](#exit-codes)).

A human-readable `gtd: <message>` line is also always written to **stderr**,
right after the envelope — stdout carries neither one on a failing run. Config
warnings (`gtd: warning: …`) may precede the envelope. The error line carries
exactly one `gtd: ` prefix: a message already authored with its own
`gtd:`/`gtd <cmd>:` prefix is never doubled.

### Schema

Every JSON document gtd prints carries a top-level integer `schema`, currently
`1`: `gtd next --json` (every beat kind), `gtd land --json`,
`gtd drive status --json`, `gtd judge answer --json`, `gtd judge --json` (also
the string a beat carries in `judge`). The commands that write — `gtd start`,
`gtd abandon`, `gtd restore`, `gtd repin` and `gtd history fetch` — make their
git write themselves and, with `--json`, print `{ schema, outcome }`. Bare
`gtd start --json` is a bare array and carries none. `gtd base` and `gtd check`
take no `--json`.

- `schema` is bumped only when a field is removed or renamed.
- Adding a field never bumps it: a reader ignores keys it does not know.
- `schema` is not gtd's package version.

### Narration and remediation

Stderr carries four things beyond the `gtd: ` message line above: NARRATION,
gated by `--verbose`/`-v`, REMEDIATION, unconditional, a WARNING, which
`gtd history show` prints when a finished process was recorded by another gtd
version, and plain `gtd next`'s status header at a `prompt` rest. When it
refuses because of config drift or replay divergence, the warning is the last
line of the refusal message (and of the `--json` `prompt`) instead of its own
line.

`--verbose` (alias `-v`) turns on one line of commentary per in-process fact a
command's dispatch already computes — which rest resolved, and which
`gtd.config.ts` the config came from. Without it, none of this is printed;
stdout is never touched either way — narration is a stderr-only concern, exactly
like the error envelope above.

A failure's remediation detail is unconditional — it prints at every verbosity,
on the line(s) right after the `gtd: `-prefixed message, each indented two
spaces: a bad config key names the offending key and the file it came from, and
a corrupted ref names the ref.

### Non-interactive today

gtd is non-interactive: no readline, no `/dev/tty`, and no prompt call anywhere.
If interaction is ever added, it goes to `/dev/tty`, never stderr, and never
blocks — a question fails with a code when the tty cannot be opened rather than
hanging. The reason is the section above: stderr already has several occupants,
narration, remediation and warnings, and a question mixed into that stream would
deadlock a driver that never reads stderr.

## Driving a process

`gtd drive` runs a process. In the worktree it runs in, it runs each script
step, hands each agent step to the agent your `config` export names (default
`claude()`, see [Agent](./configuration.md#agent)), asks the judge at a judge
gate (see [Judge](./configuration.md#judge)), and lands every beat itself. It
stops when the process is idle, or at a gate that needs a person. At that gate
`p` proceeds, `e` opens the steering file and `q` quits;
`gtd drive proceed <commit>` and `gtd drive retry <commit>` do the same from
another terminal, and `gtd drive status` tells whether a driver runs. A
workspace supervisor starts `gtd drive` for you (see
[Workspace](./workspace.md)).

`gtd land` is the single-beat form: it records what the tree shows and makes the
commit itself. `gtd next --json` is not a protocol for your own loop: gtd reads
it for itself, and it carries no promise to users.

## Pinned processes

A process runs on its pin, `.gtd/process.gtdpin`, which its pin beat commits.
The `gtd` on `PATH` looks for that file in the worktree, or in HEAD once the
unpin beat has deleted it, and runs the command on the engine and workflow the
pin carries, in the same Node process: output, exit code and signal death are
the pin's. Editing `gtd.config.ts`, a module it imports, or upgrading gtd
mid-process changes nothing about the process. A command that reads the rest
notes the config files that differ from the pinned ones:

```
gtd: notice: the live config differs from the pinned one (lib/flow.ts); `gtd repin` to switch
```

These never run on the pin: `lsp`, `bundle`, `repin`, `help`, `version` and the
`history` commands. `gtd version` (and `-V`) adds the pin's version:
`<version> (this process is pinned to gtd <version>)`. `--verbose` narrates the
hand-over as `launcher: running the pin <path> (gtd <version>)`.

`--live`, accepted before any command, runs the `gtd` on `PATH` instead of the
pin. It replays the process under the live engine and config, so it may misread
the process.

`gtd repin` switches the process to the live engine and config for good — the
way out when its workflow needs a fix mid-process. It runs the pin beat again
and lands it as `gtd(check): gtd:pin → <step>` with a `Gtd-Pin: add` trailer;
the process rests where it was, on the new pin. When the live workflow no longer
replays the process, the repin continues from the divergence: its commit carries
a `Gtd-Anchor` naming the last commit the live workflow replays and names the
step it reached there, or `gtd:unpin` when the live flow ends there (see
[Episodes, replay and divergence](configuration.md#episodes-replay-and-divergence)).
It bundles into a temporary file first, so a failing `gtd bundle` leaves the old
pin in place.

The pin's first line is plain text, `gtdpin <format> gtd <version>`, followed by
one gzipped ES module. The format is 1. A pin in another format, or a file there
that is no pin, is refused with exit `1`, naming its format and the gtd that
made it: upgrade gtd. A process started before pins existed has none and runs on
the `gtd` on `PATH`.

## Leased processes

A lease gives a process to one leg, a driver on another machine. The lease
commit is `gtd(check): leg → <machine>` with the trailer
`Gtd-Leg: {"kind":"lease","id":"<leg>","machine":"<machine>"}`. The hand-back
closes it: `gtd(check): <machine> → leg` with `"kind":"handback"`. A leg writes
the hand-back at its rest; the box writes it when the person takes the leg back.
Leg ids and machine names use only letters, digits and `._@-`.

Neither commit is a step. `gtd next`, `gtd history branch` and
`gtd history show` list them, but the process rests where it would without them.
While a lease is open, `gtd next --json` carries `lease: { id, machine }`, and
`gtd drive` stops with exit `1` unless `GTD_LEG` names the leased leg. A
hand-back with no lease open or naming another leg or machine than the open
lease, or a second lease before the hand-back, is an error in the history: every
command that reads the process refuses it. A lease ends with its process, and a
leg that drove the process to its end may still write its hand-back right after
the closing commit, where it must name the lease that was open. gtd switches
back to your branch when the process ends; as the first commit after your own
commits there, a hand-back is not checked, since that branch does not hold the
process. A hand-back after the end belongs to no later process, and
`gtd history branch` does not list it.

### Driving a leg

On the leg's machine, one command runs the whole leg. The leg id is in
`GTD_LEG`, and the lease is already committed on the box:

```bash
GTD_LEG=<leg> gtd drive --box <url> --mirror <dir> --branch <b>
```

gtd fetches `gtd/<b>`, `<b>` and `refs/gtd/*` from the box's git URL into the
bare mirror `<dir>`, which it makes when it is missing. It adds a worktree of
`gtd/<b>` at `<dir>.legs/<leg>`, runs the process's pinned driver there and
removes the worktree when that driver ends. Work that is not committed at that
point is lost. The opening gate is not landed; `--proceed <commit>` and
`--retry <commit>` work as for any drive. While a leg drives `<b>` from this
mirror, a second one stops with exit `1` and touches nothing.

`<url>` may be an `ext::` URL, which reaches the box through a command: gtd
allows that transport in the mirror's git config. A `~/` at the start of
`<dir>`, `GTD_LEG_SKILLS` or `GTD_SUPERVISOR` is the home directory of the leg's
machine.

The driver pushes to the box after each landing, all refs or none. While the box
does not answer, it tries again without an end. When the box refuses the push,
the leg stops with exit `1` and writes nothing more: gtd never rewrites history,
so after the box writes a hand-back, every later push from the leg is refused.
At any other rest the driver commits the hand-back and pushes it:

| Exit | Meaning                                                          |
| ---- | ---------------------------------------------------------------- |
| 0    | handed back: the process has ended, or waits for a signal        |
| 1    | handed back after an error or a stall, or the box refused a push |
| 11   | handed back at a human gate                                      |

The box must accept a push to the branch its worktree has checked out:
`git config receive.denyCurrentBranch updateInstead` makes that worktree follow
the leg.

A leg needs no `gtd.config.ts` on its machine, and prints no notice about a
config that differs from the pinned one. When the workflow pins skills, set
`GTD_LEG_SKILLS` to a directory that holds the box's copies: `gtd.skills.json`,
and each skill in a folder named after its tree, as in the skill store.

When `GTD_LEG_STACK` is set, the leg brings the project's service stack up in
its worktree before the driver starts, and stops it when the driver ends. It is
JSON: `project`, and optionally `template` (a path in the kit), `setupTask` and
`teardownTask`. `GTD_KIT` is the kit's directory on this machine, absolute or
starting with `~/`. The supervisor sets both, see
[The stack of a leg](./workspace.md#the-stack-of-a-leg).

A pin made before gtd knew leases cannot drive a leased process: its replay
reads the lease commit as a step and diverges. Check the pin before you place a
leg away from the box.

## Every command

### `gtd next`

```
Usage: gtd next [options]

Print what should happen next in the process, changing nothing — safe to poll.

Plain output is for a person: a status header (the step, who acts, the pending
changes, where landing them would go), then the step's content. At a prompt the
header goes to stderr, so stdout is exactly the agent's input.

--json prints one JSON document for a driver: its kind (capture, message,
script, prompt, commit or stalled) says what to do, its content what to run or
show. --json=<path> prints one field of it; an unknown path is a usage error
(exit 2).

Options:
  --json[=<path>]     Print the JSON document, or with --json=<path> one field
                      of it (e.g. --json=kind): a scalar bare, a list one entry
                      per line, nothing for an absent field
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd drive`

```
Usage: gtd drive [action [commit]] [options]

Run the process in this worktree until it ends or reaches a gate that needs a
person. gtd runs each script and each agent turn itself and lands each beat; no
workspace and no supervisor are needed. It hands over to the process's pin, so a
fix to the driver reaches a running process only through `gtd repin`; a pin with
no driver is refused.

In a plain terminal the opening beat is landed. With --wait it is not: the
driver waits at the gate. --proceed <commit> lands the gate only when HEAD is
that commit, and --retry <commit> retries it. A process started with a parameter
set does not wait at the gate after its pin beat. At a gate: p proceeds, e opens
the steering file, s opens a shell, r reads the rest again, q quits; Ctrl+C
stops one step. A refused landing gets two fix turns; at a gate, the driver
shows the reasons and waits there. One driver runs for each worktree. Exit 0
only when the process is idle; quitting exits 130.

With --box, --mirror and --branch it drives as a leg: a leased process whose
worktree is on another machine, the box. GTD_LEG names the leg that holds the
lease. gtd fetches the process from the box into the mirror, drives it in a
worktree of its own and removes that worktree at the end. It pushes to the box
after each landing, tries again while the box does not answer, and stops when
the box refuses a push. It never waits at a gate: at any rest it commits and
pushes the hand-back and exits, with 11 at a human gate.

The agent is set with the `agent` key of the `config` export in gtd.config.ts;
without it, `claude()` runs.

  gtd drive proceed <commit>   proceed from the gate at that commit
  gtd drive retry <commit>     retry that gate
  gtd drive quit <commit>      stop the driver
  gtd drive status             0 when a driver runs here, 2 when none does

status --working exits 0 only while a step runs; status --json prints { phase,
commit }.

A one-shot command is refused (exit 1, with the reason) when HEAD is no longer
that commit or the driver is busy.

Options:
  --json[=<path>]     Print the JSON document, or with --json=<path> one field
                      of it (e.g. --json=kind): a scalar bare, a list one entry
                      per line, nothing for an absent field
  --wait              Wait at the gate for a key or a command instead of landing
                      the opening beat
  --proceed=<commit>  Land the opening gate only when HEAD is <commit>
  --retry=<commit>    Retry the opening gate only when HEAD is <commit>
  --box=<url>         Drive a leased process as a leg: the git URL of the box
  --mirror=<dir>      With --box: the project's bare mirror on this machine,
                      made when it is missing
  --branch=<b>        With --box: the user branch; the leg drives gtd/<b>
  --working           With status: exit 0 only while a step runs
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd land`

```
Usage: gtd land [options]

Record what the working tree now shows at the current step: a person's edit, an
agent's or a check's turn, or an empty attempt when an agent changed nothing.

Makes the commit itself and prints its outcome line. --json prints what it did:
whether the process settled or is idle, the step the process lands at, the
commit subject, and the recorded cost and model. A refusal exits 1.

Options:
  --json[=<path>]     Print the JSON document, or with --json=<path> one field
                      of it (e.g. --json=kind): a scalar bare, a list one entry
                      per line, nothing for an absent field
  --cost=<n>          Record the token cost of the invocation that just finished
                      on the commit
  --duration=<seconds>
                      Record how long the turn that just finished took, in
                      seconds, on the commit
  --model=<name>      With --cost: the model that cost was spent on — recorded
                      on the commit, nothing runs on it
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd triage`

```
Usage: gtd triage [label]

Run one headless agent turn with gtd's triage prompt: the agent reads the
process's history and log, may fix what is under .gtd/ and gtd's own commits,
and answers in a few lines: the cause, and what it changed. A last line REDRIVE
says a fresh drive should continue the process. <label> says what is stuck
(default: the label of `gtd next`).

Prints the answer. The agent is the one `gtd drive` runs. A failed turn, or a
turn that writes no answer, exits 1.

Options:
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd resolve`

```
Usage: gtd resolve [label]

Run one headless agent turn with gtd's resolve prompt: the agent rebases the
branch onto the remote default branch, resolves the conflicts, runs the tests
and commits; it never pushes. It answers in a few lines what it did, with a last
line RESOLVED when the branch is rebased and the tests pass. <label> says what
failed (default: the label of `gtd next`).

Prints the answer. The agent is the one `gtd drive` runs. A failed turn, or a
turn that writes no answer, exits 1.

Options:
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd start`

```
Usage: gtd start [name] [args...] [options]

Start a new process: make its first commit, which also commits whatever the
working tree holds. The process runs on the branch `gtd/<b>` (created, or reused
when nothing on it would be lost), never on `<b>`; a branch already named
`gtd/…` and a detached HEAD start in place.

<name> is a workflow the config exports. It takes no positional args; --param
pins one of its declared parameters.

With no <name>, list every workflow it can start. An unknown <name>, the wrong
number of args, or a --param the workflow does not declare is a usage error
(exit 2); a process already underway is a refusal (exit 1).

Options:
  --json[=<path>]     Print { schema, outcome }: what the command did. Bare,
                      print the list as a JSON array of { kind, name }
  --param <name>=<value>
                      Pin one of the workflow's declared parameters for the new
                      process (repeatable)
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd abandon`

```
Usage: gtd abandon [options]

Stop the process underway without finishing it. It moves HEAD back to the commit
the process started from, or to its last commit step, and keeps everything it
produced as uncommitted changes, switches back to `<b>` and deletes `gtd/<b>`;
it keeps the abandoned tip at `refs/gtd/history/<entry>` (pushed to
`historyRemote` when set). `gtd restore` undoes it. With no process underway it
does nothing.

Options:
  --json[=<path>]     Print { schema, outcome }: what the command did
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd restore`

```
Usage: gtd restore [options]

Bring back the process the last `gtd abandon` stopped: it puts that process's
last commit back, on a recreated `gtd/<b>` when the process ran on one. Refuses
on a dirty working tree, when nothing was abandoned, or when commits made since
would be lost.

Options:
  --json[=<path>]     Print { schema, outcome }: what the command did
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd repin`

```
Usage: gtd repin [options]

Switch the process underway to the live engine and workflow, the way out when
the workflow needs a fix mid-process: it runs the pin beat again, writing
`gtd bundle`'s output to .gtd/process.gtdpin and committing that file alone.
Always runs on the gtd on PATH, never on the pin. When the live workflow no
longer replays the process, the commit continues from the divergence: a
Gtd-Anchor trailer names the last commit it replays, the later commits stay as
files only, and the process rests at the step the live workflow reached there.
Refuses when no process is underway, when the next beat is a pin or unpin beat
already, when an unpinned process diverges, or when the live workflow would
continue at the default workflow's first step.

Options:
  --json[=<path>]     Print { schema, outcome }: what the command did
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd base`

```
Usage: gtd base

Print the commit a review diff should start from, bare: the `since` of the
resting step's review checklist, else the process's diff base. Writes nothing;
refuses when no process is underway.

Options:
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd strays`

```
Usage: gtd strays <range> [glob...] [options]

List the files changed in <range> (<base>..<tip>, an empty side is HEAD) that
match none of the globs. Globs are anchored at the repository root: * stays
within one path segment, ** crosses them, everything else is literal — quote
them in the shell.

Prints a sorted JSON array ([] when clean) and a summary on stderr; --verbose
adds one stray: line per path. Runs in any git repository, no process needed.
Exits 10 when strays were found, 1 on an unknown revision, 2 on a bad range.

Options:
  --json[=<path>]     Print one entry of the array (--json=0), nothing past its
                      end
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd history list`

```
Usage: gtd history list [options]

List the finished processes this clone keeps, newest first: entry, branch, tip,
date and subject. --json prints an array of { ref, entry, branch, tip, date,
subject }. Writes nothing; with none kept it suggests `gtd history fetch`.

Options:
  --json[=<path>]     Print the JSON document, or with --json=<path> one field
                      of it (e.g. --json=kind): a scalar bare, a list one entry
                      per line, nothing for an absent field
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd history branch`

```
Usage: gtd history branch [options]

List every process on the current branch, newest first: the one underway at
HEAD, and each one kept under refs/gtd/history that finished on this branch
(gtd/<b> counts as <b>) or that HEAD contains. Reads the commits as recorded,
without replaying them. --json prints { processes, total, byModel }: total and
byModel sum the recorded costs in dollars, byModel keyed by model ("unknown"
when none was recorded). Each process is { entry, finished, steps, total,
byModel }, its steps oldest first, each { hash, actor, from?, to, time, gap?,
costs, verdicts, approvedBy?, committed?, exit?, ticked, written, notes, todo?
}: time is the commit's ISO 8601 committer date, gap the seconds since the
previous step; costs lists { cost, model? }; verdicts lists { id, answer, p,
sentBack }, sentBack when the judged step had run before; approvedBy is the
approver's name; committed is { hash, subject? }, the commit a commit step made;
exit is a check's exit code; ticked, written and notes are the options a person
ticked, the text they wrote and the footnotes they added in .gtd/*.md; todo is
the text the entry commit added (first step only). Writes nothing.

Options:
  --json[=<path>]     Print the JSON document, or with --json=<path> one field
                      of it (e.g. --json=kind): a scalar bare, a list one entry
                      per line, nothing for an absent field
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd history show`

```
Usage: gtd history show <ref> [options]

Replay one finished process under today's config and print its steps, judge
verdicts, approvals and, at a commit step, the commit it made (short hash and
subject; --json adds committed: { hash, subject } to that step). <ref> is a full
ref, an entry hash or a unique prefix of one, or a branch name. Refuses when a
config file changed since; a different gtd version only warns. --json prints the
trail as one document. Writes nothing.

Options:
  --json[=<path>]     Print the JSON document, or with --json=<path> one field
                      of it (e.g. --json=kind): a scalar bare, a list one entry
                      per line, nothing for an absent field
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd history fetch`

```
Usage: gtd history fetch [remote] [options]

Fetch every finished process kept on <remote> (default: origin) and report how
many arrived.

Options:
  --json[=<path>]     Print { schema, outcome }: what the command did
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd workspace`

```
Usage: gtd workspace [options]

Run the supervisor of the workspace whose gtd.workspace.ts is innermost from the
current directory, or the one --config names, and serve its dashboard: every
worktree of every project, each with its worktree status. It is published
through `tailscale serve` by default, or bound directly with --host or --http.
Only one supervisor runs for a workspace: a second one exits 1 and prints the
pid and URL of the first. It runs until a signal ends it.

Options:
  --port=<n>          The tailscale serve port (default: the first free of 8443,
                      10000, 443), or with --host or --http the port to bind
                      (default: any free one)
  --host=<addr>       Bind this address directly instead of publishing through
                      tailscale serve
  --self-signed       Bind directly with a throwaway self-signed certificate
                      instead of the configured ui.cert/ui.key
  --http              Serve plain HTTP for a local TLS-terminating proxy; binds
                      127.0.0.1 unless a loopback --host is given
  --config=<path>     Use this gtd.workspace.ts instead of the innermost one
                      from the current directory
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd workspace new`

```
Usage: gtd workspace new <project> <text> [options]

Make a new worktree in the project <project> from <text>, as the dashboard's New
worktree does, and print its path. With `nameWorktree` in gtd.workspace.ts, the
hook names the branch and its description from <text>; without it, <text> is the
branch. The worktrees adapter creates the worktree and the project's services
start in it; services that do not start print a warning and leave the worktree.
Then `gtd start` in that path starts a process, and `gtd workspace proceed`
moves it on.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is
innermost from the current directory, or the one --config names, through a unix
socket only you may open. An unknown project, a refused name and a failed create
exit 1 with the reason; so does a supervisor that is not running.

Options:
  --config=<path>     Use this gtd.workspace.ts instead of the innermost one
                      from the current directory
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd workspace proceed`

```
Usage: gtd workspace proceed <worktree> <commit> [options]

Press Proceed on the worktree at the path <worktree>, as the dashboard does.
<commit> is the full HEAD commit you saw: gtd refuses when the worktree's HEAD
is now another commit, and else runs the driver's `proceed <commit>` in the
worktree. When no driver runs at a person's gate, gtd lands the gate at once.
The new drive starts when the drive limits allow it; until then the worktree
waits in the queue. --now starts the drive at once.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is
innermost from the current directory, or the one --config names, through a unix
socket only you may open. A refusal exits 1 with the reason; so does a
supervisor that is not running.

Options:
  --config=<path>     Use this gtd.workspace.ts instead of the innermost one
                      from the current directory
  --now               Start the drive at once, even when the drive limits would
                      queue it
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd workspace retry`

```
Usage: gtd workspace retry <worktree> <commit> [options]

Press Retry on the worktree at the path <worktree>, as the dashboard does.
<commit> is the full HEAD commit you saw: gtd refuses when the worktree's HEAD
is now another commit, and else runs the driver's `retry <commit>` in the
worktree. When no driver runs and the drive limits hold a new drive, the
worktree waits in the queue until a drive is free; --now starts the drive at
once.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is
innermost from the current directory, or the one --config names, through a unix
socket only you may open. A refusal exits 1 with the reason; so does a
supervisor that is not running.

Options:
  --config=<path>     Use this gtd.workspace.ts instead of the innermost one
                      from the current directory
  --now               Start the drive at once, even when the drive limits would
                      queue it
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd workspace note`

```
Usage: gtd workspace note <worktree> [message] [options]

Put <message> on the worktree at the path <worktree>, in place of its last note,
for example the outcome of a merge or a deploy. With --error the worktree status
becomes an error of kind note. With --notify the note is also sent as a
notification. --clear takes the note off and needs no message.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is
innermost from the current directory, or the one --config names, through a unix
socket only you may open. When no supervisor runs, the note waits in the
supervisor's state directory and applies when the supervisor starts. A path that
is no worktree exits 1.

Options:
  --config=<path>     Use this gtd.workspace.ts instead of the innermost one
                      from the current directory
  --error             Make it an error note: the worktree status becomes an
                      error of kind note
  --notify            Also send the note as a notification
  --clear             Take the worktree's note off
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd workspace pause`

```
Usage: gtd workspace pause [project [feed]] [options]

Pause dispatch in the workspace, in the project <project>, or for its feed
<feed>, as the dashboard's Inbox does: no item in that scope starts until
`gtd workspace resume` with the same words. An item a pause holds stays in the
Inbox. Drivers that run go on; with --wait the command returns once no driver
runs in that scope, for example before a deploy. Every driver counts: also one
of a process that is idle, in error or waits for a person, which can run for
days. The pause stays when the supervisor restarts.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is
innermost from the current directory, or the one --config names, through a unix
socket only you may open. An unknown project or feed exits 1; so does a
supervisor that is not running.

Options:
  --config=<path>     Use this gtd.workspace.ts instead of the innermost one
                      from the current directory
  --wait              Return once no driver runs in that scope
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd workspace resume`

```
Usage: gtd workspace resume [project [feed]] [options]

Take off the pause that `gtd workspace pause` with the same words put on, and
start the items it held that can start now. A pause of a wider scope still holds
them.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is
innermost from the current directory, or the one --config names, through a unix
socket only you may open. An unknown project or feed exits 1; so does a
supervisor that is not running.

Options:
  --config=<path>     Use this gtd.workspace.ts instead of the innermost one
                      from the current directory
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd workspace paused`

```
Usage: gtd workspace paused [options]

List every pause the running supervisor holds, one line each: workspace for the
workspace pause, <project> for a project, <project> <feed> for a feed, in that
order. A project or feed line pastes after `gtd workspace resume`. Nothing
paused prints nothing and exits 0. --json prints a bare array of { project?,
feed? }: {} is the workspace pause, [] means none. It changes nothing.

It reaches the running supervisor of the workspace whose gtd.workspace.ts is
innermost from the current directory, or the one --config names, through a unix
socket only you may open. It exits 1 when no supervisor runs, never 0 with an
empty list.

Options:
  --json[=<path>]     Print one entry of the array (--json=0), nothing past its
                      end
  --config=<path>     Use this gtd.workspace.ts instead of the innermost one
                      from the current directory
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd workspace status`

```
Usage: gtd workspace status [options]

Print every worktree of every project, one line each: project, branch, status,
workflow and the rest's label. Then one line for each feed whose last poll
failed. It changes nothing.

--json prints one JSON document instead:

  { "projects": [ { "id", "name", "space"?, "offline"?, "failure"?,
      "worktrees": [ { "path", "branch"?, "main", "status", "label",
        "message"?, "workflow"?, "state"?, "gate"?, "errorKind"?, "claim"?,
        "queued"?: { "position", "reason" } } ] } ],
    "feeds": [ { "feed", "project", "every", "failing"? } ],
    "paused": [ { "project"?, "feed"? } ] }

status is one of needsYou, working, error, idle, waiting and queued. space is
absent for a project on the box; offline is true while its space is offline, and
its worktrees are the last ones listed. gate is the gate kind, such as Review,
while the process rests at a gate. errorKind is one of stalled, crashed, driver
and note. message is the reason, such as why a process stalled. claim is the
<feed>/<key> of the item the worktree holds. paused is as
`gtd workspace paused --json` prints it. A field marked ? is absent when it does
not apply.

It reads the running supervisor of the workspace whose gtd.workspace.ts is
innermost from the current directory, or the one --config names, through a unix
socket only you may open. It exits 1 when no supervisor runs.

Options:
  --json[=<path>]     Print the status document, or with --json=<path> one field
                      of it (e.g. --json=paused)
  --config=<path>     Use this gtd.workspace.ts instead of the innermost one
                      from the current directory
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd workspace now`

```
Usage: gtd workspace now [options]

Show every worktree that needs you or is in error, across all projects, as the
dashboard's Now view does, and how many worktrees are working. The screen
redraws as statuses change. Up, down, j and k move the selection; Enter, or a
number key 1 to 9, brings the driver pane of that worktree to the front through
the terminal adapter. q or Ctrl-C quits.

--project, --workflow and --kind narrow the view as the dashboard's filter bar
does: each is repeatable and keeps a worktree that matches any of its values,
and together they keep a worktree that matches all of them. none matches a
worktree without a running process, which has no workflow and no kind.

It reads the running supervisor of the workspace whose gtd.workspace.ts is
innermost from the current directory, or the one --config names, through a unix
socket only you may open. It exits 1 when no supervisor is running or when stdin
or stdout is not a terminal.

Options:
  --config=<path>     Use this gtd.workspace.ts instead of the innermost one
                      from the current directory
  --project=<id>      Show only the worktrees of this project (repeatable)
  --workflow=<name>   Show only the worktrees whose process runs this workflow,
                      or none (repeatable)
  --kind=<kind>       Show only the worktrees whose workflow is of this kind, or
                      none (repeatable)
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd workspace serve`

```
Usage: gtd workspace serve

Serve the projects of one space of a workspace to its supervisor: the supervisor
runs `ssh <target> gtd workspace serve` for a space on a machine with
`machines.<name>.ssh`, the argv in `machines.<name>.command` (such as a tunnel
whose stdin and stdout reach this process) for one on a machine with `command`,
and `gtd workspace serve` as its own child process for one on the box. It reads
one JSON request per line on stdin and writes one reply or event per line on
stdout, and runs the worktrees, services and actions adapters and the reads of
gtd next, the branch history and the files of each worktree here, with this
machine's paths. It ends when stdin ends.

Options:
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd bundle`

```
Usage: gtd bundle

Print a pin to stdout: gtd's engine and the current workflow — gtd.config.ts,
every module it imports and every npm package they use — as one gzipped ES
module, after a plain-text header line `gtdpin <format> gtd <version>`. Git
diffs it as binary. Refuses a workflow gtd would refuse, and a package that
loads a native addon (.node), naming it. Writes nothing.

Options:
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd judge`

```
Usage: gtd judge [options]

Print the current step's pending judgment: the prepared state, its questions and
their criteria — the judge field `gtd next --json` carries. Writes nothing;
refuses when the step declares no judge.

Options:
  --json[=<path>]     Print the JSON document, or with --json=<path> one field
                      of it (e.g. --json=kind): a scalar bare, a list one entry
                      per line, nothing for an absent field
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd judge answer`

```
Usage: gtd judge answer [options]

Read a verdict from stdin — one { id, answer, p } entry per pending question —
and land it the way `gtd land` does: plain output is the outcome line, --json
prints what it did. Refuses when the step declares no judge; a verdict that is
not JSON, or names a question that was not asked, is a usage error (exit 2).

Options:
  --json[=<path>]     Print the JSON document, or with --json=<path> one field
                      of it (e.g. --json=kind): a scalar bare, a list one entry
                      per line, nothing for an absent field
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd signal`

```
Usage: gtd signal <worktree> <kind> [options]

Deliver a signal of <kind> to the process resting at a wait step in <worktree>:
write it to .gtd/SIGNAL.json, where the driver lands it as the wait step's turn.
It delivers only when the process rests at a wait that accepts <kind> and the
signal's fingerprint differs from the one last delivered to that wait; else it
writes nothing and exits 1 (a repeat of the last signal exits 0). --data names a
JSON file for the signal's data. --fingerprint replaces the default, a hash of
the kind and the data. The workspace's supervisor, the dashboard and a person
all deliver this way.

Options:
  --data=<file>       A JSON file holding the signal's data
  --fingerprint=<value>
                      Identify the signal by this instead of a hash of its kind
                      and data
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd check`

```
Usage: gtd check <file> [options]

Read <file> as widgets and print each structural finding on a line of its own;
exits 1 when there are any, or when <file> does not exist. --write first
rewrites <file> in its canonical form. Reads no workflow and runs from any
directory — gtd calls it when it lands a steering file.

Options:
  --write             Rewrite <file> in its canonical form before checking it
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd skills install`

```
Usage: gtd skills install

Fetch each skill that gtd.skills.json, next to gtd.config.ts, pins into the
skill store ($XDG_CACHE_HOME/gtd/skills, else ~/.cache/gtd/skills), one folder
per tree. A skill already in the store is skipped. A fetched tree that does not
match its pin fails the command, names the skill and installs nothing for it.
`gtd drive` copies the pinned skills from the store into the worktree's
.claude/skills before each agent turn.

Options:
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd skills check`

```
Usage: gtd skills check [worktree]

Compare the skill store, and with <worktree> that worktree's .claude/skills,
with gtd.skills.json, and report a copy of a pinned skill in ~/.claude/skills,
which would shadow it. Makes no network call. Exits 1 and names the skill when
one is missing, differs from its pin or is shadowed.

Options:
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd lsp`

```
Usage: gtd lsp

Start the language server for .gtd/ steering files on stdio.

Options:
  -v, --verbose       Narrate on stderr what gtd resolved
```

### `gtd help`

```
Usage: gtd help [command]

Print gtd's overview, or with <command> that command's own help.
```

### `gtd version`

```
Usage: gtd version

Print gtd's version, and the version of a pinned process's gtd.
```
