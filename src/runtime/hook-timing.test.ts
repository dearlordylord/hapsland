import { Effect } from "effect"
import { expect, it } from "vitest"
import { makeResidentState } from "@hapsland/resident-runtime/resident/capacity"
import { commandHooks, commandHookTimeoutMs, piHookCommand } from "@hapsland/runtime-environment/runtime/hook-catalog"
import {
  EDIT_PERMIT_EXPIRY_MS,
  hookAnswerDeadline,
  MAX_HOST_TIMEOUT_MS
} from "@hapsland/runtime-environment/runtime/hook-timing"
import {
  DEFAULT_EDIT_PERMIT_LIMITS,
  DEFAULT_VIRTUAL_ROUND_QUIET_MS
} from "@hapsland/runtime-inputs/configuration/types"

const registeringHooks = [
  ...Object.entries(commandHooks).flatMap(([runtime, hooks]) =>
    Object.values(hooks)
      .filter((hook) => hook.event === "PreToolUse")
      .map((hook) => [`${runtime} ${hook.event}`, commandHookTimeoutMs(hook)] as const)
  ),
  ["pi tool_call", piHookCommand.timeoutMs] as const
]

it.each(registeringHooks)(
  "closes Bend's %s pre-edit window before the hook answers, and answers before the host timeout",
  (_hook, hostTimeoutMs) => {
    const startedAt = 1_000
    const answerBy = hookAnswerDeadline(startedAt, hostTimeoutMs)
    const delivery = Effect.runSync(makeResidentState()).delivery()
    const register = (partition: string, now: number) =>
      Effect.runSync(
        delivery.registerEdit(partition, "edit", {
          status: "measured",
          startedAt,
          hostTimeoutMs,
          now,
          limits: DEFAULT_EDIT_PERMIT_LIMITS,
          quietMs: DEFAULT_VIRTUAL_ROUND_QUIET_MS
        })
      )
    expect(register("at-start", startedAt)).toEqual({ accepted: true })
    expect(register("before-answer", answerBy - 1)).toEqual({
      accepted: false,
      cause: { kind: "admission-denied", rejection: "LateInvocation" }
    })
    expect(answerBy).toBeLessThan(startedAt + hostTimeoutMs)
  }
)

it("answers at once when the host timeout leaves no time", () => {
  expect(hookAnswerDeadline(1_000, 1)).toBe(1_000)
})

it("keeps a permit alive until its hook answers at any timeout the flag accepts", () => {
  expect(hookAnswerDeadline(0, MAX_HOST_TIMEOUT_MS)).toBeLessThan(EDIT_PERMIT_EXPIRY_MS)
})
