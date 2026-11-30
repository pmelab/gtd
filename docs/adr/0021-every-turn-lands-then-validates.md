# Every turn lands, then validates

Status: accepted, not yet implemented.

A step's turn always lands. A [validator](../../GLOSSARY.md#validator) then
judges the landed turn; when it returns errors, the same actor tries again at
`<step>#<n>` — an agent with a correction in the same conversation, a person
with the errors on the gate page. Flow code can no longer refuse a landing:
`refuse()` and `restart()` are removed. We chose "land, then validate" over
refusing before landing because every failed attempt then stays in the process
branch, where missteps can be analysed, and because one mechanism now serves
agents and people alike.

## Considered Options

- Refuse before landing when the validator only reads changes. Rejected: it
  hides failed attempts and needs two code paths.

## Consequences

- A forbidden write is committed to the process branch before the retry. It
  reaches the user's branch only if a later turn keeps it.
- The human-step modes (accept as-is, sign-off) become validators; every
  landing completes a human step unless its validator says otherwise.
- Retry caps and escalation are flow code: a validator returns `stop`, and the
  step resolves with the errors.
- Flow code throws no control signals, so `try`/`catch` around a step is safe.
- The engine keeps its own refusals (for example a landing at the default
  workflow's first step). They are not flow API.
