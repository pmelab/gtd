@inmem
Feature: priority rules rank the Inbox across the workspace

  `priority` in the workspace config is an ordered list of rules, each matching
  by `project`, `feed` (a glob) and/or `tag`. The first rule an item matches
  sets its rank; items that match no rule come after every ranked item. Within
  a rank the order is the item's place in its feed's poll, then the feed's
  order in the config. gtd starts items in this order.

  Background:
    Given the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | api     | main   |

  Scenario: rank by project
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ priority: [{ project: "api" }] })

      export const a = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "a"])).stdout),
      })

      export const b = feed({
        project: "api",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "b"])).stdout),
      })
      """
    And the command "gh issue list a" prints:
      """
      [{ "key": "a1", "title": "a1", "workflow": "w", "params": {} }]
      """
    And the command "gh issue list b" prints:
      """
      [{ "key": "b1", "title": "b1", "workflow": "w", "params": {} }]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree | argv |
      | api/b/b1 | ["gtd","start","w"] |
      | portal/a/a1 | ["gtd","start","w"] |

  Scenario: rank by feed glob
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ priority: [{ feed: "*Reviews" }] })

      export const bugs = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "bugs"])).stdout),
      })

      export const prReviews = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "prReviews"])).stdout),
      })
      """
    And the command "gh issue list bugs" prints:
      """
      [{ "key": "b1", "title": "b1", "workflow": "w", "params": {} }]
      """
    And the command "gh issue list prReviews" prints:
      """
      [{ "key": "r1", "title": "r1", "workflow": "w", "params": {} }]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree | argv |
      | portal/prReviews/r1 | ["gtd","start","w"] |
      | portal/bugs/b1 | ["gtd","start","w"] |

  Scenario: rank by tag
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ priority: [{ tag: "bug" }] })

      export const a = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "a"])).stdout),
      })
      """
    And the command "gh issue list a" prints:
      """
      [{ "key": "a1", "title": "a1", "workflow": "w", "params": {} }, { "key": "a2", "title": "a2", "workflow": "w", "params": {}, "tags": ["bug"] }]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree | argv |
      | portal/a/a2 | ["gtd","start","w"] |
      | portal/a/a1 | ["gtd","start","w"] |

  Scenario: an item that matches no rule comes after every ranked item
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ priority: [{ tag: "bug" }] })

      export const a = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "a"])).stdout),
      })

      export const b = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "b"])).stdout),
      })
      """
    And the command "gh issue list a" prints:
      """
      [{ "key": "a1", "title": "a1", "workflow": "w", "params": {} }]
      """
    And the command "gh issue list b" prints:
      """
      [{ "key": "b1", "title": "b1", "workflow": "w", "params": {}, "tags": ["bug"] }]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree | argv |
      | portal/b/b1 | ["gtd","start","w"] |
      | portal/a/a1 | ["gtd","start","w"] |

  Scenario: the first matching rule sets the rank, and a rule needs every key it sets
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ priority: [{ tag: "bug", project: "api" }, { project: "portal" }, { tag: "bug" }] })

      export const a = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "a"])).stdout),
      })

      export const b = feed({
        project: "api",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "b"])).stdout),
      })
      """
    And the command "gh issue list a" prints:
      """
      [{ "key": "a1", "title": "a1", "workflow": "w", "params": {}, "tags": ["bug"] }]
      """
    And the command "gh issue list b" prints:
      """
      [{ "key": "b1", "title": "b1", "workflow": "w", "params": {} }]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree | argv |
      | portal/a/a1 | ["gtd","start","w"] |
      | api/b/b1 | ["gtd","start","w"] |

  Scenario: in a rank, poll order comes first, then feed order
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ priority: [{ tag: "bug" }] })

      export const a = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "a"])).stdout),
      })

      export const b = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "b"])).stdout),
      })
      """
    And the command "gh issue list a" prints:
      """
      [{ "key": "a1", "title": "a1", "workflow": "w", "params": {}, "tags": ["bug"] }, { "key": "a2", "title": "a2", "workflow": "w", "params": {}, "tags": ["bug"] }]
      """
    And the command "gh issue list b" prints:
      """
      [{ "key": "b1", "title": "b1", "workflow": "w", "params": {}, "tags": ["bug"] }]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree | argv |
      | portal/a/a1 | ["gtd","start","w"] |
      | portal/b/b1 | ["gtd","start","w"] |
      | portal/a/a2 | ["gtd","start","w"] |
