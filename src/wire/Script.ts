import { WIRE_SCHEMA } from "./constants.js"

/** `--json` of every command that makes a git write and has nothing else to decide on: abandon, restore, start, door, repin, history fetch. */
export interface ScriptFields {
  readonly schema: number
  /** What the write reported: its outcome line. */
  readonly outcome: string
}

export const scriptFields = (outcome: string): ScriptFields => ({ schema: WIRE_SCHEMA, outcome })

export const renderScriptJson = (fields: ScriptFields): string => JSON.stringify(fields) + "\n"
