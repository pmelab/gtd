import { X } from "lucide-react"
import { cn } from "../cn.js"
import {
  DIMENSIONS,
  NO_WORKFLOW,
  filterCounts,
  isFiltered,
  noFilter,
  type FilterDimension,
  type ProjectView,
  type WorktreeFilter,
} from "./view.js"

const TITLE: Readonly<Record<FilterDimension, string>> = {
  host: "Host",
  project: "Project",
  workflow: "Workflow",
  kind: "Kind",
}

/** A chip's words, where they differ from its value: a project's name, a workflow's label. */
const chipNames = (
  projects: readonly ProjectView[],
): Readonly<Record<FilterDimension, ReadonlyMap<string, string>>> => ({
  host: new Map(),
  project: new Map(projects.map((p) => [p.id, p.name])),
  workflow: new Map(
    projects.flatMap((p) =>
      p.worktrees.map((w) => [w.workflow ?? NO_WORKFLOW, w.workflowLabel ?? NO_WORKFLOW]),
    ),
  ),
  kind: new Map(),
})

/** Chips per host, project, workflow and kind, each with a count: any within a row, all across rows. */
export const FilterBar = ({
  projects,
  hosts,
  filter,
  onChange,
}: {
  readonly projects: readonly ProjectView[]
  /** Every configured host: each gets a chip, even without a worktree. No hosts, no host row. */
  readonly hosts: readonly string[]
  readonly filter: WorktreeFilter
  readonly onChange: (next: WorktreeFilter) => void
}) => {
  const names = chipNames(projects)
  return (
    <div className="flex flex-col gap-2" role="group" aria-label="Filter" data-testid="filter-bar">
      {DIMENSIONS.filter((d) => d !== "host" || hosts.length > 0).map((dimension) => (
        <div key={dimension} className="flex flex-wrap items-center gap-2">
          <span className="w-16 shrink-0 text-xs text-muted-foreground">{TITLE[dimension]}</span>
          {filterCounts(projects, filter, dimension, dimension === "host" ? hosts : []).map(
            ({ value, count }) => {
              const on = filter[dimension].includes(value)
              const text = names[dimension].get(value) ?? value
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={on}
                  data-testid="filter-chip"
                  data-dimension={dimension}
                  data-value={value}
                  className={cn(
                    "inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-full border px-3 text-sm focus-visible:outline-2 focus-visible:outline-ring",
                    on
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-foreground hover:bg-accent/60",
                    value === NO_WORKFLOW && dimension !== "project" && !on && "italic",
                  )}
                  onClick={() => {
                    onChange({
                      ...filter,
                      [dimension]: on
                        ? filter[dimension].filter((v) => v !== value)
                        : [...filter[dimension], value],
                    })
                  }}
                >
                  {text}
                  <span className="tabular-nums opacity-70" data-testid="filter-count">
                    {count}
                  </span>
                </button>
              )
            },
          )}
        </div>
      ))}
      {isFiltered(filter) && (
        <button
          type="button"
          data-testid="filter-clear"
          className="inline-flex min-h-11 items-center gap-1 self-start rounded-full px-3 text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => {
            onChange(noFilter)
          }}
        >
          <X aria-hidden="true" className="size-3.5" />
          Clear filters
        </button>
      )}
    </div>
  )
}
