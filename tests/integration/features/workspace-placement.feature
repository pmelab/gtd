@inmem
Feature: each wake of a process is placed on a machine that has its needs

  Each time gtd starts a driver (an item, a signal, a press, an orphan after a
  restart, a start action), it chooses a machine that has every need of the
  process. While none fits, the process waits in the queue with the reason. On
  another machine than the box the driver runs as a leg, until it hands back.

  Background:
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box", capabilities: ["linux"] },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"] },
        },
        projects: {
          portal: { workflows: { install: { needs: ["xcode"] } } },
        },
      })

      export const board = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
    And the command "gh issue list" prints:
      """
      []
      """

  Scenario: an item waits in the Inbox while no machine has every need of its workflow
    Given the command "gh issue list" prints:
      """
      [
        { "key": "1", "title": "Install", "workflow": "install", "params": {} },
        { "key": "2", "title": "Add login", "workflow": "feature", "params": {} }
      ]
      """
    When I start gtd workspace
    Then gtd ran these actions:
      | worktree       | argv                      |
      | portal/board/2 | ["gtd","start","feature"] |
    And the Inbox lists:
      | feed  | key | title   | message                                     |
      | board | 1   | Install | waiting for a machine with workbench, xcode |

  Scenario: an item placed on another machine than the box starts, and leaves on a leg after its start
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"] },
        },
        projects: { portal: { needs: ["xcode"] } },
      })

      export const board = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the command "gh issue list" prints:
      """
      [{ "key": "1", "title": "Install", "workflow": "feature", "params": {} }]
      """
    When I start gtd workspace
    Then gtd ran these actions:
      | worktree       | argv                      |
      | portal/board/1 | ["gtd","start","feature"] |
    And gtd opened these leg panes:
      | worktree | rex | branch | proceed |
    When the action in "portal/board/1" exits 0
    Then gtd opened these leg panes:
      | worktree       | rex         | branch  | proceed |
      | portal/board/1 | unix:///mbp | board/1 | <lease> |

  Scenario: an item that starts holds the slot of the machine its leg will go to
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })

      export const board = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the command "gh issue list" prints:
      """
      [
        { "key": "1", "title": "Install", "workflow": "feature", "params": {} },
        { "key": "2", "title": "Sign", "workflow": "feature", "params": {} }
      ]
      """
    When I start gtd workspace
    Then gtd ran these actions:
      | worktree       | argv                      |
      | portal/board/1 | ["gtd","start","feature"] |
    And the Inbox lists:
      | feed  | key | title | message     |
      | board | 2   | Sign  | mbp is full |

  Scenario: Retry starts a new leg after one whose pane ended before its driver ran
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    When I start gtd workspace
    And the clock advances "30s"
    And the driver in "portal/plan" exits 1
    And I press Retry on "portal/plan"
    Then gtd accepts the press
    And gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   |         |
      | portal/plan | unix:///mbp | plan   |         |

  Scenario: a leg shows its machine until its hand-back, and the next press places the process again
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    When I start gtd workspace
    And the clock advances "30s"
    Then gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   |         |
    And the Projects view shows "portal/plan" as "working" with "Install"
    And the Projects view shows a leg on "mbp" for "portal/plan"
    When the leg of "portal/plan" hands back, and gtd next --json there prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Try it", "file": ".gtd/PLAN.md" }
      """
    And the clock advances "30s"
    Then the Projects view shows "portal/plan" as "needsYou" with "Try it"
    And the Projects view shows no leg for "portal/plan"
    Given gtd next --json in "portal/plan" prints, once gtd land ran there:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Fix it" }
      """
    When I press Proceed on "portal/plan"
    Then gtd accepts the press
    And gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   |         |
      | portal/plan | unix:///mbp | plan   |         |

  Scenario: Proceed at a handed-back gate lands it while the leg's machine is offline, and the next leg waits
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    When I start gtd workspace
    And the clock advances "30s"
    And the leg of "portal/plan" hands back, and gtd next --json there prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Try it", "file": ".gtd/PLAN.md" }
      """
    And the machine with the rex server "unix:///mbp" goes offline
    And the clock advances "60s"
    Then the Projects view shows "portal/plan" as "needsYou" with "Try it"
    Given gtd next --json in "portal/plan" prints, once gtd land ran there:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Fix it" }
      """
    When I press Proceed on "portal/plan"
    Then gtd accepts the press
    And the driver one-shots ran:
      | worktree    | argv                                                       |
      | portal/plan | gtd drive proceed 0000000000000000000000000000000000000003 |
      | portal/plan | gtd land                                                   |
    And gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   |         |
    When I open the Now view and press ""
    Then the Now view shows:
      """
      Nothing needs you.
      Waiting for a slot (1)
        1. portal / plan: leg on mbp: rex timed out
      0 working
      """
    When the machine with the rex server "unix:///mbp" is back
    And the clock advances "60s"
    Then gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   |         |
      | portal/plan | unix:///mbp | plan   |         |

  Scenario: a leg that still holds the process keeps it while its machine is offline
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    When I start gtd workspace
    And the clock advances "30s"
    And the machine with the rex server "unix:///mbp" goes offline
    And the clock advances "60s"
    And I press Proceed on "portal/plan"
    Then gtd refuses the press with "Proceed is for a worktree that needs you; this one is working"
    And the Projects view shows a leg on "mbp" for "portal/plan"
    And the driver one-shots ran:
      | worktree | argv |
    And gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   |         |

  Scenario: a restart queues an orphan that no machine fits, and Start now does not override its needs
    Given gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install", "workflow": "install" }
      """
    When I start gtd workspace
    And the clock advances "30s"
    Then gtd opened these driver panes:
      | worktree | argv |
    When I open the Now view and press ""
    Then the Now view shows:
      """
      Nothing needs you.
      Waiting for a slot (1)
        1. portal / plan: waiting for a machine with workbench, xcode
      0 working
      """
    When I press Proceed on "portal/plan" with Start now
    Then gtd refuses the press with "waiting for a machine with workbench, xcode"
    And gtd opened these driver panes:
      | worktree | argv |

  Scenario: Proceed lands the gate and queues the drive, also with Start now
    Given gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer", "workflow": "install", "file": ".gtd/PLAN.md" }
      """
    And gtd next --json in "portal/plan" prints, once gtd land ran there:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install", "workflow": "install" }
      """
    When I start gtd workspace
    And I press Proceed on "portal/plan" with Start now
    Then gtd accepts the press
    And gtd opened these driver panes:
      | worktree | argv |
    When I open the Now view and press ""
    Then the Now view shows:
      """
      Nothing needs you.
      Waiting for a slot (1)
        1. portal / plan: waiting for a machine with workbench, xcode
      0 working
      """

  Scenario: a signal and a timeout are held for a process that no machine fits
    Given the command "gh issue list" prints:
      """
      [{ "kind": "merged", "branch": "plan", "fingerprint": "pr-1" }]
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait", "workflow": "install", "signal": { "kinds": ["merged", "timeout"], "timeout": "1s" } }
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
    And the clock advances "60s"
    Then gtd opened these driver panes:
      | worktree | argv |
    And the supervisors printed "held: waiting for a machine with workbench, xcode" 1 time

  Scenario: a start action starts its drive on the machine that fits
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"] },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And the actions adapter offers these actions:
      """
      [{ "id": "start:work", "label": "Start work", "status": "idle", "fields": [] }]
      """
    When I start gtd workspace
    And I run the action "start:work" in "portal/plan" with:
      """
      {}
      """
    And the action in "portal/plan" exits 0
    Then gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   | <lease> |

  Scenario: a process whose services a person holds goes to no other machine until the release
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"] },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And the actions adapter offers these actions:
      """
      [{ "id": "start:work", "label": "Start work", "status": "idle", "fields": [] }]
      """
    When I start gtd workspace
    And I hold the services of "portal/plan"
    When I run the action "start:work" in "portal/plan" with:
      """
      {}
      """
    And the action in "portal/plan" exits 0
    And I open the Now view and press ""
    Then the Now view shows:
      """
      Nothing needs you.
      Waiting for a slot (1)
        1. portal / plan: services held on workbench: release them to use mbp
      0 working
      """
    And gtd opened these leg panes:
      | worktree | rex | branch | proceed |
    When I release the services of "portal/plan"
    And the clock advances "60s"
    Then gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   | <lease> |

  Scenario: Take back asks once, closes the lease, and the next press places the process again
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    When I start gtd workspace
    And the terminal cannot tell whether the driver in "portal/plan" runs
    And the clock advances "60s"
    And I take back "portal/plan"
    Then gtd asks to confirm:
      """
      the work the leg did not push
      """
    And the Projects view shows a leg on "mbp" for "portal/plan"
    When I take back "portal/plan" and confirm
    Then the Projects view shows no leg for "portal/plan"
    And the Projects view shows "portal/plan" as "waiting" with "Install"
    And gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   |         |
    When I press Proceed on "portal/plan"
    Then gtd accepts the press
    And gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   |         |
      | portal/plan | unix:///mbp | plan   | <lease> |

  Scenario: Take back leaves a leg that still runs without the process
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    When I start gtd workspace
    And the leg of "portal/plan" connects to the supervisor
    And I take back "portal/plan" and confirm
    Then the Projects view shows no leg for "portal/plan"
    When I press Proceed on "portal/plan"
    Then gtd accepts the press
    And gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   |         |
      | portal/plan | unix:///mbp | plan   | <lease> |
    When the driver in "portal/plan" exits 1
    Then the Projects view shows "portal/plan" as "error" with "Install"
    When I press Retry on "portal/plan"
    Then gtd accepts the press
    And gtd opened these leg panes:
      | worktree    | rex         | branch | proceed |
      | portal/plan | unix:///mbp | plan   |         |
      | portal/plan | unix:///mbp | plan   | <lease> |
      | portal/plan | unix:///mbp | plan   |         |

  Scenario: a process taken back waits in the queue while no machine has a free slot for it
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | plan   |
      | portal  | zoom   |
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    And gtd next --json in "portal/zoom" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    When I start gtd workspace
    And I take back "portal/plan" and confirm
    And the clock advances "30s"
    And I press Proceed on "portal/plan"
    Then gtd accepts the press
    When I open the Now view and press ""
    Then the Now view shows:
      """
      Nothing needs you.
      Waiting for a slot (1)
        1. portal / plan: mbp is full
      1 working
      """

  Scenario: Take back is refused where no lease is open, or another leg holds it
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    When I start gtd workspace
    And I take back "portal/plan" from leg "leg-0"
    Then gtd refuses the worktree change with:
      """
      portal/plan is not on leg leg-0 any more
      """
    And the Projects view shows a leg on "mbp" for "portal/plan"
    When I take back "portal/main" from leg "leg-0"
    Then gtd refuses the worktree change with:
      """
      portal/main is not on leg leg-0 any more
      """

  Scenario: a leg with no link and no readable pane shows since when it is unreachable
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    When I start gtd workspace
    And the leg of "portal/plan" connects to the supervisor
    And the terminal cannot tell whether the driver in "portal/plan" runs
    Then the Projects view shows the leg of "portal/plan" as "reachable"
    When the leg of "portal/plan" loses its connection
    Then the Projects view shows the leg of "portal/plan" as "unreachable since 2026-01-01T00:00:00.000Z"
    And the Projects view shows "portal/plan" as "working" with "Install"
    When the clock advances "10m"
    Then the Projects view shows the leg of "portal/plan" as "unreachable since 2026-01-01T00:00:00.000Z"
    When the leg of "portal/plan" connects to the supervisor
    Then the Projects view shows the leg of "portal/plan" as "reachable"
    And the Projects view shows a leg on "mbp" for "portal/plan"

  Scenario: a leg whose pane is gone with no hand-back is unreachable
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    When I start gtd workspace
    And the driver pane of "portal/plan" is gone
    And the clock advances "60s"
    Then the Projects view shows the leg of "portal/plan" as "unreachable since 2026-01-01T00:00:00.000Z"
    And the Projects view shows "portal/plan" as "working" with "Install"

  Scenario: a leg that crashed with no hand-back is unreachable while its pane is still there
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        box: "workbench",
        machines: {
          workbench: { rex: "unix:///box" },
          mbp: { rex: "unix:///mbp", capabilities: ["xcode"], maxDrives: 1 },
        },
        projects: { portal: { needs: ["xcode"] } },
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Install" }
      """
    When I start gtd workspace
    And the driver in "portal/plan" exits 1
    And the clock advances "60s"
    Then the Projects view shows the leg of "portal/plan" as "unreachable since 2026-01-01T00:00:00.000Z"
    And the Projects view shows "portal/plan" as "error" with "Install"
