@inmem
Feature: a run's log leaves the tree at the next landing

  The log is in the run's own landing commit. The unpin landing that follows
  it, which commits only the pin, takes it out of the tree and the worktree.

  Scenario: the unpin landing after a run keeps no log
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { human, run } from "@pmelab/gtd/flows"

      export default async () => {
        await human("idle", { message: "write NOTE.md to start a process" })
        await run("shipping", "ship-it")
      }
      """
    And the working tree is committed as "chore: gtd config"
    And the shell command "ship-it" exits 0 with:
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
    When I run the unpin beat
    Then ".gtd/run/shipping#1.log" is not in the tree of "HEAD"
    And the file ".gtd/run/shipping#1.log" does not exist
