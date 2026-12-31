@inmem
Feature: Proceed and Retry from the dashboard

  A worktree that needs you has Proceed, a worktree in error has Retry. gtd
  first compares the HEAD commit the person saw with the worktree's HEAD now,
  then runs `gtd drive proceed <commit>` or `gtd drive retry <commit>` in the
  worktree. Exit 0 accepts, exit 1 refuses with the driver's stderr, exit 2
  means no driver runs: gtd then starts `gtd drive --proceed <commit>` or
  `gtd drive --retry <commit>` (`gtd drive --wait` when the process rests on a
  person, so a refused landing is not repeated). When a drive limit holds the
  new drive, the press waits in the queue: see workspace-press-queue.feature.
  Each press writes a line to the audit log. A step stands in for the
  driver's one-shots: they answer 0 while the driver's pane runs, else 2.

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
    And gtd next --json in "portal/build" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
  Scenario: Proceed sends the HEAD commit the person saw to the running driver
    Given a driver that an earlier supervisor started runs in "portal/plan"
    When I start gtd workspace
    And I press Proceed on "portal/plan"
    Then gtd accepts the press
    And the driver one-shots ran:
      | worktree    | argv                 |
      | portal/plan | gtd drive proceed <HEAD> |
    And the audit log reads:
      | identity          | endpoint      | project | worktree | action  | outcome  |
      | owner@example.com | /trpc/proceed | portal  | plan     | proceed | accepted |

  Scenario: Proceed is accepted when the driver reached its gate after the last status read
    Given a driver that an earlier supervisor started runs in "portal/build"
    When I start gtd workspace
    And the driver in "portal/build" reports without a hint:
      """
      { "state": "blocked", "kind": "question", "title": "Build" }
      """
    And I press Proceed on "portal/build"
    Then gtd accepts the press

  Scenario: Proceed is refused while a step really runs
    Given a driver that an earlier supervisor started runs in "portal/build"
    When I start gtd workspace
    And I press Proceed on "portal/build"
    Then gtd refuses the press with "Proceed is for a worktree that needs you; this one is working"

  Scenario: a commit the person did not see is refused before gtd sends anything
    Given a driver that an earlier supervisor started runs in "portal/plan"
    When I start gtd workspace
    And a commit lands on "portal/plan"
    And I press Proceed on "portal/plan"
    Then gtd refuses the press with "HEAD moved since the page loaded; reload and look again"
    And the driver one-shots ran:
      | worktree | argv |
    And the Projects view shows the refusal on "portal/plan":
      """
      HEAD moved since the page loaded; reload and look again
      """
    And the audit log reads:
      | identity          | endpoint      | project | worktree | action  | outcome |
      | owner@example.com | /trpc/proceed | portal  | plan     | proceed | stale   |

  Scenario: the driver's refusal shows on the worktree
    Given a driver that an earlier supervisor started runs in "portal/plan"
    And the driver in "portal/plan" refuses one-shots with:
      """
      busy: still answering the last question
      """
    When I start gtd workspace
    And I press Proceed on "portal/plan"
    Then gtd refuses the press with "busy: still answering the last question"
    And the Projects view shows the refusal on "portal/plan":
      """
      busy: still answering the last question
      """
    And the audit log reads:
      | identity          | endpoint      | project | worktree | action  | outcome |
      | owner@example.com | /trpc/proceed | portal  | plan     | proceed | refused |

  Scenario: Proceed with no driver lands the gate, then starts a driver that waits
    When I start gtd workspace
    And I press Proceed on "portal/plan"
    Then gtd accepts the press
    And gtd opened these driver panes:
      | worktree     | argv             |
      | portal/build | gtd drive --wait |
      | portal/plan  | gtd drive --wait |
    And the driver one-shots ran:
      | worktree    | argv                                                       |
      | portal/plan | gtd drive proceed 0000000000000000000000000000000000000001 |
      | portal/plan | gtd land                                                   |

  Scenario: two Proceed presses at once start one driver
    When I start gtd workspace
    And I press Proceed on "portal/plan" twice at once
    Then gtd accepts the press
    And gtd opened these driver panes:
      | worktree     | argv             |
      | portal/build | gtd drive --wait |
      | portal/plan  | gtd drive --wait |

  Scenario: Retry after a crash starts the driver again
    When I start gtd workspace
    And the driver in "portal/build" exits 3
    Then the Projects view lists:
      | project | worktree | status          | label                            |
      | portal  | main     | idle            | Idle                             |
      | portal  | build    | error (crashed) | Build — the driver exited with 3 |
      | portal  | plan     | needsYou        | Answer the plan                  |
    When I press Retry on "portal/build"
    Then gtd accepts the press
    And the driver one-shots ran:
      | worktree     | argv                   |
      | portal/build | gtd drive retry <HEAD> |
    And the Projects view lists:
      | project | worktree | status   | label           |
      | portal  | main     | idle     | Idle            |
      | portal  | build    | working  | Build           |
      | portal  | plan     | needsYou | Answer the plan |
    And the audit log reads:
      | identity          | endpoint    | project | worktree | action | outcome  |
      | owner@example.com | /trpc/retry | portal  | build    | retry  | accepted |

  Scenario: Retry after a crash at a person's rest starts a driver that waits at the gate
    Given a driver that an earlier supervisor started runs in "portal/plan"
    When I start gtd workspace
    And the driver in "portal/plan" exits 1
    And I press Retry on "portal/plan"
    Then gtd accepts the press
    And gtd opened these driver panes:
      | worktree     | argv             |
      | portal/build | gtd drive --wait |
      | portal/plan  | gtd drive --wait |

  Scenario: a driver that stays at its gate after a refused landing needs you, with the reasons
    Given a driver that an earlier supervisor started runs in "portal/plan"
    When I start gtd workspace
    And the driver in "portal/plan" reports:
      """
      { "state": "blocked", "title": "Answer the plan", "msg": "gtd land: .gtd/REVIEW.md is not ready to land" }
      """
    Then the Projects view lists:
      | project | worktree | status   | label                                                         |
      | portal  | main     | idle     | Idle                                                          |
      | portal  | build    | working  | Build                                                         |
      | portal  | plan     | needsYou | Answer the plan — gtd land: .gtd/REVIEW.md is not ready to land |

  Scenario: Proceed is only for a worktree that needs you, Retry only for one in error
    When I start gtd workspace
    And I press Retry on "portal/plan"
    Then gtd refuses the press with "Retry is for a worktree in error; this one needs you"
    And the driver one-shots ran:
      | worktree | argv |

  Scenario: Retry is for a worktree an error note puts in error
    Given a driver that an earlier supervisor started runs in "portal/plan"
    When I start gtd workspace
    And I run "gtd workspace note portal.wt/plan 'deploy failed' --error" in the workspace
    And I press Retry on "portal/plan"
    Then gtd accepts the press
    And the driver one-shots ran:
      | worktree    | argv               |
      | portal/plan | gtd drive retry <HEAD> |
