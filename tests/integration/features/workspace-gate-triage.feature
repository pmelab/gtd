@inmem
Feature: only a decision needs you

  A worktree needs you when its process rests at a gate with a steering file, a
  judge asks, or its driver asks in the terminal. A person's step with only a
  text is a stall, a wait step waits, and local changes with no process are
  idle. The Projects view, `gtd workspace status`, the Now view, reactions and
  notifications all use this one status.

  Background:
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, reaction } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})

      export const needs = reaction({
        on: { to: "needsYou" },
        run: (change, ctx) => ctx.log(`${change.branch} needs you`),
      })

      export const stalls = reaction({
        on: { to: "error", errorKind: "stalled" },
        run: (change, ctx) => ctx.log(`${change.branch} stalled: ${change.message}`),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |

  Scenario: a text-only stop is a stall with its reason, and Triage looks at it
    Given every command starting with "gtd triage" prints:
      """
      The ticket is missing.
      """
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "state": "nothing.needs-you", "label": "Nothing to ship", "content": "The prerequisite is open.\nClose it first." }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    Then the Projects view lists:
      | project | worktree | status          | label                                       |
      | portal  | main     | idle            | Idle                                        |
      | portal  | plan     | error (stalled) | Nothing to ship — The prerequisite is open. |
    And the reactions logged:
      """
      reaction stalls: plan stalled: The prerequisite is open.
      """
    And gtd sent these notifications:
      | kind  | title              | body                      |
      | error | portal/plan: error | The prerequisite is open. |
    When I run "gtd workspace status --json" in the workspace
    Then the command printed the JSON, the workspace root as <root>:
      """
      {
        "projects": [
          {
            "id": "portal",
            "name": "portal",
            "worktrees": [
              { "path": "<root>/portal", "branch": "main", "main": true, "status": "idle", "label": "Idle" },
              {
                "path": "<root>/portal.wt/plan",
                "branch": "plan",
                "main": false,
                "status": "error",
                "label": "Nothing to ship",
                "message": "The prerequisite is open.",
                "state": "nothing.needs-you",
                "errorKind": "stalled"
              }
            ]
          }
        ],
        "feeds": [],
        "paused": []
      }
      """
    When I run the action "gtd:triage" in "portal/plan"
    Then the command "gtd triage Nothing to ship: The prerequisite is open." ran 1 time
    And the driver one-shots ran:
      | worktree | argv |

  Scenario: Retry at a text-only stop lands nothing, Proceed does
    Given gtd next --json in "portal/plan" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Stuck", "content": "No ticket." }
      """
    When I start gtd workspace
    And I press Retry on "portal/plan"
    Then gtd accepts the press
    And the driver one-shots ran:
      | worktree    | argv                   |
      | portal/plan | gtd drive retry <HEAD> |
    And gtd opened these driver panes:
      | worktree    | argv             |
      | portal/plan | gtd drive --wait |
    When I press Proceed on "portal/plan"
    Then gtd accepts the press

  Scenario: a commit the person did not see is refused at a text-only stop too
    Given gtd next --json in "portal/plan" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Stuck", "content": "No ticket." }
      """
    When I start gtd workspace
    And a commit lands on "portal/plan"
    And I press Proceed on "portal/plan"
    Then gtd refuses the press with "HEAD moved since the page loaded; reload and look again"
    And the driver one-shots ran:
      | worktree | argv |

  Scenario: an idle main checkout with local changes stays idle, and Proceed still captures them
    When I start gtd workspace
    And gtd next --json in "portal/main" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "initial": true, "state": "idle", "label": "Idle", "changes": [{ "status": "M", "path": "notes.md" }] }
      """
    And a commit lands on "portal/main"
    And 1 second passes
    Then the Projects view lists:
      | project | worktree | status | label |
      | portal  | main     | idle   | Idle  |
      | portal  | plan     | idle   | Idle  |
    And gtd sent no notification
    And the driver one-shots ran:
      | worktree | argv |
    And gtd opened these driver panes:
      | worktree | argv |
    When I open the Now view and press "j"
    Then the Now view shows:
      """
      Nothing needs you.
      0 working
      """
    When I press Proceed on "portal/main"
    Then gtd accepts the press
    And the driver one-shots ran:
      | worktree    | argv                                                       |
      | portal/main | gtd drive proceed 0000000000000000000000000000000000000002 |
      | portal/main | gtd land                                                   |

  Scenario: a gate, a judge and a terminal permission need you
    Given the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | ask    |
      | portal  | judge  |
      | portal  | plan   |
      | portal  | rest   |
    And the command "git log -1 --format=%ct" prints:
      """
      0
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review", "file": ".gtd/REVIEW.md" }
      """
    And gtd next --json in "portal/judge" prints:
      """
      { "kind": "message", "actor": "judge", "idle": false, "label": "Criteria met?" }
      """
    And gtd next --json in "portal/ask" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Stuck", "content": "No ticket." }
      """
    And gtd next --json in "portal/rest" prints:
      """
      { "kind": "message", "actor": "signal", "idle": false, "label": "PR", "signal": { "kinds": ["review"] } }
      """
    And a driver that an earlier supervisor started runs in "portal/ask"
    And the driver in "portal/ask" reports:
      """
      { "state": "blocked", "kind": "permission", "title": "Run npm install?" }
      """
    When I start gtd workspace
    Then the Projects view lists:
      | project | worktree | status                | label            |
      | portal  | main     | idle                  | Idle             |
      | portal  | ask      | needsYou (permission) | Run npm install? |
      | portal  | judge    | needsYou              | Criteria met?    |
      | portal  | plan     | needsYou              | Review           |
      | portal  | rest     | waiting               | PR               |
