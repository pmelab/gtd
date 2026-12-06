# Steering files

A steering file is how an agent and a person talk during a process: the agent
writes it, the person reads and answers it — on the phone (a workspace gate
page), in an editor (`gtd lsp`), or by hand — and the next step reads the
answers back. A step names it with its `file` option. Every steering file has
the same format: a markdown document of **widgets**.

## Widgets

A heading of any level that opens with one of four emoji starts an input widget.
The text between the heading and the checkboxes is the widget's description; the
widget ends with its first checkbox list.

| Emoji | Widget           | Checkboxes                                         | Must be answered         |
| ----- | ---------------- | -------------------------------------------------- | ------------------------ |
| 🔘    | single select    | the options; the person ticks one                  | yes                      |
| ☑️    | multi select     | the options; the person ticks any                  | no                       |
| ❔    | boolean          | exactly one                                        | no — unticked means "no" |
| 🔍    | review checklist | hunk pointers, `./path#start-end` or `./path#line` | yes — every hunk ticked  |

A select may end with a `- [ ] ✏️` item: the person writes their own answer
after the emoji. Everything else in the file — headings without one of the four
emoji, prose, lists, code, tables, and text after a widget's checkboxes — is
static content.

```markdown
# Plan: rate limiting

The API has no limit today. This plan adds one per token.

## 🔘 Where is the counter stored?

Redis is already deployed; memory is lost on restart.

- [ ] Redis
- [ ] In process memory
- [ ] ✏️

### ☑️ Which endpoints?

- [x] `/search`
- [ ] `/upload`

## 🔍 Middleware

Adds the limiter in front of every route.

- [ ] ./src/middleware/limit.ts#1-40
- [ ] ./src/app.ts#12-14 — wires it in

## ❔ Ship behind a flag?

- [ ] Yes
```

## Annotations

The person may attach a footnote to any paragraph or widget:

```markdown
## 🔘 Where is the counter stored?[^1]

[^1]: Why store a counter at all?
```

An annotation sends the file back: a person may land with required widgets
unanswered as soon as the file holds one. So does a prose edit at a gate (see
below). The next steering step works what each annotation says into the document
and removes it — a steering step's turn may not leave one behind.

## Gates on a steering file

A human step with a `file` moves on when the person lands no change, or changes
only widget answers: ticks, selections, ✏️ answers, review-checklist ticks or
deleted hunk pointers. Any other change — a prose edit, an annotation, a renamed
option, an annotation inside a ✏️ answer — runs an agent turn, `<step>:revise`,
that works each edit and annotation into the document and removes the markers,
keeping the answers. Then the same gate shows the file again.

```ts
await human("answer", "Answer the plan.", {
  file: plan,
  revise: { context: "Keep the plan short.", model: "opus", rounds: 3 },
})
await human("reply", "Edit the reply.", {
  file: ".gtd/REPLY.md",
  revise: false,
})
```

`revise: false` turns this off for a gate whose prose is the answer. With
`rounds`, an edit after that many revise turns shows the gate again without one;
landing the file unchanged moves on.

## Steering steps

An agent step with a `file` is a steering step. gtd checks its turn itself:

- the file exists, and every widget in it is well formed;
- no annotation is left in it;
- with a [steering schema](#steering-schema), the file has its sections and
  widgets.

A turn that fails any of these goes back to the agent in the same session with
each problem as `file:line: message`. gtd opens the step's prompt with these
rules, a reference of every widget, and the lines the person last changed in the
file.

## Formatting

gtd writes every steering file it lands in one canonical form: paragraphs
refilled to 80 columns, a task item's continuation lines under its text,
headings, links, hunk pointers, code and tables left as written.
`gtd check --write <file>` does the same by hand.

## Steering schema

A step's `file` may be a schema instead of a path. gtd checks every agent turn
and every human edit against it, tells the agent the structure in its prompt,
lists the missing parts on the gate page, and `read(schema)` returns the file as
a typed document. The file format does not change.

```ts
import {
  many,
  reviewChecklist,
  section,
  singleSelect,
  steeringFile,
} from "@pmelab/gtd/flows"

const plan = steeringFile(".gtd/PLAN.md", {
  sections: [section("Plan"), section("Questions", many(singleSelect()))],
})
const review = (since: string) =>
  steeringFile(".gtd/REVIEW.md", {
    sections: [
      section("Review", many(reviewChecklist({ since, coverage: true }))),
    ],
  })
```

- `section(heading, ...parts)` is matched by its heading text, at any level. A
  heading the person or agent edited is a missing section. A footnote marker on
  the heading is not part of its text.
- A part is one widget (`singleSelect()`, `multiSelect()`, `bool()`,
  `reviewChecklist({ since, coverage })`) or `many(part)`, any number in a row.
  Static content is allowed anywhere.
- `reviewChecklist` checks every pointer against the change since `since`; with
  `coverage: true` every changed range must be listed too. `pointers: false`
  skips the pointer check, for a `since` outside the run.
- `gtd base` prints the resting step's review `since`, else the process's start.
