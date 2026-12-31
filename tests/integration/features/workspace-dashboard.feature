@inmem
Feature: the dashboard

  The dashboard at `/` is gtd's web client, told by the page to open the
  dashboard and to read its API at `/trpc`.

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
      | portal  | build  |
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
  Scenario: a worktree resting on a human is flagged, one resting on the agent is not
    Given gtd next --json in "portal/build" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Building" }
      """
    When I start gtd workspace
    Then the Projects view flags these worktrees as at a human gate:
      | project | worktree | humanRest |
      | portal  | main     | false     |
      | portal  | build    | false     |
      | portal  | plan     | true      |

  Scenario: the dashboard is the web client, with its API at /trpc
    When I start gtd workspace
    Then the dashboard page names these meta tags:
      | name     | content   |
      | gtd-page | workspace |
      | gtd-trpc | /trpc     |

  Scenario: the dashboard is a home-screen app
    When I start gtd workspace
    Then the dashboard page has these home-screen meta tags:
      | name                                   | content |
      | apple-mobile-web-app-capable           | yes     |
      | apple-mobile-web-app-status-bar-style  | default |
    And the dashboard page links the manifest "/manifest.webmanifest"
    And the dashboard viewport has "viewport-fit=cover" and "interactive-widget=resizes-content"
    And the dashboard manifest is a standalone app named "gtd" with theme_color, background_color and 2 icons

  Scenario: the dashboard is installable and works from a service worker of its own version
    When I start gtd workspace
    Then the dashboard manifest names the workspace directory, with the short name "gtd" and the scope "/"
    And the dashboard serves a service worker that caches only the app shell under the gtd version
    And the dashboard page carries the supervisor's version
    And the dashboard tells its version

  Scenario: each worktree with a running process names its workflow, labelled, coloured and of the kind the workspace config gives
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        workflows: { lean: { label: "Lean", color: "#2e7d32", kind: "own" } },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "workflow": "lean", "file": ".gtd/PLAN.md" }
      """
    And gtd next --json in "portal/build" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Building", "workflow": "build" }
      """
    And gtd next --json in "portal/main" prints:
      """
      { "kind": "idle", "idle": true, "label": "Idle", "workflow": "default" }
      """
    When I start gtd workspace
    Then the Projects view shows these workflows:
      | project | worktree | workflow | label | color   | kind |
      | portal  | main     |          |       |         |      |
      | portal  | build    | build    | build |         |      |
      | portal  | plan     | lean     | Lean  | #2e7d32 | own  |
