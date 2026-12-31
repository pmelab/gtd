// What only gtd's own code uses: the supervisor and the testkit share one poll.
export { isFeed, isJob, runPoll, type PollOutcome } from "./feed.js"
export { isReaction, runReaction } from "./reaction.js"
export { idOf } from "./inbox.js"

/** The project kit's directory, for the stack's template and its mise tasks. */
export const KIT_ENV = "GTD_KIT"

export {
  detailText,
  nowView,
  reasonText,
  statusText,
  waitingText,
  waitedText,
  worktreeName,
  worktreeBranch,
  worktreeSubtitle,
  worktreeTitle,
  takesProceed,
  type NowEntry,
  DIMENSIONS,
  NO_WORKFLOW,
  filterCounts,
  filterProjects,
  isFiltered,
  noFilter,
  type FilterDimension,
  type WorktreeFilter,
} from "./now.js"
