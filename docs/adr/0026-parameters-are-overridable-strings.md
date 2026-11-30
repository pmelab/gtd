# Parameters are strings that a start can override

Status: accepted, not yet implemented.

A workflow's only configuration is its [parameters](../../GLOSSARY.md#parameter):
flat strings with a default, each one overridable on `gtd start` with
`--param`, pinned and recorded on the process's first commit. Workflow factories
(`defineWorkflow`) and the `base` workflow option are removed. A value that a
start cannot override is code, not a parameter: a workflow built from prompt
builders or lens lists is a plain function call that TypeScript checks. We chose
this over load-time option schemas because a value a start cannot change gains
nothing from being a parameter, and the schema check duplicated the type checker.

## Consequences

- A start precondition (a required parameter, an allowed value) is checked at
  `gtd start`, not by a refusal in flow code.
- A process diffing against a moving ref (`main`) resolves it in a run step, so
  the commit is in history.
- The `Gtd-Var:` trailer becomes `Gtd-Param:` with a history format bump.
