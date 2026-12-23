import { X } from "lucide-react"
import { cn } from "../cn.js"
import { NativeSelect } from "../ui/native-select.js"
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
  space: "Space",
  project: "Project",
  workflow: "Workflow",
  kind: "Kind",
}

/** An option's words, where they differ from its value: a project's name, a workflow's label. */
const optionNames = (
  projects: readonly ProjectView[],
): Readonly<Record<FilterDimension, ReadonlyMap<string, string>>> => ({
  space: new Map(),
  project: new Map(projects.map((p) => [p.id, p.name])),
  workflow: new Map(
    projects.flatMap((p) =>
      p.worktrees.map((w) => [w.workflow ?? NO_WORKFLOW, w.workflowLabel ?? NO_WORKFLOW]),
    ),
  ),
  kind: new Map(),
})

/** The value of the option a select shows when the address holds several values of its dimension. */
const SEVERAL = "\u0000several"

/** One select per space, project, workflow and kind, each value with its count: one value per select, all selects together. */
export const FilterBar = ({
  projects,
  spaces,
  filter,
  onChange,
}: {
  readonly projects: readonly ProjectView[]
  /** Every configured space: each gets an option, even without a worktree. No spaces, no space select. */
  readonly spaces: readonly string[]
  readonly filter: WorktreeFilter
  readonly onChange: (next: WorktreeFilter) => void
}) => {
  const names = optionNames(projects)
  return (
    <div
      className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center"
      role="group"
      aria-label="Filter"
      data-testid="filter-bar"
    >
      {DIMENSIONS.filter((d) => d !== "space" || spaces.length > 0).map((dimension) => {
        const selected = filter[dimension]
        return (
          <NativeSelect
            key={dimension}
            containerClassName="sm:w-auto"
            aria-label={TITLE[dimension]}
            data-testid="filter-select"
            data-dimension={dimension}
            value={selected.length === 0 ? "" : selected.length === 1 ? selected[0] : SEVERAL}
            className={cn(
              "sm:w-auto sm:max-w-64 sm:min-w-32",
              selected.length > 0 ? "border-primary" : "border-input",
            )}
            onChange={(event) => {
              const value = event.target.value
              onChange({
                ...filter,
                [dimension]: value === "" ? [] : [value],
              })
            }}
          >
            <option value="">All {TITLE[dimension].toLowerCase()}s</option>
            {selected.length > 1 && (
              <option value={SEVERAL} disabled>
                {selected.length} selected
              </option>
            )}
            {filterCounts(projects, filter, dimension, dimension === "space" ? spaces : []).map(
              ({ value, count }) => (
                <option key={value} value={value}>
                  {names[dimension].get(value) ?? value} ({count})
                </option>
              ),
            )}
          </NativeSelect>
        )
      })}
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
