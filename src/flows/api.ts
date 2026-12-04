// The authoring surface of `@pmelab/gtd/flows`: every type a workflow or a
// `gtd.config.ts` can name, receive or return. Types only; the runtime imports
// from here, never the reverse.

// ── Agent adapters ──────────────────────────────────────────────────────────

/** The conversation a turn belongs to: gtd derives the id and says whether a turn already landed in it. */
export interface AgentSession {
  /** The conversation id gtd derived for the step's scope. */
  readonly id: string
  /** `true` when a turn already landed in this conversation, so the agent can resume it. */
  readonly resume: boolean
}

/** Everything one agent turn needs. */
export interface AgentTurn {
  /** The prompt, delivered on stdin: it embeds a diff and never fits argv. */
  readonly prompt: string
  /** After a validator retry: the original prompt plus the correction, for a session that cannot resume. */
  readonly fresh: string | null
  /** The conversation the turn belongs to; `undefined` when the step has none. */
  readonly session: AgentSession | undefined
  /** The step's model hint: a real model name, or a hint (`smart`, `base`) the adapter maps. */
  readonly model: string | undefined
  /** The system prompt the step's scope runs with. */
  readonly system: string | undefined
  /** The loop's log file: the adapter appends the agent's raw output. */
  readonly log: string
  /** Aborts the turn (Ctrl+C for one step). */
  readonly signal: AbortSignal
  /** The directory the agent works in. */
  readonly cwd: string
}

/** What an agent turn reports back. */
export interface AgentResult {
  /** The turn did its work. A failed turn never lands as work. */
  readonly ok: boolean
  /** Cost in USD, when the agent reports one. */
  readonly cost: number | undefined
  /** The model that ran, when the adapter resolved one. */
  readonly model: string | undefined
  /** Why the turn failed. */
  readonly failure: string | undefined
}

/** An agent adapter: one method that runs one agent turn. */
export interface AgentAdapter {
  /** Runs `turn` and reports how it went. */
  run(turn: AgentTurn): Promise<AgentResult>
}

/** What `claude()` takes. */
export interface ClaudeOptions {
  /** Maps a model hint (`smart`, `base`) to a model name; an unmapped hint is dropped. Any other value is a real model name. */
  readonly models?: Readonly<Record<string, string>>
  /** Added to the child's environment, over the inherited one. */
  readonly env?: Readonly<Record<string, string | undefined>>
}

// ── Configuration ───────────────────────────────────────────────────────────

/** The repository settings a `gtd.config.ts` exports as `config`. */
export interface GtdConfig {
  /** A remote name: every finished or abandoned process force-pushes its history ref there. */
  readonly historyRemote?: string
  /** The agent adapter `gtd drive` runs turns with. Absent: `claude()`. */
  readonly agent?: AgentAdapter
}

// ── Steering schemas ────────────────────────────────────────────────────────

/** The kind of a widget in a steering file. */
export type WidgetKind =
  | "review-checklist"
  | "single-select"
  | "multi-select"
  | "boolean"
  | "static"

/** One choice of a select widget. */
export interface WidgetChoice {
  /** The choice's text. */
  readonly label: string
  /** Whether the person ticked it. */
  readonly checked: boolean
}

/** The person's own answer to a select widget. */
export interface WidgetCustomAnswer {
  /** What the person wrote. */
  readonly text: string
  /** Whether the person ticked it. */
  readonly checked: boolean
}

/** One pointer of a review checklist. */
export interface WidgetHunk {
  /** The pointer as written, like `./src/a.ts#3-9`. */
  readonly pointer: string
  /** The path the pointer names. */
  readonly path: string
  /** The first line of the range, 1-based. */
  readonly start: number
  /** The last line of the range, inclusive. */
  readonly end: number
  /** The reviewer's note on the hunk. */
  readonly note: string
  /** Whether the person ticked it. */
  readonly checked: boolean
}

interface WidgetBase {
  /** The widget's heading text. */
  readonly title: string
  /** The 1-based line the widget starts on. */
  readonly line: number
  /** Labels of the annotations whose markers sit in the widget. */
  readonly annotations: readonly string[]
  /** `false` only for a single select with no answer and a review checklist with an unticked hunk. */
  readonly answered: boolean
}

interface InputWidgetBase extends WidgetBase {
  /** The markdown between the widget's heading and its checkboxes. */
  readonly description: string
}

