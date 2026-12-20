@inmem
Feature: gtd starts unclaimed items in rank order within the limits

  gtd starts the unclaimed items in rank order: the feeds by name, each feed's
  items in the order its poll returned them.
  A drive is a worktree whose driver runs, unless its process waits for a
  person at a human gate, or one an item is starting in.
  `limits.maxDrives` caps the drives in the workspace, a machine's `maxDrives`
  those in the projects of every host on it, a host's `maxDrives` those in its
  projects, and `wip` (in `limits`, or per project) those in one project. An item a limit holds stays in the Inbox
  with the reason, and gtd tries again after the next poll. At startup gtd
  dispatches only after every feed has polled once. Scenarios run the
  supervisor in-process with the twins.

  Background:
    Given the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | login  |
      | api     | main   |

  Scenario: items start in rank order: poll order, then feed order
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})

      export const bugs = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "bugs"])).stdout),
      })

      export const chores = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "chores"])).stdout),
      })
      """
    And the command "gh issue list bugs" prints:
      """
      [
        { "key": "b2", "title": "Typo", "workflow": "bugfix", "params": {} },
        { "key": "b1", "title": "Crash", "workflow": "bugfix", "params": {} }
      ]
      """
    And the command "gh issue list chores" prints:
      """
      [{ "key": "c1", "title": "Tidy up", "workflow": "chore", "params": {} }]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree         | argv                      |
      | portal/bugs/b2   | ["gtd","start","bugfix"]  |
      | portal/chores/c1 | ["gtd","start","chore"]   |
      | portal/bugs/b1   | ["gtd","start","bugfix"]  |

  Scenario: at startup dispatch waits until every feed has polled once
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })

      // A slow feed that ranks first by its name: its first poll ends after the other feed's.
      export const alpha = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => {
          await new Promise((resolve) => setTimeout(resolve, 50))
          return JSON.parse((await ctx.exec(["gh", "issue", "list", "alpha"])).stdout)
        },
      })

      export const beta = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "beta"])).stdout),
      })
      """
    And the command "gh issue list alpha" prints:
      """
      [{ "key": "1", "title": "Ranks first", "workflow": "feature", "params": {} }]
      """
    And the command "gh issue list beta" prints:
      """
      [{ "key": "2", "title": "Ranks second", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree      | argv                      |
      | portal/alpha/1 | ["gtd","start","feature"] |
    And the Inbox lists:
      | feed | key | title        | message                                 |
      | beta | 2   | Ranks second | 1 of 1 drives in use (limits.maxDrives) |

  Scenario: maxDrives holds items while that many drivers run in the workspace
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 2 } })

      export const board = feed({
        project: "api",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the command "gh issue list" prints:
      """
      [
        { "key": "1", "title": "Add signup", "workflow": "feature", "params": {} },
        { "key": "2", "title": "Add search", "workflow": "feature", "params": {} }
      ]
      """
    And a driver that an earlier supervisor started runs in "portal/login"
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree    | argv                      |
      | api/board/1 | ["gtd","start","feature"] |
    And the Inbox lists:
      | feed  | key | title      | message                                 |
      | board | 2   | Add search | 2 of 2 drives in use (limits.maxDrives) |
    And the Inbox counts "2 of 2" drives in use
    When the driver in "portal/login" exits 0
    And the clock advances "5m"
    Then gtd opened these action panes:
      | worktree    | argv                      |
      | api/board/1 | ["gtd","start","feature"] |
      | api/board/2 | ["gtd","start","feature"] |
    And the Inbox counts "2 of 2" drives in use

  Scenario: drivers at a human gate hold no drive, so a waiting process gets its signal and an item starts
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 3 } })

      export const board = feed({
        project: "web",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "pr", "list"])).stdout),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | web     | main   |
      | web     | one    |
      | web     | two    |
      | web     | three  |
      | web     | merge  |
    And gtd next --json in "web/one" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review" }
      """
    And gtd next --json in "web/two" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review" }
      """
    And gtd next --json in "web/three" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review" }
      """
    And gtd next --json in "web/merge" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] } }
      """
    And a driver that an earlier supervisor started runs in "web/one"
    And a driver that an earlier supervisor started runs in "web/two"
    And a driver that an earlier supervisor started runs in "web/three"
    And the command "gh pr list" prints:
      """
      [
        { "kind": "merged", "branch": "merge", "fingerprint": "pr-1" },
        { "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }
      ]
      """
    And the command "git log -1 --format=%ct" prints:
      """
      0
      """
    And every command starting with "gtd signal" prints:
      """
      written
      """
    When I start gtd workspace
    Then the Projects view lists:
      | project | worktree | status   | label          |
      | api     | main     | idle     | Idle           |
      | portal  | main     | idle     | Idle           |
      | portal  | login    | idle     | Idle           |
      | web     | main     | idle     | Idle           |
      | web     | board/7  | idle     | Idle           |
      | web     | merge    | waiting  | Wait for merge |
      | web     | one      | needsYou | Review         |
      | web     | three    | needsYou | Review         |
      | web     | two      | needsYou | Review         |
    And gtd opened these driver panes:
      | worktree  | argv             |
      | web/merge | gtd drive --wait |
    And gtd opened these action panes:
      | worktree    | argv                      |
      | web/board/7 | ["gtd","start","feature"] |
    And the Inbox counts "2 of 3" drives in use

  Scenario: a feed signal that maxDrives holds is logged once and delivered on the next tick after a drive is free
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })

      export const board = feed({
        project: "web",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "pr", "list"])).stdout),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | web     | main   |
      | web     | busy   |
      | web     | merge  |
    And gtd next --json in "web/merge" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] } }
      """
    And a driver that an earlier supervisor started runs in "web/busy"
    And the command "gh pr list" prints:
      """
      [{ "kind": "merged", "branch": "merge", "fingerprint": "pr-1" }]
      """
    And the command "git log -1 --format=%ct" prints:
      """
      0
      """
    And every command starting with "gtd signal" prints:
      """
      written
      """
    When I start gtd workspace
    Then gtd opened these driver panes:
      | worktree | argv |
    And the supervisors printed "held: 1 of 1 drives in use (limits.maxDrives)" 1 time
    When the driver in "web/busy" exits 0
    And the clock advances "30s"
    Then gtd opened these driver panes:
      | worktree  | argv             |
      | web/merge | gtd drive --wait |
    And the supervisors printed "held: 1 of 1 drives in use (limits.maxDrives)" 1 time

  Scenario: a driver that died at a wait holds no drive, and the next signal starts a new one
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })

      export const board = feed({
        project: "web",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "pr", "list"])).stdout),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | web     | main   |
      | web     | merge  |
    And gtd next --json in "web/merge" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] } }
      """
    And a driver that an earlier supervisor started runs in "web/merge"
    And the driver in "web/merge" reports:
      """
      { "state": "working", "title": "Wait for merge" }
      """
    And the command "gh pr list" prints:
      """
      [{ "kind": "merged", "branch": "merge", "fingerprint": "pr-1" }]
      """
    And the command "git log -1 --format=%ct" prints:
      """
      0
      """
    And every command starting with "gtd signal" prints:
      """
      written
      """
    When I start gtd workspace
    Then gtd opened these driver panes:
      | worktree | argv |
    And the supervisors printed "held: 1 of 1 drives in use (limits.maxDrives)" 1 time
    When the driver in "web/merge" exits 1
    And the clock advances "30s"
    Then gtd opened these driver panes:
      | worktree  | argv             |
      | web/merge | gtd drive --wait |
    And the Inbox counts "1 of 1" drives in use

  Scenario: maxDrives counts the drivers that items started earlier in the same dispatch
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 2 } })

      export const board = feed({
        project: "api",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the command "gh issue list" prints:
      """
      [
        { "key": "1", "title": "Add signup", "workflow": "feature", "params": {} },
        { "key": "2", "title": "Add search", "workflow": "feature", "params": {} },
        { "key": "3", "title": "Add export", "workflow": "feature", "params": {} }
      ]
      """
    And the program "gtd start" exits 0 as soon as it starts
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree    | argv                      |
      | api/board/1 | ["gtd","start","feature"] |
      | api/board/2 | ["gtd","start","feature"] |
    And the Inbox counts "2 of 2" drives in use

  Scenario: the Inbox counts drives from what gtd keeps, without asking the terminal
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 2 } })
      """
    And a driver that an earlier supervisor started runs in "portal/login"
    When I start gtd workspace
    And the terminal adapter stops answering
    Then the Inbox counts "1 of 2" drives in use

  Scenario: wip holds items while that many drivers run in the project
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        limits: { wip: 1 },
        projects: { api: { wip: 2 } },
      })

      export const web = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "web"])).stdout),
      })

      export const backend = feed({
        project: "api",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "api"])).stdout),
      })
      """
    And the command "gh issue list web" prints:
      """
      [
        { "key": "1", "title": "Add login", "workflow": "feature", "params": {} },
        { "key": "2", "title": "Add footer", "workflow": "feature", "params": {} }
      ]
      """
    And the command "gh issue list api" prints:
      """
      [
        { "key": "1", "title": "Add auth", "workflow": "feature", "params": {} },
        { "key": "2", "title": "Add cache", "workflow": "feature", "params": {} }
      ]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree      | argv                      |
      | api/backend/1 | ["gtd","start","feature"] |
      | portal/web/1  | ["gtd","start","feature"] |
      | api/backend/2 | ["gtd","start","feature"] |
    And the Inbox lists:
      | feed | key | title      | message                                   |
      | web  | 2   | Add footer | portal: 1 of 1 drives in use (limits.wip) |
    And the Inbox counts "3" drives in use

  Scenario: a host's maxDrives holds items of the projects on that host, not of a project with no host
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { work: { machine: "mbp", maxDrives: 2 } },
        projects: { portal: { host: "work" } },
      })

      export const web = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "web"])).stdout),
      })

      export const backend = feed({
        project: "api",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "api"])).stdout),
      })
      """
    And the command "gh issue list web" prints:
      """
      [
        { "key": "1", "title": "Add login", "workflow": "feature", "params": {} },
        { "key": "2", "title": "Add footer", "workflow": "feature", "params": {} },
        { "key": "3", "title": "Add header", "workflow": "feature", "params": {} }
      ]
      """
    And the command "gh issue list api" prints:
      """
      [{ "key": "1", "title": "Add auth", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree      | argv                      |
      | api/backend/1 | ["gtd","start","feature"] |
      | portal/web/1  | ["gtd","start","feature"] |
      | portal/web/2  | ["gtd","start","feature"] |
    And the Inbox lists:
      | feed | key | title      | message                                         |
      | web  | 3   | Add header | work: 2 of 2 drives in use (hosts.work.maxDrives) |
    And the panes of "portal" opened on the rex server "unix:///mbp"
    And the panes of "api" opened with no host

  Scenario: a machine's maxDrives holds the items of every host on it, and the wait text names the machine
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp", maxDrives: 2 } },
        hosts: { work: { machine: "mbp" }, play: { machine: "mbp" } },
        projects: { portal: { host: "work" }, api: { host: "play" } },
        priority: [{ feed: "web" }],
      })

      export const web = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "web"])).stdout),
      })

      export const backend = feed({
        project: "api",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "api"])).stdout),
      })
      """
    And the command "gh issue list web" prints:
      """
      [
        { "key": "1", "title": "Add login", "workflow": "feature", "params": {} },
        { "key": "2", "title": "Add footer", "workflow": "feature", "params": {} }
      ]
      """
    And the command "gh issue list api" prints:
      """
      [{ "key": "1", "title": "Add auth", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree     | argv                      |
      | portal/web/1 | ["gtd","start","feature"] |
      | portal/web/2 | ["gtd","start","feature"] |
    And the Inbox lists:
      | feed    | key | title    | message                                            |
      | backend | 1   | Add auth | mbp: 2 of 2 drives in use (machines.mbp.maxDrives) |

  Scenario: the items of a feed the config no longer exports leave the Inbox
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })

      export const bugs = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "bugs"])).stdout),
      })

      export const chores = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "chores"])).stdout),
      })
      """
    And the command "gh issue list bugs" prints:
      """
      [{ "key": "b1", "title": "Crash", "workflow": "bugfix", "params": {} }]
      """
    And the command "gh issue list chores" prints:
      """
      [{ "key": "c1", "title": "Tidy up", "workflow": "chore", "params": {} }]
      """
    When I start gtd workspace
    Then the Inbox lists:
      | feed   | key | title   |
      | chores | c1  | Tidy up |
    When the workspace file "gtd.workspace.ts" changes to:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })

      export const bugs = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "bugs"])).stdout),
      })
      """
    Then the Inbox lists:
      | feed | key | title |

  Scenario: a failed first poll of the last feed still lets the other feeds' items start
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})

      export const alpha = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => {
          await new Promise((resolve) => setTimeout(resolve, 50))
          return JSON.parse((await ctx.exec(["gh", "issue", "list", "alpha"])).stdout)
        },
      })

      export const beta = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "beta"])).stdout),
      })
      """
    And the command "gh issue list alpha" exits 1
    And the command "gh issue list beta" prints:
      """
      [{ "key": "2", "title": "Ranks second", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    Then gtd opened these action panes:
      | worktree      | argv                      |
      | portal/beta/2 | ["gtd","start","feature"] |

  Scenario: a feed that a reload removes and adds back is waited for again
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })

      export const alpha = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => {
          await new Promise((resolve) => setTimeout(resolve, 50))
          return JSON.parse((await ctx.exec(["gh", "issue", "list", "alpha"])).stdout)
        },
      })

      export const beta = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "beta"])).stdout),
      })
      """
    And the command "gh issue list alpha" prints:
      """
      []
      """
    And the command "gh issue list beta" prints:
      """
      []
      """
    When I start gtd workspace
    And the workspace file "gtd.workspace.ts" changes to:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })

      export const beta = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "beta"])).stdout),
      })
      """
    And the command "gh issue list alpha" prints:
      """
      [{ "key": "1", "title": "Ranks first", "workflow": "feature", "params": {} }]
      """
    And the command "gh issue list beta" prints:
      """
      [{ "key": "2", "title": "Ranks second", "workflow": "feature", "params": {} }]
      """
    And the workspace file "gtd.workspace.ts" changes to:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })

      export const alpha = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => {
          await new Promise((resolve) => setTimeout(resolve, 50))
          return JSON.parse((await ctx.exec(["gh", "issue", "list", "alpha"])).stdout)
        },
      })

      export const beta = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "beta"])).stdout),
      })
      """
    Then gtd opened these action panes:
      | worktree       | argv                      |
      | portal/alpha/1 | ["gtd","start","feature"] |
