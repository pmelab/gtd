import { formatFinding } from "./SteeringFormat.js"
import { agentFindings } from "./WidgetRules.js"
import { parseWidgets } from "./Widgets.js"

/**
 * Everything a steering step's turn must fix, as `file:line: message` lines:
 * the file is missing, a widget is broken, an annotation is left.
 */
export const steeringStepFindings = (
  file: string,
  content: string | undefined,
): readonly string[] => {
  if (content === undefined)
    return [
      `${file} does not exist: write it — this step answers only through that file, with widgets`,
    ]
  const doc = parseWidgets(content)
  return [...doc.findings, ...agentFindings(doc)].map((finding) => formatFinding(file, finding))
}
