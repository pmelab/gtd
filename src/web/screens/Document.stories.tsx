import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { expect, fireEvent, waitFor, within } from "storybook/test"
import { applySteeringEdits, widgetFormat, type SteeringAnchor } from "../../steering/index.js"
import { viewport } from "../testing/browserContext.js"
import { TrpcTestProvider } from "../testing/TrpcTestProvider.js"
import { Document, DocumentView } from "./Document.js"

const meta: Meta<typeof DocumentView> = {
  component: DocumentView,
  parameters: { layout: "fullscreen" },
  // A hunk's diff is fetched on demand.
  decorators: [
    (Story) => (
      <TrpcTestProvider resolvers={{ diff: () => ({ kind: "no-changes" }) }}>
        <Story />
      </TrpcTestProvider>
    ),
  ],
}

export default meta

type Story = StoryObj<typeof DocumentView>

const PLAN = [
  "# Plan",
  "",
  "The API has no limit today.",
  "",
  "## 🔘 Where is the counter stored?",
  "",
  "Redis is already deployed.",
  "",
  "- [ ] Redis",
  "- [ ] Memory",
  "- [ ] ✏️",
  "",
  "## ☑️ Which endpoints?",
  "",
  "- [x] /search",
  "- [ ] /upload",
  "",
  "## 🔍 Middleware",
  "",
  "- [ ] ./src/limit.ts#1-40",
  "",
  "## ❔ Ship behind a flag?",
  "",
  "- [ ] Yes",
  "",
].join("\n")

export const RendersEveryWidgetKindInFileOrder: Story = {
  args: {
    filePath: ".gtd/PLAN.md",
    isLoading: false,
    view: widgetFormat.view(PLAN),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText("The API has no limit today.")).toBeInTheDocument()
    const kinds = canvas
      .getAllByTestId(/^widget-(single-select|multi-select|review-checklist|boolean)$/)
      .map((el) => el.dataset.testid)
    await expect(kinds).toEqual([
      "widget-single-select",
      "widget-multi-select",
      "widget-review-checklist",
      "widget-boolean",
    ])
    const select = within(canvas.getByTestId("widget-single-select"))
    await expect(select.getAllByRole("radio")).toHaveLength(3)
    await expect(select.getByText("Redis is already deployed.")).toBeInTheDocument()
    await expect(select.getByTestId("widget-required")).toBeInTheDocument()
    const multi = within(canvas.getByTestId("widget-multi-select"))
    await expect(multi.getAllByRole("checkbox")[0]).toBeChecked()
    const checklist = within(canvas.getByTestId("widget-review-checklist"))
    await expect(checklist.getAllByTestId("widget-hunk")).toHaveLength(1)
  },
}

const recording = (calls: unknown[]) => ({
  readSteeringFile: () => ({
    ok: true,
    content: PLAN,
    headSha: "abc123",
    contentHash: "deadbeef",
    view: widgetFormat.view(PLAN),
  }),
  setValue: (input: unknown) => {
    calls.push(input)
    return { ok: true, contentHash: "deadbeef2" }
  },
  setValues: (input: unknown) => {
    for (const value of (input as { values: unknown[] }).values) calls.push(value)
    return { ok: true, contentHash: "deadbeef2" }
  },
})

const MANY = [
  "# Plan",
  "",
  "## ☑️ Which endpoints?",
  "",
  ...[1, 2, 3, 4, 5, 6].map((n) => `- [ ] /e${n}`),
  "",
].join("\n")

export const TickingManyBoxesBatchesTheWritesAndRefetchesOnce: StoryObj<typeof Document> = {
  render: (args) => {
    const probe = { batches: [] as number[], reads: 0 }
    ;(globalThis as { __probe?: typeof probe }).__probe = probe
    return (
      <TrpcTestProvider
        resolvers={{
          readSteeringFile: () => {
            probe.reads++
            return {
              ok: true,
              content: MANY,
              headSha: "abc123",
              contentHash: "deadbeef",
              view: widgetFormat.view(MANY),
            }
          },
          setValues: (input: unknown) => {
            probe.batches.push((input as { values: unknown[] }).values.length)
            return { ok: true, contentHash: "deadbeef2" }
          },
        }}
      >
        <Document {...args} />
      </TrpcTestProvider>
    )
  },
  args: { filePath: ".gtd/PLAN.md" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() => expect(canvas.getByTestId("widget-multi-select")).toBeInTheDocument())
    const boxes = within(canvas.getByTestId("widget-multi-select")).getAllByRole("checkbox")
    for (const box of boxes) await fireEvent.click(box)
    const probe = (globalThis as unknown as { __probe: { batches: number[]; reads: number } })
      .__probe
    // The first tick leaves alone; the ticks queued behind it leave together.
    await waitFor(() => expect(probe.batches.reduce((a, b) => a + b, 0)).toBe(boxes.length))
    await waitFor(() => expect(probe.reads).toBe(2))
    await expect(probe.batches.length).toBeLessThan(boxes.length)
  },
}

