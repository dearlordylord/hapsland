import { it } from "@effect/vitest"
import { expect } from "vitest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import { machineClockLayer } from "@hapsland/runtime-environment/runtime/machine-clock"
import {
  hookBudget,
  HookDeadlinePassed,
  hookMonotonicMillis,
  monotonicNow
} from "@hapsland/resident-transport/resident/hook-clock"

it.effect("keeps hook deadlines on the injected caller Clock", () =>
  Effect.gen(function* () {
    const before = yield* hookMonotonicMillis
    yield* TestClock.adjust(2_501)
    expect((yield* hookMonotonicMillis) - before).toBe(2_501)
  })
)

const spendMs = (ms: number) => Effect.succeed(ms)

it.effect("hands each call the time left before the hook budget's deadline", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust(1_000)
    const budget = hookBudget(5_000)
    expect(yield* budget.spend(spendMs)).toBe(4_000)
    expect(yield* budget.spend(spendMs, 250)).toBe(250)
    expect(yield* budget.remaining(10_000)).toBe(4_000)
    yield* TestClock.adjust(5_000)
    expect(yield* budget.spend(() => Effect.die("must not start")).pipe(Effect.flip)).toBeInstanceOf(HookDeadlinePassed)
    expect(yield* budget.remaining(10_000)).toBe(0)
  })
)

it.effect("abandons a task that fails or outlasts the hook budget", () =>
  Effect.gen(function* () {
    const budget = hookBudget(1_000)
    expect(yield* budget.attempt(Effect.succeed("answered"))).toBe("answered")
    expect(yield* budget.attempt(Effect.fail("refused"))).toBeUndefined()
    const waiting = yield* budget.attempt(Effect.never).pipe(Effect.forkChild)
    yield* TestClock.adjust(1_000)
    expect(yield* Fiber.join(waiting)).toBeUndefined()
    expect(yield* budget.attempt(Effect.die("must not start"))).toBeUndefined()
  })
)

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
