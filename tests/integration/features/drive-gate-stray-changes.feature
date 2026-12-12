@inmem
Feature: a change outside the gate's file is no answer at a gate

  A running driver lands the tree at a person's gate at once only when the
  change touches the gate's file. Any other change (a tool that rewrites a
  lockfile) is no answer: the driver stays at the gate with a note, and lands
  the tree only when a person proceeds.

  Background:
    Given a drive project with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write .gtd/NEXT.md to start")
        await agent("build", "Build it.")
        await human("review", "read the review", { file: ".gtd/REVIEW.md" })
        await agent("ship", "Ship it.")
        await human("shipped", "check the release")
      }))
      """
    And the drive file ".gtd/NEXT.md" holds:
      """
      build it
      """
    And the agent writes into ".gtd/REVIEW.md":
      """
      # Review

      looks fine
      """

  Scenario: a change outside the gate's file does not pass the gate
    Given a driver stands at the gate
    And the drive file "pnpm-lock.yaml" holds:
      """
      lockfileVersion: '9.0'
      """
    And I will press "q"
    When I run gtd drive --wait
    Then the drive HEAD is unchanged since the gate
    And the drive screen shows "the tree changed outside .gtd/REVIEW.md — not landed as an answer; p lands it"
    And the agent ran 1 turns
    And gtd drive exits 130

  Scenario: a person's proceed lands a change outside the gate's file
    Given a driver stands at the gate
    And the drive file "pnpm-lock.yaml" holds:
      """
      lockfileVersion: '9.0'
      """
    And I will press "p"
    And I will press "q"
    When I run gtd drive --wait
    Then the drive HEAD moved since the gate
    And the agent ran 2 turns

  Scenario: an edit of the gate's file lands as the person's answer
    Given a driver stands at the gate
    And the drive file ".gtd/REVIEW.md" holds:
      """
      # Review

      looks fine, ship it
      """
    And I will press "q"
    When I run gtd drive --wait
    Then the drive HEAD moved since the gate
    And the drive screen does not show "not landed as an answer"

  Scenario: a change at a gate without a file is no answer
    Given a driver stands at the gate
    And I will press "p"
    And I will press "q"
    And I run gtd drive --wait
    And the drive file "pnpm-lock.yaml" holds:
      """
      lockfileVersion: '9.0'
      """
    And I will press "q"
    When I run gtd drive --wait
    Then the drive screen shows "the tree changed outside a steering file — not landed as an answer; p lands it"
    And gtd drive exits 130
