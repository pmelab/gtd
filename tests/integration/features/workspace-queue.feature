@inmem
Feature: gtd starts unclaimed items in rank order within the limits

  gtd starts the unclaimed items in rank order: the feeds by name, each feed's
  items in the order its poll returned them.
  A drive is a worktree whose driver runs at an agent or check step, or one an
  item is starting in. A process that is idle, in error, at a human gate or
  waiting for a signal holds none.
  `limits.maxDrives` caps the drives in the workspace, a machine's `maxDrives`
  those in the projects of every space on it, a space's `maxDrives` those in its
  projects, and `wip` (in `limits`, or per project) those in one project. An
  item a limit holds stays in the Inbox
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
    Then gtd ran these actions:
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
    Then gtd ran these actions:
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
    And gtd next --json in "portal/login" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "portal/login"
    When I start gtd workspace
    Then gtd ran these actions:
      | worktree    | argv                      |
      | api/board/1 | ["gtd","start","feature"] |
    And the Inbox lists:
      | feed  | key | title      | message                                 |
      | board | 2   | Add search | 2 of 2 drives in use (limits.maxDrives) |
    And the Inbox counts "2 of 2" drives in use
    When the driver in "portal/login" exits 0
    And the clock advances "5m"
    Then gtd ran these actions:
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
      { "kind": "message", "actor": "human", "idle": false, "label": "Review", "file": ".gtd/REVIEW.md" }
      """
    And gtd next --json in "web/two" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review", "file": ".gtd/REVIEW.md" }
      """
    And gtd next --json in "web/three" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review", "file": ".gtd/REVIEW.md" }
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
    And gtd ran these actions:
      | worktree    | argv                      |
      | web/board/7 | ["gtd","start","feature"] |
    And the Inbox counts "1 of 3" drives in use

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
    And gtd next --json in "web/busy" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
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

  Scenario: a driver alive at a wait holds no drive, so its signal is delivered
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
    Then the supervisors printed "held:" 0 times

  Scenario: drivers at a human gate or a signal wait count toward no limit, so an item starts
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        limits: { maxDrives: 1, wip: 1 },
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { work: { machine: "mbp", maxDrives: 1 } },
        projects: { web: { space: "work" } },
      })

      export const board = feed({
        project: "web",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | web     | main   |
      | web     | gate   |
      | web     | merge  |
    And gtd next --json in "web/gate" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review", "file": ".gtd/REVIEW.md" }
      """
    And gtd next --json in "web/merge" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] } }
      """
    And a driver that an earlier supervisor started runs in "web/gate"
    And a driver that an earlier supervisor started runs in "web/merge"
    And the command "gh issue list" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    And the command "git log -1 --format=%ct" prints:
      """
      0
      """
    When I start gtd workspace
    Then gtd ran these actions:
      | worktree    | argv                      |
      | web/board/7 | ["gtd","start","feature"] |
    And the Inbox counts "1 of 1" drives in use

  Scenario: only drivers at a working step count, so held signals are delivered and an item starts
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 5 } })

      export const board = feed({
        project: "web",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "pr", "list"])).stdout),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | web     | main   |
      | web     | gate1  |
      | web     | gate2  |
      | web     | gate3  |
      | web     | gate4  |
      | web     | gate5  |
      | web     | gate6  |
      | web     | gate7  |
      | web     | gate8  |
      | web     | gate9  |
      | web     | gate10 |
      | web     | done   |
      | web     | m1     |
      | web     | m2     |
      | web     | m3     |
    And gtd next --json in "web/gate1" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "state": "reproduction", "file": ".gtd/PLAN.md" }
      """
    And a driver that an earlier supervisor started runs in "web/gate1"
    And gtd next --json in "web/gate2" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "state": "reproduction", "file": ".gtd/PLAN.md" }
      """
    And a driver that an earlier supervisor started runs in "web/gate2"
    And gtd next --json in "web/gate3" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "state": "reproduction", "file": ".gtd/PLAN.md" }
      """
    And a driver that an earlier supervisor started runs in "web/gate3"
    And gtd next --json in "web/gate4" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "state": "reproduction", "file": ".gtd/PLAN.md" }
      """
    And a driver that an earlier supervisor started runs in "web/gate4"
    And gtd next --json in "web/gate5" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "state": "reproduction", "file": ".gtd/PLAN.md" }
      """
    And a driver that an earlier supervisor started runs in "web/gate5"
    And gtd next --json in "web/gate6" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "state": "reproduction", "file": ".gtd/PLAN.md" }
      """
    And a driver that an earlier supervisor started runs in "web/gate6"
    And gtd next --json in "web/gate7" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "state": "reproduction", "file": ".gtd/PLAN.md" }
      """
    And a driver that an earlier supervisor started runs in "web/gate7"
    And gtd next --json in "web/gate8" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "state": "reproduction", "file": ".gtd/PLAN.md" }
      """
    And a driver that an earlier supervisor started runs in "web/gate8"
    And gtd next --json in "web/gate9" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "state": "reproduction", "file": ".gtd/PLAN.md" }
      """
    And a driver that an earlier supervisor started runs in "web/gate9"
    And gtd next --json in "web/gate10" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "state": "reproduction", "file": ".gtd/PLAN.md" }
      """
    And a driver that an earlier supervisor started runs in "web/gate10"
    And the driver in "web/gate1" reports:
      """
      { "state": "blocked", "title": "reproduction" }
      """
    And the driver in "web/gate2" reports:
      """
      { "state": "blocked", "title": "reproduction" }
      """
    And the driver in "web/gate3" reports:
      """
      { "state": "blocked", "title": "reproduction" }
      """
    And the driver in "web/gate4" reports:
      """
      { "state": "blocked", "title": "reproduction" }
      """
    And the driver in "web/gate5" reports:
      """
      { "state": "blocked", "title": "reproduction" }
      """
    And the driver in "web/gate6" reports:
      """
      { "state": "error", "title": "reproduction", "msg": "landing refused" }
      """
    And the driver in "web/gate7" reports:
      """
      { "state": "error", "title": "reproduction", "msg": "landing refused" }
      """
    And the driver in "web/gate8" reports:
      """
      { "state": "error", "title": "reproduction", "msg": "landing refused" }
      """
    And the driver in "web/gate9" reports:
      """
      { "state": "error", "title": "reproduction", "msg": "landing refused" }
      """
    And the driver in "web/gate10" reports:
      """
      { "state": "error", "title": "reproduction", "msg": "landing refused" }
      """
    And gtd next --json in "web/done" prints:
      """
      { "kind": "message", "actor": "human", "idle": true, "state": "idle" }
      """
    And a driver that an earlier supervisor started runs in "web/done"
    And gtd next --json in "web/m1" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for checks", "signal": { "kinds": ["checks"] } }
      """
    And gtd next --json in "web/m2" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for checks", "signal": { "kinds": ["checks"] } }
      """
    And gtd next --json in "web/m3" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for checks", "signal": { "kinds": ["checks"] } }
      """
    And the command "gh pr list" prints:
      """
      [
        { "kind": "checks", "branch": "m1", "fingerprint": "c-1" },
        { "kind": "checks", "branch": "m2", "fingerprint": "c-2" },
        { "kind": "checks", "branch": "m3", "fingerprint": "c-3" },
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
    Then the supervisors printed "held:" 0 times
    And gtd opened these driver panes:
      | worktree | argv             |
      | web/m1   | gtd drive --wait |
      | web/m2   | gtd drive --wait |
      | web/m3   | gtd drive --wait |
    And gtd ran these actions:
      | worktree    | argv                      |
      | web/board/7 | ["gtd","start","feature"] |
    And the Inbox counts "1 of 5" drives in use

  Scenario: a delivered signal whose driver does not run holds no drive, and its drive starts
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 5 } })

      export const board = feed({
        project: "web",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "pr", "list"])).stdout),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | web     | main   |
      | web     | build  |
      | web     | s1     |
      | web     | s2     |
      | web     | s3     |
      | web     | s4     |
      | web     | s5     |
    And gtd next --json in "web/build" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "web/build"
    And the terminal cannot tell whether the driver in "web/build" runs
    And gtd next --json in "web/s1" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] }, "changes": [{ "status": "M", "path": ".gtd/SIGNAL.json" }] }
      """
    And a driver that an earlier supervisor started runs in "web/s1"
    And the terminal cannot tell whether the driver in "web/s1" runs
    And gtd next --json in "web/s2" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] }, "changes": [{ "status": "M", "path": ".gtd/SIGNAL.json" }] }
      """
    And a driver that an earlier supervisor started runs in "web/s2"
    And the terminal cannot tell whether the driver in "web/s2" runs
    And gtd next --json in "web/s3" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] }, "changes": [{ "status": "M", "path": ".gtd/SIGNAL.json" }] }
      """
    And a driver that an earlier supervisor started runs in "web/s3"
    And the terminal cannot tell whether the driver in "web/s3" runs
    And gtd next --json in "web/s4" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] }, "changes": [{ "status": "M", "path": ".gtd/SIGNAL.json" }] }
      """
    And a driver that an earlier supervisor started runs in "web/s4"
    And the terminal cannot tell whether the driver in "web/s4" runs
    And gtd next --json in "web/s5" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] }, "changes": [{ "status": "M", "path": ".gtd/SIGNAL.json" }] }
      """
    And a driver that an earlier supervisor started runs in "web/s5"
    And the terminal cannot tell whether the driver in "web/s5" runs
    And the command "gh pr list" prints:
      """
      []
      """
    And the command "git log -1 --format=%ct" prints:
      """
      0
      """
    When I start gtd workspace
    Then gtd opened these driver panes:
      | worktree | argv             |
      | web/s1   | gtd drive --wait |
      | web/s2   | gtd drive --wait |
      | web/s3   | gtd drive --wait |
      | web/s4   | gtd drive --wait |
      | web/s5   | gtd drive --wait |
    And the Projects view lists:
      | project | worktree | status  | label          |
      | api     | main     | idle    | Idle           |
      | portal  | main     | idle    | Idle           |
      | portal  | login    | idle    | Idle           |
      | web     | main     | idle    | Idle           |
      | web     | build    | working | Build          |
      | web     | s1       | working | Wait for merge |
      | web     | s2       | working | Wait for merge |
      | web     | s3       | working | Wait for merge |
      | web     | s4       | working | Wait for merge |
      | web     | s5       | working | Wait for merge |
    And the Inbox counts "5 of 5" drives in use

  Scenario: a driver pane left as a bare login shell holds no drive, and its driver restarts
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 2 } })

      export const board = feed({
        project: "web",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "pr", "list"])).stdout),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | web     | main   |
      | web     | check  |
      | web     | s1     |
    And gtd next --json in "web/check" prints:
      """
      { "kind": "script", "actor": "check", "idle": false, "label": "Tests" }
      """
    And a driver that an earlier supervisor started runs in "web/check"
    And the driver pane of "web/check" holds only its login shell
    And gtd next --json in "web/s1" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] }, "changes": [{ "status": "M", "path": ".gtd/SIGNAL.json" }] }
      """
    And a driver that an earlier supervisor started runs in "web/s1"
    And the driver pane of "web/s1" holds only its login shell
    And the command "gh pr list" prints:
      """
      []
      """
    And the command "git log -1 --format=%ct" prints:
      """
      0
      """
    When I start gtd workspace
    Then gtd opened these driver panes:
      | worktree  | argv             |
      | web/check | gtd drive --wait |
      | web/s1    | gtd drive --wait |
    And these driver panes are open:
      | worktree  | argv             |
      | web/check | gtd drive --wait |
      | web/s1    | gtd drive --wait |
    And the Projects view lists:
      | project | worktree | status  | label          |
      | api     | main     | idle    | Idle           |
      | portal  | main     | idle    | Idle           |
      | portal  | login    | idle    | Idle           |
      | web     | main     | idle    | Idle           |
      | web     | check    | working | Tests          |
      | web     | s1       | working | Wait for merge |
    And the Inbox counts "2 of 2" drives in use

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
    And the action "gtd start" exits 0 as soon as it starts
    And gtd next --json in "api/board/1" prints, once gtd creates it:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And gtd next --json in "api/board/2" prints, once gtd creates it:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And gtd next --json in "api/board/3" prints, once gtd creates it:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    When I start gtd workspace
    Then gtd ran these actions:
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
    And gtd next --json in "portal/login" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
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
    Then gtd ran these actions:
      | worktree      | argv                      |
      | api/backend/1 | ["gtd","start","feature"] |
      | portal/web/1  | ["gtd","start","feature"] |
      | api/backend/2 | ["gtd","start","feature"] |
    And the Inbox lists:
      | feed | key | title      | message                                   |
      | web  | 2   | Add footer | portal: 1 of 1 drives in use (limits.wip) |
    And the Inbox counts "3" drives in use

  Scenario: a space's maxDrives holds items of the projects on that space, not of a project with no space
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { work: { machine: "mbp", maxDrives: 2 } },
        projects: { portal: { space: "work" } },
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
    Then gtd ran these actions:
      | worktree      | argv                      |
      | api/backend/1 | ["gtd","start","feature"] |
      | portal/web/1  | ["gtd","start","feature"] |
      | portal/web/2  | ["gtd","start","feature"] |
    And the Inbox lists:
      | feed | key | title      | message                                         |
      | web  | 3   | Add header | work: 2 of 2 drives in use (spaces.work.maxDrives) |

  Scenario: a machine's maxDrives holds the items of every space on it, and the wait text names the machine
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp", maxDrives: 2 } },
        spaces: { work: { machine: "mbp" }, play: { machine: "mbp" } },
        projects: { portal: { space: "work" }, api: { space: "play" } },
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
    Then gtd ran these actions:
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
    Then gtd ran these actions:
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
    Then gtd ran these actions:
      | worktree       | argv                      |
      | portal/alpha/1 | ["gtd","start","feature"] |

  Scenario: a timeout's drive only polls: it takes no drive slot and shows as waiting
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
      | web     | pr     |
    And gtd next --json in "web/busy" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "web/busy"
    And gtd next --json in "web/pr" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for checks", "signal": { "kinds": ["checks", "timeout"], "timeout": "10m" } }
      """
    And the command "gh pr list" prints:
      """
      []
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
    And the clock advances "10m"
    Then gtd opened these driver panes:
      | worktree | argv             |
      | web/pr   | gtd drive --wait |
    When gtd next --json in "web/pr" prints:
      """
      { "kind": "script", "actor": "check", "idle": false, "label": "Poll" }
      """
    And the driver in "web/pr" reports:
      """
      { "state": "working", "title": "Poll" }
      """
    And a commit lands on "web/pr"
    And 1 second passes
    Then the Projects view lists:
      | project | worktree | status  | label                          |
      | api     | main     | idle    | Idle                           |
      | portal  | main     | idle    | Idle                           |
      | portal  | login    | idle    | Idle                           |
      | web     | main     | idle    | Idle                           |
      | web     | busy     | working | Build                          |
      | web     | pr       | waiting | Poll — polls after its timeout |
    And the Inbox counts "1 of 1" drives in use
    When gtd next --json in "web/pr" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Fix checks" }
      """
    And the driver in "web/pr" reports:
      """
      { "state": "working", "title": "Fix checks" }
      """
    And a commit lands on "web/pr"
    And 1 second passes
    Then the Projects view lists:
      | project | worktree | status  | label      |
      | api     | main     | idle    | Idle       |
      | portal  | main     | idle    | Idle       |
      | portal  | login    | idle    | Idle       |
      | web     | main     | idle    | Idle       |
      | web     | busy     | working | Build      |
      | web     | pr       | working | Fix checks |
    And the Inbox counts "2 of 1" drives in use