export const PickingAnOptionWritesItsAnchor: StoryObj<typeof Document> = {
  render: (args) => (
    <TrpcTestProvider resolvers={recording([])}>
      <Document {...args} />
    </TrpcTestProvider>
  ),
  args: { filePath: ".gtd/PLAN.md" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() => expect(canvas.getByTestId("widget-single-select")).toBeInTheDocument())
    const select = within(canvas.getByTestId("widget-single-select"))
    const memory = select.getAllByRole("radio")[1]!
    await fireEvent.click(memory)
    await waitFor(() => expect(memory).toBeChecked())
    await expect(select.getAllByRole("radio")[0]).not.toBeChecked()
  },
}

export const ACustomAnswerSavesItsText: StoryObj<typeof Document> = {
  render: (args) => (
    <TrpcTestProvider resolvers={recording([])}>
      <Document {...args} />
    </TrpcTestProvider>
  ),
  args: { filePath: ".gtd/PLAN.md" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() => expect(canvas.getByTestId("widget-custom")).toBeInTheDocument())
    const custom = within(canvas.getByTestId("widget-custom"))
    await expect(custom.queryByTestId("widget-custom-save")).toBeNull()
    await fireEvent.change(custom.getByRole("textbox"), {
      target: { value: "Postgres" },
    })
    await waitFor(() => expect(custom.getByRole("radio")).toBeChecked())
    await fireEvent.change(custom.getByRole("textbox"), {
      target: { value: "" },
    })
    await waitFor(() => expect(custom.getByRole("radio")).not.toBeChecked())
  },
}

const Leavable = ({ filePath }: { readonly filePath: string }) => {
  const [shown, setShown] = useState(true)
  return (
    <>
      <button type="button" style={{ minWidth: 44, minHeight: 44 }} onClick={() => setShown(false)}>
        Leave
      </button>
      {shown && <Document filePath={filePath} />}
    </>
  )
}

const leaveCalls: unknown[] = []

export const LeavingRightAfterTypingStillSavesTheCustomAnswer: StoryObj<typeof Document> = {
  render: (args) => (
    <TrpcTestProvider resolvers={recording(leaveCalls)}>
      <Leavable {...args} />
    </TrpcTestProvider>
  ),
  args: { filePath: ".gtd/PLAN.md" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() => expect(canvas.getByTestId("widget-custom")).toBeInTheDocument())
    await fireEvent.change(within(canvas.getByTestId("widget-custom")).getByRole("textbox"), {
      target: { value: "Postgres" },
    })
    await fireEvent.click(canvas.getByText("Leave"))
    await waitFor(() => expect(JSON.stringify(leaveCalls)).toContain('"text":"Postgres"'))
  },
}

const REVIEW = [
  "<!-- base: e9503c1abcdef -->",
  "",
  "# Review",
  "",
  "See [the limiter](./src/limit.ts#1-40) first.",
  "",
  "## 🔍 Middleware",
  "",
  "- [ ] ./src/limit.ts#1-40",
  "- [ ] ./src/todos.js#20-25",
  "",
].join("\n")

