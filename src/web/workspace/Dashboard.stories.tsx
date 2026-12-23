import type { Meta, StoryObj } from "@storybook/react-vite"
import { expect, userEvent, waitFor, within } from "storybook/test"
import { viewport } from "../testing/browserContext.js"
import { WorkspaceTrpcTestProvider } from "../testing/TrpcTestProvider.js"
import { Dashboard } from "./Dashboard.js"
import { fullInbox, fullWorkspace, waitingRow, workspace } from "./dashboard.fixture.js"

const pressed: unknown[] = []

const inbox = {
  items: [
    {
      feed: "boardReady",
      project: "portal",
      key: "1",
      title: "Add login",
      workflow: "feature",
      params: { issue: "1" },
      tags: ["auth"],
    },
    {
      feed: "boardReady",
      project: "portal",
      key: "2",
      title: "Fix logout",
      workflow: "bugfix",
      params: {},
      message: "gtd start exited 1",
    },
    {
      feed: "reviews",
      project: "api",
      key: "pr-7",
      title: "Review #7",
      url: "https://github.com/acme/api/pull/7",
      workflow: "review",
      params: { pr: "7" },
      message: "2 of 2 drives in use (limits.maxDrives)",
    },
  ],
  drives: { inUse: 2, max: 2 },
  paused: [{ project: "api" }],
  feeds: [
    { feed: "boardReady", project: "portal", every: "5m" },
    {
      feed: "reviews",
      project: "api",
      every: "5m",
      failing: "gh: not logged in",
    },
  ],
}

/** The inbox items with these titles, wherever their feed groups them. */
const itemsTitled = async (
  canvas: ReturnType<typeof within>,
  ...titles: string[]
): Promise<HTMLElement[]> => {
  const items = await canvas.findAllByTestId("inbox-item")
  return titles.map((title) => items.find((i: HTMLElement) => i.textContent.includes(title))!)
}

const meta: Meta<typeof Dashboard> = {
  component: Dashboard,
  decorators: [
    (Story) => (
      <WorkspaceTrpcTestProvider
        resolvers={{
          projects: () => workspace,
          spaces: () => ["mbp", "studio"],
          banners: () => [
            {
              kind: "configError",
              message: "gtd.workspace.ts not reloaded: workspace.x: unknown key",
            },
          ],
          inbox: () => inbox,
          pause: (input) => {
            pressed.push(["pause", input])
          },
          resume: (input) => {
            pressed.push(["resume", input])
          },
        }}
      >
        <Story />
      </WorkspaceTrpcTestProvider>
    ),
  ],
}

export default meta

type Story = StoryObj<typeof Dashboard>

/** The bottom tab bar, once the resize to a phone has reached the dashboard. */
const phoneNav = (canvas: ReturnType<typeof within>) =>
  waitFor(
    () => {
      const nav = canvas.getByRole("navigation", { name: "Views" })
      if (nav.closest("aside") !== null) throw new Error("still the desktop sidebar")
      return nav
    },
    // A loaded machine can take longer than the 1s default to apply the resize.
    { timeout: 5000 },
  )

/** The dashboard opens on Now, counts what needs you, and shows the workspace's banners. */
export const OpensOnNow: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByRole("button", { name: "Now (2)" })).toHaveAttribute(
      "aria-current",
      "true",
    )
    await expect(canvas.getAllByTestId("now-card")).toHaveLength(2)
    await expect(await canvas.findByRole("button", { name: "Inbox" })).toBeInTheDocument()
    await expect(canvas.getByTestId("banner")).toHaveTextContent("Workspace settings not reloaded")
    await expect(canvas.getByTestId("banner-detail").textContent).toBe(
      "gtd.workspace.ts not reloaded: workspace.x: unknown key",
    )
  },
}

/** The phone tab bar is iOS-sized: large icons, and a capsule over the selected tab's icon and label. */
export const PhoneTabBarHasLargeIconsAndCapsule: Story = {
  play: async ({ canvasElement }) => {
    await viewport(360, 800)
    const canvas = within(canvasElement)
    const nav = await phoneNav(canvas)
    const selected = within(nav).getByRole("button", { name: "Now (2)" })
    await expect(selected).toHaveAttribute("aria-current", "true")
    const icon = selected.querySelector("svg")!.getBoundingClientRect()
    await expect(icon.width).toBeGreaterThanOrEqual(26)
    await expect(icon.width).toBeLessThanOrEqual(28)
    const capsule = selected.getBoundingClientRect()
    const label = selected.lastElementChild!.getBoundingClientRect()
    await expect(getComputedStyle(selected).backgroundColor).not.toBe("rgba(0, 0, 0, 0)")
    await expect(capsule.top).toBeLessThanOrEqual(icon.top)
    await expect(capsule.bottom).toBeGreaterThanOrEqual(label.bottom)
    await expect(capsule.height).toBeGreaterThanOrEqual(44)
    await viewport(1440, 900)
  },
}

