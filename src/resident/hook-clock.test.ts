import { it } from "@effect/vitest"
import { expect } from "vitest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as TestClock from "effect/testing/TestClock"
import { machineClockLayer } from "@hapsland/runtime-environment/runtime/machine-clock"
import {
  hookMonotonicMillis,
  monotonicNow,
  PRE_EDIT_HOST_MARGIN_MS,
  preEditHookDeadlineMs
} from "@hapsland/resident-transport/resident/hook-clock"
import { commandHooks, piHookCommand } from "@hapsland/runtime-environment/runtime/hook-catalog"

it.effect("keeps hook deadlines on the injected caller Clock", () =>
  Effect.gen(function* () {
    const before = yield* hookMonotonicMillis
    yield* TestClock.adjust(2_501)
    expect((yield* hookMonotonicMillis) - before).toBe(2_501)
  })
)

it.each([
  ["Claude", commandHooks.claude.beforeEdit.timeout * 1000],
  ["Codex", commandHooks.codex.beforeEdit.timeout * 1000],
  ["Pi", piHookCommand.timeoutMs]
])("answers the %s host between the admission window and the host timeout", (_host, hostTimeoutMs) => {
  const windowEnd = hostTimeoutMs - PRE_EDIT_HOST_MARGIN_MS
  expect(windowEnd).toBeGreaterThan(0)
  expect(preEditHookDeadlineMs(hostTimeoutMs)).toBeGreaterThan(windowEnd)
  expect(preEditHookDeadlineMs(hostTimeoutMs)).toBeLessThan(hostTimeoutMs)
})

it("gives no time to a host timeout inside the margin", () => {
  expect(preEditHookDeadlineMs(PRE_EDIT_HOST_MARGIN_MS / 2)).toBe(0)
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
