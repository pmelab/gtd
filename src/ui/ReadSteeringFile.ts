import {
  landingFindings,
  parseWidgets,
  serialize,
  type SteeringView,
  type SteeringViewNode,
} from "../steering/index.js"
import { resolveWithinRoot } from "./SafePath.js"
import { steeringViewFor } from "./View.js"
import type { ReadFileResult } from "./Ports.js"
import { contentHashOf } from "./Write.js"

/**
 * What a screen needs before it can render AND, later, write back through
 * `writeNote`'s own compare-and-swap: the file's exact bytes, its `view`
 * (`View.ts#steeringViewFor`), and the two tokens (`headSha`/`contentHash`)
 * `writeNote` already demands unchanged from render time. Closes the gap the
 * package 04 spec review flagged — `Review`/`Plan` took a bare `content`
 * prop with no way to have actually fetched it (there was no procedure that
 * read a steering file's live bytes at all), and no way to call `writeNote`
 * afterward without a token it never had.
 */
export type ReadSteeringFileResult =
  | {
      readonly ok: true
      readonly content: string
      readonly headSha: string
      readonly contentHash: string
      readonly view: SteeringView
      /** What `gtd land` would refuse in the file as it is now; empty when it can land. */
      readonly problems: readonly LandingProblem[]
    }
  | {
      readonly ok: false
      readonly reason: "file-vanished" | "head-unresolved"
    }

/** One reason the file cannot land yet, placed at the section it belongs to. */
export interface LandingProblem {
  readonly message: string
  /** The section's 1-based line in the file. */
  readonly line?: number
  /** The index in `view.nodes` of the section's first node. */
  readonly node?: number
}

export interface ReadSteeringFileRequest {
  readonly worktreePath: string
  /** Path to the steering file, relative to `worktreePath` — same convention as `Write.ts#WriteNoteRequest.filePath`. */
  readonly filePath: string
}

/** Injected side effects, mirroring `Write.ts#WriteDeps`'s split. */
export interface ReadSteeringFileDeps {
  readonly headSha: (worktreePath: string) => Promise<string | undefined>
  readonly readFile: (absPath: string) => Promise<ReadFileResult>
  /** The file's content at HEAD; `undefined` when it is not committed. */
  readonly committed?: (worktreePath: string, filePath: string) => Promise<string | undefined>
  /** The file's content at its last landing; `undefined` when it never landed. */
  readonly lastLanding?: (worktreePath: string, filePath: string) => Promise<string | undefined>
}

/** A node's content without positions or notes, whitespace collapsed: only a real change differs. */
const fingerprint = (node: SteeringViewNode): string =>
  JSON.stringify(node, (key, value: unknown) =>
    key === "anchor" || key === "line" || key === "endLine" || key === "note" || key === "noteCount"
      ? undefined
      : typeof value === "string"
        ? value.replace(/\s+/g, " ").trim()
        : value,
  )

/** Marks each top-level node whose content is absent from the last landing's view. */
const markChanged = (view: SteeringView, landed: string): SteeringView => {
  const before = new Set(steeringViewFor(landed).nodes.map(fingerprint))
  return {
    ...view,
    nodes: view.nodes.map((node) =>
      before.has(fingerprint(node)) ? node : { ...node, changed: true },
    ),
  }
}

// Findings carry lines of the serialized file, which may reflow: place each by
// the widget holding it, which both parses have at the same index.
const problemsOf = (
  content: string,
  view: SteeringView,
  committed: string | undefined,
): readonly LandingProblem[] => {
  const shown = parseWidgets(content).widgets
  const landed = parseWidgets(serialize(content)).widgets
  return landingFindings(content, committed).map(({ message, line }) => {
    const at =
      line === undefined ? -1 : landed.findIndex((w) => w.line <= line && line <= w.endLine)
    const widget = shown[at]
    if (widget === undefined) return { message }
    const inputs = shown.slice(0, at).filter((w) => w.kind !== "static").length
    const node = view.nodes.findIndex((n) =>
      widget.kind === "static"
        ? n.anchor.kind === "paragraph" &&
          n.anchor.line >= widget.line &&
          n.anchor.line <= widget.endLine
        : (n.anchor.kind === "chunk" || n.anchor.kind === "question") && n.anchor.index === inputs,
    )
    return { message, line: widget.line + 1, ...(node === -1 ? {} : { node }) }
  })
}

/**
 * Reads a steering file's live bytes plus its `view`, `headSha` and
 * `contentHash` in one round trip — the read-side counterpart to
 * `Write.ts#writeNote`'s write-side compare-and-swap, sharing its exact
 * token scheme so a screen that reads through here can write back through
 * there without a second fetch.
 */
export const readSteeringFile = async (
  request: ReadSteeringFileRequest,
  deps: ReadSteeringFileDeps,
): Promise<ReadSteeringFileResult> => {
  // Same client-string boundary `Write.ts#writeNote` refuses at — a
  // `filePath` that escapes the served worktree reads as vanished, never
  // reaching `readFile` with a path outside `worktreePath` at all.
  const absPath = resolveWithinRoot(request.worktreePath, request.filePath)
  if (absPath === undefined) return { ok: false, reason: "file-vanished" }
  // A resolved path with nothing at it yet (a steering file nobody has
  // written) reads as an empty document, not a refusal — only an
  // escaping `filePath` (caught above) or a path that's there but couldn't be
  // read still refuses `file-vanished`, reusing the existing refusal value.
  const read = await deps.readFile(absPath)
  if (read.kind === "unreadable") return { ok: false, reason: "file-vanished" }
  const content = read.kind === "content" ? read.content : ""

  const plain = steeringViewFor(content)
  const landed = await deps.lastLanding?.(request.worktreePath, request.filePath)
  const view = landed === undefined ? plain : markChanged(plain, landed)

  const headSha = await deps.headSha(request.worktreePath)
  if (headSha === undefined) return { ok: false, reason: "head-unresolved" }
  const committed = await deps.committed?.(request.worktreePath, request.filePath)
  const problems = problemsOf(content, view, committed)
  return { ok: true, content, headSha, contentHash: contentHashOf(content), view, problems }
}
