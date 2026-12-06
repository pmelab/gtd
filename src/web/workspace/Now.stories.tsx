import type { Meta, StoryObj } from "@storybook/react-vite"
import { expect, fn, userEvent, within } from "storybook/test"
import { viewport } from "../testing/browserContext.js"
import { WorkspaceTrpcTestProvider } from "../testing/TrpcTestProvider.js"
import { token } from "../testing/palette.js"
import { busyNow, fullWorkspace, nothingNeedsYou, workspace } from "./dashboard.fixture.js"
import { Now } from "./Now.js"

const pressed: unknown[] = []

const meta: Meta<typeof Now> = {
  component: Now,
  args: { projects: workspace, onOpen: fn() },
  decorators: [
    (Story) => (
      <WorkspaceTrpcTestProvider
        resolvers={{
          proceed: (input) => {
            pressed.push(input)
          },
          retry: () => {
            throw new Error("HEAD moved since the page loaded; reload and look again")
          },
          projects: () => workspace,
        }}
      >
        <Story />
      </WorkspaceTrpcTestProvider>
    ),
  ],
}

export default meta

type Story = StoryObj<typeof Now>

const statuses = (cards: readonly HTMLElement[]) =>
  cards.map((c) => c.querySelector("[data-status]")?.textContent)

/** Only gates and errors get a card, each opening its detail; working worktrees fold into one row. */
export const ShowsOnlyGatesAndErrors: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const cards = canvas.getAllByTestId("now-card")
    await expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual([
      "api",
      "Portal",
    ])
    await expect(cards.map((c) => within(c).getByTestId("now-entry-title").textContent)).toEqual([
      "broken",
      "plan",
    ])
    await expect(statuses(cards)).toEqual(["error (crashed)", "needs you (question)"])
    const [error, gate] = cards.map((c) => c.querySelector<HTMLElement>("[data-status]")!)
    await expect(getComputedStyle(error!).backgroundColor).toBe(token("destructive"))
    await expect(getComputedStyle(gate!).backgroundColor).toBe(token("primary"))
    const working = canvas.getByTestId("now-working")
    await expect(within(working).getByRole("button", { expanded: false })).toBeVisible()
    await expect(within(working).getByText("1 working")).toBeVisible()
    await userEvent.click(within(working).getByRole("button", { expanded: false }))
    await expect(within(working).getByRole("button", { name: /^api\s*build/ })).toBeVisible()
  },
}

/** The driver's refusal reads as a sentence on the card, its reason kept word for word. */
export const ShowsTheRefusal: Story = {
  play: async ({ canvasElement }) => {
    const refusal = within(canvasElement).getByTestId("refusal")
    await expect(refusal.textContent).toBe(
      "Last press refused. busy: still answering the last question",
    )
  },
}

/** Selecting the refusal text to copy it does not open the detail. */
export const SelectingTextDoesNotOpen: Story = {
  play: async ({ canvasElement, args }) => {
    const refusal = within(canvasElement).getByTestId("refusal")
    window.getSelection()?.selectAllChildren(refusal)
    refusal.click()
    await expect(args.onOpen).not.toHaveBeenCalled()
    window.getSelection()?.removeAllRanges()
  },
}

/** The whole card is one button named by its worktree and status; no Open button. */
export const CardIsTheOnlyControl: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await expect(canvas.queryByRole("button", { name: "Open" })).toBeNull()
    const gate = canvas.getByRole("button", { name: /plan, / })
    gate.focus()
    await userEvent.keyboard("{Enter}")
    await userEvent.keyboard(" ")
    await expect(args.onOpen).toHaveBeenCalledTimes(2)
    await expect(args.onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ worktree: expect.objectContaining({ branch: "plan" }) }),
    )
  },
}

/** Gates and errors carry no press button, on a phone or at desktop width. */
export const NoPressButtonOnACard: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    for (const width of [390, 1280]) {
      await viewport(width, 844)
      await expect(canvas.queryByRole("button", { name: "Proceed" })).toBeNull()
      await expect(canvas.queryByRole("button", { name: "Retry" })).toBeNull()
    }
  },
}

