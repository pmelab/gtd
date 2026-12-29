@inmem
Feature: print the status of the workspace

  `gtd workspace status` reads the running supervisor and prints every worktree
  of every project with its status, one line each, and each failing feed.
  With `--json` it prints one JSON document with the worktrees, the feeds and
  the pauses. Scenarios run the supervisor in-process with the twins.

  Background:
    Given the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
      | api     | main   |
    And a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})

      export const bugs = feed({
        project: "portal",
        every: "5m",
        poll: async () => {
          throw new Error("the tracker is down")
        },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Review", "state": "review", "file": ".gtd/REVIEW.md" }
      """
    And the file ".gtd/REVIEW.md" in "portal/plan" reads:
      """
      # Review
      """

  Scenario: status --json prints every worktree with its status
    When I start gtd workspace
    And I run "gtd workspace pause api" in the workspace
    And I run "gtd workspace status --json" in the workspace
    Then the command exits 0
    And the command printed the JSON, the workspace root as <root>:
      """
      {
        "projects": [
          {
            "id": "api",
            "name": "api",
            "worktrees": [
              { "path": "<root>/api", "branch": "main", "main": true, "status": "idle", "label": "Idle" }
            ]
          },
          {
            "id": "portal",
            "name": "portal",
            "worktrees": [
              { "path": "<root>/portal", "branch": "main", "main": true, "status": "idle", "label": "Idle" },
              {
                "path": "<root>/portal.wt/plan",
                "branch": "plan",
                "main": false,
                "status": "needsYou",
                "label": "Review",
                "state": "review",
                "gate": "Review"
              }
            ]
          }
        ],
        "feeds": [{ "feed": "bugs", "project": "portal", "every": "5m", "failing": "the tracker is down" }],
        "paused": [{ "project": "api" }]
      }
      """

  Scenario: status prints one line per worktree and each failing feed
    When I start gtd workspace
    And I run "gtd workspace status" in the workspace
    Then the command exits 0
    And the command printed exactly, the workspace root as <root>:
      """
      api     main  idle      -  Idle
      portal  main  idle      -  Idle
      portal  plan  needsYou  -  Review
      feed portal bugs failing: the tracker is down
      """

  Scenario: status exits 1 when no supervisor runs
    When I run "gtd workspace status --json" in the workspace
    Then the command exits 1, printing:
      """
      gtd workspace status: supervisor not running for
      """
