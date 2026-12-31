@inmem
Feature: gtd workspace sends notifications

  The supervisor publishes a notification through the notifications adapter
  when a worktree needs you or is in error, when a feed
  starts failing, and when gtd.workspace.ts does not reload. Each kind can be
  switched off for the workspace and for each project. Each key is sent once,
  also across restarts: the supervisor keeps the sent keys in its state
  store. What changed while it was down is sent once when it starts again.
  With no state store, what is true at startup is a silent baseline. Notes
  notify only when sent with --notify.

  Background:
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {}
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | plan   |
      | api     | main   |

  Scenario: a worktree that comes to need you sends one notification that links to its detail
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    And 30 seconds pass
    Then gtd sent these notifications:
      | key                                       | kind     | title                  | body            | link                             | priority |
      | needsYou:portal/plan::Answer the plan | needsYou | portal/plan needs you | Answer the plan | /?worktree=<path of portal/plan> | high     |

  Scenario: a worktree in error sends a notification that links to its detail
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "stalled", "actor": "agent", "idle": false, "label": "Stalled" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    Then gtd sent these notifications:
      | key                                     | title               | body    | link                                  | priority |
      | error:portal/plan:<HEAD of portal/plan> | portal/plan: error | Stalled | /?worktree=<path of portal/plan>      | high     |

  Scenario: a rest → sync → rest round of a PR tail sends no push and never needs you
    Given the command "git log -1 --format=%ct" prints:
      """
      0
      """
    And a driver that an earlier supervisor started runs in "portal/main"
    And a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({ limits: { maxDrives: 1 } })
      """
    And gtd next --json in "portal/main" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "script", "actor": "check", "idle": false, "state": "sync", "label": "sync" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    Then the Projects view lists:
      | project | worktree | status  | label                    |
      | api     | main     | idle    | Idle                     |
      | portal  | main     | working | Build                    |
      | portal  | plan     | waiting | sync — waits for a drive |
    When gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "state": "rest", "label": "rest", "signal": { "kinds": ["checks"] } }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "script", "actor": "check", "idle": false, "state": "sync", "label": "sync" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    And 30 seconds pass
    Then gtd sent no notification

  Scenario: a gtd step with no driver and none on its way pushes once, after the grace period
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "state": "build", "label": "Build" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    And the clock advances "1m"
    Then gtd sent no notification
    When the clock advances "1m"
    And the clock advances "1m"
    Then gtd sent these notifications:
      | kind  | title              | body           | priority |
      | error | portal/plan: error | no driver runs | high     |

  Scenario: a human gate pushes once, and again only once the worktree came back to it
    Given the command "git log -1 --format=%ct" prints:
      """
      0
      """
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "state": "plan", "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    And a commit lands on "portal/plan"
    And 1 second passes
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "state": "rest", "label": "rest", "signal": { "kinds": ["checks"] } }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    And 30 seconds pass
    Then the Projects view lists:
      | project | worktree | status  | label |
      | api     | main     | idle    | Idle  |
      | portal  | main     | idle    | Idle  |
      | portal  | plan     | waiting | rest  |
    When gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "state": "plan", "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    Then gtd sent these notifications:
      | key                                       | title                 |
      | needsYou:portal/plan:plan:Answer the plan | portal/plan needs you |
      | needsYou:portal/plan:plan:Answer the plan | portal/plan needs you |

  Scenario: a failing feed sends a notification, and a new item sends none
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { feed } from "@pmelab/gtd/workspace"

      export const boardReady = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => {
          const out = await ctx.exec(["gh", "issue", "list"])
          return JSON.parse(out.stdout).map((i: { number: number; title: string }) => ({
            key: String(i.number),
            title: i.title,
            workflow: "feature",
            params: {},
          }))
        },
      })
      """
    And the command "gh issue list" prints:
      """
      []
      """
    When I start gtd workspace
    And the command "gh issue list" prints:
      """
      [{ "number": 1, "title": "Add login" }]
      """
    And the clock advances "5m"
    And the command "gh issue list" prints:
      """
      not json
      """
    And the clock advances "5m"
    And the clock advances "5m"
    Then gtd sent these notifications:
      | key                    | title                    | link | priority |
      | feedFailing:boardReady | feed boardReady failing  | /    | low      |

  Scenario: a feed that fails again after it recovered sends again
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { feed } from "@pmelab/gtd/workspace"

      export const boardReady = feed({
        project: "portal",
        every: "5m",
        poll: async (ctx) => JSON.parse((await ctx.exec(["gh", "issue", "list"])).stdout),
      })
      """
    And the command "gh issue list" prints:
      """
      []
      """
    When I start gtd workspace
    And the command "gh issue list" prints:
      """
      not json
      """
    And the clock advances "5m"
    And the command "gh issue list" prints:
      """
      []
      """
    And the clock advances "5m"
    And the command "gh issue list" prints:
      """
      not json
      """
    And the clock advances "5m"
    Then gtd sent these notifications:
      | key                    |
      | feedFailing:boardReady |
      | feedFailing:boardReady |

  Scenario: a config that does not reload sends a notification
    When I start gtd workspace
    And the workspace file "gtd.workspace.ts" changes to:
      """
      export const workspace = { notifi: {} }
      """
    And the workspace file "gtd.workspace.ts" changes to:
      """
      export const workspace = { notifi: {} }
      """
    Then gtd sent these notifications:
      | key                                       | title                         | body                                 | priority |
      | configError:workspace.notifi: is not a known key | gtd.workspace.ts not reloaded | workspace.notifi: is not a known key | default  |

  Scenario: a kind switched off for the workspace stays on for a project that switches it on
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        notify: { error: false },
        projects: { api: { notify: { error: true } } },
      })
      """
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "stalled", "actor": "agent", "idle": false, "label": "Stalled" }
      """
    And gtd next --json in "api/main" prints:
      """
      { "kind": "stalled", "actor": "agent", "idle": false, "label": "Stalled" }
      """
    And a commit lands on "portal/plan"
    And a commit lands on "api/main"
    And 1 second passes
    Then gtd sent these notifications:
      | key                               |
      | error:api/main:<HEAD of api/main> |

  Scenario: a note notifies only when sent with --notify
    When I start gtd workspace
    And I run "gtd workspace note portal.wt/plan 'merged into main'" in the workspace
    And I run "gtd workspace note portal.wt/plan 'deploy failed' --error" in the workspace
    And I run "gtd workspace note portal.wt/plan 'deployed' --notify" in the workspace
    Then the command exits 0
    And gtd sent these notifications:
      | title             | body     | link                             | priority |
      | portal/plan: note | deployed | /?worktree=<path of portal/plan> | default  |

  Scenario: a spooled note with --notify is sent when the supervisor starts
    When I run "gtd workspace note portal.wt/plan 'deploy failed' --error --notify" in the workspace
    And I start gtd workspace
    Then gtd sent these notifications:
      | title                   | body          | priority |
      | portal/plan: error note | deploy failed | high     |

  Scenario: a restart sends no key twice
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    And I stop gtd workspace
    And I start gtd workspace
    Then gtd sent these notifications:
      | key                                       |
      | needsYou:portal/plan::Answer the plan |

  Scenario: what changed while the supervisor was down is sent once when it starts
    When I start gtd workspace
    And I stop gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    And a commit lands on "portal/plan"
    And I start gtd workspace
    Then gtd sent these notifications:
      | key                                       |
      | needsYou:portal/plan::Answer the plan |

  Scenario: without a state store, startup is a silent baseline
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { feed } from "@pmelab/gtd/workspace"

      export const boardReady = feed({
        project: "portal",
        every: "5m",
        poll: async () => [{ key: "1", title: "Add login", workflow: "feature", params: {} }],
      })
      """
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    When I start gtd workspace
    And the clock advances "5m"
    Then gtd sent no notification
    When I stop gtd workspace
    And I delete the supervisor's state directory
    And I start gtd workspace
    Then gtd sent no notification

  Scenario: a notification that cannot be published is reported and not sent again
    Given publishing a notification fails with "no route to the push service"
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "stalled", "actor": "agent", "idle": false, "label": "Stalled" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    And 30 seconds pass
    Then the supervisor printed:
      """
      not sent: no route to the push service
      """
    And gtd sent no notification

  Scenario: while no device is subscribed, the supervisor prints where to turn on push
    When I start gtd workspace
    Then the supervisor printed:
      """
      notifications: turn on push in the dashboard at
      """
  Scenario: the start line does not show once a device is subscribed
    When I start gtd workspace
    And I subscribe the device "https://push.example/phone" with kinds "needsYou,error"
    And I stop gtd workspace
    And I start gtd workspace
    Then the supervisor printed no push line

  Scenario: the dashboard gives the adapter's public key
    When I start gtd workspace
    Then the dashboard's push key is "twin-public-key"

  Scenario: a device subscribes, changes its kinds with the same endpoint, and unsubscribes
    When I start gtd workspace
    And I subscribe the device "https://push.example/phone" with kinds "needsYou,error"
    Then the adapter knows the device "https://push.example/phone" with kinds "needsYou,error"
    When I subscribe the device "https://push.example/phone" with kinds "feedFailing"
    Then the adapter knows the device "https://push.example/phone" with kinds "feedFailing"
    When I unsubscribe the device "https://push.example/phone"
    Then the adapter does not know the device "https://push.example/phone"
    And the audit log reads:
      | identity          | endpoint              | action      | outcome  |
      | owner@example.com | /trpc/pushSubscribe   | subscribe   | accepted |
      | owner@example.com | /trpc/pushSubscribe   | subscribe   | accepted |
      | owner@example.com | /trpc/pushUnsubscribe | unsubscribe | accepted |

  Scenario: a tailnet login that is not in ui.users cannot subscribe
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = { ui: { users: ["me@example.com"] } }
      """
    When I start gtd workspace
    And "stranger@example.com" requests the dashboard
    Then the dashboard answers 403

  Scenario: a gtd.workspace.ts that imports ntfy is a config error with the runtime's message
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { ntfy } from "@pmelab/gtd/workspace/adapters"
      export const workspace = { adapters: { notifications: ntfy({ topic: "x" }) } }
      """
    When I start gtd workspace
    Then gtd workspace exits 1, printing:
      """
      ntfy
      """

  Scenario: with ui.publicUrl, a notification links to the public URL
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = { ui: { publicUrl: "https://bench.internal" } }
      """
    When I start gtd workspace with "--http --port 7490"
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "stalled", "actor": "agent", "idle": false, "label": "Stalled" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    Then gtd sent a notification whose link starts with "https://bench.internal/?worktree="
    And the supervisor printed no loopback warning

  Scenario: without ui.publicUrl, a notification links to the bind address and the start warns once
    When I start gtd workspace with "--http --port 7490"
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "capture", "actor": "human", "idle": false, "label": "Answer the plan", "file": ".gtd/PLAN.md" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    And 30 seconds pass
    Then gtd sent a notification whose link starts with "http://127.0.0.1:7490/?worktree="
    And the supervisor printed:
      """
      notifications: links point at the loopback address http://127.0.0.1:7490/ — set ui.publicUrl to the URL people open the dashboard at
      """

  Scenario: an adapter that cannot send says why once at start and on the dashboard, and publishes nothing
    Given the notifications adapter cannot send because "webPush() has no VAPID subject"
    When I start gtd workspace
    And gtd next --json in "portal/plan" prints:
      """
      { "kind": "stalled", "actor": "agent", "idle": false, "label": "Stalled" }
      """
    And a commit lands on "portal/plan"
    And 1 second passes
    Then the supervisor printed "notifications: off — webPush() has no VAPID subject" 1 time
    And the supervisor printed "not sent" 0 times
    And the dashboard's push problem is "webPush() has no VAPID subject"
    And gtd sent no notification

  Scenario: the same failure is logged once, and again with a count at its 10th time
    Given publishing a notification fails with "push failed for iOS Safari (web.push.apple.com 403)"
    When I start gtd workspace
    And I run "gtd workspace note portal.wt/plan 'n1' --notify" in the workspace
    And I run "gtd workspace note portal.wt/plan 'n2' --notify" in the workspace
    And I run "gtd workspace note portal.wt/plan 'n3' --notify" in the workspace
    And I run "gtd workspace note portal.wt/plan 'n4' --notify" in the workspace
    And I run "gtd workspace note portal.wt/plan 'n5' --notify" in the workspace
    And I run "gtd workspace note portal.wt/plan 'n6' --notify" in the workspace
    And I run "gtd workspace note portal.wt/plan 'n7' --notify" in the workspace
    And I run "gtd workspace note portal.wt/plan 'n8' --notify" in the workspace
    And I run "gtd workspace note portal.wt/plan 'n9' --notify" in the workspace
    And I run "gtd workspace note portal.wt/plan 'n10' --notify" in the workspace
    Then the supervisor printed "not sent: push failed for iOS Safari (web.push.apple.com 403)" 1 time
    And the supervisor printed "not sent, 10 times since the first: push failed for iOS Safari (web.push.apple.com 403)" 1 time

  Scenario: the dashboard sends a test notification to one device
    When I start gtd workspace
    And I subscribe the device "https://push.example/phone" with kinds "needsYou"
    And I subscribe the device "https://push.example/laptop" with kinds "needsYou"
    And I send a test notification to "https://push.example/phone"
    Then the test notification answers "ok"
    And only "https://push.example/phone" received "gtd test notification"

  Scenario: a test notification that fails answers with the reason
    Given publishing a notification fails with "push failed for iOS Safari (web.push.apple.com 403)"
    When I start gtd workspace
    And I subscribe the device "https://push.example/phone" with kinds "needsYou"
    And I send a test notification to "https://push.example/phone"
    Then the test notification answers "push failed for iOS Safari (web.push.apple.com 403)"
