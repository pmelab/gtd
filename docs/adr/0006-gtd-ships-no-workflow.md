# gtd ships no workflow

gtd is an engine, not a method. Every workflow is the consumer's own code in
their `gtd.config.ts`. gtd once bundled a default workflow and later kept one in
a separate repository; both were removed, because a shipped workflow's step
names and conventions became gtd's public API and pulled the engine toward one
way of working.

## Consequences

- gtd assumes no forge, review model, branching convention or ticket system.
  Pushing a branch, opening a pull request or updating a ticket is a `run()`
  step that a workflow writes, so gtd fits any team's process without the team
  adopting gtd.

## Amendment: gtd ships no helpers

gtd also ships no helpers for writing workflows: no workflow kit, script
builders, judges built on `judge`, validator combinators or string utilities.
They belong to the repository that uses them, for the same reason as a shipped
workflow: their conventions became gtd's public API. gtd keeps only what needs
the engine: the steps, `scope`, `workflow`, the state reads, the validator
mechanism and the steering schema.
