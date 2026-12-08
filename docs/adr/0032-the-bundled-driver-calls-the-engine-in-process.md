# The bundled driver calls the engine in-process

Status: accepted.

`gtd drive` calls the engine in-process and gets typed results: the next beat as
the wire's beat document, and the outcome of a landing. It parses no JSON and no
stderr. `gtd next --json` and `gtd land` are the contract for external drivers
only. The driver is part of the pin (ADR 0005, ADR 0019), so it always runs with
the same engine and gains nothing from a string protocol. JSON stays the
agent-agnostic surface for every other driver (ADR 0012).

## Considered options

- **The driver runs gtd's own commands and parses their output (before).** The
  driver kept its own copy of the beat type and read refusal reasons from
  stderr. A change to the loop spread to the command line, the twin and the
  parser.

## Consequences

- There are two read paths over the same two engine calls: `gtd next --json` and
  `gtd land` encode what the bundled driver gets as typed values. Both paths
  must stay one call each, so that they cannot drift.
- The output of `gtd next --json` and `gtd land` does not change for the bundled
  driver's sake; a field the driver needs is a field of the beat document.
