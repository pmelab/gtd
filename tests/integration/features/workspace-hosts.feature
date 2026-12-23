Feature: every project is served by its host's gtd workspace host

  A host is a group of projects that one `gtd workspace host` process serves,
  on the machine the host names. On a machine with an `ssh` target, the
  supervisor starts the host process through ssh; on a machine with a
  `command`, it runs that command, whose stdin and stdout are the host process;
  on the box (the machine without either), it starts it as its own child
  process. The projects without a host are served by a host process on the
  box. The supervisor reads the worktrees, services, actions, `gtd next`, the
  branch history, the files and the gate pages of a host's projects through
  that one process, and runs their commands, actions and signals there. The
  host process sends a change in a worktree's `.gtd/` as an event. A host is
  online from the
  host process's reply to `hello` until the process ends; gtd starts it again
  with a backoff, and the drives keep running in their panes meanwhile.
  Scenarios run the supervisor in-process, and the host process in-process too,
  on the same twins. The live scenario runs the bundled host process through a
  fake `ssh`.

  @inmem
  Scenario: the supervisor reads a project on a host through the host process
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { mbp: { machine: "mbp", roots: ["~/Workbench/*/main"] } },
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
    Then the gate page of "portal/plan" shows the rest "Answer the plan"
    And the Projects view lists:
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
      | runAction          | portal/plan |
      | branchHistory      | portal/plan |
      | ui.run             | portal/plan |
    And the host process on "me@mbp" got no request about "shop"
    And the host "mbp" is online
    When I stop gtd workspace
    Then the host process on "me@mbp" was closed

  @inmem
  Scenario: a host on a machine with a command is served by the host process that command reaches
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: {
          mbp: { command: ["socat", "-", "UNIX-CONNECT:/run/gtd/mbp.sock"], rex: "unix:///mbp" },
        },
        hosts: { mbp: { machine: "mbp" } },
        projects: { portal: { host: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | shop    | main   |
    When I start gtd workspace
    Then the Projects view lists:
      | project | worktree | status | label |
      | portal  | main     | idle   | Idle  |
      | shop    | main     | idle   | Idle  |
    And the host process on "socat - UNIX-CONNECT:/run/gtd/mbp.sock" got these requests, among others:
      | kind               | subject |
      | hello              |         |
      | worktrees.projects |         |
      | worktrees.list     | portal  |
    And the host process on "socat - UNIX-CONNECT:/run/gtd/mbp.sock" got no request about "shop"
    And the host "mbp" is online
    When the host process on "socat - UNIX-CONNECT:/run/gtd/mbp.sock" ends
    Then the dashboard shows the banner "host mbp is offline: socat - UNIX-CONNECT:/run/gtd/mbp.sock does not answer"

  @inmem
  Scenario: a machine with both an ssh target and a command stops gtd workspace at startup
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: {
          mbp: { ssh: "me@mbp", command: ["socat", "-", "UNIX-CONNECT:/s"], rex: "unix:///mbp" },
        },
        hosts: { mbp: { machine: "mbp" } },
        projects: { portal: { host: "mbp" } },
      })
      """
    When I start gtd workspace
    Then gtd workspace exits 1, printing:
      """
      gtd.workspace.ts: workspace.machines.mbp.command: cannot be set together with `ssh`
      """

  @inmem
  Scenario: a change in a worktree's .gtd on the host reaches the supervisor as an event
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { mbp: { machine: "mbp" } },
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
  Scenario: a feed of a project on a host runs its commands in the workspace root
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { mbp: { machine: "mbp" } },
        projects: { portal: { host: "mbp" } },
      })

      export const portalIssues = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => {
          await ctx.exec(["gh", "issue", "list", "--repo", "acme/portal"])
          return []
        },
      })

      export const shopIssues = feed({
        project: "shop",
        every: "5m",
        poll: async (ctx) => {
          await ctx.exec(["gh", "issue", "list", "--repo", "acme/shop"])
          return []
        },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | shop    | main   |
    And the command "gh issue list --repo acme/portal" prints:
      """
      []
      """
    And the command "gh issue list --repo acme/shop" prints:
      """
      []
      """
    When I start gtd workspace
    Then the command "gh issue list --repo acme/portal" ran in the workspace root
    And the command "gh issue list --repo acme/shop" ran in "shop/main"

  @inmem
  Scenario: a reaction on a worktree of a project on a host runs its commands on the host
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, reaction } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { mbp: { machine: "mbp" } },
        projects: { portal: { host: "mbp" } },
      })

      export const needs = reaction({
        on: { to: "needsYou" },
        run: async (change, ctx) => {
          await ctx.exec(["make", "notify", change.project])
        },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
      | shop    | main   |
      | shop    | cart   |
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan" }
      """
    And gtd next --json in "shop/cart" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan" }
      """
    And the .gtd files of "portal/plan" change on its host
    And a commit lands on "shop/cart"
    And 1 second passes
    Then the host process on "me@mbp" got these requests, among others:
      | kind    | subject     |
      | oneShot | portal/plan |
    And the host process on "box" got no request about "portal"
    And the command "make notify portal" ran in "portal/plan"
    And the command "make notify shop" ran in "shop/cart"

  @inmem
  Scenario: a host is offline once its host process ends, and online again after a reconnect
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { mbp: { machine: "mbp" } },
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
      { "id": 3, "kind": "hello", "args": [{ "version": 3, "roots": [] }] }
      { "id": 4, "kind": "worktrees.constructor", "args": [] }
      { "id": 5, "kind": "rm -rf", "args": [] }
      not json
      """
    Then the host process replied:
      """
      { "id": 1, "ok": false, "error": { "message": "worktrees.list: send hello first" } }
      { "id": 2, "ok": false, "error": { "message": "protocol version 0 is not this host's 3: install the same gtd on both" } }
      { "id": 3, "ok": true, "value": { "version": 3, "watches": true } }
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
  Scenario: a reload that moves a project to another host waits for a restart under a banner
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" }, mini: { ssh: "me@mini", rex: "unix:///mini" } },
        hosts: { mbp: { machine: "mbp" }, mini: { machine: "mini" } },
        projects: { portal: { host: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    When I start gtd workspace
    And the workspace file "gtd.workspace.ts" changes to:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" }, mini: { ssh: "me@mini", rex: "unix:///mini" } },
        hosts: { mbp: { machine: "mbp" }, mini: { machine: "mini" } },
        projects: { portal: { host: "mini", name: "Portal" } },
      })
      """
    Then the dashboard shows the banner:
      """
      gtd.workspace.ts not reloaded: a change to a project's host takes a restart of gtd workspace
      """
    And the Projects view lists:
      | project | worktree | status | label |
      | portal  | main     | idle   | Idle  |
    And the host process on "me@mini" got no request about "portal"

  @inmem
  Scenario: a project on an offline host shows offline, keeps its worktrees and starts no drive
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { mbp: { machine: "mbp" } },
        projects: { portal: { host: "mbp" } },
      })

      export const board = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "-R", "portal"])).stdout),
      })

      export const orders = feed({
        project: "shop",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list", "-R", "shop"])).stdout),
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
      | shop    | main   |
    And the command "gh issue list -R portal" prints:
      """
      []
      """
    And the command "gh issue list -R shop" prints:
      """
      []
      """
    When I start gtd workspace
    And the host on "me@mbp" goes offline
    And the command "gh issue list -R portal" prints:
      """
      [{ "key": "7", "title": "Add signup", "workflow": "feature", "params": {} }]
      """
    And the command "gh issue list -R shop" prints:
      """
      [{ "key": "9", "title": "Add cart", "workflow": "feature", "params": {} }]
      """
    And the clock advances "5m"
    Then the Projects view shows these projects offline:
      | project | host | worktrees  |
      | portal  | mbp  | main, plan |
    And the Inbox lists:
      | feed  | key | message             |
      | board | 7   | host mbp is offline |
    And gtd ran these actions:
      | worktree        | argv                      |
      | shop/orders/9   | ["gtd","start","feature"] |
    And the dispatches logged:
      """
      """

  @inmem
  Scenario: a drive that ran when its host dropped is picked up after the reconnect, with one push
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { mbp: { machine: "mbp" } },
        projects: { portal: { host: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "portal/plan"
    And the driver in "portal/plan" reports:
      """
      { "state": "working", "title": "Writing the tests" }
      """
    When I start gtd workspace
    And the host on "me@mbp" goes offline
    And 120 seconds pass
    Then gtd sent these notifications:
      | kind   | title                           | link |
      | notice | mbp is offline: 1 drive running | /    |
    When the host on "me@mbp" answers again
    And 60 seconds pass
    Then the host "mbp" is online
    And the Projects view lists:
      | project | worktree | status  | label             |
      | portal  | main     | idle    | Idle              |
      | portal  | plan     | working | Writing the tests |
    And gtd opened these driver panes:
      | worktree | argv |
    When the host on "me@mbp" goes offline
    Then gtd sent these notifications:
      | kind   | title                           | link |
      | notice | mbp is offline: 1 drive running | /    |
      | notice | mbp is offline: 1 drive running | /    |

  @inmem
  Scenario: a host that drops with no drive running sends no push
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { mbp: { machine: "mbp" } },
        projects: { portal: { host: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    When I start gtd workspace
    And the host on "me@mbp" goes offline
    Then the host "mbp" is offline
    And gtd sent no notification

  @inmem
  Scenario: each machine that drops sends its own push, counting only its own drives, and again once it was back
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        ui: { publicUrl: "https://bench.internal/gtd/" },
        machines: {
          mbp: { ssh: "me@mbp", rex: "unix:///mbp" },
          mini: { ssh: "me@mini", rex: "unix:///mini" },
        },
        hosts: { mbp: { machine: "mbp" }, mini: { machine: "mini" } },
        projects: { portal: { host: "mbp" }, docs: { host: "mini" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
      | portal  | login  |
      | docs    | main   |
      | docs    | guide  |
      | shop    | main   |
      | shop    | cart   |
      | shop    | review |
    And a driver that an earlier supervisor started runs in "portal/plan"
    And a driver that an earlier supervisor started runs in "portal/login"
    And a driver that an earlier supervisor started runs in "docs/guide"
    And a driver that an earlier supervisor started runs in "shop/cart"
    When I start gtd workspace
    And gtd next --json in "shop/review" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan" }
      """
    And a commit lands on "shop/review"
    And 1 second passes
    And 30 seconds pass
    And the host on "me@mbp" goes offline
    And the host on "me@mini" goes offline
    Then gtd sent these notifications:
      | key              | title                             | body                                          | link |
      | needsYou:shop/review::Answer the plan | shop/review needs you | Answer the plan | /?worktree=<path of shop/review> |
      | hostOffline:mbp  | mbp is offline: 2 drives running  | gtd picks them up again when the host is back | /    |
      | hostOffline:mini | mini is offline: 1 drive running  | gtd picks them up again when the host is back | /    |
    When the host on "me@mbp" answers again
    And 60 seconds pass
    Then the host "mbp" is online
    And gtd sent these notifications:
      | key              | title                             | body                                          | link |
      | needsYou:shop/review::Answer the plan | shop/review needs you | Answer the plan | /?worktree=<path of shop/review> |
      | hostOffline:mbp  | mbp is offline: 2 drives running  | gtd picks them up again when the host is back | /    |
      | hostOffline:mini | mini is offline: 1 drive running  | gtd picks them up again when the host is back | /    |
    When the host on "me@mbp" goes offline
    Then gtd sent these notifications:
      | key              | title                             | body                                          | link |
      | needsYou:shop/review::Answer the plan | shop/review needs you | Answer the plan | /?worktree=<path of shop/review> |
      | hostOffline:mbp  | mbp is offline: 2 drives running  | gtd picks them up again when the host is back | /    |
      | hostOffline:mini | mini is offline: 1 drive running  | gtd picks them up again when the host is back | /    |
      | hostOffline:mbp  | mbp is offline: 2 drives running  | gtd picks them up again when the host is back | /    |

  @inmem
  Scenario: two hosts on one machine that drop together send one push for the machine, and no more while one of them is down
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { work: { machine: "mbp" }, play: { machine: "mbp" } },
        projects: { portal: { host: "work" }, docs: { host: "play" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
      | docs    | main   |
      | docs    | guide  |
    And a driver that an earlier supervisor started runs in "portal/plan"
    And a driver that an earlier supervisor started runs in "docs/guide"
    When I start gtd workspace
    And 1 second passes
    And the host on "me@mbp" goes offline
    Then the host "work" is offline
    And the host "play" is offline
    And gtd sent these notifications:
      | key             | title                            | link |
      | hostOffline:mbp | mbp is offline: 2 drives running | /    |
    When the host "play" goes offline
    And the host on "me@mbp" answers again
    And 60 seconds pass
    Then the host "work" is online
    And the host "play" is offline
    When the host "work" goes offline
    Then gtd sent these notifications:
      | key             | title                            | link |
      | hostOffline:mbp | mbp is offline: 2 drives running | /    |

  @inmem
  Scenario: the projects without a host are served by a host process on the box, started without ssh
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { box: { rex: "unix:///box" }, mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { local: { machine: "box" }, mbp: { machine: "mbp" } },
        projects: { portal: { host: "local" }, docs: { host: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | docs    | main   |
      | shop    | main   |
    And gtd next --json in "shop/main" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan" }
      """
    When I start gtd workspace
    Then the Projects view lists:
      | project | worktree | status   | label           |
      | docs    | main     | idle     | Idle            |
      | portal  | main     | idle     | Idle            |
      | shop    | main     | needsYou | Answer the plan |
    And the box started these host processes without ssh:
      | host    |
      | local   |
      | gtd:box |
    And the host process on "me@mbp" got no request about "shop"
    And the host process on "me@mbp" got no request about "portal"
    And the host process on "box" got these requests, among others:
      | kind               | subject   |
      | hello              |           |
      | worktrees.projects |           |
      | worktrees.list     | portal    |
      | worktrees.list     | shop      |
      | next               | shop/main |

  @inmem
  Scenario: each host process gets the workspace's services options and the stacks of its own projects
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        hosts: { mbp: { machine: "mbp" } },
        services: { publicPort: 443, setupTask: "stack:setup" },
        projects: {
          portal: { host: "mbp", services: { template: "~/stacks/portal.toml" } },
          docs: { host: "mbp" },
          shop: { services: {} },
        },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | docs    | main   |
      | shop    | main   |
    When I start gtd workspace
    Then the host process on "me@mbp" said hello with these services:
      """
      { "publicPort": 443, "setupTask": "stack:setup", "projects": { "portal": { "template": "~/stacks/portal.toml" } } }
      """
    And the host process on "box" said hello with these services:
      """
      { "publicPort": 443, "setupTask": "stack:setup", "projects": { "shop": {} } }
      """

  @inmem
  Scenario: a host process on the box that ends is started again, and the drives in its projects keep running
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {}
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "portal/plan"
    And the driver in "portal/plan" reports:
      """
      { "state": "working", "title": "Writing the tests" }
      """
    When I start gtd workspace
    And the host process on "box" ends
    Then the host "gtd:box" is offline
    And the dashboard shows the banner "host gtd:box is offline: gtd workspace host does not answer"
    When 1 second passes
    Then the host "gtd:box" is online
    And the host process on "box" got 2 hello requests
    And the Projects view lists:
      | project | worktree | status  | label             |
      | portal  | main     | idle    | Idle              |
      | portal  | plan     | working | Writing the tests |
    And gtd opened these driver panes:
      | worktree | argv |

  Rule: when its process ends on a host, gtd removes the worktree it owns there and closes its drive pane on the host's rex server

    Background:
      Given a workspace file "gtd.workspace.ts" with:
        """
        import { defineWorkspace } from "@pmelab/gtd/workspace"

        export const workspace = defineWorkspace({
          machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
          hosts: { mbp: { machine: "mbp" } },
          projects: { portal: { host: "mbp" } },
        })
        """
      And the worktrees adapter reports these worktrees:
        | project | branch |
        | portal  | main   |
        | portal  | login  |
      And a commit lands on "portal/login"
      And gtd owns the worktree "portal/login"
      And the commits of "portal/login" are pushed

    @inmem
    Scenario: an owned worktree on a host whose process finished is removed there
      Given gtd next --json in "portal/login" prints:
        """
        { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
        """
      And a driver that an earlier supervisor started on the rex server "unix:///mbp" runs in "portal/login"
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
      And every driver pane on the rex server "unix:///mbp" is closed
      And the host process on "me@mbp" got these requests, among others:
        | kind             | subject |
        | services.down    | portal  |
        | worktrees.remove | portal  |

    @inmem
    Scenario: an owned worktree on a host is removed there after gtd abandon at a human wait
      Given gtd next --json in "portal/login" prints:
        """
        { "kind": "message", "actor": "human", "idle": false, "label": "Nothing needs you" }
        """
      And a driver that an earlier supervisor started on the rex server "unix:///mbp" runs in "portal/login"
      When I start gtd workspace
      And gtd next --json in "portal/login" prints:
        """
        { "initial": true, "label": "Idle" }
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
      And every driver pane on the rex server "unix:///mbp" is closed
      And the host process on "me@mbp" got these requests, among others:
        | kind             | subject |
        | services.down    | portal  |
        | worktrees.remove | portal  |