/** A widget of a steering file, by `kind`. */
export type Widget =
  | (InputWidgetBase & {
      /** A select widget. */
      readonly kind: "single-select" | "multi-select"
      /** Its choices. */
      readonly options: readonly WidgetChoice[]
      /** The person's own answer, when they gave one. */
      readonly custom?: WidgetCustomAnswer
    })
  | (InputWidgetBase & {
      /** A boolean widget. */
      readonly kind: "boolean"
      /** Its checkbox text. */
      readonly label: string
      /** Whether the person ticked it. */
      readonly checked: boolean
    })
  | (InputWidgetBase & {
      /** A review checklist. */
      readonly kind: "review-checklist"
      /** Its pointers. */
      readonly hunks: readonly WidgetHunk[]
    })
  | (WidgetBase & {
      /** Plain markdown between widgets. */
      readonly kind: "static"
      /** The markdown text. */
      readonly markdown: string
    })

/** One widget part of a section: a single widget, or `many` of them. */
export interface Part {
  /** The kind of widget the part takes. */
  readonly kind: Exclude<WidgetKind, "static">
  /** Whether any number of the widget may follow. */
  readonly many: boolean
  /** Review checklists only: the commit whose change the pointers must stay inside. */
  readonly since?: string
  /** Review checklists only: every changed range since `since` must be listed. */
  readonly coverage?: boolean
  /** Review checklists only: `false` skips the pointer check, for a `since` outside this run. */
  readonly pointers?: false
}

/** One heading of a steering file and the widgets that follow it. */
export interface SectionSpec {
  /** The heading text, matched exactly. */
  readonly heading: string
  /** The widgets, in order. */
  readonly parts: readonly Part[]
}

/** A step's steering schema: plain data, so it travels with the step request. */
export interface Schema {
  /** The repository path of the steering file. */
  readonly steeringFile: string
  /** The sections the file must have. */
  readonly sections: readonly SectionSpec[]
}

/** The typed document: the widgets of each declared section, by heading. */
export interface SteeringDocument {
  /** The widgets of each declared section, by heading. */
  readonly sections: Readonly<Record<string, readonly Widget[]>>
  /** Every widget of the file. */
  readonly widgets: readonly Widget[]
  /** Whether the person left an annotation marker anywhere. */
  readonly annotated: boolean
  /** The widgets whose `answered` is `false`. */
  readonly unanswered: readonly Widget[]
}

// ── Reads ───────────────────────────────────────────────────────────────────

/** One path the last step changed. */
export interface Change {
  /** The repository path. */
  readonly path: string
  /** How the step changed it. */
  readonly status: "added" | "modified" | "deleted"
  /** The content before the step, `undefined` when the step added the path or it could not be read. */
  readonly before: string | undefined
  /** The content the step left, `undefined` when the step deleted the path or it could not be read. */
  readonly after: string | undefined
}

/** A list of changes with lookups by path. */
export interface Changes extends ReadonlyArray<Change> {
  /** The changed paths, in order. */
  readonly paths: readonly string[]
  /** The change of `path`, or `undefined` when the path did not change. */
  readonly get: (path: string) => Change | undefined
}

/** What `changes()` reads: from `since` to `to`, only the paths matching `paths`. */
export interface ChangesOptions {
  /** Defaults to the commit the last landed step started from; any ancestor of the episode base. */
  readonly since?: string
  /** Defaults to the current commit; must be on the branch. */
  readonly to?: string
  /** One glob or a list; a path matching any is kept. */
  readonly paths?: string | readonly string[]
}

/** One changed line range of a path: post-image lines, 1-based and inclusive. */
export interface ChangedRange {
  /** The repository path. */
  readonly path: string
  /** The first changed line. */
  readonly start: number
  /** The last changed line. */
  readonly end: number
}

/** Settings as flow code reads them; `K` narrows to the names a workflow declares. */
export type Settings<K extends string = string> = Readonly<Record<K, string>>

// ── Step options and results ────────────────────────────────────────────────

interface SteeringCommon {
  /** Display name for drivers and viewers. */
  readonly label?: string | undefined
  /** Land this step with no git hooks: its commit runs with `--no-verify`. */
  readonly noHooks?: boolean | undefined
}

/** A step's steering file, read as widgets. */
type SteeringFile = {
  /** The steering file: a `steeringFile(path, …)` schema gtd validates every turn against, or a repository path under `.gtd/`. */
  readonly file?: Schema | string | undefined
}

/** A step that rests on no steering file. */
type NoSteeringFile = {
  /** A step of this kind has no steering file. */
  readonly file?: undefined
}

/** A steering-file declaration shared by the steps that rest on one. */
export type SteeringOptions = SteeringCommon & SteeringFile

