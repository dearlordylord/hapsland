import { machineMonotonicNanos } from "@hapsland/runtime-environment/runtime/machine-clock"
import * as Clock from "effect/Clock"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"

/** Shared machine monotonic milliseconds; never a wall clock or runtime turn ID. */
export const monotonicNow = (): number => Number(machineMonotonicNanos()) / 1_000_000

// Read the machine clock before performance.now for a conservative lower bound
// on process start, including imports/startup before this module executes.
const sampledNow = monotonicNow()
export const hookProcessStartedAt = sampledNow - performance.now()

/** Caller Clock deadline coordinate; production roots provide the shared machine-monotonic domain. */
export const hookMonotonicMillis = Clock.monotonicTimeNanos.pipe(Effect.map((now) => Number(now) / 1_000_000))

export class HookDeadlinePassed extends Data.TaggedError("HookDeadlinePassed") {}
export const onHookDeadlinePassed =
  <B, E2 = never>(answer: Effect.Effect<B, E2>) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.catchIf(
      self,
      (error) => error instanceof HookDeadlinePassed,
      () => answer
    ) as Effect.Effect<A | B, Exclude<E, HookDeadlinePassed> | E2, R>

export interface HookBudget {
  readonly remaining: (capMs?: number) => Effect.Effect<number>
  /** Hands the time left to `use`, which must enforce it itself. */
  readonly spend: <A, E, R>(
    use: (ms: number) => Effect.Effect<A, E, R>,
    capMs?: number
  ) => Effect.Effect<A, E | HookDeadlinePassed, R>
  /** Enforces the time left on `task`; any failure or timeout becomes undefined. */
  readonly attempt: <A, E, R>(task: Effect.Effect<A, E, R>) => Effect.Effect<A | undefined, never, R>
}

export const hookBudget = (deadlineAt: number): HookBudget => {
  const remaining = (capMs = Number.POSITIVE_INFINITY) =>
    hookMonotonicMillis.pipe(Effect.map((now) => Math.max(0, Math.min(capMs, deadlineAt - now))))
  const spend = <A, E, R>(use: (ms: number) => Effect.Effect<A, E, R>, capMs?: number) =>
    Effect.flatMap(
      remaining(capMs),
      (ms): Effect.Effect<A, E | HookDeadlinePassed, R> => (ms > 0 ? use(ms) : Effect.fail(new HookDeadlinePassed()))
    )
  return {
    remaining,
    spend,
    attempt: (task) =>
      spend((ms) => task.pipe(Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.succeed(undefined) }))).pipe(
        Effect.catch(() => Effect.succeed(undefined))
      )
  }
}
