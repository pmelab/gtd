Feature: a project on a host is served by that host's gtd workspace host

  A host with an `ssh` target runs `gtd workspace host` there. The supervisor
  reads the worktrees, services, actions, `gtd next`, the branch history and the
  files of the host's projects through that one process, and the host process
  sends a change in a worktree's `.gtd/` as an event. A host is online from the
  host process's reply to `hello` until the process ends; gtd starts it again
  with a backoff. Scenarios run the supervisor in-process, and the host process
  in-process too, on the same twins. The live scenario runs the bundled host
  process through a fake `ssh`.

  @inmem
  Scenario: the supervisor reads a project on a host through the host process
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        hosts: { mbp: { ssh: "me@mbp", rex: "unix:///mbp", roots: ["~/Workbench/*/main"] } },
        projects: { portal: { host: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
      | shop    | main   |
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan" }
      """
    And the actions adapter offers these actions:
      """
      [{ "id": "any:shell", "label": "Open a shell", "status": "any", "fields": [] }]
      """
    And a driver that an earlier supervisor started runs in "portal/plan"
    When I start gtd workspace
    And I press Proceed on "portal/plan"
    And I run the action "any:shell" in "portal/plan"
    And I read the branch history of "portal/plan"
    Then the Projects view lists:
      | project | worktree | status   | label           |
      | portal  | main     | idle     | Idle            |
      | portal  | plan     | needsYou | Answer the plan |
      | shop    | main     | idle     | Idle            |
    And the host process on "me@mbp" got these requests, among others:
      | kind               | subject     |
      | hello              |             |
      | worktrees.projects |             |
      | worktrees.list     | portal      |
      | worktrees.watch    |             |
      | next               | portal/plan |
      | fingerprint        | portal/plan |
      | services.list      | portal      |
      | oneShot            | portal/plan |
      | actions.list       | portal/plan |
      | actions.argv       | portal/plan |
      | branchHistory      | portal/plan |
    And the host process on "me@mbp" got no request about "shop"
    And the host "mbp" is online
    When I stop gtd workspace
    Then the host process on "me@mbp" was closed

  @inmem
  Scenario: a change in a worktree's .gtd on the host reaches the supervisor as an event
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        hosts: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        projects: { portal: { host: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan" }
      """
    And the .gtd files of "portal/plan" change on its host
    And 0.5 seconds pass
    Then the Projects view lists:
      | project | worktree | status   | label           |
      | portal  | main     | idle     | Idle            |
      | portal  | plan     | needsYou | Answer the plan |

  @inmem
  Scenario: a host is offline once its host process ends, and online again after a reconnect
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        hosts: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        projects: { portal: { host: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    When I start gtd workspace
    And the host process on "me@mbp" ends
    Then the host "mbp" is offline
    And the dashboard shows the banner "host mbp is offline: ssh me@mbp gtd workspace host does not answer"
    When 1 second passes
    Then the host "mbp" is online
    And the host process on "me@mbp" got 2 hello requests

  @inmem
  Scenario: a host process answers an unknown kind and another protocol version with an error
    When I send the host process these lines:
      """
      { "id": 1, "kind": "worktrees.list", "args": ["portal"] }
      { "id": 2, "kind": "hello", "args": [{ "version": 0, "roots": [] }] }
      { "id": 3, "kind": "hello", "args": [{ "version": 1, "roots": [] }] }
      { "id": 4, "kind": "worktrees.constructor", "args": [] }
      { "id": 5, "kind": "rm -rf", "args": [] }
      not json
      """
    Then the host process replied:
      """
      { "id": 1, "ok": false, "error": { "message": "worktrees.list: send hello first" } }
      { "id": 2, "ok": false, "error": { "message": "protocol version 0 is not this host's 1: install the same gtd on both" } }
      { "id": 3, "ok": true, "value": { "version": 1 } }
      { "id": 4, "ok": false, "error": { "message": "unknown request kind: worktrees.constructor" } }
      { "id": 5, "ok": false, "error": { "message": "unknown request kind: rm -rf" } }
      { "id": null, "ok": false, "error": { "message": "not a request: not json" } }
      """

  @live
  Scenario: the bundled host process serves a project through ssh
    Given a host checkout "portal" with a worktree on "plan"
    When the box connects to the host through a fake ssh
    Then the host lists the project "portal" with the worktrees "main" and "plan"
    And the host runs gtd next and the branch history in "plan"
    And the host lists no actions in "plan"
    And the host runs the one-shot "pwd" in "plan"
    And a change to ".gtd/SIGNAL.json" in "plan" reaches the box as an event
    When the fake ssh ends
    Then the host is offline
    When the box connects again after the backoff
    Then the host is online

  @inmem
  Scenario: an offline host's projects show offline with their last worktrees, and its items wait
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        hosts: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" }, nuc: { ssh: "me@nuc", rex: "unix:///nuc" } },
        projects: { portal: { host: "mbp" }, api: { host: "nuc" } },
      })

      const issues = (project: string) =>
        feed({
          project,
          every: "5m",
          poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", project])).stdout),
        })
      export const portalBoard = issues("portal")
      export const apiBoard = issues("api")
      export const shopBoard = issues("shop")
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | api     | main   |
      | portal  | main   |
      | portal  | plan   |
      | shop    | main   |
    And the command "gh issue list portal" prints:
      """
      []
      """
    And the command "gh issue list api" prints:
      """
      []
      """
    And the command "gh issue list shop" prints:
      """
      []
      """
    When I start gtd workspace
    And the host on "me@mbp" drops off
    Then the host "mbp" is offline
    And the Projects view shows these offline badges:
      | project | worktree | project_offline | worktree_offline | failure |
      | api     | main     |                 |                  |         |
      | portal  | main     | mbp             | mbp              |         |
      | portal  | plan     | mbp             | mbp              |         |
      | shop    | main     |                 |                  |         |
    Given the command "gh issue list portal" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    And the command "gh issue list api" prints:
      """
      [{ "key": "8", "title": "Add search", "workflow": "feature", "params": {} }]
      """
    And the command "gh issue list shop" prints:
      """
      [{ "key": "9", "title": "Add cart", "workflow": "feature", "params": {} }]
      """
    When the clock advances "5m"
    Then the Inbox lists:
      | feed        | key | title      | message             |
      | portalBoard | 7   | Add signup | host mbp is offline |
    And the dispatches logged:
      """
      """
    And gtd opened these action panes:
      | worktree             | argv                      |
      | api/apiBoard/8       | ["gtd","start","feature"] |
      | shop/shopBoard/9     | ["gtd","start","feature"] |
    And the Projects view shows these offline badges:
      | project | worktree      | project_offline | worktree_offline | failure |
      | api     | main          |                 |                  |         |
      | api     | apiBoard/8    |                 |                  |         |
      | portal  | main          | mbp             | mbp              |         |
      | portal  | plan          | mbp             | mbp              |         |
      | shop    | main          |                 |                  |         |
      | shop    | shopBoard/9   |                 |                  |         |

  @inmem
  Scenario: a drive on a host that drops off is pushed once and picked up again on the reconnect
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        hosts: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        projects: { portal: { host: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
      | shop    | fix    |
      | shop    | docs   |
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And gtd next --json in "shop/fix" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And gtd next --json in "shop/docs" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "portal/plan"
    And a driver that an earlier supervisor started runs in "shop/fix"
    And a driver that an earlier supervisor started runs in "shop/docs"
    When I start gtd workspace
    And the host on "me@mbp" drops off
    And 30 seconds pass
    Then gtd sent these notifications:
      | kind   | title                             | priority | link |
      | notice | mbp is offline: 1 drive running   | high     | /    |
    When the host on "me@mbp" is back
    And 60 seconds pass
    Then the host "mbp" is online
    And the Projects view lists:
      | project | worktree | status  | label |
      | portal  | main     | idle    | Idle  |
      | portal  | plan     | working | Build |
      | shop    | main     | idle    | Idle  |
      | shop    | docs     | working | Build |
      | shop    | fix      | working | Build |
    And these driver panes are open:
      | worktree    | argv      |
      | portal/plan | drive |
      | shop/fix    | drive |
      | shop/docs   | drive |
    And gtd opened these driver panes:
      | worktree | argv |
    When the host on "me@mbp" drops off
    Then gtd sent these notifications:
      | kind   | title                             |
      | notice | mbp is offline: 1 drive running   |
      | notice | mbp is offline: 1 drive running   |

  @inmem
  Scenario: a host that drops off with no drive running sends no push
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        hosts: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        projects: { portal: { host: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    When I start gtd workspace
    And the host on "me@mbp" drops off
    And 30 seconds pass
    Then the host "mbp" is offline
    And gtd sent no notification
