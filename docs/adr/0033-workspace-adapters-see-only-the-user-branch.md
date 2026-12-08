# Workspace adapters see only the user branch

Status: accepted.

A process runs on `gtd/<b>`, never on `<b>`. Only gtd's core knows that `<b>`
and `gtd/<b>` are one branch. A workspace adapter only ever gets the user branch
`<b>`: in `create`, `switch`, `unpushed`, `claim`, `own` and `disown`. When
`list` reports a worktree on `gtd/<b>`, core gives it the claim, the owned mark
and the description of `<b>`, which it reads with the adapter's `branches`
operation.

The pair is gtd's own concept. When an adapter has to know it, each adapter
implements it again, and a userland adapter that gets it wrong loses the
ownership or the claim of a worktree silently, as soon as its process moves to
`gtd/<b>`. Then gtd does not clean the worktree up, or starts its item again.

## Considered options

- **Every adapter maps `gtd/<b>` to `<b>` (before).** worktrunk shared the owned
  mark between both branches, and rex took the description of `<b>`. The rule
  was implemented again in five supervisor modules, and the contract kit could
  not test it.

## Consequences

- This is a breaking change to the adapter contract (ADR 0013): `list` no longer
  reports `foreground`, and a userland adapter needs `branches` so that a moved
  worktree keeps its claim and its owned mark.
- worktrunk moves a `branch.gtd/<b>.gtd-owned` mark that an earlier version
  wrote to `<b>`, once, so that worktrees made before the upgrade stay owned.
- The terminal adapter gets the worktree's name from core as `title`; it does
  not read the branch itself to find it.
