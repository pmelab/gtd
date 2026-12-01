import { afterEach, describe, expect, expectTypeOf, it } from "vitest"
import {
  FLOWS_PROTOCOL,
  FlowsProtocolError,
  envSettings,
  envSettingsOf,
  changedRanges,
  head,
  human,
  installContext,
  markedOptions,
  judge,
  kept,
  mark,
  protocolMismatch,
  rootSteps,
  agent,
  settings,
  settingsOf,
  workflow,
  type FlowContext,
  type AgentOptions,
  type HumanOptions,
  type Judgment,
  type RunOptions,
  type Settings,
  type StepRequest,
} from "./runtime.js"

afterEach(() => installContext(undefined))

const context = { head: () => "h1" } as unknown as FlowContext
const globals = globalThis as Record<symbol, unknown>
const CONTEXT_KEY = Symbol.for("@pmelab/gtd/flow-context")
const PROTOCOL_KEY = Symbol.for("@pmelab/gtd/flow-protocol")

describe("the flows protocol handshake", () => {
  it("reads the context when the engine installed the facade's protocol", () => {
    installContext(context)
    expect(head()).toBe("h1")
  })

  it("tells a newer engine to have the workflow's package upgraded", () => {
    installContext(context)
    globals[PROTOCOL_KEY] = FLOWS_PROTOCOL + 1
    expect(() => head()).toThrow(FlowsProtocolError)
    expect(() => head()).toThrow(
      `gtd: the workflow speaks flows protocol ${FLOWS_PROTOCOL}, but the engine installed protocol ${FLOWS_PROTOCOL + 1} — upgrade the @pmelab/gtd the workflow imports`,
    )
    expect(protocolMismatch()).toBeInstanceOf(FlowsProtocolError)
  })

  it("tells an older engine to be upgraded", () => {
    installContext(context)
    globals[PROTOCOL_KEY] = FLOWS_PROTOCOL - 1
    expect(() => head()).toThrow(
      `engine installed protocol ${FLOWS_PROTOCOL - 1} — upgrade the gtd that runs it`,
    )
  })

  it("refuses an engine that installs no protocol number: it speaks protocol 1", () => {
    delete globals[PROTOCOL_KEY]
    globals[CONTEXT_KEY] = context
    expect(() => head()).toThrow(FlowsProtocolError)
  })

  it("keeps the outside-a-replay error when nothing is installed", () => {
    expect(() => head()).toThrow(
      new Error("gtd: a workflow step or helper was called outside a gtd replay"),
    )
  })
})

describe("mark()", () => {
  const withMark = () => {
    const calls: [string, string][] = []
    installContext({ mark: (n: string, v: string) => calls.push([n, v]) } as unknown as FlowContext)
    return calls
  }

  it("forwards name and value to the context", () => {
    const calls = withMark()
    mark("risk-tier", "high")
    mark("production-signal", "error rate")
    expect(calls).toEqual([
      ["risk-tier", "high"],
      ["production-signal", "error rate"],
    ])
  })

  it("throws the upgrade message on a context without mark", () => {
    installContext(context)
    expect(() => mark("a", "b")).toThrow(
      "gtd: mark() needs a newer gtd — upgrade the gtd that runs it",
    )
  })

  it.each(["", "Risk", "1a", "a_b", "-a", "risk-tier\n"])("rejects the name %j", (name) => {
    const calls = withMark()
    expect(() => mark(name, "v")).toThrow(/mark\(\)/)
    expect(calls).toEqual([])
  })

  it.each(["", " ", " x ", "x\t", "a\nGtd-Approved: {}", "a\rb", "a\u001bb", "a\u2028b", "high\n"])(
    "rejects the value %j",
    (value) => {
      const calls = withMark()
      expect(() => mark("risk-tier", value)).toThrow(/one line/)
      expect(calls).toEqual([])
    },
  )
})

describe("kept()", () => {
  const change = { path: "a.ts", status: "added", before: undefined, after: "a" } as const
  const withKept = (tip: unknown) =>
    installContext({
      kept: (name: string) => (name === "naive" ? tip : undefined),
    } as unknown as FlowContext)

  it("returns undefined as given", () => {
    withKept(undefined)
    expect(kept("naive")).toBeUndefined()
  })

  it("wraps a tip's changes with paths and get", () => {
    withKept({ hash: "abc", changes: [change] })
    const tip = kept("naive")
    expect(tip?.hash).toBe("abc")
    expect(tip?.changes.paths).toEqual(["a.ts"])
    expect(tip?.changes.get("a.ts")?.after).toBe("a")
    expect(tip?.changes.get("b.ts")).toBeUndefined()
    expect(tip?.changes).toHaveLength(1)
    expect(kept("other")).toBeUndefined()
  })

  it("throws the upgrade message on a context without kept", () => {
    installContext(context)
    expect(() => kept("naive")).toThrow(
      "gtd: kept() needs a newer gtd — upgrade the gtd that runs it",
    )
  })
})