/** On a phone a worktree's detail is a full screen; Close returns to the view it came from. */
export const DetailIsAFullScreen: Story = {
  play: async ({ canvasElement }) => {
    await viewport(360, 800)
    const canvas = within(canvasElement)
    await userEvent.click(within(await phoneNav(canvas)).getByRole("button", { name: "Projects" }))
    await userEvent.click(canvas.getByText("login"))
    await expect(canvas.getByTestId("detail")).toBeVisible()
    await expect(canvas.queryByTestId("project")).not.toBeInTheDocument()
    await expect(canvas.queryByRole("navigation", { name: "Views" })).not.toBeInTheDocument()
    await userEvent.click(canvas.getByRole("button", { name: "Close" }))
    await waitFor(() => expect(canvas.getAllByTestId("project")).toHaveLength(2))
  },
}

/** A click on the selected gated worktree brings its detail back to Gate, on desktop and phone. */
export const ClickingAGatedWorktreeShowsItsGate: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const tab = () => canvas.getByRole("tab", { selected: true }).textContent
    await viewport(1440, 900)
    await userEvent.click(await canvas.findByRole("button", { name: /^Now/ }))
    const card = async () =>
      (await canvas.findAllByTestId("now-card")).find((c) => c.textContent?.includes("plan"))!
    await userEvent.click(await card())
    await expect(tab()).toBe("Gate")
    await userEvent.click(canvas.getByRole("tab", { name: "Actions" }))
    await userEvent.click(await card())
    await expect(tab()).toBe("Gate")
    await userEvent.click(canvas.getByRole("tab", { name: "Retrospective" }))
    await userEvent.click(await card())
    await expect(tab()).toBe("Gate")
  },
}

/** AC-1 on a phone. */
export const ClickingAGatedWorktreeShowsItsGateOnAPhone: Story = {
  play: async ({ canvasElement }) => {
    await viewport(360, 800)
    const canvas = within(canvasElement)
    window.history.replaceState(null, "", window.location.pathname)
    window.dispatchEvent(new PopStateEvent("popstate"))
    // The resize swaps the layout and remounts the cards, so look the card up
    // again on each try instead of clicking one the swap detached.
    await waitFor(async () => {
      const card = canvas.getAllByTestId("now-card").find((c) => c.textContent?.includes("plan"))!
      await userEvent.click(card)
      await expect(canvas.getByRole("tab", { selected: true }).textContent).toBe("Gate")
    })
  },
}

/** Crossing 1024 px with a detail open keeps that detail mounted, so its local state survives. */
export const ResizingKeepsTheOpenDetail: Story = {
  play: async ({ canvasElement }) => {
    await viewport(1440, 900)
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: "Projects" }))
    await userEvent.click(canvas.getByText("login"))
    const detail = canvas.getByTestId("detail")
    await viewport(360, 800)
    await waitFor(() => expect(canvas.queryByTestId("project")).not.toBeInTheDocument())
    await expect(canvas.getByTestId("detail")).toBe(detail)
    await viewport(1440, 900)
    await waitFor(() => expect(canvas.getAllByTestId("project")).toHaveLength(2))
    await expect(canvas.getByTestId("detail")).toBe(detail)
  },
}

/** From 1024 px a collapsed rail replaces the tabs; a worktree replaces the list at full width and Close brings the list back. */
export const DesktopShowsListOrDetail: Story = {
  play: async ({ canvasElement }) => {
    await viewport(1440, 900)
    const canvas = within(canvasElement)
    const nav = await canvas.findByRole("navigation", { name: "Views" })
    await expect(getComputedStyle(nav).flexDirection).toBe("column")
    await expect(nav.closest("aside")!.getBoundingClientRect().width).toBeLessThan(80)
    await expect(canvas.queryByTestId("detail-placeholder")).not.toBeInTheDocument()
    await userEvent.click(canvas.getByRole("button", { name: "Projects" }))
    await userEvent.click(canvas.getByText("login"))
    await expect(canvas.getByTestId("detail")).toBeVisible()
    await expect(
      canvas.queryAllByTestId("project").filter((p) => p.checkVisibility()),
    ).toHaveLength(0)
    await userEvent.click(canvas.getByRole("button", { name: "Close" }))
    await waitFor(() => expect(canvas.getAllByTestId("project")[0]).toBeVisible())
    await expect(canvas.queryByTestId("detail")).not.toBeInTheDocument()
    await expect(document.documentElement.scrollWidth <= document.documentElement.clientWidth).toBe(
      true,
    )
  },
}

