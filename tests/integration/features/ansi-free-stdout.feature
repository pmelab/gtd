Feature: gtd's own stdout never carries a real ANSI escape byte

  Package 11's guard rail: "ANSI only when stdout is a tty and `NO_COLOR` is
  unset" holds trivially for gtd itself, because gtd's own CLI/rendering path
  (`src/cli/Cli.ts`, `src/cli/Program.ts`) never inspects `isatty`/`TERM`/`NO_COLOR`
  for anything IT prints — there is no tty-conditional branch to get wrong.
  Nor do the *scripts it prints* for a driver to run: an outcome statement
  (`src/emit/OutcomeScript.ts`) is a plain `printf` with no colour and no terminal
  detection, so gtd's stdout carries neither a real ESC byte (0x1b) nor the
  source text of one, and neither does the script's own output when a driver
  runs it (`src/emit/OutcomeScript.test.ts` pins that under a real pty).

  Because of that, this feature does not simulate two different terminal
  contexts: gtd's own output has no branch on tty-ness for either tier to
  exercise, so "with a tty and without" is satisfied unconditionally rather
  than by two different terminal simulations — allocating a genuine pty would
  be disproportionate infrastructure for a property gtd's own code has zero
  conditional branching on.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { agent, human, run } from "@pmelab/gtd/flows"

      export default async () => {
        await human("idle", { message: "write NOTE.md to start a process" })
        await agent("working", "do the work described in NOTE.md", { allowEmpty: true })
        await run("checking", "echo hi")
      }
      """

  @inmem
  Scenario: no escape sequence appears in gtd's own stdout for a message, a prompt and a land
    When I run gtd next
    Then it succeeds
    And stdout contains no ANSI escape sequence

    Given a file "NOTE.md" with:
      """
      a note
      """
    And gtd lands "gtd(human): idle → working"
    And I run the pin beat
    When I run gtd with args "next"
    Then it succeeds
    And stdout contains no ANSI escape sequence

    # checking: a script rest (a `run` step with a shell string) — `gtd
    # next` prints the script text itself. The tree is already clean (NOTE.md
    # landed above); `working` allows an empty turn, so this clean landing
    # completes it, and the clean landing at "checking" below ends the flow.
    And gtd lands "gtd(agent): working → checking"
    When I run gtd with args "next"
    Then it succeeds
    And stdout contains no ANSI escape sequence

    # Landing the clean checking rest ends the flow (its unpin beat then
    # commits back to idle). This leg proves the landing's own output stays
    # escape-free.
    When I run gtd land
    Then it succeeds
    And stdout contains no ANSI escape sequence
