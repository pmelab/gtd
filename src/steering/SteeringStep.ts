import { formatFinding } from "./SteeringFormat.js"
import { agentFindings } from "./WidgetRules.js"
import { parseWidgets, type WidgetKind } from "./Widgets.js"

interface SteeringStepOptions {
  readonly widgets?: readonly WidgetKind[] | undefined
}

/**
 * Everything a steering step's turn must fix, as `file:line: message` lines:
 * the file is missing, a widget is broken, an annotation is left, a widget
 * kind is not allowed.
 */
export const steeringStepFindings = (
  file: string,
  content: string | undefined,
  options: SteeringStepOptions = {},
): readonly string[] => {
  if (content === undefined)
    return [
      `${file} does not exist: write it — this step answers only through that file, with widgets`,
    ]
  const doc = parseWidgets(content)
  return [...doc.findings, ...agentFindings(doc, { allow: options.widgets })].map((finding) =>
    formatFinding(file, finding),
  )
}
