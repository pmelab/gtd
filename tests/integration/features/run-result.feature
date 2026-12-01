@inmem
Feature: run resolves to { exit, output }

  A run step always lands. Its output is committed with the landing and gone
  from the next tree; the flow reads it as the step's result.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, run, scope }) => {
        await human("idle", { message: "write NOTE.md to start a process" })
        const result = await run("shipping", "ship-it")
        await scope({}, ({ agent }) =>
          agent("after", `shipping exited ${result.exit}: ${result.output}`),
        )
      }
      """
    And the working tree is committed as "chore: gtd config"

  Scenario: a failing script's output reaches the flow without a report file
    Given the shell command "ship-it" exits 3 with:
      """
      push rejected
      """
    And a file "NOTE.md" with:
      """
      Ship it.
      """
    And gtd lands "gtd(human): idle → shipping"
    And I run the pin beat
    When I run the script beat
    Then it succeeds
    And the last commit subject is "gtd(check): shipping → after"
    When I run gtd next with "--json"
    Then stdout contains "shipping exited 3: push rejected"
    And the process rests at "after"

  Scenario: the log is in the landing commit and gone from the next tree
    Given the shell command "ship-it" exits 0 with:
      """
      shipped
      """
    And a file "NOTE.md" with:
      """
      Ship it.
      """
    And gtd lands "gtd(human): idle → shipping"
    And I run the pin beat
    When I run the script beat
    Then ".gtd/run/shipping#1.log" at "HEAD" contains "shipped"
    And the git status does not contain ".gtd"
    Given a file "OUT.txt" with:
      """
      carried on
      """
    And gtd lands "gtd(agent): after → gtd:unpin"
    Then ".gtd/run/shipping#1.log" is not in the tree of "HEAD"
