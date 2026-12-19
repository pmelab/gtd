import { describe, expect, it } from "vitest"
import type { Notification, NotificationsAdapter } from "../workspace/index.js"
import { notifier } from "./Notify.js"
import type { Store } from "./Store.js"

const setup = () => {
  const published: Notification[] = []
  const notify = notifier({
    adapter: {
      publish: async (n: Notification) => void published.push(n),
    } as unknown as NotificationsAdapter,
    store: { notified: () => [], saveNotified: () => {} } as unknown as Store,
    settings: () => ({}),
    now: () => 1_000,
    log: () => {},
  })
  return { notify, published }
}

describe("notifier.hostOffline", () => {
  it("sends nothing before the workspace's URL is known", () => {
    const { notify, published } = setup()
    notify.hostOffline("mbp", 1)
    expect(published).toEqual([])
  })

  it("pushes the host's running drives with a link to the dashboard's root", () => {
    const { notify, published } = setup()
    notify.begin("https://box.example/gtd", [])
    notify.hostOffline("mbp", 1)
    notify.hostOffline("nuc", 2)
    expect(published).toEqual([
      {
        key: "hostOffline:mbp:1000",
        kind: "notice",
        title: "mbp is offline: 1 drive running",
        body: "Its drives keep running in its rex windows; gtd picks them up when it is back.",
        url: "https://box.example/",
        priority: "high",
      },
      {
        key: "hostOffline:nuc:1000",
        kind: "notice",
        title: "nuc is offline: 2 drives running",
        body: "Its drives keep running in its rex windows; gtd picks them up when it is back.",
        url: "https://box.example/",
        priority: "high",
      },
    ])
  })
})