/** What a validator is told about the work so far. */
export interface ValidateTurn {
  /** Every change since before the first try, minus the files the validator's own steps wrote. */
  readonly changes: Changes
  /** 1 for the first turn, 2 for the retry at `<step>#2`, and so on. */
  readonly attempt: number
  /** A steering step's own findings for this turn (its file and its one-file rule); empty otherwise. They retry unless the validator returns `stop`. */
  readonly steering: readonly string[]
}

/** A validator's verdict that no retry will help: the step resolves with these errors. */
export interface Stop {
  /** The errors the step resolves with. */
  readonly stop: readonly string[]
}

/** What a validator returns: errors to retry with, `stop(errors)` to resolve the step, or nothing when the turn is fine. */
export type ValidateResult = string | readonly string[] | Stop | undefined

/** Runs after each landed turn; errors it returns become the retry at `<step>#<n>`, `stop(errors)` resolves the step. Only `check`, `run` and `judge` may run inside. */
export type Validate = (turn: ValidateTurn) => Promise<ValidateResult>

interface AgentCommon {
  /** Checks each landed turn. */
  readonly validate?: Validate | undefined
  /** The retry's `content`, instead of the default lead-in plus the errors. */
  readonly correction?: ((errors: readonly string[]) => string) | undefined
}

/** What an agent step takes. */
export type AgentOptions = SteeringOptions & AgentCommon

/** How a human gate on a steering file revises the file when the person changes more than widget answers. */
export interface ReviseOptions {
  /** Added to the default revise prompt. */
  readonly context?: string | undefined
  /** The model the revise turn runs with. */
  readonly model?: string | undefined
  /** The system prompt the revise turn runs with. */
  readonly system?: string | undefined
  /** The skills the revise turn runs with. */
  readonly skills?: readonly string[] | undefined
  /** The most revise turns the gate runs; after them, a landing that changes more than answers shows the gate again without a revise turn. */
  readonly rounds?: number | undefined
}

/** What a human step takes. */
export type HumanOptions = SteeringOptions & {
  /** Runs after each landed turn; errors it returns rest at `<step>#<n>`, shown as the message. */
  readonly validate?: Validate | undefined
  /**
   * With a `file`: a landing that changes more than widget answers (a prose edit, a footnote) runs a
   * revise turn `<step>:revise`, then shows the gate again. `false` resolves the gate with the person's text as it is.
   */
  readonly revise?: false | ReviseOptions | undefined
}

/** What a run step takes. */
export type RunOptions = SteeringCommon & NoSteeringFile

/** What a commit step takes. */
export type CommitOptions = SteeringCommon & NoSteeringFile

/** What a wait step takes. */
export type WaitOptions = SteeringCommon &
  NoSteeringFile & {
    /** The signal kinds this wait accepts. */
    readonly kinds: readonly string[]
    /** gtd itself delivers a `timeout` signal once the wait has rested this long, like `"30s"`, `"5m"`, `"1h"` or `"2d"`. */
    readonly timeout?: string | undefined
  }

/** What a step's landing recorded. `cost` and `seconds` are absent when unknown, never zero. */
export interface Landing {
  /** The landing commit; empty while the turn is still pending. */
  readonly commit: string
  /** The actor the landing is attributed to. */
  readonly author: string
  /** Summed from the landing's `Gtd-Cost:` trailers. */
  readonly cost?: number
  /** The driver's recorded duration of the turn. */
  readonly seconds?: number
}

/** Every step's result carries its landing. */
export interface Landed {
  /** What the landing recorded. */
  readonly landing: Landing
}

/** What a run step resolves to: the body's exit status and its stdout and stderr, merged in order, colour codes stripped. */
export interface RunResult extends Landed {
  /** The body's exit status. */
  readonly exit: number
  /** Stdout and stderr, merged in order. */
  readonly output: string
}

/** What an agent or human step resolves to: the changes the turn made. */
export interface TurnResult extends Landed {
  /** The changes the turn made. */
  readonly changes: Changes
  /** Set when the validator stopped the step: the errors it gave. */
  readonly errors?: readonly string[]
}

/** What a commit step resolves to: the commit it put on the user's branch, `undefined` when nothing was committed. */
export interface CommitResult extends Landed {
  /** The new commit's hash, or `undefined` when nothing was committed. */
  readonly shipped: string | undefined
}

/** News a feed delivered to a process resting at a wait step. */
export interface Signal {
  /** The signal kind, as a wait step's `kinds` names it. */
  readonly kind: string
  /** Changes when the news does. */
  readonly fingerprint: string
  /** When the feed saw it, as an ISO timestamp. */
  readonly at: string
  /** The feed's and the workflow's own; gtd never reads it. */
  readonly data: unknown
}

