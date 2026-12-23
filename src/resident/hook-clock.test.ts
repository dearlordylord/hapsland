import { it } from "@effect/vitest"
import { expect } from "vitest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as TestClock from "effect/testing/TestClock"
import { machineClockLayer } from "@hapsland/runtime-environment/runtime/machine-clock"
import {
  hookMonotonicMillis,
  monotonicNow,
  preEditHookDeadlineMs
} from "@hapsland/resident-transport/resident/hook-clock"

it.effect("keeps hook deadlines on the injected caller Clock", () =>
  Effect.gen(function* () {
    const before = yield* hookMonotonicMillis
    yield* TestClock.adjust(2_501)
    expect((yield* hookMonotonicMillis) - before).toBe(2_501)
  })
)

it("answers the host between the admission window and the host timeout", () => {
  expect(preEditHookDeadlineMs(15_000)).toBe(13_500)
  expect(preEditHookDeadlineMs(1_000)).toBe(0)
})

it.effect("uses the OS monotonic coordinate only when the production clock layer is provided", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("42 seconds")
    const injectedWall = yield* Clock.currentTimeMillis
    const lower = monotonicNow()
    const observed = yield* Effect.gen(function* () {
      return { monotonic: yield* hookMonotonicMillis, wall: yield* Clock.currentTimeMillis }
    }).pipe(Effect.provide(machineClockLayer))
    const upper = monotonicNow()
    expect(observed.monotonic).toBeGreaterThanOrEqual(lower)
    expect(observed.monotonic).toBeLessThanOrEqual(upper)
    expect(observed.wall).toBe(injectedWall)
    expect(yield* hookMonotonicMillis).toBe(42_000)
  })
)
