@inmem
Feature: A write command prints its own outcome line

  `gtd land`, `gtd abandon` and `gtd restore` make their git writes and
  print one human-facing outcome line, the same in memory and live.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "start")
        await agent("working", "go")
      })
      """
    # The process base the abandon scenario names is this last setup commit.
    And a commit "chore: add README.md" that adds "README.md" with:
      """
      # a project
      """
  Scenario: a landed transition prints the transition row
    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    When I run gtd land
    Then it succeeds
    And the output contains "-> idle → working"

  Scenario: a no-op step prints a note naming the resting state
    When I run gtd land
    Then it succeeds
    And stdout contains "nothing to do at \"idle\""
    And the output contains "nothing to do at \"idle\""

  Scenario: gtd abandon names the commit HEAD is back at
    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): idle → working"

    When I run gtd with args "abandon"
    Then it succeeds
    And the output contains "abandoned the process resting at \"working\""
    And the output contains "chore: add README.md"
    And the output contains "resting at \"idle\""
