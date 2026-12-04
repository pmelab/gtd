@inmem
Feature: a refused landing at a person's gate keeps the driver at the gate

  When a person proceeds and gtd refuses to land the steering file, the driver
  does not end: it shows the reasons and waits at the same gate again. An
  agent's refused landing still gets two fix turns, then ends the driver.

  Background:
    Given a drive project with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write .gtd/NEXT.md to start")
        await agent("build", "Build it.")
        await human("review", "read the review", { file: ".gtd/REVIEW.md" })
      }))
      """
    And the drive file ".gtd/NEXT.md" holds:
      """
      build it
      """
    And the agent writes "built" into "out.txt"

  Scenario: proceed with an unlandable steering file leaves the driver at the gate with the reasons
    Given a driver stands at the gate
    And I will press "p"
    And I will press "q"
    When I run gtd drive --wait
    Then the drive screen shows "landing refused — gtd land: .gtd/REVIEW.md is missing; restore it before landing."
    And the drive screen shows "status:blocked:review:gtd land: .gtd/REVIEW.md is missing; restore it before landing."
    And the drive HEAD is unchanged since the gate
    And gtd drive exits 130