export const AReviewShowsTheBaseAndStepsThroughHunks: Story = {
  args: {
    filePath: ".gtd/REVIEW.md",
    isLoading: false,
    view: widgetFormat.view(REVIEW),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId("document-base")).toHaveTextContent("Review base: e9503c1")
    await expect(canvas.queryByText(/<!-- base/)).toBeNull()
    await fireEvent.click(canvas.getByText("the limiter"))
    await expect(canvas.getByTestId("hunk-position")).toHaveTextContent("1 / 3")
    await expect(canvas.getByTestId("hunk-position")).toHaveClass("sr-only")
    await expect(canvas.queryByTestId("hunk-tick")).toBeNull()
    await fireEvent.click(canvas.getByTestId("hunk-next"))
    await expect(canvas.getByTestId("hunk-position")).toHaveTextContent("2 / 3")
    await fireEvent.click(canvas.getByTestId("hunk-tick"))
    await expect(canvas.getByTestId("hunk-position")).toHaveTextContent("3 / 3")
    await fireEvent.click(canvas.getByTestId("hunk-back"))
    const hunks = canvas.getAllByTestId("widget-hunk")
    await expect(within(hunks[0]!).getByRole("checkbox")).toBeChecked()
    await expect(within(hunks[1]!).getByRole("checkbox")).not.toBeChecked()
  },
}

const Refetched = ({ before, after }: { readonly before: string; readonly after: string }) => {
  const [content, setContent] = useState(before)
  return (
    <>
      <button
        type="button"
        style={{ minWidth: 44, minHeight: 44 }}
        onClick={() => setContent(after)}
      >
        Refetch
      </button>
      <DocumentView filePath=".gtd/REVIEW.md" isLoading={false} view={widgetFormat.view(content)} />
    </>
  )
}

export const ARefetchThatDropsEveryHunkShowsTheDocumentAgain: Story = {
  render: () => <Refetched before={REVIEW} after={"# Review\n\nAll hunks resolved.\n"} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await fireEvent.click(canvas.getByText("the limiter"))
    await expect(canvas.getByTestId("hunk-slider")).toBeInTheDocument()
    await fireEvent.click(canvas.getByText("Refetch"))
    await waitFor(() => expect(canvas.queryByTestId("hunk-slider")).toBeNull())
    await expect(canvas.getByTestId("document-scroll")).not.toHaveClass("hidden")
    await expect(canvas.getByText("All hunks resolved.")).toBeVisible()
  },
}

const REQUIREMENTS = [
  "# Requirements",
  "",
  "## 🔘 Where is the counter stored?",
  "",
  "- [ ] Redis",
  "- [ ] Memory",
  "",
  "## 🔘 Which window?",
  "",
  "- [x] One minute",
  "- [ ] One hour",
  "",
  "## Acceptance Criteria",
  "",
  "- AC-1: A client over the limit gets a 429.",
  "",
  "## Impact",
  "",
  "- The limiter lands in the limiter module",
  "",
].join("\n")

const CONTEXT = { repo: "portal", branch: "rate-limit", label: "answering the requirements" }

export const ARequirementsPageShowsQuestionsCriteriaAndImpact: Story = {
  args: {
    filePath: ".gtd/REQUIREMENTS.md",
    context: CONTEXT,
    isLoading: false,
    view: widgetFormat.view(REQUIREMENTS),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const selects = canvas.getAllByTestId("widget-single-select")
    await expect(selects).toHaveLength(2)
    await expect(within(selects[0]!).getAllByRole("radio")[0]).not.toBeChecked()
    await expect(within(selects[1]!).getAllByRole("radio")[0]).toBeChecked()
    await expect(canvas.getByText("Acceptance Criteria")).toBeInTheDocument()
    await expect(canvas.getByText(/AC-1: A client over the limit/)).toBeInTheDocument()
    await expect(canvas.getByText("Impact")).toBeInTheDocument()
    const header = within(canvas.getByTestId("gate-header"))
    await expect(header.getByRole("heading", { level: 1 })).toHaveTextContent("Requirements")
    await expect(
      within(canvas.getByTestId("document-scroll")).queryByRole("heading", {
        name: "Requirements",
      }),
    ).toBeNull()
    await expect(header.getByTestId("gate-context")).toHaveTextContent(
      "portal / rate-limit · answering the requirements",
    )
    await expect(
      within(selects[0]!).getByRole("heading", { name: "Where is the counter stored?" }),
    ).toBeInTheDocument()
  },
}

