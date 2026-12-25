import { advicee as fixtureAdvicee } from "@hapsland/build-tooling/test-support/test-fixtures"
import { it as effectIt } from "@effect/vitest"
import { Effect } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { describe, expect } from "vitest"
import {
  admitObservationEffect,
  registerComposedEditEffect,
  ResidentStartup
} from "@hapsland/resident-transport/resident/client"
import { hookMonotonicMillis } from "@hapsland/resident-transport/resident/hook-clock"
import { residentPaths } from "@hapsland/resident-transport/resident/paths"
import type { DirectObservation } from "@hapsland/native-observation/direct-event/observation"

describe("hook budgets given to resident startup", () => {
  const paths = residentPaths("/controlled-resident")
  const readyStartup = (readiness: Array<number>) =>
    ResidentStartup.of({
      selectedBuild: Effect.succeed(undefined),
      now: hookMonotonicMillis,
      prepare: (_paths, timeoutMs) => Effect.sync(() => void readiness.push(timeoutMs)),
      probe: () => Effect.succeed({ status: "ready", lifetime: "owner", pid: 1, build: "/fixture" }),
      launch: () => Effect.die("an available owner must not launch"),
      wait: () => Effect.void,
      clearDiagnostic: () => Effect.void,
      diagnostic: () => Effect.succeed("")
    })
  const observation: DirectObservation = {
    root: "/fixture",
    rootIdentity: { rootDevice: "1", rootInode: "2", gitDirectory: "/fixture/.git", gitDevice: "1", gitInode: "3" },
    advicee: fixtureAdvicee(),
    candidates: []
  }
  const dispatch = { statePath: "/fixture/state", userConfigPath: null, credential: null, controlled: {} }

  effectIt.effect.each([
    { elapsedMs: 0, hostTimeoutMs: 15_000, readiness: [13_500] },
    { elapsedMs: 4_000, hostTimeoutMs: 7_000, readiness: [1_500] },
    { elapsedMs: 13_500, hostTimeoutMs: 15_000, readiness: [] }
  ])(
    "registers an edit $elapsedMs ms after hook start within its answer deadline",
    ({ elapsedMs, hostTimeoutMs, readiness }) =>
      Effect.gen(function* () {
        const observed: Array<number> = []
        yield* TestClock.adjust(elapsedMs)
        yield* registerComposedEditEffect("/repo", fixtureAdvicee(), 0, hostTimeoutMs, paths).pipe(
          Effect.provideService(ResidentStartup, readyStartup(observed)),
          Effect.ignore
        )
        expect(observed).toEqual(readiness)
      })
  )

  effectIt.effect.each([
    { deadlineAt: 20_000, readiness: 10_000 },
    { deadlineAt: 4_000, readiness: 4_000 },
    { deadlineAt: -5, readiness: 1 }
  ])("admits an observation due at $deadlineAt after a $readiness ms readiness wait", ({ deadlineAt, readiness }) =>
    Effect.gen(function* () {
      const observed: Array<number> = []
      const admission = yield* admitObservationEffect(observation, false, dispatch, deadlineAt, paths).pipe(
        Effect.provideService(ResidentStartup, readyStartup(observed))
      )
      expect(admission).toEqual({ status: "empty" })
      expect(observed).toEqual([readiness])
    })
  )
})
