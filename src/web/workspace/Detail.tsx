import { ExternalLink, SquareTerminal, X } from "lucide-react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { httpBatchLink } from "@trpc/client"
import { Component, useState, type ReactNode } from "react"
import { trpc as gateTrpc } from "../api.js"
import { App } from "../App.js"
import { mediaRoute } from "../media.js"
import { Notice } from "../Notice.js"
import { Button } from "../Button.js"
import { cn } from "../cn.js"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.js"
import { ActionPicker } from "./ActionPicker.js"
import { workspaceTrpc } from "./api.js"
import { NoteLine } from "./NoteLine.js"
import { Retrospective } from "./Retrospective.js"
import { PressButton, Refused, Waiting } from "./Press.js"
import { ServiceChips } from "./ServiceChips.js"
import { LegBadge, StatusBadge, WorkflowBadge } from "./Status.js"
import { HoldButton, RemoveButton, RestartButton, TakeBackButton } from "./WorktreeChanges.js"
import {
  reasonText,
  worktreeBranch,
  worktreeSubtitle,
  worktreeTitle,
  type Entry,
  type WorktreeView,
} from "./view.js"

/** The leg that drives the process, and the way to its pane on that machine. */
const LegPane = ({ worktree }: { readonly worktree: WorktreeView }) => {
  const focus = workspaceTrpc.focusPane.useMutation()
  if (worktree.leg === undefined) return null
  return (
    <>
      <LegBadge worktree={worktree} />
      <Button
        variant="ghost"
        size="sm"
        disabled={focus.isPending}
        onClick={() => focus.mutate({ worktree: worktree.path })}
        data-testid="open-pane"
      >
        <SquareTerminal aria-hidden="true" />
        Open pane
      </Button>
      {focus.error !== null && (
        <span className="text-sm text-destructive" role="alert">
          {focus.error.message}
        </span>
      )}
    </>
  )
}

/** "Portal / plan": the project muted, the worktree in weight. */
const EntryTitle = ({ entry }: { readonly entry: Entry }) => {
  const { worktree } = entry
  const branch = worktreeBranch(worktree)
  const subtitle = worktreeSubtitle(worktree)
  return (
    <>
      <span className="text-muted-foreground">{entry.project.name}</span>
      <span className="px-1 text-muted-foreground">/</span>
      <span className="font-semibold text-foreground">{worktreeTitle(worktree)}</span>
      {branch !== undefined && (
        <span className="pl-2 text-xs font-normal text-muted-foreground">{branch}</span>
      )}
      {subtitle !== "" && (
        <span className="block text-sm font-normal text-muted-foreground">{subtitle}</span>
      )}
    </>
  )
}

type Tab = "gate" | "actions" | "retrospective"

/** A crash in the gate screen stays in the Gate tab. */
class GateBoundary extends Component<{ readonly children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  override render(): ReactNode {
    return this.state.failed ? (
      <Notice tone="error" data-testid="gate-crashed">
        The gate page failed to show. Open it in a new tab.
      </Notice>
    ) : (
      this.props.children
    )
  }
}

/** The worktree's gate page, rendered inline against that worktree's own gate API. */
const InlineGate = ({ gate }: { readonly gate: string }) => {
  const [queryClient] = useState(() => new QueryClient())
  const [client] = useState(() =>
    gateTrpc.createClient({ links: [httpBatchLink({ url: `${gate}/trpc` })] }),
  )
  return (
    <gateTrpc.Provider client={client} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <App inline media={mediaRoute(`${gate}/trpc`)} />
      </QueryClientProvider>
    </gateTrpc.Provider>
  )
}

const Gate = ({ gate, head }: { readonly gate: string; readonly head: string }) => (
  <div className="flex flex-1 flex-col" data-testid="gate-tab">
    <GateBoundary key={head}>
      <InlineGate key={head} gate={gate} />
    </GateBoundary>
  </div>
)

/** The detail's header: title, close, gate kind and link, status, why, and the press. */
const DetailHeader = ({
  entry,
  onClose,
  hideProceed,
}: {
  readonly entry: Entry
  readonly onClose: () => void
  /** The gate page shows its own Proceed. */
  readonly hideProceed: boolean
}) => {
  const { worktree } = entry
  const reason = reasonText(worktree)
  return (
    <header className="flex flex-col gap-3 px-4 pt-4 pb-5 lg:px-6 lg:pt-3">
      <div className="flex items-start justify-between gap-3">
        <h2 className="min-w-0 pt-1.5 text-xl leading-snug lg:pt-0.5">
          <EntryTitle entry={entry} />
        </h2>
        <Button variant="ghost" size="icon" className="-mr-2" onClick={onClose} aria-label="Close">
          <X aria-hidden="true" />
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <WorkflowBadge worktree={worktree} />
        <LegPane worktree={worktree} />
        {worktree.workflowKind !== undefined && (
          <span className="text-sm text-muted-foreground" data-testid="detail-workflow-kind">
            {worktree.workflowKind}
          </span>
        )}
        {worktree.gateKind !== undefined && (
          <span className="text-base font-medium" data-testid="detail-gate-kind">
            {worktree.gateKind}
          </span>
        )}
        {worktree.gateBase !== undefined && (
          <span className="text-sm text-muted-foreground" data-testid="detail-gate-base">
            Review base: <code className="font-mono text-foreground">{worktree.gateBase}</code>
          </span>
        )}
        <Button asChild size="sm">
          <a href={worktree.gate} target="_blank" rel="noreferrer" data-testid="open-gate">
            <ExternalLink aria-hidden="true" />
            Open in new tab
          </a>
        </Button>
      </div>
      <StatusBadge worktree={worktree} className="self-start" />
      {reason !== "" && (
        <p className="max-w-prose text-base" data-testid="detail-reason">
          {reason}
        </p>
      )}
      <Waiting worktree={worktree} />
      <NoteLine worktree={worktree} />
      <Refused worktree={worktree} className="max-w-prose" />
      <ServiceChips worktree={worktree} />
      <HoldButton project={entry.project.id} worktree={worktree} />
      <div className="flex sm:max-w-xs">
        <PressButton worktree={worktree} className="w-full" hideProceed={hideProceed} />
      </div>
    </header>
  )
}

