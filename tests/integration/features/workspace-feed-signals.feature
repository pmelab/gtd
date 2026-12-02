@inmem
Feature: a feed's poll sees the processes waiting for a signal

  `ctx.waiting` lists the feed's project's processes at a wait step, so a
  signal feed asks its source about exactly those.

  Background:
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { feed } from "@pmelab/gtd/workspace"

      export const reviews = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) =>
          ctx.waiting.map((w) => ({
            key: w.branch,
            title: `${w.kinds.join("+")} ${w.timeout ?? "none"}`,
            workflow: "feature",
            params: {},
          })),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | review |
      | portal  | build  |
      | other   | main   |
      | other   | review |
    And the worktrees adapter writes no claims
    And the command "git log -1 --format=%ct" prints:
      """
      0
      """
    And gtd next --json in "portal/main" prints:
      """
      { "kind": "capture", "actor": "human", "idle": true }
      """
    And gtd next --json in "other/main" prints:
      """
      { "kind": "capture", "actor": "human", "idle": true }
      """
    And gtd next --json in "portal/review" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "signal": { "kinds": ["review", "merged"], "timeout": "1h" } }
      """
    And gtd next --json in "portal/build" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Building" }
      """
    And gtd next --json in "other/review" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "signal": { "kinds": ["review"] } }
      """

  Scenario: the waiting list holds the project's processes at a wait, with their kinds and timeout
    When I start gtd workspace
    Then the Inbox lists:
      | feed    | key    | title            |
      | reviews | review | review+merged 1h |
