# The supervisor reads history through gtd

Status: accepted.

The [supervisor](../../GLOSSARY.md#supervisor) reads a process's history only
through gtd commands with `--json` (`gtd next`, `gtd history branch`), run in
the worktree. It never reads git directly. The engine owns replay and the commit
codec, so one reader decides what a commit says. The supervisor decides nothing.
It shows what gtd answers. A copy that reads git drifts silently from the commit
format, and only a test on a real git repository can check it.

## Considered options

- **A git reader in the supervisor (before).** The retrospective parsed commit
  subjects and trailers with its own copy of the codec. A change to the commit
  format had to be made in both places, and no test failed when it was not.
- **The codec in `src/wire`, shared with the supervisor.** The supervisor's git
  is a raw argv runner with no twin, so its tests would still need real git.

## Consequences

- A new fact on the dashboard is a new additive field in a gtd command's
  `--json` document, documented in `docs/cli.md`.
- The supervisor's tests answer the gtd command from a twin.
- A worktree that runs its own older gtd, without the command, shows no
  processes in the retrospective tab.
