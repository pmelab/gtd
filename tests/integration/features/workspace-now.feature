@inmem
Feature: gtd workspace now shows the Now view in the terminal

  Background:
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
  Scenario: the view lists the gates that need you and jumps to the pane of one
    And a driver that an earlier supervisor started runs in "portal/plan"
    When I start gtd workspace
    And I open the Now view and press "1"
    Then the Now view shows:
      """
      > 1 portal plan needs you Answer the plan
      0 working
      focused pane-1
      """
    And the terminal focused the driver pane of "portal/plan"

  Scenario: --project, --workflow and --kind narrow the view as the dashboard's filter does
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        workflows: { lean: { kind: "own" }, "pr-review": { kind: "review" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
      | api     | review |
      | api     | fix    |
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "workflow": "lean", "file": ".gtd/PLAN.md" }
      """
    And gtd next --json in "api/review" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Review", "workflow": "pr-review", "file": ".gtd/REVIEW.md" }
      """
    And gtd next --json in "api/fix" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Fix it", "file": ".gtd/PLAN.md" }
      """
    When I start gtd workspace
    And I run "gtd workspace now --kind review --kind none" and press ""
    Then the Now view shows:
      """
      > 1 api fix needs you Fix it
        2 api review needs you Review
      0 working
      """
    When I run "gtd workspace now --project portal --workflow lean" and press ""
    Then the Now view shows:
      """
      > 1 portal plan needs you Answer the plan
      0 working
      """
