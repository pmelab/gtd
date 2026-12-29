import {
  CircleAlert,
  CircleDashed,
  CircleX,
  Hourglass,
  ListOrdered,
  LoaderCircle,
  MonitorUp,
} from "lucide-react"
import { Badge } from "../ui/badge.js"
import { cn } from "../cn.js"
import { legText, statusText, type StatusName, type WorktreeView } from "./view.js"

const ICON: Readonly<Record<StatusName, typeof CircleAlert>> = {
  needsYou: CircleAlert,
  working: LoaderCircle,
  error: CircleX,
  idle: CircleDashed,
  waiting: Hourglass,
  queued: ListOrdered,
}

const VARIANT = {
  needsYou: "default",
  working: "outline",
  error: "destructive",
  idle: "muted",
  waiting: "outline",
  queued: "outline",
} as const

/** A worktree's status as a badge: icon, word and colour, never colour alone. */
export const StatusBadge = ({
  worktree,
  className,
}: {
  readonly worktree: WorktreeView
  readonly className?: string
}) => {
  const Icon = ICON[worktree.status]
  return (
    <Badge variant={VARIANT[worktree.status]} className={className} data-status={worktree.status}>
      <Icon
        aria-hidden="true"
        className={cn(worktree.status === "working" && "animate-spin motion-reduce:animate-none")}
      />
      {statusText(worktree)}
    </Badge>
  )
}

/** The workflow a worktree's process runs, with its configured colour as a dot; nothing when none runs. */
export const WorkflowBadge = ({
  worktree,
  className,
}: {
  readonly worktree: WorktreeView
  readonly className?: string
}) =>
  worktree.workflowLabel === undefined ? null : (
    <Badge
      variant="outline"
      className={cn("align-middle", className)}
      title={`Workflow: ${worktree.workflow ?? worktree.workflowLabel}`}
      data-testid="workflow-badge"
    >
      {worktree.workflowColor !== undefined && (
        <span
          aria-hidden="true"
          className="size-2 rounded-full"
          style={{ backgroundColor: worktree.workflowColor }}
        />
      )}
      {worktree.workflowLabel}
    </Badge>
  )

/** The machine of the leg that drives the process; nothing when it is on none. */
export const LegBadge = ({
  worktree,
  className,
}: {
  readonly worktree: WorktreeView
  readonly className?: string
}) => {
  const text = legText(worktree)
  return text === undefined ? null : (
    <Badge variant="outline" className={cn("align-middle", className)} data-testid="leg-badge">
      <MonitorUp aria-hidden="true" />
      {text}
    </Badge>
  )
}
