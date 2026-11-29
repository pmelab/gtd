# The ship step is named commit

The flow step `ship()` is now `commit()`. The step makes one squashed commit on
the user's branch and does nothing else: no push, no pull request, no deploy.
"Ship" suggested all three. ADR 0015 keeps its title and text as written.

`ship` stays as a deprecated alias of `commit` (and `ShipOptions` of
`CommitOptions`) for at least one release, so a pinned workflow keeps building.

Persisted names do not change: new landings still write `refs/gtd/shipped/*`
only on old formats, and replay still reads `Gtd-Shipped:` and that ref. No
`Gtd-Format` bump was needed. The step kind is not persisted, because replay
runs the config again. We chose this over a format bump because a rename of
names that history already holds would break replay of old processes for no gain
to the user.
