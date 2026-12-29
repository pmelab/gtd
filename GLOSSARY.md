# gtd

gtd reads a repository's git history, replays a workflow over it, and prints
what should happen next for whatever driver you point at it. The workflow lives
in commits and files, never in chat scrollback.

## Language

### Fundamentals

**Workflow**: A named [flow](#flow) that a repository offers to start. Given
what a process has already committed, it decides which [step](#step) comes next.
gtd ships none: every workflow is written in the repository that uses it.
_Avoid_: state machine, pipeline, config

**Step**: One place a process can rest, where one [actor](#actor) is expected to
act. A commit lands at a step by name, so [history](#history) reads as a
sequence of steps. The name is derived from the enclosing function, the
[scope](#scope) and the call order, never written out; a **label** is the name
people read. _Avoid_: state, node, phase

**History**: The first-parent commits of a process's branch. The only state gtd
has: everything it knows about a process, it reads back from here. _Avoid_:
state file, log

**Replay**: How gtd finds the [rest](#rest): run the flow again from its start,
answering each step from the next commit in [history](#history), until a step
has no commit left. Every command replays, so flow code must be pure. _Avoid_:
fold, resume, reconstruct

**Driver**: The loop that runs a process: it runs each script and each agent
turn, and lands the result. gtd ships it as `gtd drive`, and it is part of the
[pin](#pin). _Avoid_: harness, runner, client

**Agent adapter**: The driver's link to one agent product: it runs one agent
turn and reports how it ended. gtd bundles one for Claude Code. _Avoid_: agent
command, provider (a judge's)

**Content kind**: What a step hands over when a process rests there: a
[message](#message), a [script](#script) or a [prompt](#prompt).

**Message**: Text for a person. The driver shows it and stops, because only a
human can move the process on.

**Script**: A shell script the driver runs as the turn itself — a run step's
command.

**Prompt**: Text for an agent, with the [conversation](#conversation) and
[validator](#validator) that go with it. The driver hands it to the agent and
lands what the agent left in the tree. _Avoid_: task, instruction

**Beat kind**: What a driver is told to do at a rest — the content kind, unless
the tree or history overrides it: `capture`, `message`, `script`, `prompt`,
`commit` or `stalled`. Every rest resolves to exactly one, and the set is
closed.

**Capture**: The beat kind of a [message](#message) rest on a dirty tree: the
person may already have acted. `gtd drive` lands at once only when the change
touches the gate's steering file (at a wait step: the delivered signal); any
other change waits for a person to proceed. Making the commit is
[landing](#land), never capturing.

**Stall**: The beat kind of a rest that dispatching again cannot move on — a
[commit step](#commit-step) whose user branch has moved. The driver stops until
a person acts. Derived from history, never stored.

**Judgment**: The questions a judge step asks about a turn. A **verdict**
answers them, from a model or a person. A judge step rests as a message, never
as a prompt. _Avoid_: prompt, review

### Engine

**Default workflow**: The workflow an ordinary start (no `gtd start`) runs — the
config's required `default` export, which may be a plain flow. It goes by the
named export it also is, else `default`, and is not startable as
`gtd start default`.

**gtd.config.ts**: The TypeScript module a workflow lives in — the innermost one
walking up from the current directory, never merged. Code gtd evaluates on every
command that resolves workflow state, so it carries the same trust as any other
script in the repository. The only repository config. _Avoid_: workflow file,
workflow config, rc file

**Pin**: gtd's engine and one workflow — its config, every module it imports and
every npm package they use — as one gzipped ES module, after a plain-text header
line naming the pin format and the gtd version. `gtd bundle` prints it; gtd
never writes it. A process's pin is the one committed at `.gtd/process.gtdpin`,
by its [pin beat](#pin-beat). _Avoid_: snapshot, freeze, frozen engine,
lockfile, bundle (for the file)

**Hand-over**: The `gtd` on `PATH` running a command on the process's pin
instead of itself, in the same Node process — unless the command is one the pin
does not run or `--live` asks for this gtd. _Avoid_: delegation, proxy, shim

**Pin beat**: A process's first beat after it starts — a `script` beat at actor
`check` resting at `gtd:pin`, marked `pin: "add"`, whose script writes
`gtd bundle`'s output to `.gtd/process.gtdpin`; its landing commits that file
alone, with a `Gtd-Pin` trailer. Never a turn. `gtd repin` runs it again
mid-process, from the live engine and config, with an [anchor](#anchor) when the
live workflow diverges. _Avoid_: snapshot, freeze, frozen engine

**Unpin beat**: A process's last beat, once its flow has ended — a `script` beat
resting at `gtd:unpin`, marked `pin: "remove"` that deletes
`.gtd/process.gtdpin`; its landing is the commit that closes the process. Never
a turn. _Avoid_: thaw, unfreeze

**Config export**: `gtd.config.ts`'s reserved `config` export, built with
`defineConfig` — the repository settings a workflow does not own: the
[agent adapter](#agent-adapter) and the history remote. Web settings (`ui`) live
in `gtd.workspace.ts`. _Avoid_: `.gtdrc` (removed), rc config

**Feature flag**: An env-only boolean, `GTD_FLAG_<NAME>`, a flag gtd knows; an
unknown `GTD_FLAG_*` is ignored; no-promise tier. Distinct from a parameter or
an environment variable — except a workflow's own release flag, a `flag_<name>`
parameter that `GTD_FLAG_<NAME>` pins at process start.

**Flow**: An async function that awaits [steps](#step) — plain code, branching
over what the last step left in the tree. The workflow's one kind of logic.
_Avoid_: machine, state table, graph

**Workflow module**: A TypeScript module in which every export but `config` is a
workflow named by its export; an export that is not a function fails the load.
Code a workflow reuses lives in modules it imports. A workflow's
[parameters](#parameter) and [environment variables](#environment-variable) are
its **workflow options** — `workflow(flow, options)` — never file-level exports.
_Avoid_: machine, sub-workflow, fragment, helper export, workflow factory and
`defineWorkflow` (removed)

**Actor**: Who is expected to act at a step — `agent`, `human`, `check` (a run
step, executed by the driver), `judge`, `signal` (a [wait step](#wait-step),
`Awaits: signal`) or `commit` (a [commit step](#commit-step)). _Avoid_: role,
party, runner

**Wait step**: A step where a process rests until a [signal](#signal) it accepts
arrives. `wait(name, { kinds, timeout? })` resolves to that signal.

**Signal**: News a [feed](#feed) delivers to one resting process, which
continues it. An item starts a process; a signal continues one. _Avoid_: event,
feedback, wake

**Outcome line**: The human-facing line gtd prints for what it just landed — a
transition, a landing at the same step, an abandon, a restore. _Avoid_: report,
log line

**Rest**: Where a process currently waits, fully resolved — the step plus its
content and its [conversation](#conversation). What `gtd next` prints. _Avoid_:
current state, position

**Process**: One pass through a workflow, from its first step to the flow's end
or an abandonment. It does not return to where it started. _Avoid_: cycle, run,
session

**Process branch**: The branch `gtd/<b>` a process runs on, beside the user's
branch `<b>`. Its first-parent history is the process's history. Each
[commit step](#commit-step)'s commit is a parent of the process branch, so the
process branch holds the link to every such commit and `<b>` holds no link back.
_Avoid_: background branch, shadow branch

**Episode**: The commits one run of the flow answers — first-parent history
since the episode began. It ends when the flow returns; the next begins at the
flow's first step on an ordinary start. _Avoid_: session, run

**Divergence**: History that no longer replays — a commit naming a step the
current workflow does not reach there. gtd refuses loudly and points at
`gtd abandon`, and at `gtd repin` for a pinned process, which continues from it
through an [anchor](#anchor). _Avoid_: drift, stale state, migration

**Anchor**: A repin's `Gtd-Anchor` trailer, naming the last commit the new
workflow replays. The commits after it stay as files only, never step answers,
and the process rests at the step the new workflow reached there, on HEAD's tree
— or ends, when the flow ended there. _Avoid_: migration, rebase, checkpoint

**History format**: The version of everything replay reads back out of git —
subject, `Gtd-*` trailers, committed steering files, the retained tip, a commit
step landing's second parent — written as `Gtd-Format: <n>` on every gtd commit,
1 when absent. A history in a format gtd does not read is refused as such, never
as divergence. Independent of the package version. _Avoid_: schema version, gtd
version

**Flows protocol**: The version of the replay context a workflow's copy of
`@pmelab/gtd/flows` and the running gtd share. A mismatch is refused as such,
naming which side to upgrade. Independent of the package version. _Avoid_: API
version, facade version

**Turn**: What an actor actually did — the work sitting in the tree, landed as
one commit. _Avoid_: action, move

**Attempt**: A landed turn that its step's [validator](#validator) rejected. The
same actor tries again at `<step>#<n>`, so every failed attempt stays in
history.

**Land**: Recording what an actor did — gtd decides what the turn was and writes
it to git. The verb for the third move of a [beat](#beat). Actorless: which
actor a landing is attributed to is derived from the resting step, never passed
in. _Avoid_: step actor, commit, capture the turn

**Beat**: One read of `gtd next --json` and whatever it demands — nothing (a
`message` or `stalled` beat halts the loop), an immediate land (`capture`), or
an execution followed by a land (`script`/`prompt`). _Avoid_: iteration, tick,
cycle

**Beat document**: `gtd next --json`'s output — one self-describing JSON line
per beat: [`schema`](#schema), `kind`, `content`, `log`, and — on a `prompt`
beat only — `session` (`{id, resume}`, derived) and the embedded `validate`
script. The driver's whole read surface. _Avoid_: next payload, dispatch
document

**Schema**: The integer every JSON document a driver reads leads with — a beat
document, `gtd land --json`, the judge documents. Bumped only when a field is
removed or renamed, never for an added one. Not the
[history format](#history-format) and not the package version. _Avoid_: wire
version, protocol version

**Refusal**: A landing the engine rejects before anything is recorded, because
it breaks one of gtd's own rules — such as a landing at the default workflow's
first step. Flow code never refuses; it validates. _Avoid_: `refuse()` (removed)

**Settled**: A landing with nothing left to do — a clean run whose replay leads
straight back to the same step, so re-running it cannot change anything.
Reported as `settled: true` by `gtd land --json` so a loop exits rather than
spins. _Avoid_: done, finished, idle

**Gate**: A human step — the process rests there until a person acts. Every
landing completes it, unless its [validator](#validator) rejects the turn.
_Avoid_: checkpoint, approval, the bare "the gate"

**Check**: Two things, never the bare word: a **check step** — a `run()` step,
whose actor is `check` (the driver runs its script); and `gtd check`, which
checks one steering file's widgets and reads no workflow. Flow code testing a
landed turn is a [validator](#validator), not a check. _Avoid_: "check" alone

**Validator**: A function a step runs on each landed turn, for agents and people
alike. It returns nothing (the step completes), errors (the actor tries again at
`<step>#<n>`), or a stop (the step resolves with the errors and the flow
decides). _Avoid_: guard, `refuse()`, check

**Steering file**: A file a step declares via `file`: an ordered list of
[widgets](#widget), and the only channel between agent and human: the agent
writes widgets; the human answers them, edits the file directly, or adds
[annotations](#annotation). Every steering file has the same one format; gtd
validates it, never a repository. A [steering schema](#steering-schema) narrows
which widgets go where. _Avoid_: state file, gate file, doc, mode, steering
format, declared format, document type

**Widget**: One typed unit of a steering file that the agent places and the
human reads or answers: review checklist, single select, multi select, boolean,
or static content. A heading of any level marked with its kind's emoji starts an
input widget; the prose between that heading and its input is the widget's
**description**. Everything else is static content. The answer lives in the
widget's own markdown, never beside it. A single select and a review checklist
must be answered in full unless the human annotated the file. _Avoid_: block,
control, component, field, id

**Steering schema**: The structure a step declares for its steering file: fixed
sections matched by heading text, repeated parts, and the widget kinds each part
takes. gtd checks every agent and human turn against it, shows it in the prompt
and on the gate page, and reads the file back through it. _Avoid_: format,
template, declared format

**Steering step**: An agent step that declares a steering file. Its turn writes
that file and nothing else — it never implements — and the file is the only
thing it says to the human. _Avoid_: planning step, doc step

**Annotation**: A footnote the human attaches to any paragraph or widget of a
steering file. The next steering step integrates it into the document and
removes it; it is never answered in place. _Avoid_: thread, comment, note

**Commit step**: A `commit()` step, actor `commit`, beat kind `commit`: one
commit on the user's branch `<b>` carrying the process's tree minus `.gtd/` and
the workflow's message, made while the process keeps every turn on `gtd/<b>`.
Nothing executes; the driver lands at once. gtd never rewrites history — the
commit is a new commit, and the turns stay reachable through the process's
history ref. The commit leaves no [trace](#trace). _Avoid_: ship, squash (no
commit is rewritten), merge, release

**Trace**: Anything gtd leaves where someone other than the user would see it —
a commit, trailer or file on the user's branch, a pushed ref, a pull request.
gtd leaves none unless the workflow asks for it. _Avoid_: footprint, marker

**Scope**: A named block of flow code that hands the block its steps, prefixes
their names, and owns one [conversation](#conversation) with one model, system
prompt and skill list. An agent step exists only inside a scope. _Avoid_: group,
namespace, context

**Conversation**: The agent turns of one scope, which resume one agent session.
_Avoid_: memory scope, session, context window

**Session id**: The agent CLI's own conversation handle — DERIVED from a
conversation's key (a `uuidv5` hash), never stored anywhere, so the same
scope-run always re-derives the same id (`gtd next --json`'s
`session.id`/`session.resume`) and a driver can resume the same agent
conversation across turns in one scope. The one place "session" is the right
word — the _Avoid_ on **Conversation** stands.

**Review base**: The commit a review is measured against — the `since` of the
review checklist in the resting step's steering schema, falling back to the
[process base](#process-base). What `gtd base` prints.

**Process base**: The commit a process's diff is measured from — `start()` in
flow code: HEAD when the process started. A workflow that diffs against
something else, such as a merge-base, computes that commit in a run step.

**Review rules**: What makes a review complete — each 🔍 pointer lies in the
change since the review base, every changed range is listed. A review checklist
in a steering schema declares them, and gtd checks them.

**Base**: Never alone — say [review base](#review-base) or
[process base](#process-base). A review checklist's `since` sets the first, the
process start the second.

**Retained history**: A rewound process's turn-by-turn commits, kept behind a
ref so `gtd restore` can bring them back — written only when `gtd abandon`
rewinds an in-flight process. _Avoid_ for a finished process: see
[process history](#process-history).

**Process history**: A finished process's turns, kept at
`refs/gtd/history/<entry>` by the landing that ends it. Read with `gtd history`;
distinct from [retained history](#retained-history), which `gtd restore`
consumes.

**Parameter**: A flat string value flow code reads as `params` and may branch on
— the workflow's default, then `--param` on `gtd start`, then `GTD_<NAME>`.
Every parameter can be overridden at start. Resolved once at process start and
recorded in the process's first commit; a later edit does not reach the running
process. A value a start cannot override is code, not a parameter. gtd blesses
no names. _Avoid_: process setting, setting, var, option

**Environment variable**: A flat string value that changes only how a step runs
on this machine — the workflow's `env` default, then `GTD_<NAME>`. Flow code
names it but never reads it: a script reads the shell variable `GTD_<NAME>`, a
prompt says `{{env.<name>}}`, and the driver fills both in. Never recorded, so
it may hold a secret. _Avoid_: environment setting, `envSettings` (removed)

**Run log**: The output of one run step — stdout and stderr merged in order,
UTF-8, without colour codes — committed with the step's landing at
`.gtd/run/<step>#<n>.log` and removed from the tree right after. The step
resolves to it with the exit code. _Avoid_: report file, output file

**Chunk**: One review checklist widget: a coherent group of changes, with a
title, a sentence on what it changes and why, and its hunk pointers.

**Hunk**: One `- [ ] ./path/to/file.ts#42-70` pointer inside a chunk — a place
to look, and a box a reviewer ticks.

### Workspace

**Workspace**: A directory of [projects](#project) that one dashboard covers,
marked by a `gtd.workspace.ts` at its root. _Avoid_: bench, workbench, fleet

**Project**: One repository in a workspace, with all its worktrees. Its id is
what the worktrees [adapter](#adapter) reports. _Avoid_: repo (in the
dashboard), site

**Supervisor**: The one long-running `gtd workspace` process of a workspace. It
reads every worktree, serves the dashboard and the gate pages, and dispatches.
It decides nothing about a process. _Avoid_: daemon, server, orchestrator

**Machine**: A computer that runs legs, as `machines` names it, and may hold
spaces. The box is the one the supervisor runs on: the machine `box` names, else
the first one without `ssh` or `command`. Another machine may hold no space and
run only the legs placed on it. _Avoid_: node, remote, server, runner

**Space**: A named group of projects that one space process serves, on the
machine it names, as `spaces` names it. Several spaces may share a machine. The
projects without a space belong to a space on the box. _Avoid_: host (in gtd,
only a rex server is one), machine (a space is not one), node

**Space process**: The one `gtd workspace serve` process that serves a space's
projects to the supervisor: a child process of the supervisor on the box, over
ssh or the machine's `command` elsewhere. A space is online while its space
process answers. _Avoid_: host process, agent, daemon, proxy

**Leg**: One driver of one process on one machine, from a wake (dispatch, a
signal, a Proceed) to the next rest that needs no driver (a human gate, a wait,
idle, an error), where it hands back to the box. _Avoid_: remote drive, job, run

**Lease**: The commit in a process's history that names the one leg allowed to
drive the process, until a hand-back commit follows it. _Avoid_: lock, claim (an
item held by a worktree)

**Hand-back**: The end of a leg: the commit after its lease that gives the
process back to the box, written by the leg at its rest or on the box when the
person takes the leg back. _Avoid_: release, return

**Capability**: Something a machine offers that a leg may need, such as `xcode`
or `ios-device`. A machine's own name is one too. _Avoid_: tag, label, feature

**Need**: A capability that every leg of a project's processes, or of one
workflow's processes, requires. A leg runs only on a machine that has all its
needs. _Avoid_: constraint, requirement, affinity

**Gate page**: The web page where a person reads and answers the steering file
of a worktree that rests at a [gate](#gate), and presses Proceed. Only the
supervisor serves gate pages, one for every worktree. _Avoid_: gate UI, gate
process, `gtd ui` (removed), the bare "the gate" (that is the step)

**Adapter**: The workspace's link to one outside tool: terminal, services,
worktrees, actions or notifications. Each has a bundled default that a workspace
can replace. _Avoid_: plugin, provider, backend

**Device**: One browser, or one installed dashboard app, that opted in to Web
Push notifications from a workspace, with the notification kinds it chose.
_Avoid_: client, subscriber, endpoint (the push service's address of a device)

**Worktree status**: What a worktree needs, as the dashboard shows it: needs
you, working, error or idle. Derived from `gtd next` and the driver's OSC
record. _Avoid_: row, card, tile

**Action**: A command a person can run on a worktree from the dashboard, with
fields to fill in. Start actions begin work in an idle worktree. _Avoid_: task
(in the dashboard), button, command

**Feed**: Workspace code that looks at a source (a board, a tracker, open pull
requests) on a schedule and returns the [items](#item) that match now and the
[signals](#signal) for the processes that wait. Leaving out work that is
blocked, in progress or done is the feed's job. _Avoid_: trigger, rule, watcher,
poller

**Item**: One piece of work a feed found: its key, the workflow that does it and
the [parameters](#parameter) that workflow starts with. _Avoid_: queue item,
ticket, job

**Item key**: The name of an item, unique in its feed and stable while the
source lists the work, such as a ticket id. With the feed's name it identifies
the item. _Avoid_: item id

**Claim**: The mark on a worktree's branch that names the item the worktree
holds. An item is claimed while a worktree exists on a branch that carries its
claim; an unclaimed item that its feed still returns starts. Only removing the
worktree releases a claim. _Avoid_: consumed, started, lock

**Inbox**: The items that the latest polls return and that no worktree claims.
_Avoid_: queue, backlog

**Tag**: A word a feed puts on an item, such as `bug` or `review`, for
[priority rules](#priority-rule) to match. _Avoid_: label, type, category

**Priority rule**: An entry of the workspace's ordered priority list that
matches items by project, feed or tag. The first rule an item matches sets its
rank. _Avoid_: weight, score

**Dispatch**: Starting an item: making or choosing its worktree, putting the
item's claim on its branch and starting its workflow with the item's parameters,
within the limits and pauses. _Avoid_: launch, schedule

**Restart**: Removing a worktree, its changes included, so that its item starts
again from the source. _Avoid_: retry, reset

**Drive**: A worktree whose driver is known to run at an agent or check step, or
where an item is starting. A process that is idle, in error, at a human gate or
waiting for a signal holds no drive. The limits `maxDrives` and `wip` count
drives. _Avoid_: slot, run, job

**Note**: A message that workspace code puts on a worktree, for things gtd does
not track itself, such as an open pull request or a failed deploy. An **error
note** turns the worktree status to error. _Avoid_: mark, event, label, flag

**Job**: Workspace code that gtd runs on a schedule and that starts no work,
such as a deploy after a merge. _Avoid_: cron, task, feed

**Notice**: Something a [job](#job) found that a person must look at, with a
title, a link and a reason. It shows on the dashboard while the job returns it.
_Avoid_: alert, warning, finding

**Reaction**: Workspace code that runs when a worktree status changes, for
example to try a fix when it turns to error. _Avoid_: hook, handler, listener

**Integrated**: Said of a worktree whose branch has commits of its own, all of
them already on the default branch. _Avoid_: merged, done

**Cleanup**: When a process ends, gtd removes the worktree it owns for that
process and its branch, whatever the branch's merge state, and closes the tabs
it opened for it. A worktree with uncommitted changes is kept and gets an error
note. _Avoid_: sweep, clean

**Owned worktree**: A worktree that gtd made, or that its caller marked as gtd's
when it made it. Only an owned worktree is removed by cleanup. _Avoid_: managed
