# Actions run as child processes of the supervisor

Status: accepted. Amends ADR 0001 and ADR 0034.

ADR 0001 has the supervisor run each action in a terminal pane of its own, as it
runs a driver. An action needs no terminal: nobody types into it, and its result
is an exit code and some output. A pane cost a poll of its status every two
seconds until the action ended, and left a pane to close.

The supervisor now runs each action, and a dispatched `gtd start`, as its own
child process, as it already ran Triage and Resolve. Its exit and output come
from the process. Only drivers (`gtd drive`) get a pane, as a person and the
agents' TUIs work in it. An action of a project on a space runs on the space
through the space process (ADR 0034), which returns its exit and output.

## Considered options

- **Keep panes, wait for an event instead of polling.** The pane stays, and so
  does its cleanup, for a command nobody watches.
- **Detach the action and pick up its result after a restart.** It needs a place
  to keep the result and a way to find the process again.
- **A child process that ends with the supervisor (chosen).**

## Consequences

- An action that runs when the supervisor stops is stopped with it, and the
  restarted supervisor does not follow it. A dispatched start stopped this way
  leaves its worktree idle with the claim.
- An action runs in the supervisor's environment, not a login shell's.
- Nobody can watch an action live. Its exit and the first line of its output
  show on the dashboard.