/** Back returns to the list at the scroll position it had. */
export const DesktopBackKeepsTheListScroll: Story = {
  play: async ({ canvasElement }) => {
    await viewport(1440, 300)
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: "Projects" }))
    const scroller = canvas.getAllByTestId("project")[0]!.closest<HTMLElement>(".overflow-y-auto")!
    scroller.scrollTop = 40
    const top = scroller.scrollTop
    // A plain click: userEvent would scroll the row into view first.
    canvas.getByText("login").click()
    await canvas.findByTestId("detail")
    await userEvent.click(canvas.getByRole("button", { name: "Close" }))
    await waitFor(() => expect(scroller.scrollTop).toBe(top))
  },
}

/** The collapsed rail shows icons with counts and the title as a tooltip; the toggle expands it to titles and back. */
export const RailCollapsesAndExpands: Story = {
  play: async ({ canvasElement }) => {
    window.localStorage.removeItem("gtd.rail.expanded")
    await viewport(1440, 900)
    const canvas = within(canvasElement)
    const now = await canvas.findByRole("button", { name: "Now (2)" })
    await expect(now).toHaveTextContent("2")
    await expect(within(now).getByRole("tooltip", { hidden: true })).toHaveTextContent("Now")
    await expect(canvas.queryByText("Collapse sidebar")).not.toBeInTheDocument()
    const toggle = canvas.getByTestId("rail-toggle")
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    const rail = now.closest("aside")!
    const collapsedMark = within(rail).getByRole("img", { name: "gtd" })
    await expect(collapsedMark.getBoundingClientRect().width).toBe(40)
    await expect(rail.querySelectorAll("svg[viewBox='0 0 64 64']")).toHaveLength(0)
    await userEvent.click(toggle)
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    const expandedMark = within(rail).getByRole("img", { name: "gtd" })
    await expect(expandedMark.getBoundingClientRect().height).toBe(36)
    await expect(rail.querySelectorAll("svg[viewBox='0 0 64 64']")).toHaveLength(0)
    await expect(within(now.closest("aside")!).getByText("Projects")).toBeVisible()
    await expect(now.closest("aside")!.getBoundingClientRect().width).toBeGreaterThan(160)
    await userEvent.click(toggle)
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    window.localStorage.removeItem("gtd.rail.expanded")
  },
}

/** A worktree's address opens its detail. */
export const DesktopOpensAWorktreeFromItsAddress: Story = {
  play: async ({ canvasElement }) => {
    await viewport(1440, 900)
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: "Projects" }))
    await userEvent.click(canvas.getByText("login"))
    await canvas.findByTestId("detail")
    window.dispatchEvent(new PopStateEvent("popstate"))
    await expect(window.location.search).toContain("worktree=")
    await expect(canvas.getByTestId("detail")).toBeVisible()
  },
}

/** A project a person collapsed stays collapsed after a worktree's detail opens and closes. */
export const KeepsProjectTogglesAcrossADetail: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: "Projects" }))
    const api = () => canvas.getByRole("region", { name: "api" })
    await expect(within(api()).getAllByTestId("worktree-row").length).toBeGreaterThan(0)
    await userEvent.click(within(api()).getByRole("button", { name: /api/ }))
    await expect(within(api()).queryAllByTestId("worktree-row")).toHaveLength(0)
    await userEvent.click(canvas.getByText("login"))
    await userEvent.click(await canvas.findByRole("button", { name: "Close" }))
    await waitFor(() => expect(canvas.getAllByTestId("project")).toHaveLength(2))
    await expect(within(api()).queryAllByTestId("worktree-row")).toHaveLength(0)
  },
}

/** Each screen has its own address, and a switch adds a history entry. */
export const ViewsHaveAddresses: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: /^Inbox/ }))
    await expect(window.location.search).toBe("?view=inbox")
    await userEvent.click(canvas.getByRole("button", { name: "Projects" }))
    await expect(window.location.search).toBe("?view=projects")
  },
}

/** The Inbox lists what no worktree claims, each with its workflow, and reports failing feeds. */
export const InboxListsUnclaimedItems: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: /^Inbox/ }))
    const [first, second] = await itemsTitled(canvas, "Add login", "Fix logout")
    await expect(within(first!).getByTestId("inbox-workflow").textContent).toBe("feature")
    await expect(within(first!).getByTestId("inbox-source").textContent).toMatch(/^portal\//)
    await expect(within(second!).getByTestId("inbox-message").textContent).toBe(
      "gtd start exited 1",
    )
    await expect(within(first!).queryByRole("button")).not.toBeInTheDocument()
    const feedFailing = canvas.getByTestId("feed-failing")
    await expect(feedFailing.textContent).toBe("gh: not logged in")
    await expect(feedFailing.parentElement).toHaveTextContent("Feed check failed")
  },
}

