# Step names are derived

Status: accepted, not yet implemented.

A step's name is derived from the enclosing function, the scope and the call
order, not written as a literal. A `label` is the only display name and may
change freely. We chose derived names over literals because unique literal names
had to be maintained by hand across reused flow code, and over file-and-line
names because those change on every edit elsewhere in the file and break a
repin.

## Consequences

- Renaming the enclosing function or reordering calls is a divergence for a
  running process, healed by `gtd repin`.
- History and `gtd history` show derived names; people read labels.
