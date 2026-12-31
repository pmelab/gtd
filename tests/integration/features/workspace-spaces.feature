Feature: every project is served by its space's gtd workspace serve

  A space is a group of projects that one `gtd workspace serve` process serves,
  on the machine the space names. On a machine with an `ssh` target, the
  supervisor starts the space process through ssh; on a machine with a
  `command`, it runs that command, whose stdin and stdout are the space process;
  on the box (the machine without either), it starts it as its own child
  process. The projects without a space are served by a space process on the
  box. The supervisor reads the worktrees, services, actions, `gtd next`, the
  branch history, the files and the gate pages of a space's projects through
  that one process, and runs their commands, actions and signals there. The
  space process sends a change in a worktree's `.gtd/` as an event. A space is
  online from the
  space process's reply to `hello` until the process ends; gtd starts it again
  with a backoff, and the drives keep running in their panes meanwhile.
  Scenarios run the supervisor in-process, and the space process in-process too,
  on the same twins. The live scenario runs the bundled space process through a
  fake `ssh`.

  @inmem
  Scenario: the supervisor reads a project on a space through the space process
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { mbp: { machine: "mbp", roots: ["~/Workbench/*/main"] } },
        projects: { portal: { space: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
      | shop    | main   |
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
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
    And the space process on "me@mbp" got these requests, among others:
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
    And the space process on "me@mbp" got no request about "shop"
    And the space "mbp" is online
    When I stop gtd workspace
    Then the space process on "me@mbp" was closed

  @inmem
  Scenario: a space on a machine with a command is served by the space process that command reaches
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: {
          mbp: { command: ["socat", "-", "UNIX-CONNECT:/run/gtd/mbp.sock"], rex: "unix:///mbp" },
        },
        spaces: { mbp: { machine: "mbp" } },
        projects: { portal: { space: "mbp" } },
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
    And the space process on "socat - UNIX-CONNECT:/run/gtd/mbp.sock" got these requests, among others:
      | kind               | subject |
      | hello              |         |
      | worktrees.projects |         |
      | worktrees.list     | portal  |
    And the space process on "socat - UNIX-CONNECT:/run/gtd/mbp.sock" got no request about "shop"
    And the space "mbp" is online
    When the space process on "socat - UNIX-CONNECT:/run/gtd/mbp.sock" ends
    Then the dashboard shows the banner "space mbp is offline: socat - UNIX-CONNECT:/run/gtd/mbp.sock does not answer"

  @inmem
  Scenario: a machine with both an ssh target and a command stops gtd workspace at startup
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: {
          mbp: { ssh: "me@mbp", command: ["socat", "-", "UNIX-CONNECT:/s"], rex: "unix:///mbp" },
        },
        spaces: { mbp: { machine: "mbp" } },
        projects: { portal: { space: "mbp" } },
      })
      """
    When I start gtd workspace
    Then gtd workspace exits 1, printing:
      """
      gtd.workspace.ts: workspace.machines.mbp.command: cannot be set together with `ssh`
      """

  @inmem
  Scenario: a change in a worktree's .gtd on the space reaches the supervisor as an event
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { mbp: { machine: "mbp" } },
        projects: { portal: { space: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    And the .gtd files of "portal/plan" change on its space
    And 0.5 seconds pass
    Then the Projects view lists:
      | project | worktree | status   | label           |
      | portal  | main     | idle     | Idle            |
      | portal  | plan     | needsYou | Answer the plan |

  @inmem
  Scenario: a feed of a project on a space runs its commands in the workspace root
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { mbp: { machine: "mbp" } },
        projects: { portal: { space: "mbp" } },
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
  Scenario: a reaction on a worktree of a project on a space runs its commands on the space
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, reaction } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { mbp: { machine: "mbp" } },
        projects: { portal: { space: "mbp" } },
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
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    And gtd next --json in "shop/cart" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    And the .gtd files of "portal/plan" change on its space
    And a commit lands on "shop/cart"
    And 1 second passes
    Then the space process on "me@mbp" got these requests, among others:
      | kind    | subject     |
      | oneShot | portal/plan |
    And the space process on "box" got no request about "portal"
    And the command "make notify portal" ran in "portal/plan"
    And the command "make notify shop" ran in "shop/cart"

  @inmem
  Scenario: a space is offline once its space process ends, and online again after a reconnect
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { mbp: { machine: "mbp" } },
        projects: { portal: { space: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    When I start gtd workspace
    And the space process on "me@mbp" ends
    Then the space "mbp" is offline
    And the dashboard shows the banner "space mbp is offline: ssh me@mbp gtd workspace serve does not answer"
    When 1 second passes
    Then the space "mbp" is online
    And the space process on "me@mbp" got 2 hello requests

  @inmem
  Scenario: a space process answers an unknown kind and another protocol version with an error
    When I send the space process these lines:
      """
      { "id": 1, "kind": "worktrees.list", "args": ["portal"] }
      { "id": 2, "kind": "hello", "args": [{ "version": 0, "roots": [] }] }
      { "id": 3, "kind": "hello", "args": [{ "version": 4, "roots": [] }] }
      { "id": 4, "kind": "worktrees.constructor", "args": [] }
      { "id": 5, "kind": "rm -rf", "args": [] }
      not json
      """
    Then the space process replied:
      """
      { "id": 1, "ok": false, "error": { "message": "worktrees.list: send hello first" } }
      { "id": 2, "ok": false, "error": { "message": "protocol version 0 is not this space's 4: install the same gtd on both" } }
      { "id": 3, "ok": true, "value": { "version": 4, "watches": true } }
      { "id": 4, "ok": false, "error": { "message": "unknown request kind: worktrees.constructor" } }
      { "id": 5, "ok": false, "error": { "message": "unknown request kind: rm -rf" } }
      { "id": null, "ok": false, "error": { "message": "not a request: not json" } }
      """

  @live
  Scenario: the bundled space process serves a project through ssh
    Given a space checkout "portal" with a worktree on "plan"
    When the box connects to the space through a fake ssh
    Then the space lists the project "portal" with the worktrees "main" and "plan"
    And the space runs gtd next and the branch history in "plan"
    And the space lists no actions in "plan"
    And the space runs the one-shot "pwd" in "plan"
    And a change to ".gtd/SIGNAL.json" in "plan" reaches the box as an event
    When the fake ssh ends
    Then the space is offline
    When the box connects again after the backoff
    Then the space is online

  @inmem
  Scenario: a reload that moves a project to another space waits for a restart under a banner
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" }, mini: { ssh: "me@mini", rex: "unix:///mini" } },
        spaces: { mbp: { machine: "mbp" }, mini: { machine: "mini" } },
        projects: { portal: { space: "mbp" } },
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
        spaces: { mbp: { machine: "mbp" }, mini: { machine: "mini" } },
        projects: { portal: { space: "mini", name: "Portal" } },
      })
      """
    Then the dashboard shows the banner:
      """
      gtd.workspace.ts not reloaded: a change to a project's space takes a restart of gtd workspace
      """
    And the Projects view lists:
      | project | worktree | status | label |
      | portal  | main     | idle   | Idle  |
    And the space process on "me@mini" got no request about "portal"

  @inmem
  Scenario: a project on an offline space shows offline, keeps its worktrees and starts no drive
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { mbp: { machine: "mbp" } },
        projects: { portal: { space: "mbp" } },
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
    And the space on "me@mbp" goes offline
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
      | project | space | worktrees  |
      | portal  | mbp  | main, plan |
    And the Inbox lists:
      | feed  | key | message             |
      | board | 7   | space mbp is offline |
    And gtd ran these actions:
      | worktree        | argv                      |
      | shop/orders/9   | ["gtd","start","feature"] |
    And the dispatches logged:
      """
      """

  @inmem
  Scenario: a drive that ran when its space dropped is picked up after the reconnect, with one push
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { mbp: { machine: "mbp" } },
        projects: { portal: { space: "mbp" } },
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
    And the space on "me@mbp" goes offline
    And 120 seconds pass
    Then gtd sent these notifications:
      | kind   | title                           | link |
      | notice | mbp is offline: 1 drive running | /    |
    When the space on "me@mbp" answers again
    And 60 seconds pass
    Then the space "mbp" is online
    And the Projects view lists:
      | project | worktree | status  | label             |
      | portal  | main     | idle    | Idle              |
      | portal  | plan     | working | Writing the tests |
    And gtd opened these driver panes:
      | worktree | argv |
    When the space on "me@mbp" goes offline
    Then gtd sent these notifications:
      | kind   | title                           | link |
      | notice | mbp is offline: 1 drive running | /    |
      | notice | mbp is offline: 1 drive running | /    |

  @inmem
  Scenario: a space that drops with no drive running sends no push
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { mbp: { machine: "mbp" } },
        projects: { portal: { space: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    When I start gtd workspace
    And the space on "me@mbp" goes offline
    Then the space "mbp" is offline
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
        spaces: { mbp: { machine: "mbp" }, mini: { machine: "mini" } },
        projects: { portal: { space: "mbp" }, docs: { space: "mini" } },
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
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    And a commit lands on "shop/review"
    And 1 second passes
    And 30 seconds pass
    And the space on "me@mbp" goes offline
    And the space on "me@mini" goes offline
    Then gtd sent these notifications:
      | key              | title                             | body                                          | link |
      | needsYou:shop/review::Answer the plan | shop/review needs you | Answer the plan | /?worktree=<path of shop/review> |
      | spaceOffline:mbp  | mbp is offline: 2 drives running  | gtd picks them up again when the space is back | /    |
      | spaceOffline:mini | mini is offline: 1 drive running  | gtd picks them up again when the space is back | /    |
    When the space on "me@mbp" answers again
    And 60 seconds pass
    Then the space "mbp" is online
    And gtd sent these notifications:
      | key              | title                             | body                                          | link |
      | needsYou:shop/review::Answer the plan | shop/review needs you | Answer the plan | /?worktree=<path of shop/review> |
      | spaceOffline:mbp  | mbp is offline: 2 drives running  | gtd picks them up again when the space is back | /    |
      | spaceOffline:mini | mini is offline: 1 drive running  | gtd picks them up again when the space is back | /    |
    When the space on "me@mbp" goes offline
    Then gtd sent these notifications:
      | key              | title                             | body                                          | link |
      | needsYou:shop/review::Answer the plan | shop/review needs you | Answer the plan | /?worktree=<path of shop/review> |
      | spaceOffline:mbp  | mbp is offline: 2 drives running  | gtd picks them up again when the space is back | /    |
      | spaceOffline:mini | mini is offline: 1 drive running  | gtd picks them up again when the space is back | /    |
      | spaceOffline:mbp  | mbp is offline: 2 drives running  | gtd picks them up again when the space is back | /    |

  @inmem
  Scenario: two spaces on one machine that drop together send one push for the machine, and no more while one of them is down
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { work: { machine: "mbp" }, play: { machine: "mbp" } },
        projects: { portal: { space: "work" }, docs: { space: "play" } },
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
    And the space on "me@mbp" goes offline
    Then the space "work" is offline
    And the space "play" is offline
    And gtd sent these notifications:
      | key             | title                            | link |
      | spaceOffline:mbp | mbp is offline: 2 drives running | /    |
    When the space "play" goes offline
    And the space on "me@mbp" answers again
    And 60 seconds pass
    Then the space "work" is online
    And the space "play" is offline
    When the space "work" goes offline
    Then gtd sent these notifications:
      | key             | title                            | link |
      | spaceOffline:mbp | mbp is offline: 2 drives running | /    |

  @inmem
  Scenario: the projects without a space are served by a space process on the box, started without ssh
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { box: { rex: "unix:///box" }, mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { local: { machine: "box" }, mbp: { machine: "mbp" } },
        projects: { portal: { space: "local" }, docs: { space: "mbp" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | docs    | main   |
      | shop    | main   |
    And gtd next --json in "shop/main" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    When I start gtd workspace
    Then the Projects view lists:
      | project | worktree | status   | label           |
      | docs    | main     | idle     | Idle            |
      | portal  | main     | idle     | Idle            |
      | shop    | main     | needsYou | Answer the plan |
    And the box started these space processes without ssh:
      | space    |
      | local   |
      | gtd:box |
    And the space process on "me@mbp" got no request about "shop"
    And the space process on "me@mbp" got no request about "portal"
    And the space process on "box" got these requests, among others:
      | kind               | subject   |
      | hello              |           |
      | worktrees.projects |           |
      | worktrees.list     | portal    |
      | worktrees.list     | shop      |
      | next               | shop/main |

  @inmem
  Scenario: each space process gets the workspace's services options and the stacks of its own projects
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { mbp: { machine: "mbp" } },
        services: { publicPort: 443, setupTask: "stack:setup" },
        projects: {
          portal: { space: "mbp", services: { template: "~/stacks/portal.toml" } },
          docs: { space: "mbp" },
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
    Then the space process on "me@mbp" said hello with these services:
      """
      { "publicPort": 443, "setupTask": "stack:setup", "projects": { "portal": { "template": "~/stacks/portal.toml" } } }
      """
    And the space process on "box" said hello with these services:
      """
      { "publicPort": 443, "setupTask": "stack:setup", "projects": { "shop": {} } }
      """

  @inmem
  Scenario: a space process on the box that ends is started again, and the drives in its projects keep running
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
    And the space process on "box" ends
    Then the space "gtd:box" is offline
    And the dashboard shows the banner "space gtd:box is offline: gtd workspace serve does not answer"
    When 1 second passes
    Then the space "gtd:box" is online
    And the space process on "box" got 2 hello requests
    And the Projects view lists:
      | project | worktree | status  | label             |
      | portal  | main     | idle    | Idle              |
      | portal  | plan     | working | Writing the tests |
    And gtd opened these driver panes:
      | worktree | argv |

  @inmem
  Scenario: a space with its own rex server opens its drives there, and shares its machine's maxDrives with the other spaces
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp", maxDrives: 2 } },
        spaces: { work: { machine: "mbp", rex: "unix:///work" }, play: { machine: "mbp" } },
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
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | api     | main   |
    And the command "gh issue list web" prints:
      """
      [{ "key": "1", "title": "Add login", "workflow": "feature", "params": {} }]
      """
    And the command "gh issue list api" prints:
      """
      [
        { "key": "1", "title": "Add auth", "workflow": "feature", "params": {} },
        { "key": "2", "title": "Add tokens", "workflow": "feature", "params": {} }
      ]
      """
    When I start gtd workspace
    Then gtd ran these actions:
      | worktree      | argv                      |
      | portal/web/1  | ["gtd","start","feature"] |
      | api/backend/1 | ["gtd","start","feature"] |
    And the Inbox lists:
      | feed    | key | title      | message                                            |
      | backend | 2   | Add tokens | mbp: 2 of 2 drives in use (machines.mbp.maxDrives) |
    When the action in "portal/web/1" exits 0
    And the action in "api/backend/1" exits 0
    Then gtd opened these driver panes:
      | worktree      | argv                       | rex          |
      | portal/web/1  | gtd drive --proceed <HEAD> | unix:///work |
      | api/backend/1 | gtd drive --proceed <HEAD> | unix:///mbp  |

  @inmem
  Scenario: a reload that gives a space its own rex server opens the next drive there, without a restart
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { work: { machine: "mbp" } },
        projects: { portal: { space: "work" } },
      })
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    When I start gtd workspace
    And the workspace file "gtd.workspace.ts" changes to:
      """
      import { defineWorkspace, feed } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
        spaces: { work: { machine: "mbp", rex: "unix:///work" } },
        projects: { portal: { space: "work" } },
      })

      export const web = feed({
        project: "portal",
        every: "5m",
        poll: async () => [{ key: "1", title: "Add login", workflow: "feature", params: {} }],
      })
      """
    Then the dashboard shows no banner
    And the space process on "me@mbp" got 1 hello requests
    When the action in "portal/web/1" exits 0
    Then gtd opened these driver panes:
      | worktree     | argv                       | rex          |
      | portal/web/1 | gtd drive --proceed <HEAD> | unix:///work |

  Rule: when its process ends on a space, gtd removes the worktree it owns there and closes its drive pane on the space's rex server

    Background:
      Given a workspace file "gtd.workspace.ts" with:
        """
        import { defineWorkspace } from "@pmelab/gtd/workspace"

        export const workspace = defineWorkspace({
          machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
          spaces: { mbp: { machine: "mbp" } },
          projects: { portal: { space: "mbp" } },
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
    Scenario: an owned worktree on a space whose process finished is removed there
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
      And the space process on "me@mbp" got these requests, among others:
        | kind             | subject |
        | services.down    | portal  |
        | worktrees.remove | portal  |

    @inmem
    Scenario: an owned worktree on a space is removed there after gtd abandon at a human wait
      Given gtd next --json in "portal/login" prints:
        """
        { "kind": "message", "actor": "human", "idle": false, "label": "Nothing needs you", "file": ".gtd/PLAN.md" }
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
      And the space process on "me@mbp" got these requests, among others:
        | kind             | subject |
        | services.down    | portal  |
        | worktrees.remove | portal  |
