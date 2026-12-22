@inmem
Feature: a Proceed or Retry press waits for a free drive

  A press on a worktree where no driver runs starts a new drive, and the drive
  limits hold it like any other new drive. When a limit holds it, Proceed at a
  person's gate lands it at once with `gtd land`, so the person's decision is
  recorded, and the worktree waits in the queue with the limit's reason. It
  shows as queued, in its own section of the Now view, not as needing you.
  gtd starts the queued drives in queue order once a drive is free, before
  the items of the feeds. Start now (`--now` on the command line) skips the
  queue for one press. A step stands in for the driver's one-shots: they
  answer 0 while the driver's pane runs, else 2; `gtd land` lands a commit.

  Background:
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | busy   |
      | portal  | plan   |
    And gtd next --json in "portal/busy" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan" }
      """
    And gtd next --json in "portal/plan" prints, once gtd land ran there:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Implement" }
      """
    And a driver that an earlier supervisor started runs in "portal/busy"

  Scenario: Proceed lands the gate and queues the drive while no drive is free
    When I start gtd workspace
    And I press Proceed on "portal/plan"
    Then gtd accepts the press
    And gtd opened these driver panes:
      | worktree | argv |
    When the clock advances "1s"
    Then the Projects view lists:
      | project | worktree | status  | label                                                       |
      | portal  | main     | idle    | Idle                                                        |
      | portal  | busy     | working | Build                                                       |
      | portal  | plan     | queued  | Implement — Queued: 1 of 1 drives in use (limits.maxDrives) |
    When I open the Now view and press ""
    Then the Now view shows:
      """
      Nothing needs you.
      Waiting for a slot (1)
        1. portal / plan: 1 of 1 drives in use (limits.maxDrives)
      1 working
      """

  Scenario: the queued drive starts once a drive is free
    When I start gtd workspace
    And I press Proceed on "portal/plan"
    And the driver in "portal/busy" exits 0
    And the clock advances "30s"
    Then gtd opened these driver panes:
      | worktree    | argv             |
      | portal/plan | gtd drive --wait |
    And the Projects view lists:
      | project | worktree | status   | label                      |
      | portal  | main     | idle     | Idle                       |
      | portal  | busy     | needsYou | Build — no driver runs     |
      | portal  | plan     | working  | Implement                  |

  Scenario: a driver started at a person's gate holds its drive before it leaves the gate
    Given gtd next --json in "portal/main" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the spec" }
      """
    When I start gtd workspace
    And the driver in "portal/busy" exits 0
    And I press Proceed on "portal/plan"
    And I press Proceed on "portal/main"
    Then gtd opened these driver panes:
      | worktree    | argv                       |
      | portal/plan | gtd drive --proceed <HEAD> |

  Scenario: a second press on a queued worktree is refused, and lands nothing
    When I start gtd workspace
    And I press Proceed on "portal/plan"
    And I press Proceed on "portal/plan"
    Then gtd refuses the press with "Proceed is for a worktree that needs you; this one is queued for a drive"

  Scenario: Start now starts a queued drive at once
    When I start gtd workspace
    And I press Proceed on "portal/plan"
    And I press Proceed on "portal/plan" with Start now
    Then gtd accepts the press
    And gtd opened these driver panes:
      | worktree    | argv             |
      | portal/plan | gtd drive --wait |

  Scenario: Start now on the first press skips the queue
    When I start gtd workspace
    And I press Proceed on "portal/plan" with Start now
    Then gtd accepts the press
    And gtd opened these driver panes:
      | worktree    | argv                       |
      | portal/plan | gtd drive --proceed <HEAD> |

  Scenario: Retry after a crash waits for a free drive too
    Given gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Implement" }
      """
    And a driver that an earlier supervisor started runs in "portal/plan"
    When I start gtd workspace
    And the driver in "portal/plan" exits 3
    And I press Retry on "portal/plan"
    Then gtd accepts the press
    And the Projects view lists:
      | project | worktree | status  | label                                                       |
      | portal  | main     | idle    | Idle                                                        |
      | portal  | busy     | working | Build                                                       |
      | portal  | plan     | queued  | Implement — Queued: 1 of 1 drives in use (limits.maxDrives) |
    When the driver in "portal/busy" exits 0
    And the clock advances "30s"
    Then gtd opened these driver panes:
      | worktree    | argv                     |
      | portal/plan | gtd drive --retry <HEAD> |

  Scenario: Proceed on an agent's step queues the drive and lands nothing, so the agent still runs
    Given gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Implement" }
      """
    And a driver that an earlier supervisor started runs in "portal/plan"
    When I start gtd workspace
    And the driver in "portal/plan" exits 0
    And I press Proceed on "portal/plan"
    Then gtd accepts the press
    When the driver in "portal/busy" exits 0
    And the clock advances "30s"
    Then gtd opened these driver panes:
      | worktree    | argv                       |
      | portal/plan | gtd drive --proceed <HEAD> |

  Scenario: gtd workspace proceed --now skips the queue from the command line
    When I start gtd workspace
    And I run "gtd workspace proceed portal.wt/plan <HEAD of portal/plan> --now" in the workspace
    Then the command exits 0
    And gtd opened these driver panes:
      | worktree    | argv                       |
      | portal/plan | gtd drive --proceed <HEAD> |

  Scenario: gtd workspace proceed queues the drive from the command line too
    When I start gtd workspace
    And I run "gtd workspace proceed portal.wt/plan <HEAD of portal/plan>" in the workspace
    Then the command exits 0
    And gtd opened these driver panes:
      | worktree | argv |

  Scenario: a queued press takes a free drive before an item of a feed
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
      [{ "key": "1", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    And I press Proceed on "portal/plan"
    And the clock advances "1s"
    And the driver in "portal/busy" exits 0
    And the clock advances "5m"
    Then gtd opened these driver panes:
      | worktree    | argv             |
      | portal/plan | gtd drive --wait |
    And gtd opened these action panes:
      | worktree | argv |
    And the Inbox lists:
      | feed  | key | title      | message                                 |
      | board | 1   | Add signup | 1 of 1 drives in use (limits.maxDrives) |