/** Every answer row, note control and hunk link is a thumb-sized target on a phone. */
export const AnswerRowsAreThumbSizedOnAPhone: Story = {
  args: {
    filePath: ".gtd/PLAN.md",
    isLoading: false,
    view: widgetFormat.view(PLAN),
  },
  play: async ({ canvasElement }) => {
    await viewport(390, 844)
    const canvas = within(canvasElement)
    const select = canvas.getByTestId("widget-single-select")
    const targets = [
      within(select).getByText("Redis").closest("label")!,
      canvas.getByTestId("widget-custom"),
      within(select).getByTestId("widget-note-open"),
      within(canvas.getByTestId("widget-review-checklist")).getByText("Show the change"),
    ]
    for (const target of targets) {
      await expect(target.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    }
    await expect(
      within(select).getByTestId("widget-note-open").getBoundingClientRect().height,
    ).toBeLessThan(60)
    await expect(canvasElement.ownerDocument.documentElement.scrollWidth).toBeLessThanOrEqual(390)
  },
}

/** The note gesture is explained once per page, however many prose runs the widgets split it into. */
export const TheNoteGestureIsExplainedOncePerPage: Story = {
  args: {
    filePath: ".gtd/PLAN.md",
    isLoading: false,
    view: widgetFormat.view(PLAN + "\n## After\n\nA closing paragraph.\n"),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getAllByTestId("prose-paragraphs").length).toBeGreaterThan(1)
    await expect(canvas.getAllByTestId("note-gesture-hint")).toHaveLength(1)
  },
}

export const ADesignGateWithNoOpenQuestionIsAcceptedAsIs: Story = {
  args: {
    filePath: ".gtd/DESIGN.md",
    isLoading: false,
    view: widgetFormat.view("# Design\n\nThe limiter wraps the router.\n"),
    onProceed: () => Promise.resolve(),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText("The limiter wraps the router.")).toBeInTheDocument()
    await expect(canvas.queryByTestId("widget-single-select")).toBeNull()
    await expect(canvas.getByTestId("plan-proceed")).toBeEnabled()
  },
}

const PROCEED_ARGS = {
  filePath: ".gtd/DESIGN.md",
  isLoading: false,
  view: widgetFormat.view("# Design\n\nThe limiter wraps the router.\n"),
}

export const AProceedRefusalShowsAboveTheButton: Story = {
  args: { ...PROCEED_ARGS, onProceed: () => Promise.resolve(), proceedError: "HEAD moved" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId("proceed-refusal")).toHaveTextContent("HEAD moved")
  },
}

export const ABlockedProceedIsDisabledAndSaysWhy: Story = {
  args: {
    ...PROCEED_ARGS,
    onProceed: () => Promise.resolve(),
    proceedBlocked: "No driver for this worktree",
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId("plan-proceed")).toBeDisabled()
    await expect(canvas.getByTestId("proceed-refusal")).toHaveTextContent("No driver")
  },
}

const UNTICKED = ["# Review", "", "## 🔍 Middleware", "", "- [ ] ./src/limit.ts#1-40", ""].join(
  "\n",
)

export const AnUntickedHunkErrsOnlyAfterProceedUntilTicked: StoryObj<typeof Document> = {
  render: (args) => {
    let content = UNTICKED
    return (
      <TrpcTestProvider
        resolvers={{
          diff: () => ({ kind: "no-changes" }),
          canProceed: () => ({ available: true }),
          readSteeringFile: () => ({
            ok: true,
            content,
            headSha: "abc123",
            contentHash: "deadbeef",
            view: widgetFormat.view(content),
            problems: content.includes("- [ ]")
              ? [
                  {
                    line: 3,
                    node: 1,
                    message:
                      '"Middleware": tick every hunk (1 unticked), or add an annotation to send it back',
                  },
                ]
              : [],
          }),
          setValues: () => {
            content = content.replace("- [ ]", "- [x]")
            return { ok: true, contentHash: "deadbeef2" }
          },
        }}
      >
        <Document {...args} />
      </TrpcTestProvider>
    )
  },
  args: { filePath: ".gtd/REVIEW.md" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() => expect(canvas.getByTestId("widget-hunk")).toBeInTheDocument())
    await expect(canvas.queryByTestId("section-problem")).toBeNull()
    await expect(canvas.queryByTestId("proceed-refusal")).toBeNull()
    await expect(canvas.getByTestId("plan-proceed")).toBeEnabled()
    await fireEvent.click(canvas.getByTestId("plan-proceed"))
    await waitFor(() => expect(canvas.getByTestId("section-problem")).toBeInTheDocument())
    await expect(canvas.getByTestId("section-problem")).toHaveTextContent(
      'Line 3: "Middleware": tick every hunk (1 unticked)',
    )
    await expect(canvas.getByTestId("plan-proceed")).toBeDisabled()
    await expect(canvas.getByTestId("proceed-refusal")).toHaveTextContent("Not ready to land")
    await fireEvent.click(within(canvas.getByTestId("widget-hunk")).getByRole("checkbox"))
    await waitFor(() => expect(canvas.queryByTestId("section-problem")).toBeNull())
    await waitFor(() => expect(canvas.getByTestId("plan-proceed")).toBeEnabled())
    await expect(canvas.queryByTestId("proceed-refusal")).toBeNull()
  },
}

