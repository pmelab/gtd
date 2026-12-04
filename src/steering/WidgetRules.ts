import { serialize } from "./Serialize.js"
import type { SteeringFinding } from "./SteeringFormat.js"
import {
  isCustomAnswered,
  parseWidgets,
  type Hunk,
  type Widget,
  type WidgetDocument,
} from "./Widgets.js"

/** Whether the human annotated the file; an annotation lifts every answer rule. */
export const isAnnotated = (doc: WidgetDocument): boolean =>
  doc.annotations.length > 0 || doc.widgets.some((w) => w.annotations.length > 0)

/** The widgets a human still has to answer before a gate lands: a single select with no answer, a review checklist with unticked hunks. */
export const unansweredWidgets = (widgets: readonly Widget[]): readonly Widget[] =>
  widgets.filter((w) => {
    if (w.kind === "single-select")
      return (
        !w.options.some((o) => o.checked) && !(w.custom !== undefined && isCustomAnswered(w.custom))
      )
    if (w.kind === "review-checklist") return w.hunks.some((h) => !h.checked)
    return false
  })

/** What keeps a human from landing: unanswered required widgets, unless the file is annotated. */
export const answerFindings = (doc: WidgetDocument): readonly SteeringFinding[] => {
  if (isAnnotated(doc)) return []
  return unansweredWidgets(doc.widgets).map((w) => {
    if (w.kind === "review-checklist") {
      const open = w.hunks.filter((h) => !h.checked).length
      return {
        line: w.line,
        message: `"${w.title}": tick every hunk (${open} unticked), or add an annotation to send it back`,
      }
    }
    return {
      line: w.line,
      message: `"${w.title}": pick one option${w.kind === "single-select" && w.custom !== undefined ? " or write a ✏️ answer" : ""}, or add an annotation to send it back`,
    }
  })
}

// Mirrors `onlyAnswers` in src/flows/answers.ts, which decides whether the gate runs its revise turn.
const hunkKey = ({ checked: _, line: _line, ...hunk }: Hunk): string => JSON.stringify(hunk)

const blankAnswers = (widget: Widget): unknown => {
  const { line: _line, endLine: _endLine, ...rest } = widget
  switch (rest.kind) {
    case "single-select":
    case "multi-select": {
      const { custom: _custom, ...select } = rest
      return { ...select, options: select.options.map(({ label }) => label) }
    }
    case "boolean": {
      const { itemLine: _itemLine, ...bool } = rest
      return { ...bool, checked: false }
    }
    case "review-checklist":
      return { ...rest, hunks: [] }
    default:
      return rest
  }
}

const sameButAnswers = (before: Widget, after: Widget): boolean => {
  if (JSON.stringify(blankAnswers(before)) !== JSON.stringify(blankAnswers(after))) return false
  if (before.kind !== "review-checklist" || after.kind !== "review-checklist") return true
  // Deleting a pointer drops the finding, which answers it too.
  const kept = before.hunks.map(hunkKey)
  let i = 0
  return after.hunks.every((hunk) => {
    const key = hunkKey(hunk)
    while (i < kept.length && kept[i] !== key) i++
    return i++ < kept.length
  })
}

/** Whether `after` changes `before` in more than widget answers: a prose edit sends the file back to the agent. */
const editedBeyondAnswers = (before: readonly Widget[], after: readonly Widget[]): boolean =>
  before.length !== after.length || before.some((w, i) => !sameButAnswers(w, after[i]!))

/**
 * What refuses a person's landing of a steering file: broken widgets, then unanswered required ones.
 * A landing that sends the file back to the agent (an annotation, or an edit beyond answers to
 * `committed`) needs no answers. `gtd land` and the gate page both ask this.
 */
export const landingFindings = (
  pending: string,
  committed: string | undefined,
): readonly SteeringFinding[] => {
  const doc = parseWidgets(serialize(pending))
  if (doc.findings.length > 0) return doc.findings
  if (
    committed !== undefined &&
    editedBeyondAnswers(parseWidgets(serialize(committed)).widgets, doc.widgets)
  )
    return []
  return answerFindings(doc)
}

const annotationFindings = (doc: WidgetDocument): SteeringFinding[] => {
  const defined = new Set(doc.annotations.map((a) => a.label))
  return [
    ...doc.annotations.map((annotation) => ({
      line: annotation.line,
      message: `annotation [^${annotation.label}] is still in the file: work what it says into the document, then remove the marker and its note`,
    })),
    ...doc.widgets.flatMap((widget) =>
      widget.annotations
        .filter((label) => !defined.has(label))
        .map((label) => ({
          line: widget.line,
          message: `annotation marker [^${label}] is still in the file: remove it`,
        })),
    ),
  ]
}

/** What a steering step's turn must fix before the file reaches the human. Structural findings come from `parseWidgets`. */
export const agentFindings = (doc: WidgetDocument): readonly SteeringFinding[] =>
  annotationFindings(doc).sort(
    (a: SteeringFinding, b: SteeringFinding) =>
      (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER),
  )
