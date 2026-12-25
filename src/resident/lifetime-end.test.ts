import { reviewControlsLayer } from "@hapsland/build-tooling/test-support/review-controls"
import { nativeDeferred as deferred } from "@hapsland/build-tooling/test-support/native-deferred"
import {
  addEvent,
  makeReviewGitFixture as makeGitFixture,
  put
} from "@hapsland/build-tooling/test-support/test-fixtures"
import { configuredRules } from "@hapsland/build-tooling/test-support/default-rules"
import { readActivity, recordActivity } from "@hapsland/activity-observation/activity/status"
import { LIFETIME_END_CAUSES, type LifetimeEndCause } from "@hapsland/activity-observation/activity/lifetime-end"
import { adaptCodexDirectEvent } from "@hapsland/native-observation/direct-event/adapter"
import { residentPaths } from "@hapsland/resident-transport/resident/paths"
import type { ResidentReviewExecutionContext } from "@hapsland/resident-transport/resident/protocol"
import { VIRTUAL_ROUND_QUIET_MS } from "@hapsland/resident-runtime/resident/composed-delivery"
import { PENDING_ADVICE_EXPIRY_MS } from "@hapsland/resident-runtime/resident/collection"
import * as Effect from "effect/Effect"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { acquireResidentFixture, type ResidentRuntime } from "./runtime-fixture.ts"

const dispatchWithProbability = (root: string, probability: number): ResidentReviewExecutionContext => ({
  statePath: join(root, "consent"),
  activityPath: join(root, "activity"),
  userConfigPath: join(root, "absent-user"),
  credential: null,
  controlled: {
    answers: Object.fromEntries(configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability }]))
  }
})

describe("idle retirement", () => {
  it("keeps idle cleanup busy while a review runs and while its advice is pending", async () => {
    const root = await makeGitFixture()
    await put(root, "type.ts", "type OrderCount = number\n")
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root)))
    if (observation === undefined) throw new Error("missing fixture observation")
    const started = deferred()
    const release = deferred()
    let clock = 1_000
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), () => clock, {
      reviewControls: reviewControlsLayer({
        beforeEvaluate: () =>
          Effect.gen(function* () {
            yield* started.complete()
            yield* release.wait
          })
      })
    })
    expect((await Effect.runPromise(server.admit(observation, dispatchWithProbability(root, 0.9), true))).status).toBe(
      "accepted"
    )
    await started.promise
    expect(Effect.runSync(server.cleanup())).toBe("busy")
    release.resolve()
    await Effect.runPromise(server.whenIdle())
    expect(await Effect.runPromise(server.pendingAdviceMetadata())).not.toEqual([])
    expect(Effect.runSync(server.cleanup())).toBe("busy")
    clock += PENDING_ADVICE_EXPIRY_MS
    expect(Effect.runSync(server.sweepQuietRounds(clock))).toBe(0)
    expect(await Effect.runPromise(server.pendingAdviceMetadata())).toEqual([])
    expect(Effect.runSync(server.cleanup())).toBe("busy")
    expect(Effect.runSync(server.sweepQuietRounds(clock + VIRTUAL_ROUND_QUIET_MS))).toBe(1)
    expect(Effect.runSync(server.cleanup())).toBe("cleaned")
  })
})

const endLifetime: Record<LifetimeEndCause, (server: ResidentRuntime, quietAt: number) => Promise<void>> = {
  "idle-retirement": async (server, quietAt) => {
    expect(Effect.runSync(server.sweepQuietRounds(quietAt))).toBe(1)
    expect(
      await Effect.runPromise(
        server.handle({ requestRoute: "shared", operation: "cleanup", lifetime: server.lifetime })
      )
    ).toEqual({ status: "cleaned" })
  },
  replaced: async (server) => {
    expect(
      await Effect.runPromise(
        server.handle({ requestRoute: "shared", operation: "replace", lifetime: server.lifetime })
      )
    ).toEqual({ status: "replacing" })
  },
  stopped: async () => {}
}

describe("resident lifetime end", () => {
  it.each(LIFETIME_END_CAUSES)("names %s as the end of a lifetime that left an event pending", async (cause) => {
    const root = await makeGitFixture()
    await put(root, "quiet.ts", "type QuietCount = number\n")
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root, ["quiet.ts"])))
    if (observation === undefined) throw new Error("missing fixture observation")
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), () => 1_000)
    const dispatch = dispatchWithProbability(root, 0)
    expect((await Effect.runPromise(server.admit(observation, dispatch, true))).status).toBe("accepted")
    await Effect.runPromise(server.whenIdle())
    expect(Effect.runSync(server.sweepQuietRounds(1_000))).toBe(0)
    recordActivity({
      statePath: dispatch.activityPath,
      root,
      advicee: { ...observation.advicee, toolUseId: "in-flight", turnId: "in-flight" },
      lifetime: server.lifetime,
      stage: "pending"
    })
    await endLifetime[cause](server, 1_000 + VIRTUAL_ROUND_QUIET_MS)
    await Effect.runPromise(server.close)
    const activity = readActivity({
      statePath: join(root, "activity"),
      root,
      sessionId: observation.advicee.sessionId,
      resident: { available: false }
    })
    expect(activity.counts).toMatchObject({ clear: 1, "restarted/lost": 1 })
    expect(activity.lostByLifetimeEnd).toEqual({
      "idle-retirement": 0,
      replaced: 0,
      stopped: 0,
      unrecorded: 0,
      [cause]: 1
    })
  })
})
