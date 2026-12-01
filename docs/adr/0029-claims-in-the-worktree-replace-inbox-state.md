# Claims in the worktree replace inbox state

Status: accepted.

Whether an item has started is read from the source and the worktrees only.
Dispatch puts the item's [claim](../../GLOSSARY.md#claim) (`<feed>/<key>`) on
the branch of the worktree it makes, and an item is claimed while a worktree
exists on a branch that carries its claim. gtd stores no inbox: no started
items, no dismissals, no failed items, no propose mode. We chose this over a
stored inbox because two places that each said whether work had started
disagreed: an item stayed "started" after its worktree was gone, so a restart
needed a dismiss and a new key, and the workspace code kept its own records
beside gtd's to fill the gaps. Removing the worktree is now the one way to start
an item again.

## Considered options

- **A stored inbox with dismiss (before).** It remembered decisions that the
  worktrees and the source could not show, and it grew a second copy in
  workspace code.
- **The claim as a committed file on the process branch.** A start that fails
  before its first commit would leave no claim, and the item would start again
  on every poll.
- **Identity by key alone.** Renaming a feed would keep its claims, but two
  feeds could not use the same key. The feed's export name is part of the
  identity, so renaming a live feed starts its items again.

## Consequences

- A feed's query must leave out work that is in progress, done or blocked. A
  workflow moves its ticket out of the query, often as its first step. gtd knows
  no blockers.
- Item keys are stable source ids. A request to do the work again while the
  worktree exists reaches the process as a signal; after the worktree is gone it
  starts the item again.
- A failed start leaves an error worktree that holds the claim. Auto-clean never
  removes it or a live process, so a start is retried only when a person
  restarts or removes the worktree.
- A finished or abandoned process keeps its claim. A workflow that expects
  follow-up work waits for it instead of ending.
- An item carries a workflow and parameters, not a start action. The process
  records its parameters in its first commit, so it keeps its input without the
  item.
- Priority comes from the workspace's ordered priority rules, not from the feed.
- Work that starts nothing moves from feeds to jobs.