let proceedCalls = 0

export const ProceedWithAnOpenProblemShowsItAndDoesNotProceed: Story = {
  args: {
    ...PROCEED_ARGS,
    onProceed: () => {
      proceedCalls += 1
      return Promise.resolve()
    },
    problems: [{ message: '"Ship?" is required' }],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    proceedCalls = 0
    await expect(canvas.queryByTestId("proceed-refusal")).toBeNull()
    await fireEvent.click(canvas.getByTestId("plan-proceed"))
    await expect(canvas.getByTestId("proceed-refusal")).toHaveTextContent('"Ship?" is required')
    await expect(proceedCalls).toBe(0)
  },
}

export const APageWithoutOnProceedHasNoProceedRow: Story = {
  args: PROCEED_ARGS,
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByTestId("plan-proceed-row")).toBeNull()
  },
}

const REVIEW_WITH_NOTES = [
  "<!-- base: e9503c1abcdef -->",
  "",
  "# Review",
  "",
  "Start with [the limiter](./src/limit.ts#1-40).",
  "",
  "## 🔘 Is the key per client?",
  "",
  "- [ ] Yes",
  "- [ ] No",
  "",
  "## 🔍 Middleware",
  "",
  "- [ ] ./src/limit.ts#1-40",
  "",
].join("\n")

export const AReviewPageShowsWalkthroughHunkLinksBaseAndNotes: Story = {
  args: {
    filePath: ".gtd/REVIEW.md",
    context: { ...CONTEXT, label: "reviewing the change" },
    isLoading: false,
    view: widgetFormat.view(REVIEW_WITH_NOTES),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId("document-base")).toHaveTextContent("Review base: e9503c1")
    await expect(canvas.getByText(/Start with/)).toBeInTheDocument()
    await expect(canvas.getByText("the limiter")).toBeInTheDocument()
    await expect(canvas.getAllByTestId("widget-hunk")).toHaveLength(1)
    await expect(canvas.getByTestId("widget-reviewed-count")).toHaveTextContent("0 of 1 reviewed")
    await expect(canvas.getByTestId("widget-single-select")).toBeInTheDocument()
    await fireEvent.click(canvas.getByText("the limiter"))
    await expect(canvas.getByTestId("hunk-slider")).toBeInTheDocument()
  },
}

const PLAIN_REFS = [
  "# Refs",
  "",
  "- ./src/a.ts#1-18",
  "",
  "Code `./src/b.ts#5` and [x](./src/c.ts#3) and https://x.io/a#1",
  "",
].join("\n")

export const PlainPathReferencesInProseAreHunkLinks: Story = {
  args: {
    filePath: ".gtd/NOTES.md",
    context: CONTEXT,
    isLoading: false,
    view: widgetFormat.view(PLAIN_REFS),
  },
  play: async ({ canvasElement }) => {
    const hunks = Array.from(canvasElement.querySelectorAll("a[data-hunk]"))
    await expect(hunks.map((a) => a.getAttribute("data-hunk"))).toEqual([
      "./src/a.ts#1-18",
      "./src/b.ts#5",
      "./src/c.ts#3",
    ])
    await expect(hunks[1]!.className).toContain("font-mono")
    await expect(canvasElement.querySelector('a[href="https://x.io/a#1"]')).not.toBeNull()
  },
}

