# Steps are injected by scope

Status: accepted, not yet implemented.

The step functions (`agent`, `human`, `run`, `judge`, `wait`, `commit`) are no
longer exports. A flow receives its root set of steps and `scope`, and
`scope({ model, system, skills }, fn)` hands `fn` the steps of one
[conversation](../../GLOSSARY.md#conversation). `agent` exists only inside a
scope and takes no model, system prompt or skills: those belong to the scope.
We chose this over per-turn options because a turn that changes the model,
system prompt or skills mid-conversation breaks prompt caching and the agent's
continuity, and the old runtime check for it could only fail after the fact. Now
the mistake cannot be written.

## Consequences

- One conversation per `scope` call. A conversation that spans loop iterations
  puts the scope outside the loop.
- Reusable flow code takes the steps as an argument.
- A repository can no longer override a scope's skills; the environment provides
  the skills a scope names.
