---
name: authoring
description: >-
  Write or edit a gtd workflow (the repository's `gtd.config.ts`). Use when the
  user asks to create a custom gtd workflow, customize or change their
  workflow's shape, add/remove/rename a step, add a gate/phase/review step,
  change what an agent is prompted to do, adjust fix caps, models, or steering
  files, or otherwise change the flow gtd runs.
---

# Authoring a gtd workflow

A gtd workflow is **plain async TypeScript**: a `gtd.config.ts` at the
repository root exports **workflows** — each an async flow, named by its export,
awaiting **steps** built from `@pmelab/gtd/flows`. Every export except `config`
is a workflow: a plain function, a `workflow(flow, options?)` call (it only
attaches options) or a `defineWorkflow` factory. The `default` export is the
ordinary start and is required. An export that is not a function fails the load,
so never export a helper or a value (`export const testCommand = "npm test"`) —
a helper function would be listed by `gtd start` as a workflow. Put helpers and
values in imported modules. A workflow's options — `defaults` (process
settings), `envDefaults` (environment settings), `summary`, `base` — go in
`workflow(flow, { … })` or a factory build, never in file-level exports:
exporting one of those names fails the load. `workflow()` returns a new function
and leaves `flow` untouched, so an already-wrapped flow (one a library exports)
can be wrapped again: `workflow(libraryFlow, { … })` — its options replace the
library's, nothing is merged. Every step is a commit; gtd finds where a process
rests by **replaying** the flow over the episode's commits, so the git history
IS the state and nothing is stored anywhere else.

Your job is to produce or edit that module so it loads cleanly and does what the
user wants. Driving a workflow once it exists is a separate concern — that is
what a driver does.

**Trust:** gtd evaluates `gtd.config.ts` on every command that resolves workflow
state (`gtd next`, `gtd lsp` and `gtd start` included). It is code the user's
repository runs; write it with the same care as a build script.

## Golden rule: start small, edit incrementally

gtd ships no workflow: the user's `gtd.config.ts` is the only one. There is no
`extends`/merge: the innermost `gtd.config.ts` walking up from the current
directory is the whole workflow. If one already exists, read it and edit it in
place. Otherwise start from the smallest flow that does the job — a single agent
step and a human gate — and grow it:

```ts
import { workflow } from "@pmelab/gtd/flows"

export default workflow(async ({ human, scope }) => {
  await scope({}, ({ agent }) =>
    agent("build", "Implement what TASK.md asks for."),
  )
  await human("approve", "Review the change, then run `gtd land`.", {
    acceptClean: true,
  })
})
```

Reach for `@pmelab/gtd/workflow-kit`'s building blocks (`gate`, `healthy`,
`qualityLap`, …) before re-implementing them.

Make one small change, **verify it loads** (see "Verify"), then make the next. A
workflow that fails to load breaks every gtd command in the repository.

## The step API

| Call                           | Actor   | Rest content | Resolves to                            |
| ------------------------------ | ------- | ------------ | -------------------------------------- |
| `agent(name, prompt, opts?)`   | `agent` | `prompt`     | `void`, once an agent turn landed      |
| `human(name, message?, opts?)` | `human` | `message`    | `void`, once a person landed           |
| `run(name, body, opts?)`       | `check` | `script`     | `void`, once the run's tree landed     |
| `judge(name, spec)`            | `judge` | `message`    | `{ answers, truncated }`               |
| `restart()`                    | —       | —            | never: ends the episode from any depth |

- `run` body: a POSIX `sh` string the driver runs verbatim. Decide in flow code,
  then render the script from those values — `check(name, command, …)` and the
  exported `checkScript`, `revertScript`, `restoreScript`, `removeScript`,
  `moveScript` and `quote` do that for the common cases. **A run's outcome is
  what it leaves in the tree** — read it back with `changes()` and `read()`.
- `judge` takes
  `{ questions, evidence, message?, label?, file?, mode?, base? }`. Questions
  are
  `{ id, primitive: "noul" | "yesno" | "choice" | "score", instructions, criteria }`
  (`yesno` is `noul`); `evidence` is an object of strings, the
  `judgeBudgetBytes` var split evenly across its keys. It resolves to `answers`
  — one `{ answer, p }` per question id (a `noul` reads back as `"yes"`/`"no"`),
  `undefined` when the verdict left it out — and `truncated`, the evidence keys
  the budget cut. Compare answers with plain `if`s; landing with no verdict
  leaves every answer `undefined`, so make `undefined` take the conservative
  branch.