/** The Inbox shows the drives in use out of maxDrives, and why a queued item waits. */
export const InboxSaysWhyAnItemWaits: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: /^Inbox/ }))
    await expect((await canvas.findByTestId("drives")).textContent).toBe("2 of 2 drives in use")
    const [queued] = await itemsTitled(canvas, "Review #7")
    await expect(within(queued!).getByTestId("inbox-reason").textContent).toBe(
      "2 of 2 drives in use — the workspace limit",
    )
    await expect(within(queued!).getByTestId("inbox-message").textContent).toBe(
      "2 of 2 drives in use (limits.maxDrives)",
    )
    await expect(within(queued!).queryByRole("button")).not.toBeInTheDocument()
  },
}

/** An inbox title with a URL is underlined: in the light theme the link colour equals the text colour. */
export const InboxTitleLinkIsUnderlined: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: /^Inbox/ }))
    const link = await canvas.findByRole("link", { name: "Review #7" })
    await expect(getComputedStyle(link).textDecorationLine).toBe("underline")
  },
}

/** A supervisor that cannot be reached is said so, never a blank page. */
export const UnreachableSupervisor: Story = {
  decorators: [
    (Story) => (
      <WorkspaceTrpcTestProvider
        resolvers={{
          projects: () => {
            throw new Error("connection refused")
          },
          banners: () => [],
        }}
      >
        <Story />
      </WorkspaceTrpcTestProvider>
    ),
  ],
  play: async ({ canvasElement }) => {
    const notice = await within(canvasElement).findByTestId("dashboard-error")
    await expect(notice.textContent).toBe("Cannot reach the workspace")
    await within(canvasElement).findByTestId("dashboard-retry")
    await expect(within(canvasElement).getByRole("alert").textContent).toContain(
      "Check that gtd workspace is running, then retry.",
    )
  },
}

/** An inbox the supervisor cannot read says why, never "Loading…" for good. */
export const InboxThatCannotBeRead: Story = {
  decorators: [
    (Story) => (
      <WorkspaceTrpcTestProvider
        resolvers={{
          projects: () => workspace,
          banners: () => [],
          inbox: () => {
            throw new Error("the supervisor is restarting")
          },
        }}
      >
        <Story />
      </WorkspaceTrpcTestProvider>
    ),
  ],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: /^Inbox/ }))
    await expect((await canvas.findByTestId("inbox-error")).textContent).toBe(
      "Could not read the inbox: the supervisor is restarting",
    )
  },
}

/** A Pause the supervisor turns down shows why beside the control that sent it. */
export const InboxShowsFailedPause: Story = {
  decorators: [
    (Story) => (
      <WorkspaceTrpcTestProvider
        resolvers={{
          projects: () => workspace,
          banners: () => [],
          inbox: () => inbox,
          pause: () => {
            throw new Error("no feed boardReady in portal")
          },
        }}
      >
        <Story />
      </WorkspaceTrpcTestProvider>
    ),
  ],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: /^Inbox/ }))
    const scopes = canvas.getAllByTestId("pause-scope")
    await userEvent.click(within(scopes[4]!).getByRole("button", { name: "Pause" }))
    await expect((await canvas.findByTestId("pause-error")).textContent).toBe(
      "no feed boardReady in portal",
    )
  },
}

/** The Inbox pauses and resumes dispatch in the workspace, a project or a feed. */
export const InboxPausesDispatch: Story = {
  play: async ({ canvasElement }) => {
    pressed.length = 0
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: /^Inbox/ }))
    const scopes = await canvas.findAllByTestId("pause-scope")
    await expect(scopes.map((scope) => scope.firstChild?.textContent)).toEqual([
      "workspace · dispatching",
      "api · paused",
      "feed reviews · dispatching",
      "portal · dispatching",
      "feed boardReady · dispatching",
    ])
    await userEvent.click(within(scopes[1]!).getByRole("button", { name: "Resume" }))
    await userEvent.click(within(scopes[4]!).getByRole("button", { name: "Pause" }))
    await waitFor(() =>
      expect(pressed).toEqual([
        ["resume", { project: "api" }],
        ["pause", { project: "portal", feed: "boardReady" }],
      ]),
    )
  },
}

