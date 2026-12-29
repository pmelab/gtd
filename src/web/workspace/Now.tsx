import { ChevronDown, Hourglass, ListOrdered, LoaderCircle } from "lucide-react"
import { GtdMark } from "../GtdMark.js"
import { cn } from "../cn.js"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.js"
import { NoteLine } from "./NoteLine.js"
import { Refused } from "./Press.js"
import { LegBadge, StatusBadge, WorkflowBadge } from "./Status.js"
import {
  detailText,
  nowView,
  worktreeBranch,
  worktreeSubtitle,
  waitingText,
  waitedText,
  worktreeTitle,
  type Entry,
  type ProjectView,
} from "./view.js"

/** One fact below the title: branch, step or wait time. */
const Fact = ({
  children,
  testId,
  title,
}: {
  readonly children: string
  readonly testId: string
  readonly title?: string | undefined
}) => (
  <span
    className="block min-w-0 truncate text-xs text-muted-foreground"
    data-testid={testId}
    title={title ?? children}
  >
    {children}
  </span>
)

/** The project leads in size and weight, the title follows on its own line, then one line per fact. */
const EntryLines = ({
  entry,
  facts,
  heading = false,
}: {
  readonly entry: Entry
  /** The project is the card's heading; a list row is a button and takes no heading. */
  readonly heading?: boolean
  readonly facts: readonly {
    readonly testId: string
    readonly text: string
    readonly title?: string | undefined
  }[]
}) => {
  const { worktree } = entry
  const subtitle = worktreeSubtitle(worktree)
  // A button holds phrasing content only, so a row is built of spans.
  const [Lines, Project] = heading ? (["div", "h2"] as const) : (["span", "span"] as const)
  return (
    <Lines className="flex w-full min-w-0 flex-col gap-0.5">
      <Project
        className={cn("block font-semibold text-foreground", heading ? "text-base" : "text-body")}
        data-testid="now-entry-project"
      >
        {entry.project.name}
      </Project>
      <span className="flex flex-wrap items-center gap-x-2">
        <span className="break-words text-foreground" data-testid="now-entry-title">
          {worktreeTitle(worktree)}
        </span>
        <WorkflowBadge worktree={worktree} />
        <LegBadge worktree={worktree} />
      </span>
      {subtitle !== "" && <span className="block text-muted-foreground">{subtitle}</span>}
      {facts.length > 0 && (
        <span className="mt-0.5 flex min-w-0 flex-col">
          {facts.map((fact) => (
            <Fact key={fact.testId} testId={fact.testId} title={fact.title}>
              {fact.text}
            </Fact>
          ))}
        </span>
      )}
    </Lines>
  )
}

const branchFact = (entry: Entry) => {
  const branch = worktreeBranch(entry.worktree)
  return branch === undefined ? [] : [{ testId: "now-entry-branch", text: branch }]
}

const Card = ({
  entry,
  selected,
  onOpen,
}: {
  readonly entry: Entry
  readonly selected: boolean
  readonly onOpen: () => void
}) => {
  const { worktree } = entry
  const reason = detailText(worktree)
  return (
    <article
      className={cn(
        "flex cursor-pointer flex-col focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring gap-3 rounded-lg border bg-card p-4 shadow-[0_1px_2px_rgb(21_26_29/0.05)]",
        selected ? "border-input" : "border-border",
        worktree.unavailable !== undefined && "opacity-60",
      )}
      aria-current={selected || undefined}
      data-testid="now-card"
      role="button"
      tabIndex={0}
      aria-label={`${worktreeTitle(worktree)}, ${worktree.label}`}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key !== "Enter" && event.key !== " ") return
        event.preventDefault()
        onOpen()
      }}
      onClick={(event) => {
        // Links and buttons inside the card keep their own click.
        if ((event.target as Element).closest("a, button") !== null) return
        if (window.getSelection()?.isCollapsed === false) return
        onOpen()
      }}
    >
      <div className="flex flex-col items-start gap-2">
        <StatusBadge worktree={worktree} />
        <div className="w-full text-body leading-snug">
          <EntryLines entry={entry} heading facts={branchFact(entry)} />
        </div>
      </div>
      {reason !== "" && <p className="max-w-prose text-sm text-foreground">{reason}</p>}
      <NoteLine worktree={worktree} />
      <Refused worktree={worktree} />
    </article>
  )
}