// ── Judge ───────────────────────────────────────────────────────────────────

/** How a judge answers a question. */
export type JudgePrimitive = "noul" | "choice" | "score"

/** One question put to a judge. */
export interface JudgeQuestion {
  /** The key of the question's answer. */
  readonly id: string
  /** The kind of answer. */
  readonly primitive: JudgePrimitive
  /** What the judge is asked to do. */
  readonly instructions: string
  /** What counts as each answer. */
  readonly criteria: string
}

/** A question as `judge()` takes it: `"yesno"` is another name for `"noul"`. */
export interface JudgeQuestionInput<Id extends string = string> extends Omit<
  JudgeQuestion,
  "id" | "primitive"
> {
  /** The key of the question's answer. */
  readonly id: Id
  /** The kind of answer; `"yesno"` is `"noul"`. */
  readonly primitive: JudgePrimitive | "yesno"
}

/** What `judge()` takes. */
export type JudgeSpec<Q extends readonly JudgeQuestionInput[] = readonly JudgeQuestion[]> =
  SteeringCommon &
    NoSteeringFile & {
      /** The questions the judge answers. */
      readonly questions: Q
      /** What the judge sees. The `judgeBudgetBytes` budget is split evenly across the keys; a value over its share keeps its end. */
      readonly evidence: Readonly<Record<string, string>>
    }

/** One recorded answer. A `noul`'s boolean reads as `"yes"`/`"no"`, a `score` as its decimal string. */
export interface JudgeAnswer {
  /** The answer as text. */
  readonly answer: string
  /** The judge's confidence, 0 to 1. */
  readonly p: number
}

/** What a judge step resolves to. */
export interface Judgment<Id extends string = string> extends Landed {
  /**
   * Every question's answer, `undefined` when the turn landed without a verdict for it.
   * Keyed by the question ids: literal ids allow only themselves, a computed id reads as any string.
   */
  readonly answers: Readonly<Record<Id, JudgeAnswer | undefined>>
  /** The evidence keys the budget cut. */
  readonly truncated: readonly string[]
}

// ── Steps ───────────────────────────────────────────────────────────────────

/** The `agent` step: `agent(prompt, options?)` derives its name, `agent(name, prompt, options?)` is the literal form. */
export interface Agent {
  /** An agent turn with a derived name. */
  (prompt: string, options?: AgentOptions): Promise<TurnResult>
  /** An agent turn with a literal name. */
  (name: string, prompt: string, options?: AgentOptions): Promise<TurnResult>
}

/** The `human` step: a gate where the process rests until a person lands a turn. */
export interface Human {
  /** `message` is what the person sees; it is positional only. */
  (name: string, message: string, options?: HumanOptions): Promise<TurnResult>
  /** A gate with a literal name. */
  (name: string, options?: HumanOptions): Promise<TurnResult>
  /** Derived name. */
  (options?: HumanOptions): Promise<TurnResult>
}

/** The `wait` step: the process rests until a signal of one of `options.kinds` arrives, and resolves to it. */
export interface Wait {
  /** A wait with a derived name. */
  (options: WaitOptions): Promise<Signal>
  /** A wait with a literal name. */
  (name: string, options: WaitOptions): Promise<Signal>
}

/** The `run` step: `body` runs at the edge and its effect on the tree is committed. */
export interface Run {
  /** A run with a derived name. */
  (body: string, options?: RunOptions): Promise<RunResult>
  /** A run with a literal name. */
  (name: string, body: string, options?: RunOptions): Promise<RunResult>
}

/** The `commit` step: squashes the process's work into one commit on the user's branch. */
export interface Commit {
  /** A commit with a derived name. */
  (message: string, options?: CommitOptions): Promise<CommitResult>
  /** A commit with a literal name. */
  (name: string, message: string, options?: CommitOptions): Promise<CommitResult>
}

/** The `judge` step: resolves to what the judge answered, for the flow to decide on. */
export interface Judge {
  /** A judge gate with a derived name. */
  <const Q extends readonly JudgeQuestionInput[] = readonly JudgeQuestion[]>(
    spec: JudgeSpec<Q>,
  ): Promise<Judgment<Q[number]["id"]>>
  /** A judge gate with a literal name. */
  <const Q extends readonly JudgeQuestionInput[] = readonly JudgeQuestion[]>(
    name: string,
    spec: JudgeSpec<Q>,
  ): Promise<Judgment<Q[number]["id"]>>
}