export const InboxGroupsItemsByProject: Story = {
  decorators: [
    (Story) => (
      <WorkspaceTrpcTestProvider
        resolvers={{
          projects: () => fullWorkspace,
          banners: () => [],
          inbox: () => fullInbox,
        }}
      >
        <Story />
      </WorkspaceTrpcTestProvider>
    ),
  ],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: /^Inbox/ }))
    const items = await canvas.findAllByTestId("inbox-item")
    await expect(items).toHaveLength(4)
    for (const project of ["shop", "blog", "docs"]) {
      await expect(canvas.getByRole("region", { name: project })).toBeInTheDocument()
    }
  },
}

const setInsets = (top: number, bottom: number): void => {
  document.documentElement.style.setProperty("--safe-top", `${top}px`)
  document.documentElement.style.setProperty("--safe-bottom", `${bottom}px`)
}
const clearInsets = (): void => {
  document.documentElement.style.removeProperty("--safe-top")
  document.documentElement.style.removeProperty("--safe-bottom")
}

/** On a phone the views sit in a bottom bar as wide as the screen, under a top bar naming the view. */
export const PhoneHasATopBarAndBottomTabs: Story = {
  play: async ({ canvasElement }) => {
    await viewport(360, 800)
    const canvas = within(canvasElement)
    const nav = await phoneNav(canvas)
    await userEvent.click(within(nav).getByRole("button", { name: /^Now/ }))
    await expect(canvas.getByRole("heading", { level: 1 }).textContent).toBe("Now")
    const box = nav.getBoundingClientRect()
    await expect([box.left, box.right, box.bottom]).toEqual([
      0,
      document.documentElement.clientWidth,
      window.innerHeight,
    ])
    for (const tab of within(nav).getAllByRole("button")) {
      const { width, height } = tab.getBoundingClientRect()
      await expect(width).toBeGreaterThanOrEqual(44)
      await expect(height).toBeGreaterThanOrEqual(56)
    }
    await userEvent.click(canvas.getByRole("button", { name: "Projects" }))
    await expect(canvas.getByRole("heading", { level: 1 }).textContent).toBe("Projects")
  },
}

/** Under a notch and a home indicator the tabs keep their height, the bar grows, the title clears the top and the last row clears the bar. */
export const PhoneClearsTheInsets: Story = {
  play: async ({ canvasElement }) => {
    await viewport(360, 800)
    setInsets(59, 34)
    try {
      const canvas = within(canvasElement)
      const nav = await phoneNav(canvas)
      for (const tab of within(nav).getAllByRole("button")) {
        const { width, height } = tab.getBoundingClientRect()
        await expect(width).toBeGreaterThanOrEqual(44)
        await expect(height).toBeGreaterThanOrEqual(56)
        await expect(nav.getBoundingClientRect().bottom - tab.getBoundingClientRect().bottom).toBe(
          34,
        )
      }
      const title = canvas.getByRole("heading", { level: 1 })
      await expect(title.getBoundingClientRect().top).toBeGreaterThanOrEqual(59)
      window.scrollTo(0, document.documentElement.scrollHeight)
      const rows = canvasElement.querySelectorAll("main li, main section")
      const last = rows[rows.length - 1]!
      await waitFor(() =>
        expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          nav.getBoundingClientRect().top,
        ),
      )
    } finally {
      clearInsets()
    }
  },
}

/** Lines of `el`'s text, from its height and line height. */
const lines = (el: HTMLElement) =>
  Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))

/** A waiting row gives its title the width, the time waited on its own line below the branch; three lines at most on a desktop, no sideways scroll on a phone. */
export const WaitingRowIsReadable: Story = {
  decorators: [
    (Story) => (
      <WorkspaceTrpcTestProvider
        resolvers={{
          projects: () => waitingRow,
          banners: () => [],
          inbox: () => inbox,
        }}
      >
        <Story />
      </WorkspaceTrpcTestProvider>
    ),
  ],
  play: async ({ canvasElement }) => {
    await viewport(1400, 900)
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: /^Now/ }))
    await userEvent.click(await canvas.findByRole("button", { name: /1 waiting/ }))
    const title = await canvas.findByTestId("now-entry-title")
    const branch = canvas.getByTestId("now-entry-branch")
    const wait = canvas.getByTestId("now-waiting-text")
    await expect(wait.textContent).toBe("waiting 19h 54m")
    await expect(wait.title).toBe(
      "signals — review_requested, merged, closed, review_unrequested — waiting 19h 54m",
    )
    await expect(lines(title)).toBeLessThanOrEqual(2)
    await expect(lines(branch)).toBe(1)
    await expect(lines(wait)).toBe(1)
    await expect(wait.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      branch.getBoundingClientRect().bottom,
    )
    await expect(wait.getBoundingClientRect().left).toBe(branch.getBoundingClientRect().left)

    await viewport(360, 800)
    await phoneNav(canvas)
    await userEvent.click(await canvas.findByRole("button", { name: /1 waiting/, expanded: false }))
    const phoneBranch = await canvas.findByTestId("now-entry-branch")
    await expect(lines(phoneBranch)).toBe(1)
    await expect(getComputedStyle(phoneBranch).textOverflow).toBe("ellipsis")
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth,
    )
    await viewport(1440, 900)
  },
}

