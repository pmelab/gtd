# Run output lives in history

Status: accepted, not yet implemented.

A run step resolves to `{ exit, output }`. The output is the step's
[run log](../../GLOSSARY.md#run-log): stdout and stderr merged in order, UTF-8,
colour codes stripped, in full. It is committed with the step's landing at
`.gtd/run/<step>#<n>.log` and removed from the tree right after, so replay reads
it from history and the next turn never sees it. We chose committed files over
returning output that only the driver saw, because replay must reach the same
result on every machine, and over report files that a script writes itself,
because they made every check pipe and reread its own output.

## Consequences

- "Outcomes live in the tree" becomes "outcomes live in history".
- Reruns and their cap are flow code: a loop over `run`.
- Run logs never reach the user's branch, and `changes()` does not list them.
- Verbose output in a fix loop grows the process branch.