const Working = ({
  working,
  onOpen,
}: {
  readonly working: readonly Entry[]
  readonly onOpen: (entry: Entry) => void
}) => (
  <Collapsible className="group rounded-lg border border-border bg-card" data-testid="now-working">
    <CollapsibleTrigger className="flex min-h-11 w-full items-center gap-2 rounded-lg px-4 text-sm text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
      <LoaderCircle aria-hidden="true" className="size-4" />
      <span className="tabular-nums">{working.length} working</span>
      <ChevronDown
        aria-hidden="true"
        className="ml-auto size-4 transition-transform group-data-[state=open]:rotate-180"
      />
    </CollapsibleTrigger>
    <CollapsibleContent>
      <ul className="border-t border-border">
        {working.map((entry) => (
          <li key={entry.worktree.path} className="border-b border-border last:border-b-0">
            <button
              type="button"
              className="flex min-h-11 w-full flex-col px-4 py-2.5 text-left text-sm leading-snug hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              onClick={() => {
                onOpen(entry)
              }}
            >
              <EntryLines
                entry={entry}
                facts={[
                  ...branchFact(entry),
                  { testId: "now-working-step", text: entry.worktree.label },
                ]}
              />
            </button>
          </li>
        ))}
      </ul>
    </CollapsibleContent>
  </Collapsible>
)

const WaitingRow = ({ entry }: { readonly entry: Entry }) => {
  const now = Date.now()
  const waited = waitedText(entry.worktree, now)
  const waiting = waitingText(entry.worktree, now)
  return (
    <EntryLines
      entry={entry}
      facts={[
        ...branchFact(entry),
        { testId: "now-waiting-text", text: waited || waiting, title: waiting },
      ]}
    />
  )
}

const Waiting = ({
  waiting,
  onOpen,
}: {
  readonly waiting: readonly Entry[]
  readonly onOpen: (entry: Entry) => void
}) => (
  <Collapsible className="group rounded-lg border border-border bg-card" data-testid="now-waiting">
    <CollapsibleTrigger className="flex min-h-11 w-full items-center gap-2 rounded-lg px-4 text-sm text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
      <Hourglass aria-hidden="true" className="size-4" />
      <span className="tabular-nums">{waiting.length} waiting</span>
      <ChevronDown
        aria-hidden="true"
        className="ml-auto size-4 transition-transform group-data-[state=open]:rotate-180"
      />
    </CollapsibleTrigger>
    <CollapsibleContent>
      <ul className="border-t border-border">
        {waiting.map((entry) => (
          <li key={entry.worktree.path} className="border-b border-border last:border-b-0">
            <button
              type="button"
              className="flex min-h-11 w-full flex-col px-4 py-2.5 text-left text-sm leading-snug hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              onClick={() => {
                onOpen(entry)
              }}
            >
              <WaitingRow entry={entry} />
            </button>
          </li>
        ))}
      </ul>
    </CollapsibleContent>
  </Collapsible>
)

/** The worktrees whose drive waits for a slot, in queue order, each with why. */
const Queued = ({
  queued,
  onOpen,
}: {
  readonly queued: readonly Entry[]
  readonly onOpen: (entry: Entry) => void
}) => (
  <section className="rounded-lg border border-border bg-card" data-testid="now-queued">
    <h2 className="flex min-h-11 items-center gap-2 px-4 text-sm text-muted-foreground">
      <ListOrdered aria-hidden="true" className="size-4" />
      <span>Waiting for a slot</span>
      <span className="tabular-nums">({queued.length})</span>
    </h2>
    <ol className="border-t border-border">
      {queued.map((entry) => (
        <li key={entry.worktree.path} className="border-b border-border last:border-b-0">
          <button
            type="button"
            className="flex min-h-11 w-full flex-col px-4 py-2.5 text-left text-sm leading-snug hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            onClick={() => {
              onOpen(entry)
            }}
          >
            <EntryLines
              entry={entry}
              facts={[
                ...branchFact(entry),
                {
                  testId: "now-queued-reason",
                  text: `${entry.worktree.queued?.position ?? ""}. ${entry.worktree.message ?? ""}`,
                },
              ]}
            />
          </button>
        </li>
      ))}
    </ol>
  </section>
)

/**
 * The Now view: only gates and errors, across all projects, each opening its
 * detail. Working worktrees fold into one row.
 */
export const Now = ({
  projects,
  selected,
  onOpen,
}: {
  readonly projects: readonly ProjectView[]
  /** The path of the worktree whose detail is open beside the list. */
  readonly selected?: string | undefined
  readonly onOpen: (entry: Entry) => void
}) => {
  const { attention, working, waiting, queued } = nowView(projects)
  return (
    <div className="flex flex-col gap-3">
      {attention.length === 0 && (
        <div className="flex flex-col items-center gap-2 py-12 text-center text-muted-foreground">
          <GtdMark className="size-10 rounded-lg dark:ring-1 dark:ring-border" />
          <p data-testid="now-empty">Nothing needs you.</p>
        </div>
      )}
      {attention.map((entry) => (
        <Card
          key={entry.worktree.path}
          entry={entry}
          selected={entry.worktree.path === selected}
          onOpen={() => {
            onOpen(entry)
          }}
        />
      ))}
      {queued.length > 0 && <Queued queued={queued} onOpen={onOpen} />}
      {working.length > 0 && <Working working={working} onOpen={onOpen} />}
      {waiting.length > 0 && <Waiting waiting={waiting} onOpen={onOpen} />}
    </div>
  )
}
