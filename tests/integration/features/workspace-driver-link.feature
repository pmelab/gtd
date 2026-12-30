@inmem
Feature: a driver the supervisor starts tells it its state over a connection

  Each driver the supervisor starts connects to the supervisor and keeps the
  connection open while it runs. The supervisor reads a connected driver's
  state from the connection, not from the terminal, and sees at once when the
  connection closes. A driver without the connection, such as an older gtd's,
  is read from its terminal pane as before.

  Background:
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | build  |
    And gtd next --json in "portal/build" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """

  Scenario: a connected driver's state needs no read of its pane
    When I start gtd workspace
    And the driver in "portal/build" connects to the supervisor, reporting:
      """
      { "state": "working", "title": "Writing the tests" }
      """
    Then within 1 second the Projects view lists:
      | project | worktree | status  | label             |
      | portal  | main     | idle     | Idle               |
      | portal  | build    | working | Writing the tests |
    And the terminal was asked for the status of the driver in "portal/build" 1 time
    When the clock advances "10m"
    Then the terminal was asked for the status of the driver in "portal/build" 1 time

  Scenario: a driver killed with SIGKILL shows as crashed within a second
    When I start gtd workspace
    And the driver in "portal/build" connects to the supervisor, reporting:
      """
      { "state": "working", "title": "Writing the tests" }
      """
    Then within 1 second the Projects view lists:
      | project | worktree | status  | label             |
      | portal  | main     | idle     | Idle               |
      | portal  | build    | working | Writing the tests |
    When the driver in "portal/build" is killed with SIGKILL
    Then within 1 second the Projects view lists:
      | project | worktree | status          | label                              |
      | portal  | main     | idle             | Idle                                |
      | portal  | build    | error (crashed) | Build — the driver exited with 137 |

  Scenario: a restarted supervisor gets each running driver's state from its connection
    When I start gtd workspace
    And the driver in "portal/build" connects to the supervisor, reporting:
      """
      { "state": "blocked", "kind": "question", "title": "Edit the plan" }
      """
    Then within 1 second the Projects view lists:
      | project | worktree | status              | label         |
      | portal  | main     | idle                 | Idle           |
      | portal  | build    | needsYou (question) | Edit the plan |
    When I stop gtd workspace
    And I start gtd workspace
    Then within 3 seconds the Projects view lists:
      | project | worktree | status              | label         |
      | portal  | main     | idle                 | Idle           |
      | portal  | build    | needsYou (question) | Edit the plan |
    And the terminal was asked for the status of the driver in "portal/build" 1 time
    And gtd opened these driver panes:
      | worktree     | argv             |
      | portal/build | gtd drive --wait |

  Scenario: a driver whose connection closes before its pane records the exit still shows as crashed
    When I start gtd workspace
    And the driver in "portal/build" connects to the supervisor, reporting:
      """
      { "state": "working", "title": "Writing the tests" }
      """
    Then within 1 second the Projects view lists:
      | project | worktree | status  | label             |
      | portal  | main     | idle     | Idle               |
      | portal  | build    | working | Writing the tests |
    When the connection of the driver in "portal/build" closes before its pane exits with 137
    And the clock advances "1s"
    Then within 1 second the Projects view lists:
      | project | worktree | status          | label                              |
      | portal  | main     | idle             | Idle                                |
      | portal  | build    | error (crashed) | Build — the driver exited with 137 |

  Scenario: a connection that never speaks does not hold the supervisor open
    When I start gtd workspace
    And a process connects to the drivers' socket and sends nothing
    And I stop gtd workspace
    And I start gtd workspace
    Then within 1 second the Projects view lists:
      | project | worktree | status  | label |
      | portal  | main     | idle    | Idle  |
      | portal  | build    | working | Build |

  Scenario: an old gate report does not ask for a person while the driver works
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ autotriage: 1 })
      """
    When I start gtd workspace
    And the driver in "portal/build" connects to the supervisor, reporting:
      """
      { "state": "working", "title": "Build" }
      """
    And a commit lands on "portal/build"
    And the connected driver in "portal/build" sends:
      """
      { "record": { "state": "working", "title": "Build" }, "phase": "working", "commit": "<HEAD of portal/build>" }
      """
    And the driver in "portal/build" reports:
      """
      { "state": "working", "title": "Build" }
      """
    And the connected driver in "portal/build" sends:
      """
      { "record": { "state": "blocked", "title": "gate" }, "phase": "gate", "commit": "0ld" }
      """
    Then the Projects view shows "portal/build" as "working" with "Build"
    When I run the action "gtd:triage" in "portal/build"
    Then gtd refuses the action with:
      """
      gtd:triage is not offered while the worktree is working
      """
    When 30 seconds pass
    Then the Projects view shows "portal/build" as "working" with "Build"
    And the command "gtd triage Build" ran 0 times
    And gtd sent no notification
    And the supervisor printed:
      """
      from the link (phase gate, commit 0ld): out of date, the pane says working
      """

  Scenario: a gate at the current commit asks for a person
    When I start gtd workspace
    And the driver in "portal/build" connects to the supervisor, reporting:
      """
      { "state": "working", "title": "Build" }
      """
    And the connected driver in "portal/build" sends:
      """
      { "record": { "state": "blocked", "title": "interrupted Build" }, "phase": "gate", "commit": "<HEAD of portal/build>" }
      """
    Then the Projects view shows "portal/build" as "needsYou" with "interrupted Build"