/** What `scope()` takes: the conversation's name and the model, system prompt and skills of its agent steps. */
export interface ScopeOptions {
  /** Prefixes every step name inside, and so names their memory scope. */
  readonly name?: string | undefined
  /** The model every agent step inside runs with. */
  readonly model?: string | undefined
  /** The system prompt every agent step inside runs with. */
  readonly system?: string | undefined
  /** The skills every agent step inside runs with; the environment provides them. */
  readonly skills?: readonly string[] | undefined
}

/** The steps of one conversation: reusable flow code takes these as an argument. */
export interface Steps {
  /** An agent turn. */
  readonly agent: Agent
  /** A human gate. */
  readonly human: Human
  /** A wait for a signal. */
  readonly wait: Wait
  /** A script run at the edge. */
  readonly run: Run
  /** The commit onto the user's branch. */
  readonly commit: Commit
  /** A judge gate. */
  readonly judge: Judge
  /**
   * Run `fn` in a conversation of its own: `scope("build", fn)` prefixes every step name
   * with `build.` (also their memory scope); an object may add the model, system prompt and
   * skills its agent steps run with. One call is one conversation — put it outside a loop
   * to keep a conversation across iterations.
   */
  readonly scope: <T>(scope: string | ScopeOptions, fn: (steps: Steps) => Promise<T>) => Promise<T>
}

/** What a flow receives: the steps of the root conversation, which has no `agent`. */
export type RootSteps = Omit<Steps, "agent">

/** A workflow's one flow. */
export type Flow = (steps: RootSteps) => Promise<unknown>

/** What `workflow(flow, options)` takes. */
export interface WorkflowOptions {
  /** Parameters this workflow declares: each a string a `gtd start` may override with `--param`. */
  readonly params?: Readonly<Record<string, string>> | undefined
  /** Parameters that `gtd start` refuses to leave empty. */
  readonly required?: readonly string[] | undefined
  /** Per-parameter check at `gtd start`: the allowed values, or `"number"`. */
  readonly checks?: Readonly<Record<string, "number" | readonly string[]>> | undefined
  /** Environment variables this workflow names, with defaults: scripts read `GTD_<NAME>`, prompts say `{{env.<name>}}`. */
  readonly env?: Readonly<Record<string, string>> | undefined
}

// ── What a driver or the testkit receives ───────────────────────────────────

/** A step's options as the engine receives them: `file` is the path, the schema (if any) beside it. */
export type Resolved<O> = O extends unknown
  ? Omit<O, "file"> & {
      /** The steering file's path. */
      readonly file?: string | undefined
      /** The schema `file` came from, when the author gave one. */
      readonly schema?: Schema | undefined
    }
  : never

/** What the engine hands an agent step: its own options plus its scope's conversation identity. */
export type AgentRequestOptions = Resolved<AgentOptions> &
  Pick<ScopeOptions, "model" | "system" | "skills">

/** One step as a driver receives it, by `kind`. */
export type StepRequest =
  | {
      /** An agent turn. */
      readonly kind: "agent"
      /** The step's name. */
      readonly name: string
      /** The prompt. */
      readonly prompt: string
      /** The step's options. */
      readonly options: AgentRequestOptions
      /** On a validator retry: the step's original prompt (`prompt` is then the correction). */
      readonly original?: string
    }
  | {
      /** A human gate. */
      readonly kind: "human"
      /** The step's name. */
      readonly name: string
      /** What the person sees. */
      readonly message?: string
      /** The step's options. */
      readonly options: Resolved<HumanOptions>
    }
  | {
      /** A script run. */
      readonly kind: "run"
      /** The step's name. */
      readonly name: string
      /** The script. */
      readonly body: string
      /** The step's options. */
      readonly options: RunOptions
    }
  | {
      /** A wait for a signal. */
      readonly kind: "wait"
      /** The step's name. */
      readonly name: string
      /** The step's options. */
      readonly options: WaitOptions
    }
  | {
      /** The commit onto the user's branch. */
      readonly kind: "commit"
      /** The step's name. */
      readonly name: string
      /** The commit message. */
      readonly message: string
      /** The step's options. */
      readonly options: CommitOptions
    }
  | {
      /** A judge gate. */
      readonly kind: "judge"
      /** The step's name. */
      readonly name: string
      /** The questions put to the judge. */
      readonly questions: readonly JudgeQuestion[]
      /** What the judge sees. */
      readonly evidence: Readonly<Record<string, string>>
      /** The step's options. */
      readonly options: SteeringCommon & NoSteeringFile
    }