/** A context that records every step request and resolves it with `reply`. */
const recording = (reply?: unknown) => {
  const requests: StepRequest[] = []
  installContext({
    step: async (request: StepRequest) => {
      requests.push(request)
      return reply
    },
    vars: { greeting: "hi" },
    env: { testCommand: "npm test" },
  } as unknown as FlowContext)
  return requests
}

describe("agent()", () => {
  it("takes no model, system prompt or skills — they belong to the scope", () => {
    // @ts-expect-error a conversation's identity is the scope's
    void (() => agent("a", "p", { model: "m" }))
    // @ts-expect-error a conversation's identity is the scope's
    void (() => agent("a", "p", { system: "s" }))
    // @ts-expect-error a conversation's identity is the scope's
    void (() => agent("a", "p", { skills: ["x"] }))
    expectTypeOf(agent).toBeCallableWith("a", "p", { allowEmpty: true })
  })

  it("refuses a model at runtime too", async () => {
    installContext({ head: () => "h" } as unknown as FlowContext)
    await expect(agent("a", "p", { model: "m" } as AgentOptions)).rejects.toThrow(/scope\(\{ model/)
  })

  it("is reachable only through a scope", () => {
    expect("agent" in rootSteps).toBe(false)
    expectTypeOf(rootSteps.scope).toBeCallableWith("c", async (steps) => steps.agent("a", "p"))
  })
})

describe("human()", () => {
  it("takes its message positionally, the rest as options", async () => {
    const requests = recording()
    await human("gate", "Sign off.", { acceptClean: true })
    await human("plain", { message: "As before." })
    await human("bare")
    expect(requests.map((r) => (r.kind === "human" ? r.options : undefined))).toEqual([
      { acceptClean: true, message: "Sign off." },
      { message: "As before." },
      {},
    ])
  })

  it("types the positional form without a message option", () => {
    expectTypeOf(human).toBeCallableWith("gate", "Sign off.")
    expectTypeOf(human).toBeCallableWith("gate", { message: "m" } satisfies HumanOptions)
    // @ts-expect-error -- the message is positional in this form
    void (() => human("gate", "m", { message: "twice" }))
  })
})

describe("judge()", () => {
  const question = { id: "ok", instructions: "Is it?", criteria: "yes or no" } as const

  it("hands a yesno question on as noul, and passes base through", async () => {
    const requests = recording({ answers: {}, truncated: [] })
    await judge("judging", {
      questions: [{ ...question, primitive: "yesno" }],
      evidence: { a: "b" },
      base: "abc",
      label: "Judging",
    })
    expect(requests).toEqual([
      {
        kind: "judge",
        name: "judging",
        questions: [{ ...question, primitive: "noul" }],
        evidence: { a: "b" },
        options: { base: "abc", label: "Judging" },
      },
    ])
  })

  it("keys the answers by the question ids: a literal id allows only itself, a computed one any key", () => {
    const judged = () =>
      judge("j", {
        questions: [
          { ...question, primitive: "noul" },
          { ...question, id: "shape", primitive: "choice" },
        ],
        evidence: {},
      })
    expectTypeOf(judged).returns.resolves.toEqualTypeOf<Judgment<"ok" | "shape">>()
    expectTypeOf<Judgment<"ok">["answers"]>().toHaveProperty("ok")
    // @ts-expect-error -- "nope" is no question's id
    void ((j: Judgment<"ok">) => j.answers.nope)
    const computed = (j: Judgment, id: string) => j.answers[id]
    expectTypeOf(computed).returns.toEqualTypeOf<
      { readonly answer: string; readonly p: number } | undefined
    >()
    const ids = ["a", "b"].map(
      (i) => ({ ...question, id: `standard-${i}`, primitive: "noul" }) as const,
    )
    const judgedComputed = () => judge("k", { questions: ids, evidence: {} })
    expectTypeOf(judgedComputed).returns.resolves.toEqualTypeOf<Judgment<`standard-${string}`>>()
    expectTypeOf<Judgment<"ok">>().toMatchTypeOf<Judgment>()
  })
})

describe("settings", () => {
  it("read the replay's process and environment settings", () => {
    recording()
    expect(settings.greeting).toBe("hi")
    expect(envSettings.testCommand).toBe("npm test")
  })

  it("settingsOf() types the declared names, reading the same settings", () => {
    const defaults = { greeting: "hello" }
    const envDefaults = { testCommand: "npm test" }
    const typed = settingsOf(defaults)
    const typedEnv = envSettingsOf(envDefaults)
    recording()
    expect(typed.greeting).toBe("hi")
    expect(typedEnv.testCommand).toBe("npm test")
    expectTypeOf(typed.greeting).toEqualTypeOf<string>()
    expectTypeOf(typed).toEqualTypeOf<Settings<"greeting">>()
    // @ts-expect-error -- not a declared name
    void typed.greting
  })

  it("can be taken outside a replay, read inside one", () => {
    expect(() => settingsOf({ a: "" })).not.toThrow()
  })
})

describe("workflow()", () => {
  it("returns a new marked flow that runs the one it is given, which stays unmarked", async () => {
    let ran = 0
    const flow = async function feature(): Promise<void> {
      ran++
    }
    const marked = workflow(flow, { defaults: { a: "1" } })
    expect(marked).not.toBe(flow)
    expect(marked.name).toBe("feature")
    expect(markedOptions(flow)).toBeUndefined()
    expect(markedOptions(marked)).toEqual({ defaults: { a: "1" } })
    await marked(rootSteps)
    expect(ran).toBe(1)
    expect(markedOptions(workflow(async () => {}))).toEqual({})
    expect(markedOptions({})).toBeUndefined()
  })

  it("re-wraps a marked flow with the options it is given, the old ones not inherited", () => {
    const library = workflow(async () => {}, { defaults: { a: "1" }, summary: () => "s" })
    const mine = workflow(library, { envDefaults: { b: "2" } })
    expect(markedOptions(mine)).toEqual({ envDefaults: { b: "2" } })
    expect(markedOptions(library)).toEqual({ defaults: { a: "1" }, summary: expect.any(Function) })
  })

  it("takes a factory build's options, its flow aside", () => {
    expectTypeOf(workflow).toBeCallableWith(async () => {}, {
      defaults: { a: "1" },
      envDefaults: { b: "2" },
      steering: { ".gtd/A.md": "qa" },
      base: () => undefined,
      summary: () => "s",
    })
    // @ts-expect-error -- the flow is the first argument
    void (() => workflow(async () => {}, { flow: async () => {} }))
  })
})

describe("step options", () => {
  it("reject the combinations replay refuses", () => {
    // @ts-expect-error -- a run step rests on no steering file
    expectTypeOf<{ file: ".gtd/A.md" }>().toMatchTypeOf<RunOptions>()
    expectTypeOf<{ file: ".gtd/A.md"; widgets: ["boolean"] }>().toMatchTypeOf<AgentOptions>()
    expectTypeOf<{ approve: true; message: "m" }>().toMatchTypeOf<HumanOptions>()
    // @ts-expect-error -- approve excludes file
    expectTypeOf<{ approve: true; file: ".gtd/A.md" }>().toMatchTypeOf<HumanOptions>()
    expectTypeOf<{ keep: true; allowEmpty: false }>().toMatchTypeOf<AgentOptions>()
    // @ts-expect-error -- keep excludes allowEmpty
    expectTypeOf<{ keep: true; allowEmpty: true }>().toMatchTypeOf<AgentOptions>()
  })
})

describe("changedRanges", () => {
  const lineRanges = (before: string, after: string) => {
    const a = before.split("\n")
    const b = after.split("\n")
    const start = a.findIndex((line, i) => line !== b[i])
    return start === -1 ? [] : [{ start: start + 1, end: start + 1 }]
  }
  const change = (path: string, before: string | undefined, after: string | undefined) => ({
    path,
    status: "modified" as const,
    before,
    after,
  })

  it("ranges every path with a post-image and skips a deleted path", () => {
    installContext({ lineRanges } as unknown as FlowContext)
    expect(
      changedRanges([
        change("added.ts", undefined, "x"),
        change("changed.ts", "a\nb\nc", "a\nB\nc"),
        change("gone.ts", "a", undefined),
      ]),
    ).toEqual([
      { path: "added.ts", start: 1, end: 1 },
      { path: "changed.ts", start: 2, end: 2 },
    ])
  })

  it("tells an older engine to be upgraded", () => {
    installContext({} as unknown as FlowContext)
    expect(() => changedRanges([])).toThrow("changedRanges() needs a newer gtd")
  })
})
