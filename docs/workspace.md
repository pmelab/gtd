# Workspace

`gtd workspace` runs one dashboard and supervisor over all the projects of a
workspace. It shows the status of every worktree of every project, serves each
worktree's gate page, starts `gtd drive` in a terminal pane of each worktree,
and dispatches the work that your feeds find. The agent that `gtd drive` runs is
the `agent` key of the `config` export in `gtd.config.ts` (see
[Agent](./configuration.md#agent)).

The supervisor runs no turn and makes no commit itself: `gtd drive` and your
actions do that.

## Running it

```sh
gtd workspace
```

Start it from the workspace root, or from any directory below it, under the
process manager you use (pitchfork, systemd, tmux). gtd ships no service unit.
Only one supervisor can run for a workspace. A second one exits 1 and prints the
pid and URL of the first. A signal (`SIGTERM`, `SIGINT`) stops it and closes the
server.

The dashboard and the gate pages are published through `tailscale serve` by
default, on the tailnet interface when serve is not available, or with `--http`
on loopback behind your own proxy. `--host` binds an address directly, `--port`
chooses the port, `--self-signed` uses a throwaway certificate.

### Commands for your scripts

| Command                                                        | See                                         |
| -------------------------------------------------------------- | ------------------------------------------- |
| `gtd workspace new <project> <text>`                           | [New worktree](#new-worktree-and-remove)    |
| `gtd workspace proceed <worktree> <commit>`                    | [Proceed and Retry](#proceed-and-retry)     |
| `gtd workspace retry <worktree> <commit>`                      | [Proceed and Retry](#proceed-and-retry)     |
| `gtd workspace note <worktree> [message] [--error] [--notify]` | [Notes](#notes)                             |
| `gtd workspace note <worktree> --clear`                        | [Notes](#notes)                             |
| `gtd workspace pause [project [feed]] [--wait]`                | [Pause](#pause)                             |
| `gtd workspace resume [project [feed]]`                        | [Pause](#pause)                             |
| `gtd workspace paused [--json]`                                | [Pause](#pause)                             |
| `gtd workspace now`                                            | [Now in the terminal](#now-in-the-terminal) |
| `gtd workspace serve`                                          | [Spaces](#spaces)                           |

Each, but `gtd workspace serve`, finds the workspace like `gtd workspace` does,
or uses the `gtd.workspace.ts` that `--config <path>` names, and reaches the
running supervisor through its socket (see [Security](#security)). The
[CLI reference](./cli.md#gtd-workspace) lists their options.

## Dashboard

The dashboard has three views:

- **Now**: only the worktrees that need you and the worktrees in error, across
  all projects. Each card opens the worktree's detail, where Proceed or Retry is
  (see [Proceed and Retry](#proceed-and-retry)). The worktrees that work fold
  into one line each, under "N working".
- **Projects**: every worktree, grouped by project, with its status, its label
  and the reason of a refused press.

Beside its title, each worktree with a running process shows a badge with the
workflow the process was started with, in the lists and in the header of its
detail. An idle worktree shows none. See [`workflows`](#workspace). The worktree
detail shows its services and the workflow's `kind`, when it has one.

- **Inbox**: the items no worktree claims yet (see [Inbox](#inbox)).

Banners above each view show problems with the workspace itself.

Now, Projects and Inbox are each a full screen, switched by the view bar, and
each has its own address: `?view=projects`, `?view=inbox`, none for Now. In
Projects every project is a group with a header that collapses and expands its
worktrees. A project starts expanded only when one of its worktrees needs you or
is in error; the collapsed header counts those worktrees. A reload resets this.

### Filter bar

Above Now and Projects, a filter bar has a drop-down for each of **space**,
**project**, **workflow** and **kind** (see [`workflows`](#workspace)), in one
row. The space drop-down lists every space of `spaces` and matches the worktrees
of the projects on it; its **none** value matches the projects without a space.
Without `spaces` there is no space drop-down. Each value shows how many
worktrees it matches under the values picked in the other drop-downs. A
drop-down picks one value, or **All** for no filter; the drop-downs together
keep a worktree that matches all of them. A worktree without a running process
has no workflow and no kind: the **none** value of the workflow and kind
drop-downs matches it. Projects shows only the projects with a matched worktree.
**Clear filters** removes every filter at once.

The filter is in the address, so a bookmark or a reload shows the same view:
`?space=<name>`, `?project=<id>`, `?workflow=<name>` and `?kind=<kind>`, `none`
for the none value. For example `?project=portal&kind=review`. An address may
repeat a parameter, such as `?kind=review&kind=none`: the view then keeps a
worktree that matches any of them, and the drop-down shows "2 selected". A
filter stays set when you switch between Now, Projects and Inbox.

A tap on a worktree opens its detail as a screen of its own, at `?worktree=` its
path (the link a notification carries). Close returns to the view it was opened
from, or to Now when it was opened from a link. The detail has three tabs, at
the bottom:

- **Gate**: the worktree's [gate page](#gate-pages), shown without its own
  header and scrolling with the detail. It is enabled only while the process
  rests on a person; otherwise it is disabled and Actions shows "No human gate
  right now". The detail opens on Gate when it is enabled, else on Actions. A
  worktree that reaches a gate while its detail is open enables Gate and keeps
  Actions selected; passing the gate while Gate is selected switches to Actions.
  The detail header, on every tab, names the gate kind and, for a review, the
  review base, and links to the gate page in a tab of its own.
- **Actions**: the actions offered in the worktree status now, with their fields
  (see [`actions`](#actions)), and gtd's own
  [Triage and Resolve](#triage-and-resolve). Run starts the chosen one as a
  child process of the supervisor and shows its exit; Triage and Resolve show
  their answer too.
- **Retrospective**: every process on the worktree's branch, newest first, read
  from git: each step's actor, states, time and gap, what each agent turn cost,
  judge verdicts, check exit codes and what a person ticked or wrote. Free-text
  edits outside the steering widgets are not shown.

## Now in the terminal

`gtd workspace now` shows the dashboard's Now view in the terminal: the
worktrees that need you or are in error, then those waiting for a slot (queued
presses, in queue order, with the reason), then a count of those that work. It
redraws as statuses change. Up, down, `j` and `k` select a row; Enter, or `1` to
`9`, calls the terminal adapter's `focus(handle)` with the driver pane of that
worktree. Without `focus`, or without a pane, it shows the handle and the
worktree path instead. `q` quits.

`--project <id>`, `--workflow <name>` and `--kind <kind>` filter the view as the
dashboard's [filter bar](#filter-bar) does, such as
`gtd workspace now --kind review --kind none`.

## `gtd.workspace.ts`

The supervisor uses the innermost `gtd.workspace.ts` from the current directory,
or the file given with `--config <path>`. The directory of that file is the
workspace root.

> **Trust.** `gtd.workspace.ts` is code that the supervisor runs in its own
> process. Give it the same trust as any script in your workspace. There is no
> sandbox.

```ts
import { defineWorkspace } from "@pmelab/gtd/workspace"

export const workspace = defineWorkspace({
  machines: { mbp: { ssh: "me@mbp", rex: "tcp://mbp:7400", maxDrives: 2 } },
  spaces: { laptop: { machine: "mbp", roots: ["~/code/*/main"] } },
  projects: { portal: { name: "Portal", space: "laptop" } },
  ui: { port: 8443, users: ["me@example.com"] },
})
```

Every type the file, a feed, a reaction or an adapter can name is in
[`src/workspace/api.ts`](https://github.com/pmelab/gtd/blob/main/src/workspace/api.ts),
with its documentation; `@pmelab/gtd/workspace` re-exports all of it, next to
`defineWorkspace`, `feed`, `job` and `reaction`. For editor typing, add
`@pmelab/gtd` as a devDependency pinned to the CLI's exact version.

Each finding in the file is reported in the `gtd: config:` format, and unknown
keys are refused at every depth. A bad file stops the supervisor with exit
code 1.

The supervisor reloads the file each time you save it. A reload with a bad file
keeps the last good config, and a banner above the projects shows the findings
until a reload succeeds. A reload changes `limits`, `projects`, `workflows`,
`notify`, `priority`, the feeds and the reactions, and polls each feed at once.
A poll that was running drops its result. A feed the file no longer exports
offers no item. `adapters`, `pollEvery` and `ui` change only when the supervisor
starts again. A reload that moves a project to another space, or changes the
`roots` of a project's space or the `ssh` or `command` of its machine, or
changes `services` or a project's `services`, is refused under the banner until
then.

### `workspace`

The one reserved export, made with `defineWorkspace`. Every key is optional.

- **`adapters`**: `terminal`, `notifications`. An omitted adapter is the bundled
  default with its default options. The `worktrees`, `services` and `actions`
  adapters are always the bundled ones, run by the space process of each
  project's space; setting one is an error. See [Adapters](#adapters).
- **`limits`**: `maxDrives`, the most drives in the workspace, and `wip`, the
  most drives in each project. A drive is a worktree where a driver runs at an
  agent or check step, or an item is starting; a driver of a process that is
  idle, in error, at a human gate or waiting for a signal is no drive, and so is
  a driver the terminal cannot report on, or one a `timeout` woke, until its
  process leaves the checks after the wait. A delivered signal with no driver
  running shows as waiting, and gtd starts its driver when the limits allow. No
  limit applies when a key is not set. See [Inbox](#inbox).
- **`machines`**: the machines spaces run on, by name, such as
  `{ mbp: { ssh: "me@mbp", rex: "tcp://mbp:7400", maxDrives: 2 } }`. `rex`
  (required) is the machine's Rex server as `rex -S` takes it: the bundled
  `terminal` adapter opens the panes of its spaces' projects there. `ssh` is the
  ssh target that reaches the machine. `command` is an argv to use instead of
  `ssh`, such as `["socat", "-", "UNIX-CONNECT:/run/gtd/mbp.sock"]`: its stdin
  and stdout must reach `gtd workspace serve` on the machine, and it runs once
  per space there. Set `ssh` or `command`, not both: a machine with both is a
  config error. A machine without `ssh` or `command` runs no space process
  through a transport: the one that `box` names is the box, the machine the
  supervisor runs on; any other one holds no space and runs only legs.
  `maxDrives` is the most drives in the projects of all spaces on the machine,
  legs placed there included. `capabilities` lists what the machine offers to
  legs, such as `["xcode", "ios-device"]`; the machine's own name is a
  capability too, without being listed. `leg` gives the paths a leg of a box
  process uses on a machine other than the box, each absolute or starting with
  `~/`: `gitSocket` (the box's git socket forwarded there, default
  `~/.local/state/gtd/git.sock`), `supervisorSocket` (the supervisor's socket
  forwarded there, default `~/.local/state/gtd/supervisor.sock`) and `root` (the
  project mirrors in `mirrors/<project>.git`, the leg worktrees in
  `mirrors/<project>.git.legs/<leg>`, the skills in `skills/<key>` and the
  project kits in `kits/<key>`, default `~/.local/share/gtd`). See
  [Legs](#legs). Names that start with `gtd:` are reserved for gtd, here and in
  `spaces`.
- **`box`**: the key of `machines` that is the box, such as `"workbench"`. It
  must have no `ssh` or `command`. Without `box`, the box is the first machine
  without `ssh` or `command`, else a machine gtd names `gtd:box`. Set it when
  another machine without `ssh` or `command` only runs legs.
- **`spaces`**: groups of projects, by name, each served by one space process
  (see [Spaces](#spaces)), such as `{ laptop: { machine: "mbp" } }`. `machine`
  (required) is a key of `machines`; several spaces may name the same machine.
  `roots` is where the space's projects are on its machine, as the bundled
  `worktrees` adapter takes its `roots` (default: `<workspace root>/*`, the same
  path as on the box). `rex` is the space's Rex server as `rex -S` takes it: the
  panes of the space's projects open there instead of on its machine's `rex`.
  Its drives still count against the machine's `maxDrives`. `maxDrives` is the
  most drives in the space's projects.
- **`pollEvery`** (duration, default `"10s"`): how often a worktrees or terminal
  adapter without `watch()` is read. A duration is a whole number with `ms`,
  `s`, `m` or `h`.
- **`projects`**: settings per project id, as the worktrees adapter names the
  project: `name` (shown on the dashboard), `wip` (instead of `limits.wip`),
  `space` (a key of `spaces`: the space that serves the project; without it, a
  space process on the box serves it), `notify` (as below, for this project),
  `services` (`{ template? }`: the project's worktrees each get a service stack,
  see [`services`](#services)), `kit` (the directory with the project's stack
  template and setup tasks, absolute or starting with `~/`, on the machine of
  the project's space; they get its path as `GTD_KIT`, and a leg on another
  machine gets a copy, see [The stack of a leg](#the-stack-of-a-leg)), `needs`
  (the capabilities that every leg of the project's processes needs; without it,
  the box's name, so its legs stay on the box; `[]` for any machine),
  `workflows` (per workflow name, `{ needs }`: more needs for the processes of
  that workflow, such as `{ "device-install": { needs: ["ios-device"] } }`; a
  need that no machine has is a config error). See [Legs](#legs). An id that no
  project has shows a banner.
- **`services`**: the options of every space process's `services` adapter:
  `publicPort`, `setupTask` and `teardownTask`, such as `{ publicPort: 443 }`.
  See [`services`](#services).
- **`workflows`**: how the dashboard shows each workflow, keyed by the name a
  process was started with: `label` (shown on its badge instead of the name),
  `color` (any CSS colour, a dot on the badge) and `kind` (free text, such as
  `"own"`, `"review"` or `"planning"`: a category the [filter bar](#filter-bar)
  filters by and the worktree detail shows; gtd gives it no other meaning), such
  as `{ "pr-review": { label: "Review", color: "#7b1fa2", kind: "review" } }`.
- **`priority`**: an ordered list of rules that rank the Inbox, such as
  `[{ feed: "*Reviews" }, { tag: "bug" }, { project: "portal" }]`. A rule sets
  `project`, `feed` (a glob) and/or `tag` (one of the item's `tags`), and
  matches an item that fits every key it sets. The first matching rule sets the
  item's rank; items that match no rule come last. In a rank, items keep their
  place in the feed's poll, then the feed's order in the config.
- **`autotriage`** (a positive integer; off when not set): triage a worktree on
  its own when it goes into error, at most this many times per worktree. See
  [Triage and Resolve](#triage-and-resolve).
- **`notify`**: switches each notification kind on (`true`, the default) or off
  (`false`): `needsYou`, `error`, `feedFailing`, `configError`, `mainStale`. See
  [Notifications](#notifications).
- **`ui`**: `port`, `host`, `cert`, `key` (paths to an existing certificate and
  private key), `users` (the tailnet logins that may use the dashboard; default:
  the owner of this node) and `publicUrl` (the URL people open the dashboard at,
  for example `"https://bench.internal"` behind your own proxy). Notification
  links start with `publicUrl`. Without it they start with the `tailscale serve`
  URL, or else the bind address; when that is a loopback address, the supervisor
  says so once at start.

### Feeds

A feed is a named export made with `feed()` from `@pmelab/gtd/workspace`. The
export name is the feed's name.

```ts
import { feed } from "@pmelab/gtd/workspace"

export const boardReady = feed({
  project: "portal",
  every: "5m",
  poll: async (ctx) => {
    const out = await ctx.exec([
      "gh",
      "issue",
      "list",
      "--label",
      "ready",
      "--json",
      "number,title,url",
    ])
    return JSON.parse(out.stdout).map(
      (i: { number: number; title: string; url: string }) => ({
        key: String(i.number),
        title: i.title,
        url: i.url,
        workflow: "feature",
        params: { issue: String(i.number) },
      }),
    )
  },
})
```

- **`project`**: the project id.
- **`every`** (duration): how often `poll` runs. The first poll runs when the
  supervisor starts.
- **`poll(ctx)`**: returns every item that matches now, most important first.
  Leave out work that is blocked: gtd knows no blockers. It may also return
  [signals](#signals).

`ctx` has `exec(argv, { cwd })`, `fetch`, `log(message)` and `waiting`. `exec`
runs argv without a shell on the machine of the supervisor, in the project's
main checkout unless `cwd` is given, and returns `{ status, stdout, stderr }`; a
non-zero exit does not throw. For a project on a space with `ssh` or `command`
(see [Spaces](#spaces)), the main checkout is on the space, so `exec` runs in
the workspace root. `log` writes to the supervisor's output.

An item has these fields:

- **`key`**: unique for the feed. The identity of an item is `<feed>/<key>`;
- **`title`**;
- **`url`** (optional);
- **`workflow`**: the workflow that `gtd start` begins, for example `feature`;
- **`params`**: flat strings, passed as `--param name=value` to
  `gtd start <workflow>`. Use `{}` for none;
- **`branch`** (optional): the branch the work happens on. gtd adopts the
  existing worktree on it when that worktree is clean and idle;
- **`main`** (optional): `true` starts the workflow in the project's main
  checkout, with no worktree (see [Inbox](#inbox)). gtd ignores `branch`;
- **`tags`** (optional): a list of strings, shown with the item.

gtd adds `feed` and `project` to each item. A poll that throws, or that returns
something other than a list of such items with unique keys and no other fields,
fails the feed (`feedFailing`): gtd keeps the items of its last good poll, and
the other feeds keep polling.

gtd keeps no item on disk. It keeps each feed's last good poll in memory, and a
restart polls again. When it starts, dispatch waits until every feed has polled
once.

**Migrate a feed.** Remove `mode`, `canStart`, and each item's `action`,
`priority`, `blockedBy` and `data`. Return the items in the order they should
start, and leave out the items that a blocker holds. Give each item a `workflow`
(the name that `gtd start` takes, where `action: "start:x"` named a start
action) and `params` (what the start action read from `data` or from
`GTD_WORKSPACE_ITEM`).

### Signals

A poll may return signals beside its items. A signal is news for the process on
one branch of the feed's project; it continues that process instead of starting
one:

- **`kind`**: the signal kind, as a `wait()` step's `kinds` names it;
- **`branch`**: the branch whose process the news is for;
- **`fingerprint`**: changes when the news does, for example a review's id;
- **`data`** (optional): any JSON. gtd passes it on and never reads it.

gtd delivers a signal only when the process on that branch rests at a wait that
accepts its kind, and the process has not landed its fingerprint at any wait yet
(a new process on the same branch starts afresh). Otherwise it drops the signal:
return every current signal on every poll, and keep the feed stateless. Several
new signals for one process go out one at a time, in the order the feed returned
them. `ctx.waiting` lists the project's processes at a wait as
`{ branch, worktree, kinds, timeout? }`, so a feed asks its source about exactly
those. A paused project or feed delivers no signals. A signal that
`limits.maxDrives` or `wip` holds prints one line, and gtd tries it again every
30 seconds until a drive is free or the next poll of the feed. A `timeout`
signal goes out whatever the limits: its drive only polls, takes no drive, and
the worktree shows **Waiting** ("polls after its timeout") until the process
leaves the checks after the wait. Delivery runs `gtd signal`, which writes
`.gtd/SIGNAL.json` in the worktree; `gtd drive` lands it. A worktree at a wait
shows **Waiting** on the dashboard, with the kinds it accepts and, when it
accepts `person`, a **Continue** button with an optional note.

### Jobs

A job is a named export made with `job()` from `@pmelab/gtd/workspace`. It runs
scheduled work that starts nothing:

```ts
import { job } from "@pmelab/gtd/workspace"

export const deploys = job({
  project: "workbench",
  every: "5m",
  run: async (ctx) => {
    await ctx.exec(["deploy", "status"])
  },
})
```

gtd runs `run` once when the supervisor starts, then once per `every`, with the
same `ctx` as a feed poll (`exec`, `fetch`, `log`). A `run` that throws fails
the job like a feed (`feedFailing`). A [pause](#pause) of the workspace, of the
project or of the job's name holds the job until `resume`. A job never adds
anything to the Inbox or to dispatch.

A reload runs each job again at once, also a job that ran a short time ago. A
job whose `run` still goes on is not started a second time.

`run` may return notices: things the job found that a person must look at.

```ts
import { job } from "@pmelab/gtd/workspace"

export const strays = job({
  project: "workbench",
  every: "15m",
  run: async () => [
    {
      title: "PROJ-12",
      url: "https://tracker.example/PROJ-12",
      reason: "no feed picks this ticket up",
    },
  ],
})
```

Each notice has three non-empty strings:

- **`title`**: what the notice is called.
- **`url`**: where to look. A tap on the notice opens it.
- **`reason`**: why the person must look.

The dashboard lists each job's notices from its last good run, under the job. A
notice goes away when a run no longer returns it. A run that returns nothing
(`undefined`) has no notices. A run that returns anything other than an array of
notices fails the job like a throw.

A new notice is pushed once as a `notice` [notification](#notifications), also
across a supervisor restart. The same `title` and `url` is the same notice: it
is not pushed again while the job returns it, also with a changed `reason`. A
notice that went away and comes back is new.

### Testing feeds

`testFeed(feed, { exec, fetch, clock, waiting })` from `@pmelab/gtd/testkit`
runs a feed without the network, under any test runner. `exec` and `fetch`
answer the feed's `ctx`; `clock` returns the time of each poll.

```ts
import { testFeed } from "@pmelab/gtd/testkit"
import { boardReady } from "./gtd.workspace.ts"

const run = testFeed(boardReady, {
  exec: () => ({
    status: 0,
    stdout: '[{"number":1,"title":"Add login","url":"…"}]',
    stderr: "",
  }),
})
const { items, failure, logs } = await run.poll()
```

`poll()` returns the items of the last good poll, in the order the feed returned
them. `failure` is set when the feed fails, and `items` then stay those of the
last good poll.

### Reactions

A reaction is a named export made with `reaction()` from
`@pmelab/gtd/workspace`. The export name is the reaction's name. Its `run` gets
each worktree status change that matches `on`.

```ts
import { reaction } from "@pmelab/gtd/workspace"

export const autofix = reaction({
  on: { to: "error", errorKind: "crashed" },
  run: async (change, ctx) => {
    if (change.atStartup) return
    const outcome = await ctx.retry(change.commit)
    if (!outcome.ok) ctx.log(`retry refused: ${outcome.message}`)
  },
})
```

- **`on`**: the change must match each key given; an array matches any of its
  values. Keys: `project`, `from` and `to` (`needsYou`, `working`, `error`,
  `idle`, `queued`; `to` also `cleaned`), `errorKind` (`stalled`, `crashed`,
  `driver`, `note`) and `kind` (what the driver waits for). `{}` matches every
  change.
- **`run(change, ctx)`**: `change` has `project`, `worktree` (the path),
  `branch`, `from` (absent for a worktree gtd had not seen), `to`, `errorKind`,
  `kind`, `label`, `message`, `commit` (the HEAD commit at the change) and
  `atStartup`.

A change is a new status, or a new error kind. An error note is a change to
`error` of kind `note`. Each change is delivered once to each reaction that
matches it, and one reaction gets its changes one at a time, in order.

`ctx` acts through the same paths as a person:

- **`action(id, values)`** runs the worktree's action, as the action picker
  does;
- **`proceed(commit)`** and **`retry(commit)`** press Proceed or Retry, as the
  dashboard does, and are refused in the same cases. The audit log names the
  endpoint `reaction:<name>`;
- each of these returns `{ ok: true }` or `{ ok: false, message }`;
- **`notify({ title, body, priority })`** sends a notification that links to the
  worktree's detail;
- **`exec`**, **`fetch`** and **`log`** are as for feeds; `exec` runs in the
  worktree unless `cwd` is given, and `log` lines start with `reaction <name>:`.
  For a worktree of a project on a space with `ssh` or `command` (see
  [Spaces](#spaces)), `exec` runs on the space.

A `run` that throws is printed (`reaction <name> failed: …`), and a banner on
the dashboard shows it until a run of that reaction goes through; the other
reactions and the feeds keep running.

The supervisor keeps the last worktree statuses in its state store. When it
starts, it delivers what changed while it was down, with `atStartup: true`. With
no state store (the first start, or after you deleted it), the statuses at
startup are a silent baseline.

### Testing reactions

`testReaction(reaction, change, { exec, fetch, answer })` from
`@pmelab/gtd/testkit` delivers one change to a reaction, under any test runner.
`exec` and `fetch` answer the reaction's `ctx`. `answer(call)` answers
`ctx.action`, `ctx.proceed` and `ctx.retry` (default: `{ ok: true }`).
`atStartup` is `false` unless the change sets it.

```ts
import { testReaction } from "@pmelab/gtd/testkit"
import { autofix } from "./gtd.workspace.ts"

const { ran, failure, logs, calls } = await testReaction(autofix, {
  project: "portal",
  worktree: "/code/portal.wt/build",
  branch: "build",
  from: "working",
  to: "error",
  errorKind: "crashed",
  label: "Build",
  commit: "4f2a…",
})
// calls: [{ call: "retry", commit: "4f2a…" }]
```

`ran` is `false` when the change does not match `on`. `failure` is set when
`run` throws. `calls` lists each `action`, `proceed`, `retry` and `notify` in
order.

## Inbox

The Inbox view is one list across all projects. It lists the items of each
feed's last good poll that no worktree claims, in rank order. The first
[`priority`](#workspace) rule that an item matches sets its rank. Items that
match the same rule keep the order of their source, then the order of their
feed. Items that match no rule come after all items that match one. It also
names each failing feed, and shows the drives in use, out of `limits.maxDrives`
when it is set. A drive is a worktree where a driver runs, or where an item is
starting. An item that has not started shows why, when there is a reason. There
is nothing to press: gtd starts the items by itself, and a feed that stops
returning an item takes it out of the Inbox.

A worktree **claims** an item: gtd writes the claim `<feed>/<key>` on the
worktree's branch before it runs the start command. An item is claimed while a
worktree exists on a branch with its claim. When the worktree is removed, the
claim is gone with it, and the item, if its feed still returns it, starts again.
An item with `main: true` is the exception: its claim, on the main checkout's
branch, holds only while a process is underway in the main checkout. When the
process ends, finished or abandoned, the item starts again once its feed returns
it from a poll that started after the process ended. gtd never removes or resets
the main checkout. A worktrees adapter that writes no claims cannot start items:
they wait in the Inbox.

gtd dispatches the unclaimed items in rank order after each poll of a feed. It
does not dispatch until every feed has polled once since the supervisor started.
An item waits in the Inbox, with the reason, when:

- `limits.maxDrives` drives are in use in the workspace,
- `wip` drives are in use in its project (`projects.<id>.wip`, else
  `limits.wip`),
- `machines.<m>.maxDrives` drives are in use in the projects of every space on
  its project's machine,
- `spaces.<s>.maxDrives` drives are in use in the projects of its project's
  space,
- dispatch is paused for it (see below),
- the worktree on its `branch` is not free,
- it has `main: true`, and the main checkout is not clean, or a process is
  underway in it,
- the dispatch failed before a worktree existed. The next dispatch tries again.
  The supervisor logs the failure once, and again only when its reason changes.

To dispatch an item, gtd:

1. makes the worktree, or adopts one. The branch is the item's `branch`. An item
   without a `branch` is named once by the workspace's `nameWorktree` hook, with
   the item's title; with no hook, its branch is `<feed>/<key>`, with each run
   of characters other than letters, digits, `.`, `_` and `-` in the key written
   as one `-`. When a worktree is on that branch, gtd adopts it only when it is
   free: it holds no claim, its process has ended, no driver runs in it, its
   tree is clean and no item is starting in it. Otherwise the item waits. gtd
   adopts the project's main checkout only for an item with `main: true`, when
   its tree is clean and no process is underway in it. Any other item waits,
   also when its `branch` is the main branch. A worktree on the process branch
   `gtd/<branch>` is never free: a process runs in it. When no worktree is on
   the branch, gtd creates one,
2. writes the claim on the branch. When that fails, the item waits like after a
   failure before the worktree exists,
3. starts the worktree's services,
4. runs `gtd start <workflow> --param name=value …` as a child process, with the
   item's `params`,
5. when the command exits 0, starts `gtd drive --proceed <commit>` in a pane,
   for the commit the command left at HEAD.

A failure after step 2 leaves the worktree in error, with the reason as an error
note, and the worktree keeps the claim: the item does not start again. A start
command that runs when the supervisor stops is stopped with it, and leaves its
worktree idle with the claim. Remove the worktree to start the item again. A
failure before the worktree exists only shows in the Inbox, and gtd tries again
at the next dispatch.

### Pause

A pause stops dispatch for the whole workspace, for one project, or for one feed
of a project. The Inbox view has a pause control for each, and so has the
command line:

```sh
gtd workspace pause                  # the workspace
gtd workspace pause portal           # the project portal
gtd workspace pause portal bugs      # the feed bugs of portal
gtd workspace pause portal --wait    # and wait until no driver runs in portal
gtd workspace resume portal          # take the pause of portal off
gtd workspace paused                 # list every pause
```

An item that a pause holds stays in the Inbox, with the reason. Feeds go on
polling, and drivers that run go on. `resume` takes off the pause of exactly
that scope and starts the items that can start now; a pause of a wider scope
still holds them. With `--wait`, `pause` returns once no driver runs in that
scope and no item is starting in it; for a feed, that is the worktrees of its
items. Every driver counts, not only one that holds a drive: also the driver of
a process that is idle, in error or waits for a person, which can run for days.
A ship script can then deploy, and resume after. The pauses stay when the
supervisor restarts. The query `inbox` gives them as
`paused: [{ project?, feed? }]`. `gtd workspace paused` lists every pause, one
line each: `workspace`, `<project>` or `<project> <feed>`; nothing paused prints
nothing. `--json` prints a bare array of `{ project?, feed? }`, `{}` for the
workspace. An unknown project or feed, or a supervisor that is not running,
exits 1 (also for `paused`).

## Worktree status

The supervisor runs `gtd next --json` in each worktree, so a process that was
handed over runs on its own pin. It also reads the status that the worktree's
driver reports in its terminal pane.

| Status    | When                                                                                                                                                                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| needs you | The process waits at a gate: a step with a steering file, or a judge's questions. Or the driver asks for something in its terminal, such as a permission.                                                                                                                                                                |
| working   | The driver reports that it works, or it runs while the process waits for an agent or check.                                                                                                                                                                                                                              |
| error     | The driver reports an error, the driver crashed, the process stalled, `gtd next` failed, an error note is on the worktree, or the process waited 2 minutes for an agent or a check with no driver running ("no driver runs"). A person's step with no steering file is a stall: the status shows its text as the reason. |
| waiting   | The process rests at a wait step, or it waits for an agent or a check and its drive is not up yet ("waits for a drive"). Proceed starts the drive.                                                                                                                                                                       |
| idle      | The process has ended, or the worktree has none. Local changes with no process leave it idle.                                                                                                                                                                                                                            |
| queued    | Proceed or Retry was pressed, and its drive waits for a free drive ("Queued: <reason>"). See [Proceed and Retry](#proceed-and-retry).                                                                                                                                                                                    |

The supervisor starts `gtd drive` in its own terminal pane. The driver outlives
the supervisor. When the supervisor starts, it starts `gtd drive --wait` in each
worktree that waits for an agent or a check with no driver running (an orphan),
and a worktree that rests at a wait that a signal reaches gets one too. It never
restarts a driver that crashed.

A driver the supervisor starts gets `GTD_SUPERVISOR` (the supervisor's driver
socket) and `GTD_SUPERVISOR_WORKTREE` in its environment. It connects to that
socket, keeps the connection open while it runs, and sends its status on it. The
supervisor reads a connected driver's status from the connection, not from the
terminal, and shows a driver whose connection closes (it exited, crashed or was
killed) within a second. When the supervisor restarts, each driver connects
again; the supervisor waits up to 3 seconds for them before it reads the
terminal. A driver without the connection, such as one of an older gtd, is read
from its terminal pane.

A workspace config with a `driver` key fails with an error: the supervisor
starts `gtd drive` itself, and the agent is configured in `gtd.config.ts`.

The statuses stay current while the supervisor runs. A commit, a new branch or a
new worktree shows within a few seconds. An edit under a worktree's `.gtd/` and
a `git add` show within a few seconds. An uncommitted edit elsewhere that makes
a worktree dirty or clean shows within 10 minutes: every 10 minutes the
supervisor lists every project again and runs `gtd next` again in worktrees
whose driver still runs. It runs at most 2 `gtd next` at once and reuses the
last result of a worktree whose HEAD, branch, dirty state and `.gtd/` did not
change. Each minute the supervisor log gets the line
`gtd next: <n> runs in the last minute`, also when n is zero.

When a worktrees adapter read fails, each worktree it covers keeps its last
known status, greyed and marked "worktrees unavailable", and a banner above the
projects shows the error. Both go away after the next good read.

## Service chips

A worktree's detail shows its services as chips: the name, and a link when the
service has a URL. gtd owns no DNS: the URL is the one the services adapter
reports. With pitchfork, opening the link starts a stopped service. The
supervisor lists a worktree's services once: when it first sees the worktree,
after `up`, and after a hold or release. It never lists them on a timer, and the
chips show no running state.

## Proceed and Retry

A worktree that needs you has Proceed. A worktree in error has Retry. A process
stalled at a person's step with no steering file, and an idle worktree with
local changes, have Proceed too: it lands the step, or captures the changes.
Retry never lands a person's step, and [Triage](#triage-and-resolve) looks at a
stall without a landing. Each sends the HEAD commit that the page showed. gtd
refuses the press when the worktree's status no longer fits the button, or when
its HEAD is now a different commit. Else, when a driver runs in the worktree, it
runs `gtd drive proceed <commit>` or `gtd drive retry <commit>` there. When no
driver runs, it starts `gtd drive --proceed <commit>` or
`gtd drive --retry <commit>` in a pane of the worktree; at a person's rest it
starts `gtd drive --wait` instead: Proceed has landed the gate first, and
Retry's driver waits at the gate. A refusal shows on the worktree, with the
first line of its stderr, until the next accepted press or a new HEAD.

A press where no driver runs starts a new drive. Proceed at a person's gate
first runs `gtd land` in the worktree, so the decision is recorded and HEAD
moves; a refused landing starts nothing. Then `limits.maxDrives`, the space's
`maxDrives` and `wip` hold the drive like any other: the worktree is queued, its
status is queued, with the limit's reason, and the Now view lists it under
"Waiting for a slot", in queue order. Proceed at an agent's or a check's step,
and Retry, land nothing: the drive runs the step once it starts. gtd starts the
queued drives in queue order once the limits allow (`gtd drive --wait` after a
landed Proceed), before the next Inbox item. A drive whose start fails stays
queued, with the failure as its reason. Proceed or Retry on a queued worktree is
refused. Start now, the button a queued worktree has, starts its drive at once,
and so does a press sent with `now: true` (`--now` from a script). They skip the
limits, not the process's [needs](#legs). The queue lives in the supervisor:
after a restart, a landed Proceed starts as an orphan.

The API is the tRPC mutations `proceed` and `retry` under `/trpc`, each with
`{ worktree, commit, now? }`: `worktree` is the worktree's `path` and `commit`
is its `head` as the query `projects` returns them. A refusal answers 409 with
the reason; an unknown worktree answers 404.

From a script, `gtd workspace proceed <worktree> <commit>` and
`gtd workspace retry <worktree> <commit>` press the same buttons. `<worktree>`
is the worktree's path, relative to the current directory or absolute. The
command finds the workspace like `gtd workspace` does and reaches its running
supervisor. It exits 0 when the press is accepted. It exits 1 with the reason
when the press is refused, and with "supervisor not running" when no supervisor
runs. Its audit line has the endpoint `cli`.

## Triage and Resolve

gtd offers two actions of its own in a worktree's Actions tab, next to the
actions of the actions adapter:

- **Triage**, on a worktree in error or that needs you: a headless agent looks
  at the stuck process and answers in a few lines what is wrong and what it
  changed. It may fix files under `.gtd/` and gtd's own commits; it never edits
  source files or pushes. A last line `REDRIVE` says that a fresh drive should
  continue the process.
- **Resolve**, on a worktree whose ship failed (an error [note](#notes)): a
  headless agent rebases the branch onto the remote default branch, resolves the
  conflicts, runs the tests and commits. It never pushes. A last line `RESOLVED`
  says that the branch is rebased and the tests pass.

Each runs `gtd triage` or `gtd resolve` in the worktree, without a pane, with
the worktree's label (and its message) or the note as what is stuck or failed.
The agent is the one `gtd drive` runs, and the prompts are gtd's own. The
dashboard shows the answer under the last action when the run ends. One Triage
or Resolve runs at a time in a worktree. Reactions run them with
`ctx.action("gtd:triage")` and `ctx.action("gtd:resolve")`.

With [`autotriage`](#workspace) set to N, the supervisor runs Triage on its own
each time a worktree goes into error, at most N times per worktree. The count
starts again when the worktree is idle, and stays when the supervisor restarts.
Without `autotriage`, nothing runs on its own.

## New worktree and Remove

In the Projects view, each project has a New worktree button, and a worktree's
detail has a Remove button (not on the main checkout). Remove first shows what
would be lost, and a second press confirms it. Scripts use the tRPC mutations
`createWorktree` with `{ project, branch, base }` (`base` is optional) and
`removeWorktree` with `{ project, worktree, confirmed }`, where `worktree` is
the worktree's `path` as the query `projects` returns it. A branch or base that
New worktree refuses answers 400, a worktree that Remove keeps 409, an unknown
project or worktree 404, and a worktrees adapter without `create` or
`remove` 412.

With `nameWorktree` in `gtd.workspace.ts`, the form asks for a description
instead of a branch, and refuses an empty one. Scripts send
`{ project, description }`. gtd calls `nameWorktree(text, { project })`, which
returns `{ branch, description }` (a promise), checks the branch as below and
creates the worktree on it with that description. A hook that throws, or returns
a branch that is invalid or in use, refuses the request with the message and
creates nothing. Projects, Now and Detail show line 1 of a worktree's
description as its title, line 2 below it, and the branch in smaller text; the
terminal Now view shows line 1, then the branch while the row has room.
Worktrees that the inbox creates get the item's title as their description.

New worktree takes a project and a branch name. The supervisor refuses a name
that git does not take as a new branch, and a branch that a worktree of the
project is on already. Then it creates the worktree with the worktrees adapter
and starts its services. It answers `{ path }`, the new worktree's path. A
worktree whose services do not start stays, and the answer's `failure` says why.

From a script, `gtd workspace new <project> "<text>"` makes a worktree as the
New worktree form does for the same text: with `nameWorktree`, `<text>` is the
description, else it is the branch. It prints only the new worktree's path.
Services that do not start print a warning on stderr. An unknown project, a hook
that throws, a refused branch or a failed create exits 1 with the reason. With
`gtd start` and `gtd workspace proceed`, it starts a process from the command
line:

```sh
path=$(gtd workspace new portal "Fix the login form")
(cd "$path" && gtd start feature)
# when the worktree needs you:
gtd workspace proceed "$path" "$(git -C "$path" rev-parse HEAD)"
```

Remove stops the worktree's services, closes the terminal panes that gtd opened
in it, then removes the worktree and its branch. It returns when the worktree is
gone. Remove keeps a worktree, and says why, when:

- it is the project's main checkout,
- its process has not ended (`gtd next` does not report it as idle),
- its driver runs,
- a pane that gtd opened in it runs a command,
- an item is starting in it,
- it has an error note.

Remove asks for confirmation when the tree has uncommitted changes (untracked
files count) or when the branch is not integrated: without `confirmed: true`, it
answers `{ confirm }`, the list of what would be lost, and removes nothing. A
confirmed Remove throws away those changes and commits.

## Cleanup

When a process ends, at its unpin beat or at `gtd abandon`, gtd removes the
worktree it owns and its branch, and closes the tabs it opened for it, in every
workflow. The merge state of the branch does not matter: a squash merge that git
does not see as merged, or a closed pull request, removes it too. When the
worktree is on `gtd/<b>`, the branch `<b>` stays. There is no schedule and no
setting.

gtd owns a worktree that the workspace made (New worktree, or an item the Inbox
started), and one that a caller marked when it made the worktree. A caller marks
the branch with

```sh
git config branch.<b>.gtd-owned true
```

(or the worktrees adapter's `own(project, branch)`). A worktree on `gtd/<b>` has
the mark of `<b>`. A worktree without the mark is never removed: a person made
it, for example with `wt switch`. Earlier gtd versions could leave the mark on
`branch.gtd/<b>.gtd-owned`; worktrunk moves it to `<b>` the first time it lists
the project.

gtd closes every pane it opened for the process: the pane of each driver run
(each run keeps its own tab until the process ends, also when the driver
crashed) and the shell panes. A pane that gtd did not open is never closed,
whatever its directory or label.

The removal stops the services and runs worktrunk's `pre-remove` hooks
(`wt remove --force --force-delete`). It waits while a driver or a command runs,
an item is starting, or the worktree has an error note. A worktree with
uncommitted changes stays, with its tabs, and gets an error note (status
`error`). The removal is an audit line with the endpoint `end` and the action
`end`. Each reaction whose `on` matches gets a change `to: "cleaned"`.

## Notes

A note shows a shipping, merge or deploy outcome on a worktree. gtd does not
ship, merge or deploy: your scripts do, and report the outcome with
`gtd workspace note <worktree> <message>`. A new note takes the place of the
last one. With `--error`, the worktree status becomes an error of kind `note`,
with the message, and Remove keeps the worktree. A worktree that is in error
already keeps that error. `gtd workspace note <worktree> --clear` takes the note
off. With `--notify`, the note is also sent as a notification; without it, a
note sends none.

`<worktree>` is the worktree's path, as for `gtd workspace proceed`. A path that
is no worktree exits 1. When no supervisor runs, the command exits 0 and the
note waits in `spool/` in the supervisor's state directory. The supervisor
applies the spooled notes in order when it starts, before it opens its socket,
and prints a line for each one whose path is no worktree. The notes stay when
the supervisor restarts. The query `projects` gives a worktree's note as
`note: { message, error }`.

## Notifications

The dashboard is an installable app (a PWA), and the supervisor sends Web Push
notifications to the devices that turned them on. A tap on a notification
focuses an open dashboard window and moves it to the link, or opens the
dashboard there. Each device is one browser or one installed dashboard app.

The dashboard header opens a **Notifications** screen. It shows this device
only, never the others. It has a switch for push and a tick for each kind; the
default ticks are needs you and error. A change of ticks subscribes the device
again. There is no test button. When push is not available, the screen says why:
"Add gtd to your home screen first" (an iPhone or iPad outside the home screen),
"This connection is not trusted" or "This browser has no Web Push". While no
device is subscribed, the supervisor prints
`notifications: turn on push in the dashboard at <url>` at each start.

The supervisor sends a notification through the notifications adapter when:

| Kind          | When                                                | Links to              | Priority |
| ------------- | --------------------------------------------------- | --------------------- | -------- |
| `needsYou`    | a worktree needs you                                | the worktree's detail | high     |
| `error`       | a worktree is in error                              | the worktree's detail | high     |
| `feedFailing` | a feed's poll fails                                 | the dashboard         | low      |
| `configError` | `gtd.workspace.ts` does not reload                  | the dashboard         | default  |
| note          | `gtd workspace note --notify` (high with `--error`) | the worktree's detail | default  |
| reaction      | a reaction's `ctx.notify`                           | the worktree's detail | default  |
| notice        | a job returns a new notice                          | the notice's `url`    | default  |

The detail opens on its Gate tab when the process waits for a person.

`notify` in `workspace`, and in each project of `projects`, switches a kind off
(`false`) or on; a kind that is off never pushes. A project's own switch wins. A
device gets a worktree or workspace kind only when it ticked it. A note sent
with `--notify`, a reaction's message and a job notice go to every subscribed
device. The worktree's detail is the dashboard at `/?worktree=<path>`.

### What a device needs

Push works only over a connection the device trusts: the dashboard must be
served over HTTPS with a certificate the device accepts. The publish modes (see
`gtd workspace --help`):

- **`tailscale serve`** (the default): a public CA certificate. Push works.
- **`--http` behind your own proxy**: push works when the proxy's certificate is
  trusted. For a private CA, install the CA on the device first.
- **`--self-signed`**: no push, as no device trusts the certificate.

To trust a private CA on an iPhone or iPad: send the CA certificate to the
device and open it; install the profile in Settings → General → VPN & Device
Management; then turn it on in Settings → General → About → Certificate Trust
Settings. Then open the dashboard in Safari, choose Share → Add to Home Screen,
and turn push on from the app on the home screen.

gtd gets no notifications to:

- a workspace served with `--self-signed`;
- a device that does not trust the proxy's CA;
- an iPhone without the dashboard on its home screen;
- a desktop whose browser is closed.

A userland notifications adapter is the way out, for example one that sends to a
chat service ([Adapters](#adapters)).

Each notification has a key, and no key is sent twice, also after a restart:

- `needsYou:<project>/<worktree>:<state>:<label>`, the gate the process rests
  at. When the driver reports what it waits for, its kind follows the label.
  gtd's own commits at the same gate send nothing new; a worktree that leaves
  the gate and comes back notifies again.
- `error:<project>/<worktree>:<commit>`, where `<commit>` is the worktree's HEAD
  commit. When the driver reports the status (an error, a crash), its label
  follows the commit.
- `feedFailing:<feed>`, `configError:<findings>` and `mainStale:<project>`. A
  feed that recovers, a config that reloads, or a main checkout that refreshes,
  can notify again the next time it fails.

A kind that is off sends nothing, and turning it on later sends nothing for what
happened while it was off. A notification that cannot be published is printed
(`notification <key> not sent: …`) and not sent again.

The supervisor keeps the sent keys in its state store. When it starts, it sends
what changed while it was down. With no state store (the first start, or after
you deleted it), what is true at startup is a silent baseline: the worktree
statuses and each feed's first poll send nothing.

## Gate pages

The supervisor also serves the gate page of every worktree, at
`/<project>/<worktree>/gate`. `<worktree>` is the directory name of the
worktree. The branch has no effect on it, so the path stays the same when the
branch changes or the HEAD is detached. A `/` in the project id is written
`%2F`. The page shows the rest the worktree is at now. An edit made on a gate
page rechecks the status of that worktree at once.

An image in the shown file (`![before](ui-review/before.png)`) shows on the
page, and one that names an `mp4`, `webm` or `mov` file shows as a video with
controls. A relative path starts at the folder of the shown file, so
`ui-review/before.png` in `.gtd/UI_REVIEW.md` is `.gtd/ui-review/before.png`.
The page serves these files at `/<project>/<worktree>/gate/file/<path>`, with
`Range` support, and only `png`, `jpg`, `jpeg`, `gif`, `webp`, `mp4`, `webm` and
`mov` files whose real path is inside the worktree; any other path answers 404,
and the page shows the image's alt text.

The page runs the checks of `gtd land` on the steering file as it is now. It
shows each problem, with its line, below the section it belongs to, and disables
Proceed until the file can land. A prose edit or an annotation sends the file
back to the agent, so it can land with widgets unanswered.

## Adapters

| Adapter         | Default   | Factory                               |
| --------------- | --------- | ------------------------------------- |
| `worktrees`     | worktrunk | `worktrunk({ roots })`                |
| `terminal`      | rex       | `rex({ server, shell })`              |
| `services`      | pitchfork | `pitchfork({ publicPort, projects })` |
| `actions`       | mise      | `mise()`                              |
| `notifications` | Web Push  | `webPush()`                           |

The factories come from `@pmelab/gtd/workspace/adapters`. A space process runs
the bundled `worktrees`, `services` and `actions` adapters for its projects (see
[Spaces](#spaces)). For `terminal` and `notifications`, you can use another
tool: give an object that implements the adapter's interface from
`@pmelab/gtd/workspace`, and test it with the contract-test kit from
`@pmelab/gtd/workspace/adapters/testkit`. It has one function per adapter:
`worktreesContract`, `terminalContract`, `servicesContract`, `actionsContract`
and `notificationsContract`. Each takes a harness `{ setup }`, where `setup`
returns a fresh fixture for one case: your adapter, the world it looks at, and
`dispose`. The fixture types (`WorktreesFixture`, `TerminalFixture`, …) say what
each kit needs. Each function returns the cases, each `{ name, run }`, for any
test runner:

```ts
import { worktreesContract } from "@pmelab/gtd/workspace/adapters/testkit"

for (const c of worktreesContract(myHarness)) test(c.name, c.run)
```

Every adapter operation fails with an error of the shape
`{ adapter, op, message, detail }`. `AdapterError` from `@pmelab/gtd/workspace`
has it.

### `worktrees`

- **`projects()`**: every project, as `{ id, path }`. Project settings are keyed
  by the id.
- **`list(project)`**: the project's worktrees, as
  `{ path, branch, head, main, integrated, dirty, description, claim, owned }`.
  `branch` is the branch the worktree is on; `description`, `claim` and `owned`
  are what is written on that branch. `description` is the branch's description,
  and absent when it has none. `integrated` is `true` when the branch has
  commits of its own and all of them are on the default branch (squash merges
  count), and `undefined` when the adapter cannot tell. `dirty` is `true` when
  the tree has uncommitted changes (untracked files count), and `undefined` or
  absent when the adapter cannot tell.
- **`create(project, branch, base, { description })`** (optional): a new
  worktree on the new branch `branch`, made from `base` (default: the default
  branch). Returns the worktree's path. `description` is the branch's
  description; an adapter that ignores it drops it. Without it, New worktree is
  refused.
- **`switch(project, branch, { description })`** (optional): a new worktree on
  the existing branch. Returns its path. `description` is written as the
  branch's description only when the branch has none. Dispatch and New worktree
  use it on a leftover branch that holds no work of its own.
- **`unpushed(project, branch)`** (optional): whether the branch has commits on
  no remote; `undefined` for no such branch. Dispatch and New worktree use it to
  tell a leftover branch that holds work.
- **`claim(project, branch, claim)`** (optional): writes the claim
  `<feed>/<key>` on the branch. It stays with the branch. `list` reports it as
  `claim` on the worktree. Without it, gtd starts no item.
- **`claims(project)`** (optional): the claims of the project's worktrees. A
  branch with a claim and no worktree claims nothing.
- **`own(project, branch)`** (optional): marks the branch as owned by gtd. It
  stays with the branch. `list` reports it as `owned` on the worktree. Without
  it, gtd removes no worktree when its process ends.
- **`disown(project, branch)`** (optional): drops the owned mark. gtd calls it
  after it removes the branch's worktree.
- **`branches(project)`** (optional): every local branch, with or without a
  worktree, as `{ [branch]: { description, claim, owned } }`. A process moves
  its worktree from `<b>` to `gtd/<b>`; gtd reads the marks of `<b>` here.
  Without it, a worktree on `gtd/<b>` holds no claim and is not owned.

An adapter only ever gets the branch the worktree was made on (`<b>`) in
`create`, `switch`, `unpushed`, `claim` and `own`. gtd alone knows that `<b>`
and `gtd/<b>` are one branch.

- **`remove(project, worktree, { force, keepBranch })`** (optional): removes the
  worktree at the path `worktree` and, unless `keepBranch`, deletes its branch,
  and returns when the removal is complete. Without `force` it fails on a dirty
  tree and keeps a branch that is not merged. Without it, Remove is refused.
- **`refresh(project)`** (optional): brings the project's main checkout up to
  date, never by a reset or rebase, and answers `{ state: "ok" }` or
  `{ state: "stale", reason }`.
- **`watch()`** (optional): an async iterable of hints, `{ project }` or `{}`
  when any project may have changed. A hint carries no data: the supervisor
  reads `list(project)` again. When the stream ends or throws, the supervisor
  watches again and reads every project. Without `watch()`, the supervisor reads
  every project each `pollEvery`.

`worktrunk({ roots })` uses `wt` and `git`. Each root is an absolute path or
starts with `~/`, and a `*` segment matches any directory. A matched directory
is a project when it is a main checkout. Its id is what the `*` segments
matched, joined by `/`, or the directory's name when the root has no `*`. A
space without `roots` finds every main checkout directly in the workspace root.
`list` reads `branch.<b>.description` from git config. `create` writes it before
`wt switch --create` and unsets it when that fails. `create` runs
`wt switch --create`, so your worktrunk config decides where the worktree goes,
and its hooks run. Without a base, `create` first runs
`git fetch origin <default branch>` and makes the branch from
`origin/<default branch>`; the main checkout's HEAD, index and tree stay as they
are. When that fetch fails, `create` fails and creates nothing. A project
without an `origin` remote starts from the local default branch. `remove` runs
`wt remove --foreground`. `refresh` runs `git fetch` and `git merge --ff-only`
against the main checkout's upstream; a main checkout without an upstream is
left as it is. Its `watch()` watches the git directories of each project (not
`refs/remotes`, so a fetch is no change) and installs nothing into your
checkouts. A project added after the supervisor started is found by the next
10-minute read.

### `terminal`

- **`run(project, worktree, argv, env, { title, space, cwd })`**: opens a new
  pane in the worktree with `argv` as the pane's own top process, and returns a
  handle (a string). `argv` gets the environment of your login shell, with `env`
  applied after the shell's startup files. The pane stays open after `argv`
  exits. `title` is the worktree's description (that of `<b>` for a worktree on
  `gtd/<b>`), when it has one. `space` is `{ name, machine, rex }`: the
  project's space, its machine and the space's `rex`, else the machine's, when
  either is configured; for a [leg](#legs) away from the box, its machine. `cwd`
  is the directory to open the pane in instead of the worktree, which such a
  machine does not have.
- **`status(handle)`**: `{ record, alive, busy, exit }`, or `undefined` when the
  pane is gone. `record` is the root OSC 7501 record (`state`, `kind`, `title`,
  `msg`). `exit` is `{ code }` once `argv` has ended (`128 + n` for signal `n`),
  else `null`.
- **`close(handle)`**, and optionally **`focus(handle)`** (brings the pane to
  the front of the person's terminal; `gtd workspace now` and the dashboard's
  **Open pane** call it), **`watch()`** (hints, each a handle whose status may
  have changed) and **`copy(space, from, to, marker)`** (copies a directory to a
  machine, whole or not at all, unless `to` has the file `marker` there; without
  it no leg leaves the box).

`rex({ server, shell })` opens one Rex session per project id and one window per
pane. `server` is a Rex server address as `rex -S` takes it; `shell` is the
login shell (Rex's default when absent). A pane of a project whose space or
machine has a `rex` opens on that server instead, with `--autostart=false`, and
its handle names that server. A handle without a server is on `server`. It has
`focus()` and `watch()`. `focus` also switches Rex app clients to the pane's
session: inside Rex, those attached to your session (the latest-connected app
client if none is); outside Rex, the latest-connected app client.

### `services`

- **`list(project, worktree)`**: the worktree's services, as
  `{ name, url, running, error }`. `url` and `error` are `undefined` when there
  is none. `worktree` is the worktree's path.
- **`up(project, worktree)`**: starts the worktree's services, and fails when
  one of them does not start.
- **`down(project, worktree)`**: stops the worktree's services, and no other
  worktree's.
- **`idle(project, worktree)`** (optional): the worktree holds a drive no more
  (see `limits`): its process reached a human gate, a signal wait, an error or
  its end, or its driver stopped. The adapter may stop the worktree's services.
  gtd never calls it for a main checkout.
- **`hold(project, worktree, held)`** (optional): `true` holds the worktree's
  services up until a person releases the hold with `false`. The worktree's
  detail on the dashboard has a Hold services (or Release services) button when
  `held` answers `true` or `false`.
- **`held(project, worktree)`** (optional): whether the worktree's services are
  held, or `undefined` when the worktree has no holds.

`pitchfork()` uses the daemons of the worktree's own `pitchfork.toml`, and
reports the URL of pitchfork's proxy as each daemon's URL. A daemon that is not
running gets the hostname `pitchfork proxy status` gives it, so its link starts
it. A daemon without a `port` has no URL.

A project with `services` in `projects` gets its own service stack in each
worktree. Its `template` is optional: an absolute path, or one that starts with
`~/`, read on the machine of the project's space. The workspace's `services`
sets `publicPort`, `setupTask` and `teardownTask` for every space process:

```ts
import { defineWorkspace } from "@pmelab/gtd/workspace"

export const workspace = defineWorkspace({
  services: { publicPort: 443 },
  projects: {
    portal: { services: { template: "~/stacks/portal.toml" } },
    shop: { services: {} },
  },
})
```

For a project with a stack:

- `up` (when gtd creates a worktree, or starts an item in one) registers the
  main checkout with the project's id as its label, so its hostnames carry the
  project's name and not `main`. With a `template`, it writes the template into
  the worktree's git directory and registers it with `pitchfork config add`, in
  the namespace `<project>-<worktree directory>` (the main checkout: the
  namespace `<project>`). Without a `template`, a worktree keeps the
  repository's own `pitchfork.toml`. Then it runs the project's setup task when
  the project defines it. `up` starts nothing: a service starts through
  pitchfork's proxy on its first request.
- Each time a space process starts, gtd runs `up` for the main checkout of each
  of the space's projects with `services`, so the main checkout's services
  answer through the proxy before any worktree exists. When `up` fails for a
  project, gtd logs it and goes on with the other projects.
- `down` (when gtd removes the worktree) runs the project's teardown task when
  the project defines it, stops the worktree's running services, removes the
  hold and detaches the template.
- `idle` stops the worktree's running services, unless they are held.
- `hold` starts all the worktree's services explicitly, so the proxy does not
  stop them when they are idle, and keeps them through the end of a drive until
  the release. The hold is a file in the worktree's git directory: it stays when
  the supervisor restarts and goes with the worktree.

`setupTask` and `teardownTask` name the mise tasks (default `bench:setup` and
`bench:teardown`), run with `mise run` in the worktree. A setup task that fails
fails `up`. A project without `services` works as before: `up` and `down` start
and stop the daemons of its `pitchfork.toml`, and `idle` does nothing.

When the project has a `kit`, its `mise.toml` can define the setup and teardown
tasks: mise reads it as its system config, in place of `/etc/mise/config.toml`,
so the worktree's own config wins. The tasks have the kit's absolute path in
`GTD_KIT`, and gtd writes that path in place of `$GTD_KIT` and `${GTD_KIT}` in
the template: a daemon can run `bash "$GTD_KIT/postgres.sh"`. Daemons do not
have `GTD_KIT` in their environment.

`publicPort` replaces the port of every service URL that has one, for a proxy
that is reachable on another port than pitchfork binds. The port drops when it
is the scheme's default (`443` for `https`, `80` for `http`). `publicPort` must
be an integer from 1 to 65535. It is unset by default, and URLs stay as
pitchfork reports them.

### `actions`

- **`list(worktree)`**: the worktree's actions, as
  `{ id, label, status, fields }`. `status` is the worktree status the action is
  offered in: `idle`, `needsYou`, `error`, or `any`. An action for `idle` is a
  start action of the dashboard. Each field is
  `{ name, type, required, choices, help }`, and `type` is `flag`, `select` (one
  of `choices`) or `text`.
- **`argv(worktree, id, values)`**: the action's command line. `values` has a
  value for each field that was filled in: `true` for a flag that is on, a
  string otherwise. Each value must reach the action unchanged. The adapter may
  refuse a value with an adapter error, but it must never change it.

The supervisor checks the values against the fields, then runs the argv in the
worktree as its own child process, never in a pane and never through a shell,
with the supervisor's environment. The Projects view shows the action's exit
code, and the first line of its stderr (else its stdout) when it fails. An
action that runs when the supervisor stops is stopped with it. Every action gets
`GTD_WORKSPACE_STATUS`, a JSON object with `status` (`idle`, `needsYou`,
`working` or `error`), `errorKind` (`stalled`, `crashed`, `driver` or `note`)
and `message` (when the worktree has them) and `commit` (the worktree's HEAD
commit). When a start action exits 0, the supervisor starts the driver.

`mise()` makes the mise tasks of the worktree into actions: `start:*` for idle,
`gate:*` for needs you, `error:*` for error and `any:*` for any status. Hidden
tasks are left out. The task's description is the label, and its usage spec
gives the fields: each `arg` is a text field, each `flag` that takes a value is
a text field, each flag without a value is a flag field, and one with `choices`
is a select field. mise reads a flag's value that spells one of the task's own
flags (for example `--dry`) as that flag, so `mise()` refuses such a value.

### `notifications`

Every operation is required.

- **`init({ stateDirectory })`**: called once when the supervisor starts.
- **`publicKey()`**: the VAPID public key (URL-safe base64) the browser
  subscribes with.
- **`subscribe({ subscription, kinds, login })`**: keeps a device.
  `subscription` is the browser's push subscription (`endpoint` and `keys`),
  `kinds` the kinds it ticked, `login` its tailnet login. A second call with the
  same endpoint replaces the old record. A change of kinds uses this call.
- **`unsubscribe(endpoint)`**: forgets the device.
- **`device(endpoint)`**: `{ kinds }`, or `undefined` when the adapter does not
  know the endpoint.
- **`publish({ key, kind, title, body, url, priority })`**: delivers one
  notification. `kind` is `needsYou`, `error`, `feedFailing`, `configError`,
  `mainStale`, `note`, `reaction` or `notice`. `url` is where a tap leads, or
  `undefined`. `priority` is `high`, `default` or `low`. The supervisor sends
  each key once; the adapter may ignore `key`. With `endpoint` set (the
  dashboard's test notification), it goes to that device only. Fails with an
  adapter error.
- **`problem()`** (optional): why the adapter cannot send at all, or
  `undefined`. While there is one, the supervisor publishes nothing, prints
  `notifications: off — <problem>` at start and shows it on the dashboard's
  Notifications screen.

The supervisor logs a failed publish once for each failure message, and again at
its 10th, 100th, … time with the count; a publish that goes through resets the
counts. The Notifications screen has a "Send a test notification" button for the
device it runs on.

The supervisor serves the routes for the public key, subscribe, unsubscribe and
device behind the tailnet check, and adds one `audit.log` line for each
subscribe and unsubscribe. A userland adapter that does not implement every
operation is refused at load. A `gtd.workspace.ts` that imports an adapter gtd
no longer bundles fails to load, and the supervisor reports a config error with
the runtime's message. Web Push is the default, so delete that line.

`webPush()` uses the `web-push` package. At the first start it makes a VAPID key
pair and keeps it in the [state directory](#security) with mode 0600; the VAPID
`sub` claim is the option `subject`
(`webPush({ subject: "mailto:you@your-domain.dev" })`), else the dashboard's
origin when it is `https:`. The subject must be an `https:` or `mailto:` URI on
a real domain: Apple's push service answers `403 BadJwtToken` to `localhost`, a
loopback address and the reserved `example.com`, `.test`, `.local` and
`.invalid` domains. Without a usable subject `webPush()` sends nothing and says
so through `problem()`. A device that subscribed under another VAPID key pair
must subscribe again. It keeps each device there with its login, its kinds and
its time: deleting the state directory makes each device opt in again. It maps
the priorities `high`, `default` and `low` to the Web Push urgency `high`,
`normal` and `low`, with a TTL of one day. The notification tag is the key
without its commit, so a newer notification for the same worktree and kind
replaces the older one on the device. `publish` tries every device that wants
the kind. A 404 or 410 from the push service deletes that device and is not a
failure. Any other failure makes `publish` fail after the last device, with one
adapter error that names the failed devices by login; gtd does not send again.

## Spaces

Every project is served by a space process: one `gtd workspace serve` per space,
on the space's machine. A project with `projects.<id>.space` belongs to that
space; the projects without one belong to a space process on the box. The
supervisor starts the space processes of the box as its own child processes,
those of a machine with `ssh` as `ssh <target> gtd workspace serve`, and those
of a machine with `command` by running that command. It reads each project
through its space process, which runs, on its machine:

- the bundled `worktrees` (worktrunk, over `spaces.<s>.roots`), `services`
  (pitchfork) and `actions` (mise) adapters.
- `gtd next --json`, `gtd history branch --json`, driver one-shots and the reads
  of the files in a worktree.
- the commands gtd runs in a worktree (actions, Triage, Resolve, `gtd signal`
  with its data, the time a wait began, a reaction's `exec`), and the reads and
  writes of its gate page.
- a watch of each worktree's `.gtd/`: a change to `SIGNAL.json` or a steering
  file reaches the supervisor at once, as an event.

The supervisor itself keeps the feeds, dispatch, the limits, the dashboard and
the notifications. Driver panes open on the `rex` server of the project's space,
else of its machine. Install the same gtd on each machine with `ssh` or
`command`, on the `PATH` of its user.

A machine that ssh cannot reach takes a `command` that connects to
`gtd workspace serve` some other way. For example, on the machine, serve it on a
Unix socket, one process per connection:

```sh
socat UNIX-LISTEN:$HOME/.gtd-space.sock,fork EXEC:"gtd workspace serve"
```

Forward that socket to the box (for example with `rex forward -L`), and set
`command: ["socat", "-", "UNIX-CONNECT:/run/user/1000/gtd/mbp.sock"]`.

A space is online from the space process's answer to `hello` until the process
ends. A space that does not answer `hello`, or list its projects, within 10s is
offline, and the supervisor starts without its projects; any other request fails
after 10 minutes. While it is offline, the dashboard shows a banner, and its
projects and their last known worktrees show an `offline` badge. Dispatch starts
no drive there: its feed items wait in the Inbox with `space <name> is offline`.
The supervisor starts the process again after 1s, then after twice the wait
before, up to one minute.

The drives that run in a space's projects when it goes offline keep running in
their `rex` windows. Once it is back, the supervisor reads their panes and
worktrees again; it does not restart them. A restart of the supervisor starts
the space processes again and leaves the drives alone. When a machine's spaces
go offline with drives running, one notification for the machine says so
(`mbp is offline: 1 drive running`, counting the drives of all its spaces); no
other one follows until its spaces were online again. A machine that goes
offline with no drive running sends none.

### The space protocol

`gtd workspace serve` reads one JSON request per line on stdin and writes one
JSON message per line on stdout:

- **request**: `{ "id": 1, "kind": "worktrees.list", "args": ["portal"] }`.
  `kind` is `hello`, `<adapter>.<operation>` for an operation of the
  `worktrees`, `services` or `actions` adapter, one of the reads `next`,
  `branchHistory`, `fingerprint`, `readFile`, `isPidAlive` and `oneShot`,
  `signal` (`[worktree, { kind, fingerprint?, data? }]`), a gate page's
  `ui.run`, `ui.headSha`, `ui.readLocalGtdVersion`, `ui.readFile`,
  `ui.readMedia` and `ui.writeFile`, or one of the subscriptions
  `worktrees.watch` and `watchFile`. `unwatch` with a subscription's request id
  ends that subscription.
- **reply**: `{ "id": 1, "ok": true, "value": … }` or
  `{ "id": 1, "ok": false, "error": { "message": "…", "adapter": "…", "op": "…" } }`.
  A line that is no request gets a reply with `"id": null`.
- **event**: `{ "id": 7, "event": … }` for the subscription that request 7
  opened: a watch hint (`{ "project": "portal" }`), or `null`: for `watchFile`,
  a changed file; for `worktrees.watch`, the end of the space's watch, after
  which the supervisor watches again and reads every project.

The first request must be
`{ "id": 1, "kind": "hello", "args": [{ "version": 3, "roots": ["~/src/*"], "services": { … } }] }`.
`services` is the workspace's `services`, with `projects`: the `services` of
each of the space's projects that has some. A space answers
`{ "version": 3, "watches": true }`, or an error when the version is not its
own. `watches` is `false` when its worktrees adapter has no `watch()`: the
supervisor then reads that space's projects each `pollEvery`. Every request
before `hello`, and an unknown kind, gets an error reply; the process goes on.

## Legs

A leg is one driver of one process on one machine, from a wake (dispatch, a
signal, a Proceed, an orphan restart) to the next rest that needs no driver (a
human gate, a wait for a signal, idle, an error). The worktree, its gate pages
and its space process stay where its space is; at each wake the supervisor
places the leg on a machine.

```js
export const workspace = defineWorkspace({
  machines: {
    workbench: { rex: "unix:///run/user/1000/rex.sock", maxDrives: 4 },
    mbp: {
      rex: "tcp://mbp:7400",
      maxDrives: 2,
      capabilities: ["xcode", "ios-device"],
    },
  },
  projects: {
    leyden: {
      needs: ["xcode"],
      workflows: { "device-install": { needs: ["ios-device"] } },
    },
    portal: {},
  },
})
```

A process's needs are its project's `needs` and the `needs` of its workflow in
`projects.<id>.workflows`. A project without `needs` needs the box's name. Here,
every `portal` leg runs on the box, a `leyden` leg runs on `mbp`, and a
`device-install` process of `leyden` needs `xcode` and `ios-device`. `mbp` holds
no space: it only runs legs.

The supervisor picks the machine in this order:

1. Only machines that have every need and a free drive slot: their `maxDrives`,
   and the space's `maxDrives` and the project's `wip` as for any drive.
2. Of those, the machine of the process's last leg, then the box, then any
   other.
3. When no machine fits, the process waits in the queue with the reason, such as
   `waiting for a machine with xcode` or `mbp is full`, and the supervisor tries
   again when a slot frees or a machine comes back.

A leg on the box drives as any driver does. Before a leg on another machine
starts, the supervisor commits a lease, `gtd(check): leg → mbp`, on the process
branch. Every driver reads the open lease, and a driver that is not the leased
leg refuses to start, also one you start by hand. The leg pushes its commits to
the box after each landing and exits at a human gate; its rest closes the lease
with a hand-back commit. `gtd next` and the dashboard show both commits, but
they are no steps.

Before the lease, the supervisor copies the skills that the workflow pins to the
machine with `rex cp`, when it does not have them. The leg runs the supervisor's
own gtd version with `mise exec`. The supervisor never starts a machine's Rex
server. When the machine does not answer, or the pane does not open, the process
stays in the queue with the reason.

Set up on each machine that runs legs:

- a running Rex server that the box reaches at the machine's `rex`, and `mise`,
  `git` and `socat` on the `PATH` of its panes;
- the supervisor's socket (`drivers.sock` in its state directory), forwarded to
  `leg.supervisorSocket`;
- a git socket of the box, forwarded to `leg.gitSocket`. The box must serve the
  `git daemon` protocol there, with pushes on and with absolute paths, only to
  you:

  ```bash
  socat UNIX-LISTEN:$HOME/.local/state/gtd/git.sock,fork,mode=600 \
    EXEC:"git daemon --inetd --export-all --enable=receive-pack --base-path=/"
  ```

The supervisor sets `receive.denyCurrentBranch` to `updateInstead` in the box's
repository: the box's worktree then has the files and the HEAD of each commit
that the leg pushes. git refuses a push while that worktree has uncommitted
changes, so do not edit there during a leg.

A leg's pane opens on its machine's `rex`, and the dashboard shows `leg on mbp`
with **Open pane** beside it, which brings that pane to the front. When the
leg's pane ended in an error without a hand-back, for example because the
machine could not install gtd or reach the box, Retry writes the hand-back on
the box and places the process again from the last commit the leg pushed. While
the machine sleeps, the leg pauses and the dashboard shows
`leg on mbp, unreachable since …`, as it does when the leg crashed or its pane
is gone; there is no timeout. The time is when the running supervisor first
could not reach the leg. **Take back**, in the Actions tab while a leg holds the
process, asks for confirmation, then writes the hand-back on the box: the
process rests at the last commit the leg pushed, and the next Proceed or Retry
places it again. The leg's later pushes are refused, and it ends. A pin built
before leases cannot drive a leased process, so the supervisor never places a
leg of a process with such a pin away from the box.

### The stack of a leg

A leg on another machine brings up the stack of a project with
[`services`](#services) before its driver starts. The project's `kit` holds what
the stack needs there:

```js
projects: {
  leyden: {
    needs: ["xcode"],
    kit: "~/stacks/leyden",
    services: { template: "~/stacks/leyden/pitchfork.toml" },
  },
},
```

- Before the lease, the supervisor copies the kit to the machine with `rex cp`,
  when the machine does not have this content yet. It copies the whole
  directory, so keep checkouts and secrets out of it. `GTD_KIT` is then the path
  of the copy. The `template` must be a file in the kit: else the process stays
  in the queue with the reason.
- The leg attaches the template to its worktree, runs the setup task there, then
  starts every service. The stack starts empty each time. The setup and teardown
  tasks come from the kit's `mise.toml` (file tasks are not read), or from the
  repository, whose own config wins. In a kit's task use `dir = "{{cwd}}"` for
  the worktree and `$GTD_KIT` for the kit, not `config_root`. When the setup
  task or a service fails, no driver starts.
- When the driver ends, at the hand-back and also when the box refused a push,
  the leg runs the teardown task, stops the services and removes the worktree
  with the data in it. Data that a service keeps elsewhere is for the teardown
  task to delete.
- A hold keeps a stack up only on the box. While a person holds the services of
  a worktree, gtd places its process only on the box. When the box does not have
  its needs, the process waits in the queue until the release.

The machine needs `pitchfork` on the `PATH` of its panes. When the repository
has its own `mise.toml`, the machine's mise must trust the leg worktrees: add
`~/.local/share/gtd/mirrors` to `trusted_config_paths` in its mise settings.

## Security

Every request, to the dashboard and to the gate pages, must come from a tailnet
user in `ui.users`. Other users get 403. With `--http`, your proxy is trusted to
check the user. Requests that change state must be POSTs with a JSON body from
the dashboard's own origin.

The commands for your scripts reach the supervisor through the unix socket
`socket` in its state directory. Only you can open it: the socket is 0600 and
its directory 0700. These file permissions are the authentication.

The supervisor keeps its state in a directory of its own for each workspace,
below `~/.local/state/gtd/workspace/` (`$XDG_STATE_HOME/gtd/workspace/` when
that is set). The directory's name is a hash of the workspace root. Nothing goes
into your repositories. Deleting that state loses the notes, the pauses, the
sent notification keys (the next start is a silent baseline), the VAPID keys and
the subscribed devices. gtd keeps no item there: the claims are on the
worktrees' branches, and the next polls offer every item again.

These state changes add one JSON line: Proceed, Retry, New worktree, Remove,
Take back, Note, Pause and Resume, and each removal at the end of a process. A
run of an action adds none. The lines go to `audit.log` in that directory, with
`time`, `identity` (the tailnet login, `-` when unknown), `endpoint`, `project`,
`worktree`, `action` and `outcome`. It never holds the values of fields. When
the log reaches 1 MiB, it moves to `audit.log.1`, replacing the older one.