const settled = (tab: Tab, atGate: boolean, byHand: boolean): Tab => {
  if (!atGate) return tab === "gate" ? "actions" : tab
  return byHand ? tab : "gate"
}

/** The selected tab: Gate while at a gate, unless the person picked one by hand. */
const useTab = (atGate: boolean, opened: number): readonly [Tab, (tab: Tab) => void] => {
  const [tab, setTab] = useState<Tab>(atGate ? "gate" : "actions")
  // Set when the person picks a tab; a gate that arrives later leaves it alone.
  const [byHand, setByHand] = useState(false)
  const [seen, setSeen] = useState({ atGate, opened })
  if (seen.opened !== opened || seen.atGate !== atGate) {
    // A re-open forgets the hand pick; so does passing a gate.
    const reopened = seen.opened !== opened
    const forget = reopened || !atGate
    setSeen({ atGate, opened })
    setByHand(!forget && byHand)
    setTab(settled(reopened ? "actions" : tab, atGate, byHand && !forget))
  }
  return [
    tab,
    (next) => {
      setByHand(true)
      setTab(next)
    },
  ]
}

/**
 * A worktree's detail: its status and press, then the gate page and Actions
 * as tabs. On a phone it covers the screen; on desktop it is the right pane.
 */
export const Detail = ({
  entry,
  onClose,
  embedded = false,
  opened = 0,
}: {
  readonly entry: Entry
  readonly onClose: () => void
  /** Desktop: a pane beside the list instead of a screen over it. */
  readonly embedded?: boolean
  /** Counts the list's opens, so a click on the shown worktree resets the tab. */
  readonly opened?: number
}) => {
  const { project, worktree } = entry
  // A text-only stall has no gate page to show: Actions has Triage.
  const atGate = worktree.humanRest === true && worktree.errorKind !== "stalled"
  const [tab, pick] = useTab(atGate, opened)
  return (
    <section
      className={cn(
        "flex flex-col overflow-y-auto bg-background text-foreground",
        embedded ? "min-h-0 min-w-0 flex-1" : "pt-safe pb-safe fixed inset-0 z-10",
      )}
      aria-label={`${project.name} / ${worktreeTitle(worktree)}`}
      data-testid="detail"
    >
      <DetailHeader
        entry={entry}
        onClose={onClose}
        hideProceed={tab === "gate" && worktree.gated === true}
      />
      <Tabs
        value={tab}
        onValueChange={(next) => {
          pick(next as Tab)
        }}
        className="flex-1 gap-4 px-4 pb-4 lg:px-6 lg:pb-6"
      >
        <TabsList aria-label="Worktree" className="w-full lg:w-fit">
          <TabsTrigger value="gate" disabled={!atGate} className="lg:px-4">
            Gate
          </TabsTrigger>
          <TabsTrigger value="actions" className="lg:px-4">
            Actions
          </TabsTrigger>
          <TabsTrigger value="retrospective" className="lg:px-4">
            Retrospective
          </TabsTrigger>
        </TabsList>
        {atGate && (
          <TabsContent value="gate" className="flex flex-col">
            <Gate gate={worktree.gate} head={worktree.head} />
          </TabsContent>
        )}
        <TabsContent value="actions" className="flex max-w-2xl flex-col gap-4">
          {!atGate && (
            <p className="text-sm text-muted-foreground" data-testid="no-gate-hint">
              No human gate right now
            </p>
          )}
          <ActionPicker project={project.id} worktree={worktree} />
          <TakeBackButton project={project.id} worktree={worktree} />
          <RestartButton project={project.id} worktree={worktree} onRestarted={onClose} />
          <RemoveButton project={project.id} worktree={worktree} onRemoved={onClose} />
        </TabsContent>
        <TabsContent value="retrospective" className="flex max-w-3xl min-w-0 flex-col gap-4">
          <Retrospective project={project.id} worktree={worktree} />
        </TabsContent>
      </Tabs>
    </section>
  )
}