export const ASquashMessagePageShowsTheProposedMessage: Story = {
  args: {
    filePath: ".gtd/SQUASH_MESSAGE.md",
    context: { ...CONTEXT, label: "approving the message" },
    isLoading: false,
    view: widgetFormat.view("feat: limit requests per client\n\nCloses #12.\n"),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(/feat: limit requests per client/)).toBeInTheDocument()
    await expect(canvas.getByText(/Closes #12/)).toBeInTheDocument()
    const message = canvas.getByTestId("commit-message")
    await expect(message).toHaveTextContent("Proposed commit message")
    await expect(within(message).getByText(/feat: limit requests/)).toBeInTheDocument()
    await expect(
      getComputedStyle(message.querySelector("[data-slot=card-content]")!).fontFamily,
    ).toMatch(/mono/i)
    await expect(canvas.getByRole("heading", { level: 1 })).toHaveTextContent("Squash message")
  },
}

export const WhileTheFileLoadsTheShapeOfThePageShows: Story = {
  args: { filePath: ".gtd/PLAN.md", isLoading: true, view: undefined },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvasElement.querySelector("[data-slot=skeleton]")).not.toBeNull()
    await expect(canvas.getByText("Loading the file…")).toHaveClass("sr-only")
  },
}

export const AFileThatCannotBeReadSaysWhatToDo: Story = {
  args: { filePath: ".gtd/PLAN.md", isLoading: false, view: undefined },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("alert")).toHaveTextContent(/reload this page/)
  },
}

