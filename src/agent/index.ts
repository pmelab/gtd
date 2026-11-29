// `@pmelab/gtd/agent`: the bundled agent adapter, its in-memory twin and the contract test any adapter passes.
export { claude, resolveModel } from "./claude.js"
export { checkAgentAdapter, type AgentHarness } from "./contract.js"
export { fakeAgent, fakeAgentHarness, type FakeAgent, type FakeTurn } from "./fake.js"
