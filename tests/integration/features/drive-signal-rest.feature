@inmem
Feature: a running driver lands a delivered signal at a wait step

  A wait step has no steering file. The signal that `gtd signal` delivers is its
  answer, so a running driver lands it at once. Any other change still waits
  for a person.

  Background:
    Given a drive project with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, scope, wait }) => scope({}, async ({ agent }) => {
        await human("idle", "write .gtd/NEXT.md to start")
        await agent("build", "Build it.")
        await wait("checks", { kinds: ["checks"] })
        await agent("ship", "Ship it.")
        await human("shipped", "check the release")
      }))
      """
    And the drive file ".gtd/NEXT.md" holds:
      """
      build it
      """
    And the agent writes "built" into "built.txt"
    And a driver stands at the gate

  Scenario: a delivered signal lands with no key press and runs the next step
    Given every drive project ran gtd with args "signal . checks"
    And I will press "q"
    When I run gtd drive --wait
    Then the drive HEAD moved since the gate
    And the drive screen does not show "not landed as an answer"
    And the agent ran 2 turns

  Scenario: a stray change at a wait step does not land
    Given the drive file "pnpm-lock.yaml" holds:
      """
      lockfileVersion: '9.0'
      """
    And I will press "q"
    When I run gtd drive --wait
    Then the drive HEAD is unchanged since the gate
    And the agent ran 1 turns
