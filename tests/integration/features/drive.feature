@inmem
Feature: gtd drive runs a process in a worktree

  `gtd drive` runs the process itself: scripts, agent turns and landings, with
  no workspace and no supervisor. Scenarios drive the real loop with an
  in-memory agent, keys and terminal, over an in-memory repository. The
  process rests at a gate for a person; only an idle process exits 0.

  Background:
    Given a drive project with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "write .gtd/NEXT.md to start" })
        await agent("build", "Build it.")
        await human("review", { message: "read the result", acceptClean: true })
      }))
      """
    And the drive file ".gtd/NEXT.md" holds:
      """
      build it
      """
    And the agent writes "built" into "out.txt"

  Scenario: gtd drive runs a process to its gate, landing the opening beat and running the agent
    Given I will press "q"
    When I run gtd drive
    Then the agent ran 1 turns
    And the drive file "out.txt" reads "built"
    And the drive screen shows "read the result"
    And gtd drive exits 130

  Scenario: gtd drive runs a finished process to idle and exits 0
    Given a driver stands at the gate
    When I run gtd drive
    Then the drive process is idle

  Scenario: gtd drive starts again on the new pin in the same pane
    Given I will press "q"
    When I run gtd drive
    Then the driver started again on the new pin in the same pane

  Scenario: gtd drive --wait does not land the opening beat
    Given a driver stands at the gate
    And I will press "q"
    When I run gtd drive --wait
    Then the drive HEAD is unchanged since the gate
    And gtd drive exits 130

  Scenario: gtd drive --proceed lands the gate only when HEAD is that commit
    Given a driver stands at the gate
    And I will press "q"
    When I run gtd drive --proceed with another commit
    Then the drive HEAD is unchanged since the gate
    Given I will press "q"
    When I run gtd drive --proceed with the commit at the gate
    Then the drive HEAD moved since the gate

  Scenario: a second gtd drive in the same worktree refuses to start
    Given another driver already runs in this worktree
    When I run gtd drive
    Then gtd drive exits 1
    And the drive screen shows "already runs"

  Scenario: p proceeds at the gate
    Given a driver stands at the gate
    And I will press "p"
    When I run gtd drive --wait
    Then the drive HEAD moved since the gate

  Scenario: s opens a subshell and returns to the gate
    Given a driver stands at the gate
    And I will press "s"
    And I will press "q"
    When I run gtd drive --wait
    Then the driver opened "shell"
    And the drive HEAD is unchanged since the gate

  Scenario: r reads the rest again without landing
    Given a driver stands at the gate
    And I will press "r"
    And I will press "q"
    When I run gtd drive --wait
    Then the drive HEAD is unchanged since the gate

  Scenario: q quits
    Given a driver stands at the gate
    And I will press "q"
    When I run gtd drive --wait
    Then gtd drive exits 130

  Scenario: Ctrl+C at the gate quits
    Given a driver stands at the gate
    And I will press "ctrl-c"
    When I run gtd drive --wait
    Then gtd drive exits 130

  Scenario: Ctrl+C stops one step, and p runs it again
    Given the agent writes "again" into "out.txt"
    And Ctrl+C will stop the next step
    And I will press "p"
    And I will press "q"
    When I run gtd drive
    Then the agent ran 2 turns
    And the drive file "out.txt" reads "again"

  Scenario: one-shot commands reach the running driver
    Given a driver stands at the gate
    And I will send the one-shot "proceed" for the commit "elsewhere"
    And I will send the one-shot "retry" for the commit "at the gate"
    And I will send the one-shot "quit" for the commit "at the gate"
    When I run gtd drive --wait
    Then the one-shots were answered "refused,accepted,accepted"
    And gtd drive exits 130
