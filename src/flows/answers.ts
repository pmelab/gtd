import type { Change, Widget, WidgetHunk } from "./api.js"

const FOOTNOTE_DEFINITION = /^\s*\[\^[^\]\s]+\]:/m

/**
 * Whether a gate's landing changed its steering file only in widget answers: ticks, selections, own
 * answers after ✏️, and review-checklist ticks or deleted pointers. A prose edit, a renamed option or a
 * footnote is not. A file the person created or deleted is their answer, not an edit of the document.
 */
export const onlyAnswers = (
  widgets: (text: string) => readonly Widget[],
  change: Change | undefined,
): boolean => {
  if (change?.status !== "modified") return true
  const before = change.before ?? ""
  const after = change.after ?? ""
  if (FOOTNOTE_DEFINITION.test(after) && !FOOTNOTE_DEFINITION.test(before)) return false
  const a = widgets(before)
  const b = widgets(after)
  return a.length === b.length && a.every((w, i) => sameButAnswers(w, b[i]!))
}

const hunkKey = ({ checked: _, ...hunk }: WidgetHunk): string => JSON.stringify(hunk)

// Rewrapping a paragraph is no edit: whitespace runs compare equal.
const unwrapped = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "string" ? v.replace(/\s+/g, " ").trim() : v,
  )

const sameButAnswers = (before: Widget, after: Widget): boolean => {
  if (unwrapped(blankAnswers(before)) !== unwrapped(blankAnswers(after))) return false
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

const blankAnswers = (widget: Widget): unknown => {
  const { line: _line, answered: _answered, ...rest } = widget
  switch (rest.kind) {
    case "single-select":
    case "multi-select": {
      const { custom: _custom, ...select } = rest
      return { ...select, options: select.options.map(({ label }) => label) }
    }
    case "boolean":
      return { ...rest, checked: false }
    case "review-checklist":
      return { ...rest, hunks: [] }
    default:
      return rest
  }
}
