@inmem
Feature: each wake of a process is placed on a machine that has its needs

  Each time gtd starts a driver (an item, a signal, a press, an orphan after a
  restart, a start action), it chooses a machine that has every need of the
  process. While none fits, or the choice is a machine where gtd cannot start a
  drive, the process waits in the queue with the reason.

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

  Scenario: an item placed on another machine than the box waits with that reason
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
    Then the Inbox lists:
      | feed  | key | title   | message                                          |
      | board | 1   | Install | placed on mbp: gtd cannot start a drive there yet |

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
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer", "workflow": "install" }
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

  Scenario: a start action queues the drive it would start when no machine fits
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
    Then gtd opened these driver panes:
      | worktree | argv |
    When I open the Now view and press ""
    Then the Now view shows:
      """
      Nothing needs you.
      Waiting for a slot (1)
        1. portal / plan: placed on mbp: gtd cannot start a drive there yet
      0 working
      """
