// `@pmelab/gtd/workspace`: the types of `./api.ts` and the runtime functions
// below. gtd's own code imports `./internal.js`, which adds what the
// supervisor needs.

export type * from "./api.js"

export { defineWorkspace, durationMs, formatWorkspaceProblem, workspaceProblems } from "./config.js"
export { AdapterError, isAdapterFailure } from "./adapters.js"
export { feed, job } from "./feed.js"
export { reaction } from "./reaction.js"
