@live
Feature: gtd workspace reads a process while its opening pin is made

  `gtd bundle` takes a moment, and the workspace runs `gtd next` in the same
  worktree meanwhile. It sees the process before its pin or after it, never a
  part of the pin: a start that succeeds shows no error and spends no triage.
  Live, since only a real shell shows what is on disk while `gtd bundle` runs.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write .gtd/NEXT.md to start")
        await agent("build", "Build it.")
      })

      export const ticket = workflow(async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("build", "Build it.")
      }), { params: { key: "" } })
      """
    And a claude stand-in on PATH that writes "built" into "out.txt"
    And a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, reaction } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ autotriage: 1 })

      export const errors = reaction({
        on: { to: "error" },
        run: (change, ctx) => ctx.log(`${change.from} -> ${change.to}`),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | build  |
    And gtd next --json in "portal/build" is a real run in the test project
    And every command starting with "gtd triage" prints:
      """
      REDRIVE
      """

  Scenario Outline: the box's driver pins while the workspace reads, <bytes> bytes into the pin
    Given a file ".gtd/NEXT.md" with:
      """
      build it
      """
    And gtd bundle on PATH prints <bytes> bytes of the pin and is held there
    And a driver that an earlier supervisor started runs in "portal/build"
    When the box's driver starts and its gtd bundle is held
    And I start gtd workspace
    And the workspace reads gtd next in "portal/build" again
    Then the Projects view lists:
      | project | worktree | status  | label   |
      | portal  | main     | idle    | Idle    |
      | portal  | build    | working | gtd:pin |
    When the held gtd bundle finishes
    Then it succeeds
    When the workspace reads gtd next in "portal/build" again
    Then the pin's commit changed only the pin
    And the reactions logged:
      """
      """
    And no command starting with "gtd triage" ran

    Examples:
      | bytes |
      | 0     |
      | 8     |

  Scenario Outline: the box pins before it leases a process started with parameters, <bytes> bytes into the pin
    Given I run gtd with args "start ticket --param key=874"
    And gtd bundle on PATH prints <bytes> bytes of the pin and is held there
    When the box prepares a leg and its gtd bundle is held
    And I start gtd workspace
    And the workspace reads gtd next in "portal/build" again
    Then the Projects view lists:
      | project | worktree | status  | label   |
      | portal  | main     | idle    | Idle    |
      | portal  | build    | working | gtd:pin |
    When the held gtd bundle finishes
    Then the leg may start, and its lease is the last commit
    When the workspace reads gtd next in "portal/build" again
    Then the pin's commit changed only the pin
    And the reactions logged:
      """
      """
    And no command starting with "gtd triage" ran

    Examples:
      | bytes |
      | 0     |
      | 8     |

  Scenario: a gtd bundle that fails stops the driver with its error and leaves no pin
    Given a file ".gtd/NEXT.md" with:
      """
      build it
      """
    And gtd bundle on PATH prints 8 bytes of the pin and is held there
    When the box's driver starts and its gtd bundle is held
    And the held gtd bundle fails
    Then it fails
    And stdout contains "landing refused"
    And the driver's log contains "gtd bundle: out of luck"
    And no pin file is in the worktree

  Scenario: a gtd bundle that fails on the box starts no leg and leaves no pin
    Given I run gtd with args "start ticket --param key=874"
    And gtd bundle on PATH prints 8 bytes of the pin and is held there
    When the box prepares a leg and its gtd bundle is held
    And the held gtd bundle fails
    Then the leg is refused with "gtd bundle: out of luck"
    And no pin file is in the worktree

  Scenario: a pin no gtd can read is still an error in the workspace
    Given a file ".gtd/process.gtdpin" with:
      """
      not a pin
      """
    And a driver that an earlier supervisor started runs in "portal/build"
    When I start gtd workspace
    Then the workspace shows "is no pin this gtd can read" as the error of "portal/build"
