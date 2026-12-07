@inmem
Feature: gtd workspace offers Triage and Resolve, and can triage on its own

  Triage and Resolve are gtd's own actions. Triage is offered on a worktree in
  error or that needs you, Resolve on a worktree whose ship failed (an error
  note). Each runs `gtd triage` or `gtd resolve` in the worktree, without a
  pane: a headless agent turn with gtd's prompt. The dashboard shows its
  answer. With `autotriage: N`, a worktree that goes into error is triaged on
  its own, at most N times until it is idle again; the count survives a
  supervisor restart. Scenarios script what `gtd triage` and `gtd resolve`
  print: no test runs an agent.

  Background:
    Given the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | build  |
    And gtd next --json in "portal/build" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "portal/build"
    And every command starting with "gtd triage" prints:
      """
      The API key is missing.
      REDRIVE
      """

  Scenario: Triage on a worktree in error runs a headless agent and shows its answer
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})
      """
    When I start gtd workspace
    And the driver in "portal/build" reports:
      """
      { "state": "error", "msg": "the API key is missing" }
      """
    Then the action picker of "portal/build" offers:
      | status | action     | fields |
      | error  | gtd:triage |        |
    When I run the action "gtd:triage" in "portal/build"
    Then the Projects view shows the answer of "gtd:triage" on "portal/build":
      """
      The API key is missing.
      REDRIVE
      """
    And the command "gtd triage Build: the API key is missing" ran 1 time
    And gtd opened these action panes:
      | worktree | argv |

  Scenario: Resolve after a failed ship runs a headless agent and shows its answer
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})
      """
    And every command starting with "gtd resolve" prints:
      """
      Rebased onto origin/main; one conflict in a.ts.
      RESOLVED
      """
    When I start gtd workspace
    And I run "gtd workspace note portal.wt/build 'merge conflict' --error" in the workspace
    Then the action picker of "portal/build" offers:
      | status | action      | fields |
      | error  | gtd:triage  |        |
      | error  | gtd:resolve |        |
    When I run the action "gtd:resolve" in "portal/build"
    Then the Projects view shows the answer of "gtd:resolve" on "portal/build":
      """
      Rebased onto origin/main; one conflict in a.ts.
      RESOLVED
      """
    And the command "gtd resolve merge conflict" ran 1 time

  Scenario: autotriage triages an error at most N times, idle resets the count, a restart keeps it
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ autotriage: 1 })
      """
    When I start gtd workspace
    And the driver in "portal/build" reports:
      """
      { "state": "error", "msg": "first" }
      """
    Then the Projects view shows the answer of "gtd:triage" on "portal/build":
      """
      The API key is missing.
      REDRIVE
      """
    When the driver in "portal/build" reports:
      """
      { "state": "working" }
      """
    And I stop gtd workspace
    And I start gtd workspace
    And the driver in "portal/build" reports:
      """
      { "state": "error", "msg": "second" }
      """
    And 30 seconds pass
    Then the command "gtd triage Build: first" ran 1 time
    And the command "gtd triage Build: second" ran 0 times
    When gtd next --json in "portal/build" prints:
      """
      { "kind": "message", "actor": "human", "idle": true, "label": "Done" }
      """
    And the driver in "portal/build" exits 0
    And a commit lands on "portal/build"
    And 30 seconds pass
    And gtd next --json in "portal/build" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "portal/build"
    And a commit lands on "portal/build"
    And 30 seconds pass
    And the driver in "portal/build" reports:
      """
      { "state": "error", "msg": "third" }
      """
    And 30 seconds pass
    Then the command "gtd triage Build: third" ran 1 time

  Scenario: without autotriage nothing is triaged on its own
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})
      """
    When I start gtd workspace
    And the driver in "portal/build" reports:
      """
      { "state": "error", "msg": "the API key is missing" }
      """
    And 30 seconds pass
    Then the command "gtd triage Build: the API key is missing" ran 0 times
