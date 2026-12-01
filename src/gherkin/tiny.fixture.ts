import type { RootSteps, Steps } from "../flows/index.js"
export const tiny = async ({ human, scope }: RootSteps): Promise<void> =>
  scope({}, async ({ agent }: Steps) => {
    await agent("plan", "Write PLAN.md.")
    await human("sign-off")
  })

export default tiny