/** A running process's workflow shows beside its title in the lists and in the detail's header; an idle worktree shows none. */
export const WorktreesNameTheirWorkflow: Story = {
  play: async ({ canvasElement }) => {
    await viewport(1440, 900)
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole("button", { name: "Projects" }))
    const badges = (await canvas.findAllByTestId("worktree-row")).map((row) => [
      row.querySelector(".font-semibold")!.textContent,
      within(row).queryByTestId("workflow-badge")?.textContent ?? "",
    ])
    await expect(badges).toEqual([
      ["main", ""],
      ["broken", ""],
      ["build", "build"],
      ["main", ""],
      ["plan", "Lean"],
      ["login", ""],
    ])
    await userEvent.click(canvas.getByRole("button", { name: /^Now/ }))
    const card = (await canvas.findAllByTestId("now-card")).find((c) =>
      c.textContent.includes("plan"),
    )!
    await expect(within(card).getByTestId("workflow-badge").textContent).toBe("Lean")
    await userEvent.click(card)
    const header = canvas.getByTestId("detail").querySelector("header")!
    await expect(within(header).getByTestId("workflow-badge").textContent).toBe("Lean")
  },
}

const filterSelect = (canvas: ReturnType<typeof within>, dimension: string) =>
  canvas
    .getAllByTestId("filter-select")
    .find((s: HTMLElement) => s.dataset.dimension === dimension) as HTMLSelectElement

/** The values of one select, as `[value, count]`, without "All …". */
const options = (canvas: ReturnType<typeof within>, dimension: string) =>
  [...filterSelect(canvas, dimension).options]
    .filter((o) => o.value !== "" && !o.disabled)
    .map((o): [string, number] => [o.value, Number(/\((\d+)\)$/.exec(o.text)?.[1])])

const optionText = (canvas: ReturnType<typeof within>, dimension: string, value: string) =>
  [...filterSelect(canvas, dimension).options].find((o) => o.value === value)?.text

/** Picks a value in one select; `""` picks "All …". */
const pick = (canvas: ReturnType<typeof within>, dimension: string, value: string) =>
  userEvent.selectOptions(filterSelect(canvas, dimension), value)

const resetAddress = () => {
  window.history.replaceState(null, "", "/")
  window.dispatchEvent(new PopStateEvent("popstate"))
}

/** Projects on a desktop, from an address without a filter. */
const openProjects = async (canvasElement: HTMLElement) => {
  await viewport(1440, 900)
  resetAddress()
  const canvas = within(canvasElement)
  await userEvent.click(await canvas.findByRole("button", { name: "Projects" }))
  return canvas
}

const nowTitles = (canvas: ReturnType<typeof within>) =>
  canvas
    .queryAllByTestId("now-card")
    .map((c: HTMLElement) => within(c).getByTestId("now-entry-title").textContent)

const rowTitles = (canvas: ReturnType<typeof within>) =>
  canvas
    .queryAllByTestId("worktree-row")
    .map((r: HTMLElement) => r.querySelector(".font-semibold")!.textContent)