- A person or a driver sees a rest as one of the five content kinds `capture` (a
  dirty tree at a human step), `message`, `script`, `prompt`, `stalled`. Every
  step you add must fit one of them; there is no sixth.

Options (all optional): `label`, `file` (a `.gtd/` path), `mode` (needs `file`;
`qa`, `review`, `findings`, or a `config.modes` name), `message` (human/judge),
`model`, `system` (agent), `allowEmpty` (agent), `keep` (agent, not with
`allowEmpty`), `acceptClean` (human), `approve` (human, not with `file`/`mode`),
`base` (the commit the step reviews since — what `gtd base` prints). The types
reject the combinations replay refuses.

Helpers — pure reads of the commit replay stands on (the tree the last step
left, never the live working tree): `read(path)`, `glob(pattern)`,
`changes(glob?)` (what the last step changed: `{ path, status, before, after }`
per path, `status` one of `"added"`/`"modified"`/`"deleted"`, plus `paths` and
`get(path)`), `sections(text)` (`## ` headings), `openQuestions(text)` (a `qa`
document's unanswered questions), `settings` (process settings, pinned at
process start — safe to branch on), `envSettings` (environment settings, read
live — only for prompt text, step options and `run()` bodies, never a branch) —
`settingsOf(defaults)` types them by the declared names — `head()` (the commit
the flow stands on) and `start()` (the process's diff base). State a flow needs
across steps — a counter, the previous report, a review round's base — lives in
local variables; replay rebuilds them.

Composition: `scope(name, fn)` prefixes step names (`build.fix`) and sets their
**memory scope** (one `scope()` call = one agent conversation); `fn` receives
the steps of that conversation — `agent` exists only there, never at the root.
`scope({ name?, model, system, skills }, fn)` sets the conversation's model,
system prompt and skills; `agent()` takes none of them. Put the scope outside a
loop to keep one conversation across iterations. Reusable code takes the steps
as an argument, typed `Steps`. gtd limits neither a turn's skills nor its reads
and writes: the environment provides skills, and a validator checks `changes()`.
`refuse(message)` refuses the pending landing — call it right after the step
whose turn you reject. `@pmelab/gtd/flows` exports `requireProgress(file)`,
`requireAnswers(file)` and `requireRevert(edited, base)` among its ready-made
guards, and `check(name, command, report)` runs a command as a `run` step.
`@pmelab/gtd/workflow-kit` adds larger building blocks (`healthy`, `qualityLap`,
`review`, `reviewPointers`, `reviewCoverage`, …; see its reference,
`docs/workflow-kit.md`). A review step passes them to `validate:`; core only
checks the 🔍 format, and `changedRanges(changes)` gives the changed line
ranges. `sections`, `threads` and `openQuestions` throw outside a replay;
`@pmelab/gtd/steering` exports pure copies under the same names.

## Names, commits and history

- The step name is the `<to>` in `gtd(<actor>): <from> → <to>`, and every
  landing carries `Gtd-Step: <name>#<n>`. It is also the memory scope key (up to
  the last dot). Rename a step and every process resting on it diverges.
- An episode ends when the flow returns or calls `restart()`; the next starts at
  the flow's first step on an ordinary start — that step is where a finished
  process waits (typically a `human("idle", …)` step).
- `gtd start <name>` starts a process on the exported workflow `<name>` (an
  unknown name is a usage error; positional args are refused); bare `gtd start`
  lists them. A workflow that needs a setting declares it in `defaults` and
  calls `refuse(…)` while it is blank. A
  `base: (workflow, vars) => commitish | undefined` option fixes a started
  process's diff base (blank = default-branch merge-base).
  `--var <name>=<value>` only pins process settings: names the workflow's
  `defaults` declare — never an environment setting.

## Landing rules you are designing for

- **Agent turn changed something** → the step completes.
- **Agent turn changed nothing** → an **attempt**: an empty commit, the process
  stays; the next dispatch is a **stall**. Pass `allowEmpty: true` when "nothing
  to change" is a legitimate result (a reviewer approving by writing nothing).
- **Human landing changed nothing** → a no-op, the gate keeps waiting — unless
  `acceptClean: true`, which makes "change nothing" mean "accept as-is".
- **Run landed a clean tree** → the step completes; if replay comes straight
  back to the same step, the landing is **settled** (the driver stops).
- **Nothing the flow branches on explains the turn** → call `refuse(message)`:
  nothing lands, `gtd land` exits 1.

Branch on what the step left, not on who acted:

```ts
await run(
  "check",
  `${envSettings.testCommand} > .gtd/FEEDBACK.md 2>&1 && rm -f .gtd/FEEDBACK.md`,
)
if (read(".gtd/FEEDBACK.md") !== undefined) {
  await scope({}, ({ agent }) =>
    agent("fix", "Fix what .gtd/FEEDBACK.md reports, then delete it.", {
      file: ".gtd/FEEDBACK.md",
    }),
  )
}
```

Keep `.gtd/` clean across processes: a steering file should be deleted by the
step that consumes it. A workflow that accumulates files in `.gtd/` is almost
certainly a bug.

## Rules for flow code

Flow code is replayed on every command, so it must reach the same steps every
time it sees the same history. Only `run()` bodies are exempt: module top-level
code and every local import are evaluated on every command too, so they read no
`process.env`, clock, network or files either (a per-machine value is an
`envDefaults` setting). A process records the config's hashes when it starts and
warns whenever it differs. gtd does not read the source ahead of time: breaking
a rule shows up when replay runs, as an error or, for nondeterminism, as a
divergence later.

- No IO or nondeterminism in flow code — no clock, randomness, environment,
  network or filesystem. Read the tree through the helpers; do IO inside a
  `run()` body.
- Await only a step, `scope()`, or a function that steps. Anything else fails
  with `the flow awaited something that is not a step`. gtd does not flag a step
  you forget to await — turn on a `no-floating-promises` lint rule.
- One call site per step name — wrap a reused helper in two different
  `scope()`s.
- No `try`/`catch` around a step: `restart()` and refusals travel as exceptions.
- Only the options a step accepts; an unknown key fails naming the step.
- The default export is a flow that reaches a step on an ordinary start — the
  same step whatever the repository's files hold; every `mode` must exist.

## Verify (after every change)

1. **`gtd next`** — loads the workflow (printing every load error at once) and
   shows the resolved rest: step, actor, label, file. It never mutates, so run
   it as often as you like.
2. **A scratch repository** with at least one commit — make the change a step
   expects, run `gtd land --json=script | sh`, then `gtd next` to see where it
   went. A flow is code, so walking it is the only way to see its branches.

`gtd validate` is NOT for this — it validates a **steering file**, not the
workflow.

## Worked example: add an approval gate before building

Given a flow that plans, then builds, add a human sign-off between the two:

```ts
export default workflow(async ({ human, scope }) => {
  await scope({}, ({ agent }) =>
    agent("plan", "Write the plan to .gtd/PLAN.md.", { file: ".gtd/PLAN.md" }),
  )
  await human("approve-plan", {
    message:
      "`.gtd/PLAN.md` is ready. Edit it to adjust the plan, or change nothing — then run `gtd land` to start building.",
    label: "Approve the plan",
    acceptClean: true,
  })
  await scope({}, ({ agent }) =>
    agent("build", "Implement .gtd/PLAN.md, then delete it."),
  )
})
```

`acceptClean: true` is what makes an untouched landing approve; without it the
gate would wait for an edit. `approve-plan` sits in the `root` scope and is a
new, unique name. Verify: `gtd next` loads without errors, and in a scratch
repository a landing at `plan` now leads to `approve-plan`, and an untouched
landing there to `build`.

## No migration

A process's commits only make sense to the workflow that made them. If the
workflow changes under an in-flight process so its history no longer replays to
the steps its commits name, gtd refuses with a divergence error telling you to
run `gtd abandon`. Tell the user to finish or `gtd abandon` any in-flight
process before switching to the edited workflow.

## Notes

- This skill is versioned in the gtd repository, not auto-installed. When gtd is
  upgraded, re-copy it from the new version's `skills/authoring/SKILL.md`.
- Where this file and the code disagree, the code wins: the step API's own doc
  comments in `@pmelab/gtd/flows`.
