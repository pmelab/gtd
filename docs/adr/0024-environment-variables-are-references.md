# Flow code never reads environment variables

Status: accepted, not yet implemented.

Flow code can name an
[environment variable](../../GLOSSARY.md#environment-variable) but never read
its value. A script reads it as the shell variable `GTD_<NAME>`; a prompt names
it as `{{env.<name>}}`; the driver fills in both, outside replay. We chose
references over a live read because a live value that flow code could branch on
made replay diverge between machines, and the rule against branching on it could
not be enforced. Now it holds by construction.

## Consequences

- Every machine replays the same text, and secrets never enter flow code,
  `gtd next` output or an engine-built prompt.
- Computing with an environment value moves into the script, or the value
  becomes a parameter.
- Validators get no environment values; one that needs the test command runs a
  run step.