/** Each select narrows Now; a count says how many worktrees the value matches under the other selects; one tap clears. */
export const SelectsFilterNow: Story = {
  play: async ({ canvasElement }) => {
    await viewport(1440, 900)
    resetAddress()
    const canvas = within(canvasElement)
    await canvas.findAllByTestId("now-card")
    await expect(options(canvas, "project")).toEqual([
      ["api", 3],
      ["portal", 3],
    ])
    await expect(options(canvas, "workflow")).toEqual([
      ["build", 1],
      ["lean", 1],
      ["none", 4],
    ])
    await expect(options(canvas, "kind")).toEqual([
      ["own", 1],
      ["planning", 1],
      ["none", 4],
    ])
    await expect(optionText(canvas, "project", "")).toBe("All projects")
    await expect(optionText(canvas, "project", "portal")).toBe("Portal (3)")
    await expect(optionText(canvas, "workflow", "lean")).toBe("Lean (1)")
    await expect(canvas.getByRole("combobox", { name: "Kind" })).toBe(filterSelect(canvas, "kind"))

    await pick(canvas, "project", "portal")
    await expect(nowTitles(canvas)).toEqual(["plan"])
    await expect(options(canvas, "kind")).toEqual([
      ["own", 0],
      ["planning", 1],
      ["none", 2],
    ])
    await userEvent.click(canvas.getByTestId("filter-clear"))
    await expect(nowTitles(canvas)).toEqual(["broken", "plan"])
    await expect(filterSelect(canvas, "project").value).toBe("")
    await expect(canvas.queryByTestId("filter-clear")).toBeNull()

    await pick(canvas, "workflow", "lean")
    await expect(nowTitles(canvas)).toEqual(["plan"])
    await pick(canvas, "workflow", "")
    await expect(canvas.queryByTestId("filter-clear")).toBeNull()

    await pick(canvas, "kind", "none")
    await expect(nowTitles(canvas)).toEqual(["broken"])
    resetAddress()
  },
}

/** The same selects narrow Projects: one value per select, all selects together; "none" matches the idle worktrees. */
export const SelectsFilterProjects: Story = {
  play: async ({ canvasElement }) => {
    const canvas = await openProjects(canvasElement)
    await pick(canvas, "workflow", "none")
    await expect(rowTitles(canvas)).toEqual(["main", "broken", "main", "login"])
    await pick(canvas, "project", "api")
    await expect(rowTitles(canvas)).toEqual(["main", "broken"])
    await expect(canvas.getAllByTestId("project")).toHaveLength(1)
    await userEvent.click(canvas.getByTestId("filter-clear"))

    await pick(canvas, "kind", "own")
    await expect(rowTitles(canvas)).toEqual(["build"])
    await pick(canvas, "kind", "planning")
    await expect(rowTitles(canvas)).toEqual(["plan"])
    await pick(canvas, "project", "portal")
    await expect(rowTitles(canvas)).toEqual(["plan"])
    await pick(canvas, "workflow", "lean")
    await expect(rowTitles(canvas)).toEqual(["plan"])
    await expect(options(canvas, "project")).toEqual([
      ["api", 0],
      ["portal", 1],
    ])
    await expect(filterSelect(canvas, "project").value).toBe("portal")
    resetAddress()
  },
}

/** Every configured space is an option; one narrows to its projects' worktrees and combines with the other selects. */
export const SelectsFilterBySpace: Story = {
  play: async ({ canvasElement }) => {
    const canvas = await openProjects(canvasElement)
    await expect(options(canvas, "space")).toEqual([
      ["mbp", 3],
      ["studio", 0],
      ["none", 3],
    ])
    await pick(canvas, "space", "mbp")
    await expect(rowTitles(canvas)).toEqual(["main", "plan", "login"])
    await expect(window.location.search).toBe("?view=projects&space=mbp")
    await pick(canvas, "workflow", "lean")
    await expect(rowTitles(canvas)).toEqual(["plan"])
    await pick(canvas, "workflow", "")
    await pick(canvas, "project", "api")
    await expect(rowTitles(canvas)).toEqual([])
    await pick(canvas, "space", "none")
    await expect(rowTitles(canvas)).toEqual(["main", "broken", "build"])
    resetAddress()
  },
}

/** The filter is in the address, so a bookmark or a reload shows the same filtered view; several values of one dimension still filter. */
export const FilterLivesInTheAddress: Story = {
  play: async ({ canvasElement }) => {
    const canvas = await openProjects(canvasElement)
    await pick(canvas, "project", "portal")
    await pick(canvas, "kind", "planning")
    await expect(window.location.search).toBe("?view=projects&project=portal&kind=planning")
    await userEvent.click(canvas.getByRole("button", { name: /^Now/ }))
    await expect(window.location.search).toBe("?project=portal&kind=planning")

    resetAddress()
    await waitFor(() => expect(canvas.queryByTestId("filter-clear")).toBeNull())
    window.history.replaceState(null, "", "/?view=projects&workflow=build&kind=own")
    window.dispatchEvent(new PopStateEvent("popstate"))
    await waitFor(() => expect(rowTitles(canvas)).toEqual(["build"]))
    await expect(filterSelect(canvas, "workflow").value).toBe("build")
    await expect(filterSelect(canvas, "kind").value).toBe("own")

    window.history.replaceState(null, "", "/?view=projects&kind=own&kind=planning")
    window.dispatchEvent(new PopStateEvent("popstate"))
    await waitFor(() => expect(rowTitles(canvas)).toEqual(["build", "plan"]))
    await expect(filterSelect(canvas, "kind").selectedOptions[0]?.text).toBe("2 selected")
    await pick(canvas, "kind", "planning")
    await expect(window.location.search).toBe("?view=projects&kind=planning")
    resetAddress()
  },
}

