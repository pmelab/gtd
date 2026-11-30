import type { SteeringFinding } from "./SteeringFormat.js"
import {
  isCustomAnswered,
  WIDGET_EMOJI,
  type Widget,
  type WidgetDocument,
  type WidgetKind,
} from "./Widgets.js"

export interface AgentRuleOptions {
  /** The widget kinds the step allows; static content is always allowed. */
  readonly allow?: readonly WidgetKind[] | undefined
}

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

const allowFindings = (doc: WidgetDocument, allow: readonly WidgetKind[]): SteeringFinding[] => {
  const allowed = allow.filter((k) => k !== "static").join(", ") || "static content only"
  return doc.widgets.flatMap((widget) =>
    widget.kind === "static" || allow.includes(widget.kind)
      ? []
      : [
          {
            line: widget.line,
            message: `"${widget.title}": this step does not take a ${WIDGET_EMOJI[widget.kind]} ${widget.kind} widget; use ${allowed}`,
          },
        ],
  )
}

/** What a steering step's turn must fix before the file reaches the human. Structural findings come from `parseWidgets`. */
export const agentFindings = (
  doc: WidgetDocument,
  options: AgentRuleOptions = {},
): readonly SteeringFinding[] =>
  [
    ...annotationFindings(doc),
    ...(options.allow === undefined ? [] : allowFindings(doc, options.allow)),
  ].sort(
    (a: SteeringFinding, b: SteeringFinding) =>
      (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER),
  )
