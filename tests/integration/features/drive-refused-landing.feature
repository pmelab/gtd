@inmem
Feature: a refused landing at a person's gate keeps the driver at the gate

  When a person proceeds and gtd refuses to land the steering file, the driver
  does not end: it shows the reasons and waits at the same gate again. That
  holds for every reason, and also when the person's answers are not committed
  yet. An agent's refused landing still gets two fix turns, then ends the
  driver.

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

  Scenario: proceed with an unlandable steering file leaves the driver at the gate with the reasons
    Given the agent writes "built" into "out.txt"
    And a driver stands at the gate
    And I will press "p"
    And I will press "q"
    When I run gtd drive --wait
    Then the drive screen shows "landing refused — gtd land: .gtd/REVIEW.md is missing; restore it before landing."
    And the drive screen shows "status:blocked:review:gtd land: .gtd/REVIEW.md is missing; restore it before landing."
    And the drive HEAD is unchanged since the gate
    And gtd drive exits 130

  Scenario: a refused change outside the gate file shows the refusal, not the stray note
    Given the agent writes "built" into "out.txt"
    And a driver stands at the gate
    And the drive file "pnpm-lock.yaml" holds:
      """
      lockfileVersion: '9.0'
      """
    And I will press "p"
    And I will press "q"
    When I run gtd drive --wait
    Then the drive screen shows "landing refused — gtd land: .gtd/REVIEW.md is missing; restore it before landing."
    And the drive screen shows "not landed as an answer" 1 time
    And the drive HEAD is unchanged since the gate
    And gtd drive exits 130

  Scenario: proceed with a single select unanswered leaves the driver at the gate
    Given the agent writes into ".gtd/REVIEW.md":
      """
      ## 🔘 Who is the assignee?

      - [ ] alice
      - [ ] bob
      """
    And a driver stands at the gate
    And I will press "p"
    And I will press "q"
    When I run gtd drive --wait
    Then the drive screen shows "landing refused — gtd land: .gtd/REVIEW.md is not ready to land:"
    And the drive screen shows "\"Who is the assignee?\": pick one option, or add an annotation to send it back"
    And the drive HEAD is unchanged since the gate
    And gtd drive exits 130

  Scenario: proceed with a single select unanswered but another box ticked leaves the driver at the gate
    Given the agent writes into ".gtd/REVIEW.md":
      """
      ## ☑️ Who reviews?

      - [ ] carol
      - [ ] dave

      ## 🔘 Who is the assignee?

      - [ ] alice
      - [ ] bob
      """
    And a driver stands at the gate
    And the drive file ".gtd/REVIEW.md" holds:
      """
      ## ☑️ Who reviews?

      - [x] carol
      - [ ] dave

      ## 🔘 Who is the assignee?

      - [ ] alice
      - [ ] bob
      """
    And I will press "p"
    And I will press "q"
    When I run gtd drive --wait
    Then the drive screen shows "\"Who is the assignee?\": pick one option, or add an annotation to send it back"
    And the drive screen shows "status:blocked:review:gtd land: .gtd/REVIEW.md is not ready to land:"
    And the drive screen does not show "status:error"
    And the drive screen does not show "not landed as an answer"
    And the drive HEAD is unchanged since the gate
    And gtd drive exits 130

  Scenario: proceed with unticked hunks after ticking one leaves the driver at the gate
    Given the agent writes into ".gtd/REVIEW.md":
      """
      ## 🔍 The change

      - [ ] ./out.txt#1-1
      - [ ] ./out.txt#2-2
      """
    And a driver stands at the gate
    And the drive file ".gtd/REVIEW.md" holds:
      """
      ## 🔍 The change

      - [x] ./out.txt#1-1
      - [ ] ./out.txt#2-2
      """
    And I will press "p"
    And I will press "q"
    When I run gtd drive --wait
    Then the drive screen shows "\"The change\": tick every hunk (1 unticked), or add an annotation to send it back"
    And the drive screen does not show "status:error"
    And the drive HEAD is unchanged since the gate
    And gtd drive exits 130

  Scenario: proceed with two options ticked in a single select leaves the driver at the gate
    Given the agent writes into ".gtd/REVIEW.md":
      """
      ## 🔘 Who is the assignee?

      - [ ] alice
      - [ ] bob
      """
    And a driver stands at the gate
    And the drive file ".gtd/REVIEW.md" holds:
      """
      ## 🔘 Who is the assignee?

      - [x] alice
      - [x] bob
      """
    And I will press "p"
    And I will press "q"
    When I run gtd drive --wait
    Then the drive screen shows "\"Who is the assignee?\": a single select takes one answer, 2 are given"
    And the drive screen does not show "status:error"
    And the drive HEAD is unchanged since the gate
    And gtd drive exits 130

