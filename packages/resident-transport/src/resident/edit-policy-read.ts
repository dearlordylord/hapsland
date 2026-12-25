import * as Effect from "effect/Effect"
import type {
  DirectAdvicee,
  EditPolicyRead,
  EditPolicyRefusalReason
} from "@hapsland/native-observation/direct-event/observation"
import type { DirectFilePolicy } from "@hapsland/native-observation/direct-event/selection"
import { residentRequestEffect, type ResidentIpcError } from "./client.ts"
import { hookBudget, hookMonotonicMillis, onHookDeadlinePassed, type HookDeadlinePassed } from "./hook-clock.ts"
import { resolveResidentPaths, type ResidentPaths, type ResidentEndpointError } from "./paths.ts"
import type { ResidentEditPolicy, ResidentResponse } from "./protocol.ts"

const refusedEditPolicy = (reason: EditPolicyRefusalReason) => ({ status: "refused", reason }) as const
const neverConnected = (error: ResidentIpcError | ResidentEndpointError) =>
  error._tag === "ResidentEndpointError" || error.reason === "not-listening"
const failedEditPolicyRequest = (error: ResidentIpcError | ResidentEndpointError) => {
  if (neverConnected(error)) return refusedEditPolicy("resident-unavailable")
  if (error._tag === "ResidentIpcError" && error.reason === "update-required")
    return refusedEditPolicy("resident-replaced")
  return refusedEditPolicy("resident-unreachable")
}
const editPolicyRead = (response: ResidentResponse): EditPolicyRead<ResidentEditPolicy> => {
  switch (response.status) {
    case "edit-policy":
      return { status: "policy", policy: response.policy }
    case "edit-policy-refused":
      return refusedEditPolicy(response.reason)
    case "skipped-other-root":
      return { status: "skipped-other-root" }
    case "obsolete-lifetime":
    case "replacing":
      return refusedEditPolicy("resident-replaced")
    default:
      return refusedEditPolicy("resident-unreachable")
  }
}

const refusedAfterDeadline = onHookDeadlinePassed(Effect.succeed(refusedEditPolicy("resident-unreachable")))

export const readComposedEditPolicyEffect = Effect.fn("ResidentClient.readComposedEditPolicy")(function* (
  root: string,
  advicee: DirectAdvicee,
  deadlineAt: number,
  paths: ResidentPaths | undefined = undefined,
  targetPaths?: ReadonlyArray<string>
): Effect.fn.Return<EditPolicyRead<ResidentEditPolicy>, HookDeadlinePassed> {
  const resolved = paths ?? (yield* resolveResidentPaths().pipe(Effect.catch(() => Effect.succeed(undefined))))
  if (resolved === undefined) return refusedEditPolicy("resident-unavailable")
  const now = yield* hookMonotonicMillis
  const readLeavingHalfForAdmission = hookBudget(now + (deadlineAt - now) / 2)
  const hello = yield* readLeavingHalfForAdmission.spend((ms) =>
    residentRequestEffect(resolved, { requestRoute: "shared", operation: "hello" }, ms).pipe(
      Effect.map((response) => (response.status === "ready" ? response : editPolicyRead(response))),
      Effect.catch((error) => Effect.succeed(failedEditPolicyRequest(error)))
    )
  )
  if (hello.status !== "ready") return hello
  return yield* readLeavingHalfForAdmission.spend((ms) =>
    residentRequestEffect(
      resolved,
      {
        requestRoute: "shared",
        operation: "edit-policy",
        lifetime: hello.lifetime,
        root,
        advicee,
        ...(targetPaths === undefined ? {} : { targetPaths })
      },
      ms
    ).pipe(
      Effect.map(editPolicyRead),
      Effect.catch((error) => Effect.succeed(failedEditPolicyRequest(error)))
    )
  )
}, refusedAfterDeadline)

export const editFilePolicyRead = (read: EditPolicyRead<ResidentEditPolicy>): EditPolicyRead<DirectFilePolicy> =>
  read.status === "policy" ? { status: "policy", policy: read.policy.filePolicy } : read
