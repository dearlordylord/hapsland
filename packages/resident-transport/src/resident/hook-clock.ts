import { machineMonotonicNanos } from "@hapsland/runtime-environment/runtime/machine-clock"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"

/** Shared machine monotonic milliseconds; never a wall clock or runtime turn ID. */
export const monotonicNow = (): number => Number(machineMonotonicNanos()) / 1_000_000

// Read the machine clock before performance.now for a conservative lower bound
// on process start, including imports/startup before this module executes.
const sampledNow = monotonicNow()
export const hookProcessStartedAt = sampledNow - performance.now()
/**
 * A host abandons a pre-edit hook at its declared timeout and runs the edit tool.
 * Admission closes this margin earlier, so a permit is only issued while the host
 * still holds the tool. The margin covers host spawn before `hookProcessStartedAt`.
 * Bend receives the host timeout and this margin and owns the window decision.
 */
export const PRE_EDIT_HOST_MARGIN_MS = 3_000
/** The hook answers the host by this offset, halfway into the margin before the host timeout. */
export const preEditHookDeadlineMs = (hostTimeoutMs: number): number =>
  Math.max(0, hostTimeoutMs - PRE_EDIT_HOST_MARGIN_MS / 2)

/** Caller Clock deadline coordinate; production roots provide the shared machine-monotonic domain. */
export const hookMonotonicMillis = Clock.monotonicTimeNanos.pipe(Effect.map((now) => Number(now) / 1_000_000))
