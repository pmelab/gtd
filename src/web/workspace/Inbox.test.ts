import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { Inbox } from "./Inbox.js"

const item = (project: string, feed: string, key: string) => ({
  key,
  title: key,
  workflow: "w",
  params: {},
  project,
  feed,
})

describe("Inbox", () => {
  it("renders the items in the order given, across projects and feeds", () => {
    const out = renderToStaticMarkup(
      createElement(Inbox, {
        items: [
          item("portal", "reviews", "first"),
          item("api", "bugs", "second"),
          item("portal", "bugs", "third"),
        ],
        feeds: [
          { feed: "bugs", project: "portal", every: "5m" },
          { feed: "reviews", project: "portal", every: "5m" },
          { feed: "bugs", project: "api", every: "5m" },
        ],
        drives: { inUse: 0 },
        paused: [],
        onPause: () => undefined,
      } as never),
    )
    const at = (t: string) => out.indexOf(`>${t}<`)
    expect(at("first")).toBeGreaterThan(-1)
    expect(at("first")).toBeLessThan(at("second"))
    expect(at("second")).toBeLessThan(at("third"))
  })

  it("renders a job's notices with title, link and reason", () => {
    const out = renderToStaticMarkup(
      createElement(Inbox, {
        items: [],
        feeds: [
          {
            feed: "strays",
            project: "portal",
            every: "5m",
            notices: [
              {
                title: "PROJ-1",
                url: "https://jira.example/PROJ-1",
                reason: "no feed picks it up",
              },
            ],
          },
        ],
        drives: { inUse: 0 },
        paused: [],
        onPause: () => undefined,
      } as never),
    )
    expect(out).toContain('href="https://jira.example/PROJ-1"')
    expect(out).toContain(">PROJ-1<")
    expect(out).toContain(">no feed picks it up<")
  })
})
