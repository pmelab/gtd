@inmem
Feature: gtd starts the workflow of each unclaimed item

  For an unclaimed item gtd makes the item's worktree, or adopts the clean,
  idle worktree on the item's `branch`; writes the claim `<feed>/<key>` on the
  branch; starts the worktree's services; and runs `gtd start <workflow>
  --param name=value` as a child process. When it exits 0 the driver starts.
  An item without a `branch` is named once through `nameWorktree`, else it
  starts on the branch `<feed>/<key>`. A worktree holds the claim: while one
  exists on the branch, the item does not start again. A failure after the
  worktree exists leaves an error worktree. A failure before it only keeps
  the item in the Inbox with the reason. Scenarios run the supervisor
  in-process with the twins.

  Background:
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})

      export const board = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | login  |

  Scenario: an unclaimed item starts its workflow with its params in a new worktree
    Given the command "gh issue list" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": { "issue": "7", "mode": "fast" } }]
      """
    When I start gtd workspace
    Then gtd made these adapter calls:
      | call             | worktree       |
      | worktrees.create | portal/board/7 |
      | services.up      | portal/board/7 |
    And the worktree "portal/board/7" was created with the description "Add signup"
    And the worktree "portal/board/7" holds the claim "board/7"
    And gtd ran these actions:
      | worktree       | argv                                                                  |
      | portal/board/7 | ["gtd","start","feature","--param","issue=7","--param","mode=fast"] |
    And the Inbox lists:
      | feed | key | title | workflow |
    When the action in "portal/board/7" exits 0
    Then gtd opened these driver panes:
      | worktree       | argv                       |
      | portal/board/7 | gtd drive --proceed <HEAD> |

  Scenario: a claimed item does not start
    Given the command "gh issue list" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    And the worktree "portal/login" is claimed by "board/7"
    When I start gtd workspace
    Then gtd made no adapter calls
    And gtd ran these actions:
      | worktree | argv |
    And the Inbox lists:
      | feed | key | title | workflow |

  Scenario: after the worktree is removed the item starts again
    Given the command "gh issue list" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    And the action in "portal/board/7" exits 0
    And the driver in "portal/board/7" exits 0
    And I remove "portal/board/7" and confirm
    And the clock advances "5m"
    Then gtd ran these actions:
      | worktree       | argv                             |
      | portal/board/7 | ["gtd","start","feature"]        |
      | portal/board/7 | ["gtd","start","feature"]        |

  Scenario: a failed start leaves an error worktree that holds the claim
    Given the command "gh issue list" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    And the action in "portal/board/7" exits 1
    And the clock advances "5m"
    Then the Projects view lists:
      | project | worktree       | status       | label                       |
      | portal  | main           | idle         | Idle                        |
      | portal  | board/7        | error (note) | Idle — gtd start exited 1   |
      | portal  | login          | idle         | Idle                        |
    And the worktree "portal/board/7" holds the claim "board/7"
    And the Inbox lists:
      | feed | key | title | workflow |
    And gtd ran these actions:
      | worktree       | argv                      |
      | portal/board/7 | ["gtd","start","feature"] |

  Scenario: an item with a branch starts in the free worktree on that branch
    Given the command "gh issue list" prints:
      """
      [{ "key": "pr-12", "title": "Review login", "workflow": "review", "params": { "pr": "12" }, "branch": "login" }]
      """
    When I start gtd workspace
    Then gtd made these adapter calls:
      | call              | worktree     |
      | services.up       | portal/login |
    And the worktree "portal/login" holds the claim "board/pr-12"
    And gtd ran these actions:
      | worktree     | argv                                              |
      | portal/login | ["gtd","start","review","--param","pr=12"]        |

  Scenario: an item whose branch worktree is busy waits until it is free
    Given the command "gh issue list" prints:
      """
      [{ "key": "pr-12", "title": "Review login", "workflow": "review", "params": {}, "branch": "login" }]
      """
    And gtd next --json in "portal/login" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "portal/login"
    And "portal/login" has uncommitted changes
    When I start gtd workspace
    Then the Inbox lists:
      | feed  | key   | title        | message                                                                                                 |
      | board | pr-12 | Review login | portal/login is not free: its process has not ended, its driver runs, the tree has uncommitted changes |
    And gtd made no adapter calls
    Given gtd next --json in "portal/login" prints:
      """
      { "kind": "capture", "actor": "human", "idle": true, "label": "Idle" }
      """
    And the driver in "portal/login" exits 0
    And "portal/login" has no uncommitted changes
    When the clock advances "5m"
    Then the worktree "portal/login" holds the claim "board/pr-12"
    And the Inbox lists:
      | feed | key | title | workflow |

  Scenario: an item without a branch is named once through nameWorktree
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      let named = 0
      export const workspace = defineWorkspace({
        nameWorktree: async (text) => ({ branch: `named-${++named}`, description: text }),
      })

      export const board = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the command "gh issue list" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    And the worktrees adapter adds the worktree "portal/named-1"
    And "portal/named-1" has a commit that is on no remote
    And the worktree "portal/named-1" is gone but its branch stays
    When I start gtd workspace
    Then the Inbox lists:
      | feed  | key | title      | message                                  |
      | board | 7   | Add signup | a branch named named-1 exists |
    When the clock advances "5m"
    Then the Inbox lists:
      | feed  | key | title      | message                                  |
      | board | 7   | Add signup | a branch named named-1 exists |

  Scenario: a failure before the worktree exists only keeps the item in the Inbox
    Given the command "gh issue list" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {}, "branch": "two words" }]
      """
    When I start gtd workspace
    Then the Inbox lists:
      | feed  | key | title      | message                                           |
      | board | 7   | Add signup | a branch name has no spaces or control characters |
    And gtd made no adapter calls

  Scenario: a failed claim write is a failure before the worktree exists
    Given the command "gh issue list" prints:
      """
      [{ "key": "pr-12", "title": "Review login", "workflow": "review", "params": {}, "branch": "login" }]
      """
    And the worktrees adapter fails to claim in "portal" with:
      """
      disk full
      """
    When I start gtd workspace
    And the clock advances "5m"
    Then the Inbox lists:
      | feed  | key   | title        | message   |
      | board | pr-12 | Review login | disk full |
    And the Projects view lists:
      | project | worktree | status | label |
      | portal  | main     | idle   | Idle  |
      | portal  | login    | idle   | Idle  |
    And gtd ran these actions:
      | worktree | argv |
    And the dispatches logged:
      """
      dispatch board/pr-12: disk full
      """

  Scenario: an item whose branch has a run on its process branch waits without an error
    Given the worktrees adapter reports these worktrees:
      | project | branch    |
      | portal  | gtd/login |
    And the command "gh issue list" prints:
      """
      [{ "key": "pr-12", "title": "Review login", "workflow": "review", "params": {}, "branch": "login" }]
      """
    And gtd next --json in "portal/gtd/login" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    When I start gtd workspace
    And the clock advances "5m"
    Then the Inbox lists:
      | feed  | key   | title        | message                                                                                          |
      | board | pr-12 | Review login | portal/login is not free: a process runs on gtd/login, its process has not ended, its driver runs |
    And gtd made no adapter calls
    And the dispatches logged:
      """
      """

  Scenario: an item never adopts the main checkout
    Given the command "gh issue list" prints:
      """
      [{ "key": "pr-12", "title": "Review main", "workflow": "review", "params": {}, "branch": "main" }]
      """
    When I start gtd workspace
    Then the Inbox lists:
      | feed  | key   | title       | message                                   |
      | board | pr-12 | Review main | portal/main is the project's main checkout |
    And gtd ran these actions:
      | worktree | argv |

  Scenario: a start that ran when gtd workspace stopped holds no drive after a restart
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })

      export const board = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the command "gh issue list" prints:
      """
      [
        { "key": "7", "title": "Add signup", "workflow": "feature", "params": {} },
        { "key": "8", "title": "Add footer", "workflow": "feature", "params": {} }
      ]
      """
    When I start gtd workspace
    And I stop gtd workspace
    Then gtd killed its running actions
    When I start gtd workspace
    Then gtd ran these actions:
      | worktree       | argv                      |
      | portal/board/7 | ["gtd","start","feature"] |
      | portal/board/8 | ["gtd","start","feature"] |
    And the Projects view shows no note on "portal/board/7"

  Scenario: after a restart a claimed worktree whose process is past its start holds no drive
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 5 } })

      export const board = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the command "gh issue list" prints:
      """
      [
        { "key": "1", "title": "One", "workflow": "feature", "params": {} },
        { "key": "2", "title": "Two", "workflow": "feature", "params": {} },
        { "key": "3", "title": "Three", "workflow": "feature", "params": {} },
        { "key": "4", "title": "Four", "workflow": "feature", "params": {} },
        { "key": "5", "title": "Five", "workflow": "feature", "params": {} }
      ]
      """
    When I start gtd workspace
    And I stop gtd workspace
    And gtd next --json in "portal/board/1" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review", "file": ".gtd/REVIEW.md" }
      """
    And gtd next --json in "portal/board/2" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review", "file": ".gtd/REVIEW.md" }
      """
    And gtd next --json in "portal/board/3" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review", "file": ".gtd/REVIEW.md" }
      """
    And gtd next --json in "portal/board/4" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review", "file": ".gtd/REVIEW.md" }
      """
    And gtd next --json in "portal/board/5" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] } }
      """
    And the command "gh issue list" prints:
      """
      [
        { "kind": "merged", "branch": "board/5", "fingerprint": "pr-5" },
        { "key": "6", "title": "Six", "workflow": "feature", "params": {} }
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
    And I start gtd workspace
    Then the supervisors printed "held:" 0 times
    And gtd opened these driver panes:
      | worktree       | argv             |
      | portal/board/5 | gtd drive --wait |
    And gtd ran these actions:
      | worktree       | argv                      |
      | portal/board/1 | ["gtd","start","feature"] |
      | portal/board/2 | ["gtd","start","feature"] |
      | portal/board/3 | ["gtd","start","feature"] |
      | portal/board/4 | ["gtd","start","feature"] |
      | portal/board/5 | ["gtd","start","feature"] |
      | portal/board/6 | ["gtd","start","feature"] |
    And the Inbox counts "1 of 5" drives in use

  Scenario: an item with main starts in the clean, idle main checkout
    Given the command "gh issue list" prints:
      """
      [{ "key": "notes", "title": "Process notes", "workflow": "notes", "params": { "inbox": "3" }, "main": true, "branch": "login" }]
      """
    When I start gtd workspace
    Then gtd made these adapter calls:
      | call        | worktree    |
      | services.up | portal/main |
    And the worktree "portal/main" holds the claim "board/notes"
    And gtd ran these actions:
      | worktree    | argv                                         |
      | portal/main | ["gtd","start","notes","--param","inbox=3"] |
    And the Inbox lists:
      | feed | key | title | workflow |

  Scenario: an item with main waits while the main checkout is not clean
    Given the command "gh issue list" prints:
      """
      [{ "key": "notes", "title": "Process notes", "workflow": "notes", "params": {}, "main": true }]
      """
    And "portal/main" has uncommitted changes
    When I start gtd workspace
    Then the Inbox lists:
      | feed  | key   | title         | message                        |
      | board | notes | Process notes | the main checkout is not clean |
    And gtd ran these actions:
      | worktree | argv |

  Scenario: an item with main waits while a process is underway in the main checkout
    Given the command "gh issue list" prints:
      """
      [{ "key": "notes", "title": "Process notes", "workflow": "notes", "params": {}, "main": true }]
      """
    And gtd next --json in "portal/main" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build", "workflow": "other" }
      """
    When I start gtd workspace
    Then the Inbox lists:
      | feed  | key   | title         | message                                     |
      | board | notes | Process notes | a process is underway in the main checkout |
    And gtd ran these actions:
      | worktree | argv |

  Scenario: the claim of an item with main ends with its process
    Given the command "gh issue list" prints:
      """
      [{ "key": "notes", "title": "Process notes", "workflow": "notes", "params": {}, "main": true }]
      """
    When I start gtd workspace
    And gtd next --json in "portal/main" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build", "workflow": "notes" }
      """
    And the .gtd files of "portal/main" change
    And the action in "portal/main" exits 0
    And the clock advances "5m"
    Then the Inbox lists:
      | feed | key | title | workflow |
    When I stop gtd workspace
    And I start gtd workspace
    And the clock advances "5m"
    Then the Inbox lists:
      | feed | key | title | workflow |
    And gtd ran these actions:
      | worktree    | argv                    |
      | portal/main | ["gtd","start","notes"] |
    Given gtd next --json in "portal/main" prints:
      """
      { "kind": "capture", "actor": "human", "idle": true, "label": "Idle" }
      """
    And the .gtd files of "portal/main" change
    And the driver in "portal/main" exits 0
    And the clock advances "5m"
    Then within 5 seconds the Projects view lists:
      | project | worktree | status | label |
      | portal  | main     | idle   | Idle  |
      | portal  | login    | idle   | Idle  |
    When the clock advances "5m"
    Then gtd ran these actions:
      | worktree    | argv                    |
      | portal/main | ["gtd","start","notes"] |
      | portal/main | ["gtd","start","notes"] |

  Scenario: an item with main waits for a poll of its feed that starts after its run ends
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})

      export const board = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })

      export const chores = feed({
        project: "portal",
        every: "1m",
        poll: async () => [],
      })
      """
    And the command "gh issue list" prints:
      """
      [{ "key": "notes", "title": "Process notes", "workflow": "notes", "params": {}, "main": true }]
      """
    When I start gtd workspace
    And gtd next --json in "portal/main" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build", "workflow": "notes" }
      """
    And the .gtd files of "portal/main" change
    And the action in "portal/main" exits 0
    And the clock advances "5m"
    Given gtd next --json in "portal/main" prints:
      """
      { "kind": "capture", "actor": "human", "idle": true, "label": "Idle" }
      """
    And the .gtd files of "portal/main" change
    And the driver in "portal/main" exits 0
    And the clock advances "1m"
    Then within 5 seconds the Projects view lists:
      | project | worktree | status | label |
      | portal  | main     | idle   | Idle  |
      | portal  | login    | idle   | Idle  |
    When the clock advances "1m"
    And the clock advances "1m"
    Then the Inbox lists:
      | feed | key | title | workflow |
    And gtd ran these actions:
      | worktree    | argv                    |
      | portal/main | ["gtd","start","notes"] |
    When the clock advances "2m"
    Then gtd ran these actions:
      | worktree    | argv                    |
      | portal/main | ["gtd","start","notes"] |
      | portal/main | ["gtd","start","notes"] |

  Scenario: a run in the main checkout counts against maxDrives
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })

      export const board = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the command "gh issue list" prints:
      """
      [
        { "key": "notes", "title": "Process notes", "workflow": "notes", "params": {}, "main": true },
        { "key": "8", "title": "Add footer", "workflow": "feature", "params": {} }
      ]
      """
    When I start gtd workspace
    And gtd next --json in "portal/main" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build", "workflow": "notes" }
      """
    And the .gtd files of "portal/main" change
    And the action in "portal/main" exits 0
    And the clock advances "5m"
    Then gtd ran these actions:
      | worktree    | argv                    |
      | portal/main | ["gtd","start","notes"] |
    And the Inbox counts "1 of 1" drives in use

  Scenario: the main checkout stays the main checkout on its process branch
    When I start gtd workspace
    And the worktree "portal/main" moves to the branch "gtd/main"
    Then the Projects view shows "portal/gtd/main" as the main checkout
