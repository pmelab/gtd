@inmem
Feature: the dashboard creates and removes worktrees

  New worktree checks the branch name, asks the worktrees adapter to create
  the worktree, then starts its services. Remove stops the worktree's
  services, closes its idle panes, then asks the worktrees adapter to remove
  it, and returns once it is gone. Remove keeps a worktree that something
  still uses, and asks for confirmation before it throws away uncommitted
  changes or commits that are not on the default branch. Each change gets one
  line in the audit log. Scenarios run the supervisor in-process with the
  worktrees, services and terminal twins.

  Background:
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | login  |

  Scenario Outline: New worktree refuses a branch name git does not take, or one in use
    When I start gtd workspace
    And I create the worktree "<branch>" in "portal"
    Then gtd refuses the worktree change with:
      """
      <message>
      """
    And gtd made no adapter calls

    Examples:
      | branch      | message                                              |
      |             | the branch name is empty                             |
      | two words   | a branch name has no spaces or control characters    |
      | -x          | a branch name does not start with "-"                |
      | a..b        | a branch name has no ".."                            |
      | feat/       | a branch name does not end with "/"                  |
      | fix.lock    | a branch name does not end with ".lock"              |
      | a:b         | a branch name has none of ~ ^ : ? * [ \\             |
      | .hidden     | no part of a branch name starts with "."             |
      | login       | portal has a worktree on login already               |

  Scenario: New worktree creates the worktree, then starts its services
    When I start gtd workspace
    And I create the worktree "signup" in "portal"
    Then gtd made these adapter calls:
      | call             | worktree      |
      | worktrees.create | portal/signup |
      | services.up      | portal/signup |
    And the Projects view lists:
      | project | worktree | status | label |
      | portal  | main     | idle   | Idle  |
      | portal  | login    | idle   | Idle  |
      | portal  | signup   | idle   | Idle  |
    And the audit log reads:
      | time                     | identity          | endpoint             | project | worktree | action         | outcome  |
      | 2026-01-01T00:00:00.000Z | owner@example.com | /trpc/createWorktree | portal  | signup   | createWorktree | accepted |

  Scenario: Remove stops the services, closes the idle panes, then removes the worktree
    Given a commit lands on "portal/login"
    And "portal/login" is merged into main
    And a driver that an earlier supervisor started runs in "portal/login"
    And the driver in "portal/login" exits 0
    When I start gtd workspace
    And I remove "portal/login"
    Then gtd made these adapter calls:
      | call             | worktree     |
      | services.down    | portal/login |
      | terminal.close   | portal/login |
      | worktrees.remove | portal/login |
    And the Projects view lists:
      | project | worktree | status | label |
      | portal  | main     | idle   | Idle  |
    And the audit log reads:
      | time                     | identity          | endpoint             | project | worktree | action         | outcome  |
      | 2026-01-01T00:00:00.000Z | owner@example.com | /trpc/removeWorktree | portal  | login    | removeWorktree | accepted |

  Scenario: Remove keeps the main checkout
    When I start gtd workspace
    And I remove "portal/main"
    Then gtd refuses the worktree change with:
      """
      gtd keeps portal/main: it is the main checkout
      """
    And gtd made no adapter calls

  Scenario: Remove keeps a worktree whose process has not ended
    Given gtd next --json in "portal/login" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    When I start gtd workspace
    And I remove "portal/login" and confirm
    Then gtd refuses the worktree change with:
      """
      gtd keeps portal/login: its process has not ended
      """
    And gtd made no adapter calls

  Scenario: Remove keeps a worktree whose driver runs
    Given a driver that an earlier supervisor started runs in "portal/login"
    When I start gtd workspace
    And I remove "portal/login" and confirm
    Then gtd refuses the worktree change with:
      """
      gtd keeps portal/login: its driver runs
      """
    And gtd made no adapter calls

  Scenario: Remove keeps a worktree with a busy pane
    Given a driver that an earlier supervisor started runs in "portal/login"
    And the driver in "portal/login" exits 0
    And a person runs a command in the driver pane of "portal/login"
    When I start gtd workspace
    And I remove "portal/login" and confirm
    Then gtd refuses the worktree change with:
      """
      gtd keeps portal/login: a pane runs a command
      """
    And gtd made no adapter calls

  Scenario: Remove keeps a worktree while an action runs in it
    Given the actions adapter offers these actions:
      """
      [{ "id": "any:lint", "label": "Lint", "status": "any", "fields": [] }]
      """
    When I start gtd workspace
    And I run the action "any:lint" in "portal/login"
    And I remove "portal/login" and confirm
    Then gtd refuses the worktree change with:
      """
      gtd keeps portal/login: an action runs in it
      """
    And gtd made no adapter calls

  Scenario: Remove keeps a worktree while another action still runs in it
    Given the actions adapter offers these actions:
      """
      [
        { "id": "any:lint", "label": "Lint", "status": "any", "fields": [] },
        { "id": "any:test", "label": "Test", "status": "any", "fields": [] }
      ]
      """
    When I start gtd workspace
    And I run the action "any:lint" in "portal/login"
    And I run the action "any:test" in "portal/login"
    And the action in "portal/login" exits 0
    And I remove "portal/login" and confirm
    Then gtd refuses the worktree change with:
      """
      gtd keeps portal/login: an action runs in it
      """
    And gtd made no adapter calls

  Scenario: Remove keeps a worktree with an error note
    When I start gtd workspace
    And I run "gtd workspace note portal.wt/login 'deploy failed' --error" in the workspace
    And I remove "portal/login" and confirm
    Then gtd refuses the worktree change with:
      """
      gtd keeps portal/login: it has an error note
      """
    And gtd made no adapter calls

  Scenario: Remove asks before it throws away uncommitted changes
    Given a commit lands on "portal/login"
    And "portal/login" is merged into main
    And "portal/login" has uncommitted changes
    When I start gtd workspace
    And I remove "portal/login"
    Then gtd asks to confirm:
      """
      the tree has uncommitted changes
      """
    And gtd made no adapter calls
    When I remove "portal/login" and confirm
    Then gtd made these adapter calls:
      | call                     | worktree     |
      | services.down            | portal/login |
      | worktrees.remove (force) | portal/login |
    And the Projects view does not list "portal/login"

  Scenario: Remove asks before it throws away commits that are not on the default branch
    Given a commit lands on "portal/login"
    When I start gtd workspace
    And I remove "portal/login"
    Then gtd asks to confirm:
      """
      the branch is not integrated
      """
    And gtd made no adapter calls
    When I remove "portal/login" and confirm
    Then gtd made these adapter calls:
      | call                     | worktree     |
      | services.down            | portal/login |
      | worktrees.remove (force) | portal/login |
    And the Projects view does not list "portal/login"

  Scenario: Restart refuses a worktree that holds no claim
    When I start gtd workspace
    And I restart "portal/login" and confirm
    Then gtd refuses the worktree change with:
      """
      portal/login holds no item to restart
      """
    And gtd made no adapter calls

  Scenario: Restart asks once, then removes the worktree whatever it holds
    Given "portal/login" holds the claim "board/7"
    And "portal/login" has uncommitted changes
    When I start gtd workspace
    And I restart "portal/login"
    Then gtd asks to confirm:
      """
      the worktree and its changes are lost
      """
    And gtd made no adapter calls
    When I restart "portal/login" and confirm
    Then gtd made these adapter calls:
      | call                     | worktree     |
      | services.down            | portal/login |
      | worktrees.remove (force) | portal/login |
    And the audit log reads:
      | time                     | identity          | endpoint              | project | worktree | action          | outcome  |
      | 2026-01-01T00:00:00.000Z | owner@example.com | /trpc/restartWorktree | portal  | login    | restartWorktree | accepted |

  Scenario: Restart keeps a worktree while an action runs in it
    Given "portal/login" holds the claim "board/7"
    And the actions adapter offers these actions:
      """
      [{ "id": "any:lint", "label": "Lint", "status": "any", "fields": [] }]
      """
    When I start gtd workspace
    And I run the action "any:lint" in "portal/login"
    And I restart "portal/login" and confirm
    Then gtd refuses the worktree change with:
      """
      gtd keeps portal/login: an action runs in it
      """
    And gtd made no adapter calls

  Scenario: Restart takes a worktree in error, and the item starts again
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
    And the command "gh issue list" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    And the action in "portal/board/7" exits 1
    And I restart "portal/board/7" and confirm
    And the clock advances "5m"
    Then gtd ran these actions:
      | worktree       | argv                      |
      | portal/board/7 | ["gtd","start","feature"] |
      | portal/board/7 | ["gtd","start","feature"] |

  Scenario: Restart keeps a worktree where an item is starting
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
    And the command "gh issue list" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    And I restart "portal/board/7" and confirm
    Then gtd refuses the worktree change with:
      """
      gtd keeps portal/board/7: an item is starting in it, an action runs in it
      """

  Scenario: Restart takes another worktree while an item is starting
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
    And "portal/login" holds the claim "board/9"
    And the command "gh issue list" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    And I restart "portal/login" and confirm
    Then gtd made these adapter calls:
      | call                     | worktree       |
      | worktrees.create         | portal/board/7 |
      | services.up              | portal/board/7 |
      | services.down            | portal/login   |
      | worktrees.remove (force) | portal/login   |

  Scenario: after a restart Restart takes a worktree whose process is past its start
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})

      export const board = feed({
        project: "web",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | web     | main   |
    And the command "gh issue list" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    And I stop gtd workspace
    And gtd next --json in "web/board/7" prints:
      """
      { "kind": "message", "actor": "human", "idle": false, "label": "Review", "file": ".gtd/REVIEW.md" }
      """
    And I start gtd workspace
    And I restart "web/board/7" and confirm
    Then gtd made these adapter calls:
      | call                     | worktree    |
      | worktrees.create         | web/board/7 |
      | services.up              | web/board/7 |
      | services.down            | web/board/7 |
      | worktrees.remove (force) | web/board/7 |

  Rule: when its process ends, gtd removes the worktree it owns and its branch, whatever the merge state

    Background:
      Given a commit lands on "portal/login"
      And gtd next --json in "portal/login" prints:
        """
        { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
        """
      And a driver that an earlier supervisor started runs in "portal/login"

    Scenario: an owned worktree whose process ended after a squash merge git does not see is removed
      Given gtd owns the worktree "portal/login"
      And "portal/login" is merged into main
      And git does not see "portal/login" as merged
      When I start gtd workspace
      And gtd next --json in "portal/login" prints:
        """
        { "idle": true, "label": "Done" }
        """
      And the driver in "portal/login" exits 0
      And the .gtd files of "portal/login" change
      And 1 second passes
      Then gtd made these adapter calls:
        | call                     | worktree     |
        | services.idle            | portal/login |
        | services.down            | portal/login |
        | terminal.close           | portal/login |
        | worktrees.remove (force) | portal/login |
      And the branch "portal/login" is gone
      And the Projects view lists:
        | project | worktree | status | label |
        | portal  | main     | idle   | Idle  |

    Scenario: an owned worktree whose process ends while gtd starts is removed once it has started
      Given gtd owns the worktree "portal/login"
      And the commits of "portal/login" are pushed
      And the services adapter holds its listings
      When I start gtd workspace without waiting for it
      And gtd next --json in "portal/login" prints:
        """
        { "idle": true, "label": "Closed" }
        """
      And the driver in "portal/login" exits 0
      And a commit lands on "portal/login"
      And 1 second passes
      And the services adapter gives its listings
      And 1 second passes
      Then gtd made these adapter calls:
        | call                     | worktree     |
        | services.idle            | portal/login |
        | services.down            | portal/login |
        | terminal.close           | portal/login |
        | worktrees.remove (force) | portal/login |
      And the supervisors printed "before initialization" 0 times

    Scenario: an owned worktree whose process ended with a closed, unmerged PR is removed
      Given gtd owns the worktree "portal/login"
      And the commits of "portal/login" are pushed
      When I start gtd workspace
      And gtd next --json in "portal/login" prints:
        """
        { "idle": true, "label": "Closed" }
        """
      And the driver in "portal/login" exits 0
      And the .gtd files of "portal/login" change
      And 1 second passes
      Then gtd made these adapter calls:
        | call                     | worktree     |
        | services.idle            | portal/login |
        | services.down            | portal/login |
        | terminal.close           | portal/login |
        | worktrees.remove (force) | portal/login |
      And the branch "portal/login" is gone

    Scenario: an owned worktree made before the upgrade, its process moved to gtd/<b>, is removed
      Given gtd owns the worktree "portal/login"
      And the worktree "portal/login" moves to the branch "gtd/login"
      When I start gtd workspace
      And gtd next --json in "portal/gtd/login" prints:
        """
        { "idle": true, "label": "Closed" }
        """
      And the driver in "portal/gtd/login" exits 0
      And the .gtd files of "portal/gtd/login" change
      And 1 second passes
      Then gtd made these adapter calls:
        | call                     | worktree         |
        | services.idle            | portal/gtd/login |
        | services.down            | portal/gtd/login |
        | terminal.close           | portal/gtd/login |
        | worktrees.remove (force) | portal/gtd/login |
      And the branch "portal/gtd/login" is gone

    Scenario: an owned worktree stays when a commit hides its unfinished process
      Given gtd owns the worktree "portal/login"
      When I start gtd workspace
      And gtd next in "portal/login" fails with:
        """
        gtd: a commit without gtd trailers sits on top of an unfinished process
        """
      And the driver in "portal/login" exits 0
      And the .gtd files of "portal/login" change
      And 1 second passes
      Then gtd made these adapter calls:
        | call          | worktree     |
        | services.idle | portal/login |

    Scenario: a worktree gtd does not own stays when its process ends
      When I start gtd workspace
      And gtd next --json in "portal/login" prints:
        """
        { "idle": true, "label": "Closed" }
        """
      And the driver in "portal/login" exits 0
      And the .gtd files of "portal/login" change
      And 1 second passes
      Then gtd made these adapter calls:
        | call          | worktree     |
        | services.idle | portal/login |
      And the Projects view lists:
        | project | worktree | status | label  |
        | portal  | main     | idle   | Idle   |
        | portal  | login    | idle   | Closed |