const LONG_REVIEW = [
  REVIEW,
  ...Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} of the walkthrough.\n`),
  "Revisit [the limiter](./src/limit.ts#1-40) at the end.",
  "",
].join("\n")

/** Inline the pane scrolls the slider too: it opens at its top and closes back where you were. */
export const InlineTheSliderOpensAtItsTopAndClosesWhereYouWere: Story = {
  render: () => (
    <div data-testid="pane" className="h-[200px] overflow-auto">
      <div className="h-[600px]">Worktree header</div>
      <DocumentView
        inline
        filePath=".gtd/REVIEW.md"
        isLoading={false}
        view={widgetFormat.view(LONG_REVIEW)}
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const pane = canvas.getByTestId("pane")
    const link = canvas.getAllByText("the limiter").at(-1)!
    link.scrollIntoView({ block: "center" })
    const before = pane.scrollTop
    await expect(before).toBeGreaterThan(600)
    await fireEvent.click(link)
    const slider = canvas.getByTestId("hunk-slider")
    await waitFor(() =>
      expect(
        Math.abs(slider.getBoundingClientRect().top - pane.getBoundingClientRect().top),
      ).toBeLessThan(2),
    )
    await fireEvent.click(canvas.getByTestId("hunk-back"))
    await waitFor(() => expect(canvas.queryByTestId("hunk-slider")).toBeNull())
    await expect(pane.scrollTop).toBe(before)
  },
}

/** A marker on a later line of a paragraph still shows that paragraph's note. */
export const AMarkerOnALaterLineShowsTheNote: Story = {
  args: {
    filePath: "REVIEW.md",
    isLoading: false,
    view: widgetFormat.view(
      ["First line.", "The[^fn1] second line.", "", "[^fn1]: mount it in the admin menu", ""].join(
        "\n",
      ),
    ),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId("paragraph-note-0")).toHaveTextContent(
      "mount it in the admin menu",
    )
  },
}

const EXPLAINED = [
  "# Review",
  "",
  "- [./src/a.ts#3-9](./src/a.ts#3-9) — validates the `invite` before it is sent, " +
    "and refuses an expired one, and retries the lookup twice when the directory is slow, " +
    "and logs every refusal with the invite id for later support requests, and more.",
  "- [./src/b.ts#1-2](./src/b.ts#1-2)",
  "",
].join("\n")

const explanationPlay =
  (width: number): NonNullable<Story["play"]> =>
  async ({ canvasElement }) => {
    await viewport(width, 800)
    const canvas = within(canvasElement)
    await fireEvent.click(canvas.getAllByText("./src/a.ts#3-9")[0]!)
    const description = canvas.getByTestId("hunk-description")
    await expect(description).toHaveTextContent(/^validates the invite before it is sent/)
    await expect(canvas.getAllByTestId("hunk-description")).toHaveLength(1)
    await expect(description.getBoundingClientRect().height).toBeLessThan(90)
    await expect(description).toHaveAttribute("title", expect.stringContaining("and more."))
    await fireEvent.click(canvas.getByTestId("hunk-next"))
    await expect(canvas.queryByTestId("hunk-description")).toBeNull()
  }

/** A long explanation sits in the sticky bar, wrapped to a few lines. */
export const ASliderLongExplanationOnAPhone: Story = {
  args: { filePath: ".gtd/REVIEW.md", isLoading: false, view: widgetFormat.view(EXPLAINED) },
  play: explanationPlay(390),
}

export const ASliderLongExplanationOnDesktop: Story = {
  args: { filePath: ".gtd/REVIEW.md", isLoading: false, view: widgetFormat.view(EXPLAINED) },
  play: explanationPlay(1280),
}

const REVIEW_COMMENT = [
  "# Review",
  "",
  "> **Problem:** The new block reads `/team/info` …",
  ">",
  "> **Impact:** A pool team's LiteLLM team is missing in a region …",
  ">",
  "> **Severity:** medium",
  "",
].join("\n")

export const ABlockquoteKeepsItsParagraphs: Story = {
  args: {
    filePath: ".gtd/REVIEW.md",
    context: CONTEXT,
    isLoading: false,
    view: widgetFormat.view(REVIEW_COMMENT),
  },
  play: async ({ canvasElement }) => {
    const quote = canvasElement.querySelector("blockquote")!
    await expect(quote.querySelectorAll("p")).toHaveLength(3)
    await expect(quote.querySelectorAll("strong")).toHaveLength(3)
  },
}

const GATE_TABLE = [
  "# Review",
  "",
  "| Package | Change | Note |",
  "| :--- | :---: | ---: |",
  "| `a\\|b` | **major** | [docs](https://example.com) |",
  "| `" + "wide-package-name-".repeat(6) + "` | minor | " + "a long note ".repeat(12) + "|",
  "",
].join("\n")

/** A pipe table renders as a table: header row, alignment, inline markdown, a literal escaped pipe. */
export const APipeTableRendersAsATable: Story = {
  args: {
    filePath: ".gtd/REVIEW.md",
    context: CONTEXT,
    isLoading: false,
    view: widgetFormat.view(GATE_TABLE),
  },
  play: async ({ canvasElement }) => {
    const table = canvasElement.querySelector("table")!
    const headers = [...table.querySelectorAll("thead th")]
    await expect(headers.map((th) => th.textContent)).toEqual(["Package", "Change", "Note"])
    await expect(headers.map((th) => getComputedStyle(th).textAlign)).toEqual([
      "left",
      "center",
      "right",
    ])
    const cells = table.querySelectorAll("tbody tr")[0]!.querySelectorAll("td")
    await expect(cells[0]!.querySelector("code")).toHaveTextContent("a|b")
    await expect(cells[1]!.querySelector("strong")).toHaveTextContent("major")
    await expect(cells[2]!.querySelector("a")).toHaveAttribute("href", "https://example.com")
  },
}

/** A table wider than a phone scrolls inside its own box; the page never widens. */
export const AWideTableScrollsInsideItsBox: Story = {
  args: APipeTableRendersAsATable.args!,
  play: async ({ canvasElement }) => {
    await viewport(390, 844)
    const scroller = canvasElement.querySelector("table")!.parentElement!
    await expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth)
    await expect(canvasElement.ownerDocument.documentElement.scrollWidth).toBeLessThanOrEqual(390)
  },
}

const CHANGES = [
  "# Changes",
  "",
  "- ./src/a.ts#1-2",
  "- ./src/b.ts#3-4",
  "- ./src/c.ts#5-6",
  "",
].join("\n")

const noteServer = (file: { content: string }) => ({
  diff: () => ({ kind: "no-changes" }),
  readSteeringFile: () => ({
    ok: true,
    content: file.content,
    headSha: "abc123",
    contentHash: String(file.content.length),
    view: widgetFormat.view(file.content),
  }),
  writeNote: (input: unknown) => {
    const { anchor, text } = input as { anchor: SteeringAnchor; text: string }
    const result = widgetFormat.annotate(file.content, anchor, text)
    if (!result.ok) throw new Error(result.reason)
    file.content = applySteeringEdits(file.content, result.edits)
    return { ok: true, contentHash: String(file.content.length) }
  },
})

const changesFile = { content: CHANGES }

/** A note from a reference's diff page lands on that reference's list item. */
export const ANoteFromAReferencesDiffPageNotesItsListItem: StoryObj<typeof Document> = {
  render: (args) => (
    <TrpcTestProvider resolvers={noteServer(changesFile)}>
      <Document {...args} />
    </TrpcTestProvider>
  ),
  args: { filePath: ".gtd/CHANGES.md" },
  play: async ({ canvasElement }) => {
    changesFile.content = CHANGES
    const canvas = within(canvasElement)
    const sheet = within(document.body)
    const noteFrom = async (ref: string, text: string): Promise<void> => {
      await fireEvent.click(await canvas.findByText(ref))
      await fireEvent.click(canvas.getByTestId("hunk-note-affordance"))
      await fireEvent.change(await sheet.findByTestId("note-sheet-textarea"), {
        target: { value: text },
      })
      await fireEvent.click(sheet.getByTestId("note-sheet-save"))
      await waitFor(() =>
        expect(canvas.getByTestId("hunk-note-affordance")).toHaveTextContent(text),
      )
      await fireEvent.click(canvas.getByTestId("hunk-back"))
    }
    await noteFrom("./src/b.ts#3-4", "too broad")
    await expect(changesFile.content).toContain(
      "- ./src/a.ts#1-2\n- ./src/b.ts#3-4[^fn1]\n- ./src/c.ts#5-6\n",
    )
    await fireEvent.click(canvas.getByText("./src/b.ts#3-4"))
    await fireEvent.click(canvas.getByTestId("hunk-note-affordance"))
    await expect(await sheet.findByTestId("note-sheet-textarea")).toHaveValue("too broad")
    await fireEvent.click(sheet.getByTestId("note-sheet-dismiss"))
    // Dismissal is animated: opening the next sheet before it unmounts races its delayed close.
    await waitFor(() => expect(sheet.queryByTestId("note-sheet")).toBeNull())
    await fireEvent.click(canvas.getByTestId("hunk-back"))
    await noteFrom("./src/c.ts#5-6", "also here")
    await expect(changesFile.content).toContain("- ./src/b.ts#3-4[^fn1]\n- ./src/c.ts#5-6[^fn2]\n")
    await expect(changesFile.content).toContain("[^fn1]: too broad")
  },
}

/** A note opened while the last sheet still plays its exit stays open once that exit ends. */
export const ANoteOpenedDuringADismissStaysOpen: StoryObj<typeof Document> = {
  render: (args) => (
    <TrpcTestProvider resolvers={noteServer({ content: CHANGES })}>
      <Document {...args} />
    </TrpcTestProvider>
  ),
  args: { filePath: ".gtd/CHANGES.md" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const sheet = within(document.body)
    await fireEvent.click(await canvas.findByText("./src/b.ts#3-4"))
    await fireEvent.click(canvas.getByTestId("hunk-note-affordance"))
    await fireEvent.click(await sheet.findByTestId("note-sheet-dismiss"))
    await fireEvent.click(canvas.getByTestId("hunk-note-affordance"))
    await new Promise((resolve) => setTimeout(resolve, 400))
    await expect(sheet.getByTestId("note-sheet-textarea")).toHaveValue("")
    await expect(sheet.getByTestId("note-sheet-save")).toBeInTheDocument()
  },
}

const UI_REVIEW = "![a](ui-review/a.png)\n\n![v](ui-review/v.mp4)\n\n![out](../../out.png)\n"

export const ShowsTheWorktreesImagesAndVideos: StoryObj<typeof Document> = {
  render: (args) => (
    <TrpcTestProvider resolvers={noteServer({ content: UI_REVIEW })}>
      <Document {...args} />
    </TrpcTestProvider>
  ),
  args: { filePath: ".gtd/UI_REVIEW.md", media: "/portal/plan/gate/file/" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    // Nothing serves the files here, so each element soon gives way to its alt text: take both at once.
    const image = await canvas.findByAltText("a")
    const video = canvas.getByLabelText<HTMLVideoElement>("v")
    await expect(image).toHaveAttribute("src", "/portal/plan/gate/file/.gtd/ui-review/a.png")
    await expect(video.tagName).toBe("VIDEO")
    await expect(video).toHaveAttribute("src", "/portal/plan/gate/file/.gtd/ui-review/v.mp4")
    await expect(video.controls).toBe(true)
    await expect(video.autoplay).toBe(false)
    await expect(canvas.getByText("out")).toBeInTheDocument()
  },
}
