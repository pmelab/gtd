@inmem
Feature: gtd drive undoes the commits an agent makes

  gtd commits each step itself. When an agent runs `git commit` during its
  turn, the driver moves those commits back into the working tree, so the
  step's own commit holds all the work. Commits from before the turn stay.

  Background:
    Given a drive project with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write .gtd/NEXT.md to start")
        await agent("build", "Build it.")
        await human("review", "read the result")
      }))
      """
    And the drive file ".gtd/NEXT.md" holds:
      """
      build it
      """

  Scenario: two agent commits land as one step commit
    Given the agent commits these files in one turn:
      | path  | text | subject      |
      | a.txt | one  | agent: add a |
      | b.txt | two  | agent: add b |
    And I will press "q"
    When I run gtd drive
    Then the drive files "a.txt" and "b.txt" landed in the same gtd commit
    And no drive commit is titled "agent: add a"
    And no drive commit is titled "agent: add b"
    And the drive screen shows "undid 2 commits the agent made"

  Scenario: a turn without commits is left as it is
    Given the agent writes "built" into "out.txt"
    And I will press "q"
    When I run gtd drive
    Then the drive file "out.txt" reads "built"
    And the drive screen does not show "undid"
