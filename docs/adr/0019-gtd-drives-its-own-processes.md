# gtd drives its own processes

This decision replaces ADR 0001. gtd ships the driver as `gtd drive`: it runs
each script and each agent turn, and it makes the commits. We first let gtd only
print, so that any driver could run a process. In practice one supervisor drove
every process, and the contract between gtd and an external driver became large
and had races that we could not close from one side. We chose one owner for the
loop over a versatile protocol.

## Consequences

- The driver is part of the pin (ADR 0005). A process keeps the driver it
  started with, and a fix to the driver reaches a running process only through a
  repin.
- gtd makes each git write itself. No command prints a script for a driver to
  run, and gtd ships no guide to write a driver.
- Replay stays pure. `gtd drive` decides nothing about a process: what happens
  next still comes only from replay (ADR 0002, ADR 0003).
- The supervisor starts only `gtd drive`, in a terminal pane and never as its
  own child. The pane and the driver outlive the supervisor.
- gtd stays agent agnostic (ADR 0012): no workflow or history names an agent.
  The driver reaches the agent through an agent adapter, a TypeScript object
  with a bundled default, as the workspace adapters are (ADR 0013). The adapter
  is part of the pin too.
