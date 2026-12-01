@inmem
Feature: feeds offer items, and the Inbox shows those no worktree claims

  A feed is a `feed()` export of gtd.workspace.ts. Each poll returns every
  item that matches now, as `{ key, title, workflow, params }`. gtd keeps no
  items on disk: it keeps each feed's last good poll in memory, and the Inbox
  shows the items of those polls that no worktree claims. Scenarios answer the
  feeds' `ctx.exec` from a table and move a controllable clock. A feed polls
  once when the supervisor starts, then once per `every`.

  Background:
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { feed } from "@pmelab/gtd/workspace"

      export const boardReady = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => {
          const out = await ctx.exec(["gh", "issue", "list"])
          return JSON.parse(out.stdout).map((i: { number: number; title: string }) => ({
            key: String(i.number),
            title: i.title,
            workflow: "feature",
            params: { issue: String(i.number) },
          }))
        },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    And the worktrees adapter writes no claims

  Scenario: each poll replaces the items with those the feed returns now
    Given the command "gh issue list" prints:
      """
      [{ "number": 1, "title": "Add login" }, { "number": 2, "title": "Fix footer" }]
      """
    When I start gtd workspace
    Then the Inbox lists:
      | feed       | key | title      | workflow |
      | boardReady | 1   | Add login  | feature  |
      | boardReady | 2   | Fix footer | feature  |
    Given the command "gh issue list" prints:
      """
      [{ "number": 2, "title": "Fix the footer" }, { "number": 3, "title": "Dark mode" }]
      """
    When the clock advances "4m"
    Then the Inbox lists:
      | feed       | key | title      | workflow |
      | boardReady | 1   | Add login  | feature  |
      | boardReady | 2   | Fix footer | feature  |
    When the clock advances "1m"
    Then the Inbox lists:
      | feed       | key | title          | workflow |
      | boardReady | 2   | Fix the footer | feature  |
      | boardReady | 3   | Dark mode      | feature  |

  Scenario: gtd stores no item and no dismissal
    Given the command "gh issue list" prints:
      """
      [{ "number": 1, "title": "Add login" }]
      """
    When I start gtd workspace
    And I stop gtd workspace
    Then the workspace directory holds only "gtd.workspace.ts"
    And the supervisor's state store holds no "items" and no "dismissed"

  Scenario: a feed whose poll throws is reported and the other feeds keep offering
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { feed } from "@pmelab/gtd/workspace"

      export const broken = feed({
        project: "portal",
        every: "1m",
        poll: async () => {
          throw new Error("gh: not logged in")
        },
      })

      export const reviews = feed({
        project: "portal",
        every: "1m",
        poll: async () => [
          { key: "pr-7", title: "Review #7", workflow: "review", params: { pr: "7" } },
          { key: "pr-8", title: "Review #8", workflow: "review", params: { pr: "8" } },
        ],
      })
      """
    When I start gtd workspace
    Then the Inbox lists:
      | feed    | key  | title     | workflow |
      | reviews | pr-7 | Review #7 | review   |
      | reviews | pr-8 | Review #8 | review   |
    And the Inbox reports these feeds:
      | feed    | project | failing           |
      | broken  | portal  | gh: not logged in |
      | reviews | portal  |                   |

  Scenario: a failed poll keeps the last good poll and the feed fails
    Given the command "gh issue list" prints:
      """
      [{ "number": 1, "title": "Add login" }]
      """
    When I start gtd workspace
    And the command "gh issue list" prints:
      """
      [{ "number": 2 }]
      """
    And the clock advances "5m"
    Then the Inbox lists:
      | feed       | key | title     | workflow |
      | boardReady | 1   | Add login | feature  |
    And the Inbox reports these feeds:
      | feed       | project | failing                    |
      | boardReady | portal  | item 0: title: is required |

  Scenario: a poll that returns the old item shapes fails the feed
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { feed } from "@pmelab/gtd/workspace"

      export const old = feed({
        project: "portal",
        every: "5m",
        poll: async () => [{ key: "1", title: "Add login", action: "start:feature", priority: 0 }],
      })
      """
    When I start gtd workspace
    Then the Inbox lists:
      | feed | key | title | workflow |
    And the Inbox reports these feeds:
      | feed | project | failing                                                                                                                                      |
      | old  | portal  | item 0: action: is not a known key; item 0: priority: is not a known key; item 0: workflow: is required; item 0: params: is required |

  Scenario: one feed exported under two names polls under each name
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { feed } from "@pmelab/gtd/workspace"

      const board = feed({
        project: "portal",
        every: "5m",
        poll: async () => [{ key: "1", title: "Add login", workflow: "feature", params: {} }],
      })

      export const portal = board
      export const mirror = board
      """
    When I start gtd workspace
    Then the Inbox lists:
      | feed   | key | title     | workflow |
      | mirror | 1   | Add login | feature  |
      | portal | 1   | Add login | feature  |