/** A click anywhere on the card opens the detail. */
export const CardBodyOpensTheDetail: Story = {
  play: async ({ canvasElement, args }) => {
    const [, gate] = within(canvasElement).getAllByTestId("now-card")
    await userEvent.click(within(gate!).getByRole("heading"))
    await expect(args.onOpen).toHaveBeenCalledTimes(1)
  },
}

export const NothingNeedsYou: Story = {
  args: { projects: nothingNeedsYou },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("now-empty").textContent).toBe(
      "Nothing needs you.",
    )
  },
}

export const ListsAttentionFromManyProjects: Story = {
  args: { projects: fullWorkspace },
  play: async ({ canvasElement }) => {
    const cards = within(canvasElement).getAllByTestId("now-card")
    await expect(cards).toHaveLength(16)
    await expect(statuses(cards)).toEqual([
      "needs you",
      "needs you (permission)",
      "needs you (question)",
      "needs you",
      "error (stalled)",
      "error (crashed)",
      "error (driver)",
      "error (note)",
      "needs you",
      "needs you (permission)",
      "needs you (question)",
      "needs you",
      "error (stalled)",
      "error (crashed)",
      "error (driver)",
      "error (note)",
    ])
  },
}

/** On a phone a card's actions keep the thumb floor and the page does not scroll sideways. */
export const ActionsKeepTheThumbFloor: Story = {
  play: async ({ canvasElement }) => {
    await viewport(390, 844)
    const card = within(canvasElement).getAllByTestId("now-card")[0]!
    await expect(card.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth,
    )
  },
}

const box = (el: Element) => el.getBoundingClientRect()

/** Status, then project, title and each fact on lines of their own, all starting at one left edge. */
const expectOneColumn = async (entry: HTMLElement, facts: readonly string[]) => {
  const project = within(entry).getByTestId("now-entry-project")
  const title = within(entry).getByTestId("now-entry-title")
  const lines = [project, title, ...facts.map((id) => within(entry).getByTestId(id))]
  for (const [above, below] of lines.slice(0, -1).map((el, i) => [el, lines[i + 1]!] as const)) {
    await expect(box(below).top).toBeGreaterThanOrEqual(box(above).bottom - 1)
  }
  for (const line of lines) await expect(box(line).left).toBe(box(project).left)
  const style = (el: Element) => getComputedStyle(el)
  await expect(Number(style(project).fontWeight)).toBeGreaterThan(Number(style(title).fontWeight))
  await expect(parseFloat(style(project).fontSize)).toBeGreaterThan(
    parseFloat(style(title).fontSize),
  )
}

/**
 * Every entry puts the project first and gives each fact its own line below the title, at phone
 * and desktop width; needs you, working and waiting keep their order.
 */
export const PutsTheProjectFirst: Story = {
  args: { projects: busyNow },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const working = canvas.getByTestId("now-working")
    const waiting = canvas.getByTestId("now-waiting")
    await userEvent.click(within(working).getByRole("button", { expanded: false }))
    await userEvent.click(within(waiting).getByRole("button", { expanded: false }))
    for (const width of [390, 1280]) {
      await viewport(width, 844)
      const [card] = canvas.getAllByTestId("now-card")
      await expect(box(card!.querySelector("[data-status]")!).bottom).toBeLessThanOrEqual(
        box(within(card!).getByRole("heading")).top,
      )
      await expect(within(card!).getByRole("heading").textContent).toBe("Bench - gtd")
      await expectOneColumn(card!, ["now-entry-branch"])
      const [workingRow] = within(working).getAllByRole("listitem")
      await expect(within(workingRow!).getByTestId("now-working-step").textContent).toBe(
        "implement.naive",
      )
      await expectOneColumn(workingRow!, ["now-entry-branch", "now-working-step"])
      const [waitingRow] = within(waiting).getAllByRole("listitem")
      await expect(within(waitingRow!).getByTestId("now-waiting-text").textContent).toBe(
        "waiting 1d 19h",
      )
      await expectOneColumn(waitingRow!, ["now-entry-branch", "now-waiting-text"])
      await expect(box(card!).bottom).toBeLessThan(box(working).top)
      await expect(box(working).bottom).toBeLessThan(box(waiting).top)
      await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
        document.documentElement.clientWidth,
      )
    }
    await viewport(1440, 900)
  },
}
