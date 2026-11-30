# Six beat kinds, still closed

Status: accepted, not yet implemented. Supersedes ADR 0004.

Every rest resolves to exactly one of `capture`, `message`, `script`, `prompt`,
`commit` or `stalled`, and workflows cannot add to that set. `commit` is the
beat of a commit step, whose actor is now `commit` instead of `check`: nothing
executes, the driver lands at once, and the beat's content is the commit
message. When the user's branch has moved, the beat is `stalled` until a person
brings those changes in. We chose a new kind over a `script` beat with an empty
body because a commit step fails differently from a check (a moved branch, not a
red test), and a script beat that only printed made history read as if a test
ran.

## Consequences

- Every driver must handle `commit`. The change bumps the beat document schema
  and the history format.
- The set stays closed: a new need is expressed as one of the six.