/** The width of a text in a select's own font. */
const textWidth = (select: HTMLSelectElement, text: string) => {
  const context = document.createElement("canvas").getContext("2d")!
  context.font = getComputedStyle(select).font
  return context.measureText(text).width
}

/** The room a select leaves for its text, between its padding. */
const textRoom = (select: HTMLSelectElement) => {
  const style = getComputedStyle(select)
  return select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
}

/** On a phone each select gets its own row at the bar's full width and shows its whole value; "Clear filters" follows below. */
export const FilterBarStacksOnAPhone: Story = {
  play: async ({ canvasElement }) => {
    await viewport(375, 800)
    resetAddress()
    const canvas = within(canvasElement)
    await canvas.findAllByTestId("filter-select")
    await pick(canvas, "kind", "none")
    const bar = canvas.getByTestId("filter-bar")
    const selects = canvas.getAllByTestId("filter-select") as HTMLSelectElement[]
    const tops = selects.map((s) => Math.round(s.getBoundingClientRect().top))
    await expect(new Set(tops).size).toBe(selects.length)
    const clear = canvas.getByTestId("filter-clear")
    await expect(clear.getBoundingClientRect().top).toBeGreaterThan(Math.max(...tops))
    for (const select of selects) {
      await expect(select.getBoundingClientRect().width).toBe(bar.getBoundingClientRect().width)
      await expect(select.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
      await expect(textRoom(select)).toBeGreaterThanOrEqual(
        textWidth(select, select.selectedOptions[0]!.text),
      )
    }
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth,
    )
    resetAddress()
    await viewport(1440, 900)
  },
}

/** On a desktop the selects share one row, each as wide as its longest option, so the arrow sits next to the value. */
export const FilterSelectsFitTheirValueOnADesktop: Story = {
  play: async ({ canvasElement }) => {
    await viewport(1440, 900)
    resetAddress()
    const canvas = within(canvasElement)
    await canvas.findAllByTestId("filter-select")
    const selects = canvas.getAllByTestId("filter-select") as HTMLSelectElement[]
    const tops = selects.map((s) => Math.round(s.getBoundingClientRect().top))
    await expect(new Set(tops).size).toBe(1)
    for (const select of selects) {
      await expect(select.dataset.slot).toBe("native-select")
      const longest = Math.max(...[...select.options].map((o) => textWidth(select, o.text)))
      await expect(textRoom(select)).toBeGreaterThanOrEqual(longest)
      await expect(textRoom(select)).toBeLessThanOrEqual(Math.max(longest + 32, 128))
    }
  },
}

/** The detail names the workflow's kind beside its badge. */
export const DetailNamesTheWorkflowKind: Story = {
  play: async ({ canvasElement }) => {
    const canvas = await openProjects(canvasElement)
    await userEvent.click(canvas.getByText("plan"))
    await expect(await canvas.findByTestId("detail-workflow-kind")).toHaveTextContent("planning")
    resetAddress()
  },
}

/** A project on an offline space keeps its last known worktrees, each marked offline, under the space's banner. */
export const ShowsAnOfflineSpace: Story = {
  decorators: [
    (Story) => (
      <WorkspaceTrpcTestProvider
        resolvers={{
          projects: () =>
            workspace.map((project) =>
              project.id === "portal" ? { ...project, offline: "mbp" } : project,
            ),
          banners: () => [
            {
              kind: "spaceOffline",
              message: "space mbp is offline: ssh me@mbp gtd workspace serve does not answer",
            },
          ],
          inbox: () => inbox,
        }}
      >
        <Story />
      </WorkspaceTrpcTestProvider>
    ),
  ],
  play: async ({ canvasElement }) => {
    const canvas = await openProjects(canvasElement)
    await canvas.findByText("space mbp is offline: ssh me@mbp gtd workspace serve does not answer")
    const [api, portal] = canvas.getAllByTestId("project")
    await expect(within(api!).queryByTestId("offline")).not.toBeInTheDocument()
    const portalView = within(portal!)
    await expect(portalView.getAllByTestId("offline").map((b) => b.title)).toEqual(
      Array(4).fill("space mbp is offline"),
    )
    await expect(portalView.getAllByTestId("worktree-row").map((r) => r.textContent)).toEqual([
      expect.stringContaining("main"),
      expect.stringContaining("plan"),
      expect.stringContaining("login"),
    ])
    resetAddress()
  },
}
