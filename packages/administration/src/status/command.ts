import { formatStatusOutcome } from "../interaction/outcome.ts"
import type { readAnalytics, formatAnalyticsHuman } from "@hapsland/activity-observation/activity/analytics"
import type { formatActivityHuman, ActivityStatus } from "@hapsland/activity-observation/activity/status"
import { PRE_EDIT_REGISTRATION_REFUSAL_REASONS } from "@hapsland/native-observation/direct-event/observation"
import { effectiveSessionAnalytics } from "@hapsland/runtime-inputs/configuration/resolve"
import * as Effect from "effect/Effect"
import {
  DEFAULT_CREDENTIAL_ENV_VAR,
  loadReviewSettings,
  type ReviewSettings
} from "@hapsland/review-definition/runtime/review-config"
import { inspectResidentEffect } from "@hapsland/resident-transport/resident/client"
import { PRE_EDIT_HOST_MARGIN_MS } from "@hapsland/resident-transport/resident/hook-clock"
import { EDIT_PERMIT_EXPIRY_MS } from "@hapsland/runtime-environment/runtime/hook-catalog"
import { resolveCredential } from "@hapsland/credential-storage/credentials/owner"
import { readActivity } from "@hapsland/activity-observation/activity/status"
import type { StatusRequest } from "./request.ts"
import { fileSelectionReadiness } from "./readiness.ts"

type StatusOperation = StatusRequest

type StatusCredential = Effect.Success<ReturnType<typeof resolveCredential>>

const statusFileSelection = (settings: ReviewSettings | undefined): string =>
  settings === undefined ? "unavailable" : fileSelectionReadiness(settings).selected ? "configured" : "none"

type PreEditRegistrationRefusal = (typeof PRE_EDIT_REGISTRATION_REFUSAL_REASONS)[number]
const preEditRefusalGuidance: Readonly<Record<PreEditRegistrationRefusal, string>> = {
  "permit-missing":
    "no pre-edit (PreToolUse) registration arrived; if `hapsland doctor` reports outdated hook definitions, " +
    "run `hapsland update` and restart the agent; otherwise the pre-edit hook could not reach the resident " +
    "before its answer deadline or could not resolve the edit's repository root, or the resident restarted " +
    "between the two hooks",
  "permit-late":
    "the pre-edit hook reached the resident after its window " +
    `(the host timeout less ${PRE_EDIT_HOST_MARGIN_MS / 1000} s) because the host was slow; check machine load`,
  "permit-expired":
    `the edit finished more than ${EDIT_PERMIT_EXPIRY_MS / 60_000} minutes after its pre-edit hook started, ` +
    "usually because a permission prompt was left open",
  "permit-rejected":
    "the resident refused the pre-edit registration: a pending-registration limit (`editPermitLimits`) was full, " +
    "the hook started before the agent's last round closed or before the resident discarded its idle state, " +
    "the clock reading was invalid, the tool call repeated a recent one, the configuration was invalid, " +
    "or Git did not answer in time when the resident checked the repository root"
}

const preEditHookReadiness = (activity: ActivityStatus) => {
  const refusals = PRE_EDIT_REGISTRATION_REFUSAL_REASONS.flatMap((reason) => {
    const events = activity.editPolicyRefusals[reason] ?? 0
    return events === 0 ? [] : [{ reason, events }]
  })
  if (refusals.length > 0) return { status: "degraded" as const, refusals }
  return { status: activity.observed ? ("observed" as const) : ("unverified" as const) }
}

const preEditHookLines = (preEditHook: ReturnType<typeof preEditHookReadiness>) =>
  preEditHook.status === "degraded"
    ? preEditHook.refusals.map(
        ({ reason, events }) =>
          `pre-edit hook: ${events} edit${events === 1 ? "" : "s"} not reviewed (${reason}): ${preEditRefusalGuidance[reason]}`
      )
    : []

const statusReadiness = (
  settings: ReviewSettings | undefined,
  credential: StatusCredential,
  activity: ActivityStatus
) => {
  const configuration = settings === undefined ? "invalid" : "ready"
  const fileSelection = statusFileSelection(settings)
  const present = credential.status === "present"
  const preEditHook = preEditHookReadiness(activity)
  return {
    status:
      configuration === "ready" && present && fileSelection === "configured" && preEditHook.status !== "degraded"
        ? "ready"
        : "not-ready",
    configuration,
    fileSelection,
    preEditHook,
    credentials: {
      envVar: settings?.credentialEnvVar ?? DEFAULT_CREDENTIAL_ENV_VAR,
      present,
      source: credential.source,
      ...(credential.file === undefined ? {} : { file: credential.file }),
      status: credential.status
    }
  }
}

const statusCredential = Effect.fn("Cli.statusCredential")(function* (settings: ReviewSettings | undefined) {
  return yield* resolveCredential({
    envVar: settings?.credentialEnvVar ?? DEFAULT_CREDENTIAL_ENV_VAR,
    ...(settings === undefined ? {} : { root: settings.configuration.policy.root }),
    environmentOnly:
      settings !== undefined && settings.configuration.policy.credentialEnvVar.origin.layer !== "built-in"
  })
})

/**
 * Status is observational: a malformed current configuration must be
 * reported as readiness state, not prevent an explicit session receipt
 * from being read.  It also deliberately stops before constructing any
 * review/backend layer.
 */
const statusConfiguration = Effect.fn("Cli.statusConfiguration")(function* (
  root: string,
  userConfigPath: string | undefined
) {
  const configuration = yield* loadReviewSettings(root, userConfigPath === undefined ? {} : { userConfigPath }).pipe(
    Effect.result
  )
  return configuration._tag === "Success" ? configuration.success : undefined
})

const humanStatusReceipt = (
  operation: StatusOperation,
  output: ReturnType<typeof statusOutput>,
  formatActivity: typeof formatActivityHuman,
  formatAnalytics: typeof formatAnalyticsHuman
) =>
  `${[
    formatStatusOutcome(
      output.readiness.status,
      `readiness: ${output.readiness.status} (configuration=${output.readiness.configuration}, files=${output.readiness.fileSelection}, credentials=${output.readiness.credentials.present ? "present" : "absent"}, pre-edit-hook=${output.readiness.preEditHook.status})`
    ),
    ...preEditHookLines(output.readiness.preEditHook)
  ].join(
    "\n"
  )}\n${formatActivity(operation.sessionId ?? "<session id required>", output.activity)}\n${formatAnalytics(output.analytics)}`

const statusOutput = (
  operation: StatusOperation,
  root: string,
  readiness: ReturnType<typeof statusReadiness>,
  residentActivity: ReturnType<typeof readActivity>,
  analytics: ReturnType<typeof readAnalytics>
) => ({
  version: 1,
  operation: "status",
  repository: { canonicalRoot: root },
  ...(operation.sessionId === undefined ? {} : { sessionId: operation.sessionId }),
  readiness,
  activity: residentActivity,
  analytics,
  activitySource: "resident-v1"
})

export const runStatusOperation = Effect.fn("Cli.runStatusOperation")(function* (
  operation: StatusOperation,
  root: string,
  activityPath: string,
  userConfigPath: string | undefined
) {
  const settings = yield* statusConfiguration(root, userConfigPath)
  const { readAnalytics, formatAnalyticsHuman } = yield* Effect.promise(
    () => import("@hapsland/activity-observation/activity/analytics")
  )
  const { formatActivityHuman } = yield* Effect.promise(() => import("@hapsland/activity-observation/activity/status"))
  const credential = yield* statusCredential(settings)
  const resident = yield* inspectResidentEffect()
  const residentActivity = readActivity({
    statePath: activityPath,
    root,
    sessionId: operation.sessionId ?? "",
    resident
  })
  const readiness = statusReadiness(settings, credential, residentActivity)
  const analytics = readAnalytics({
    enabled: settings !== undefined && effectiveSessionAnalytics(settings.configuration.policy),
    statePath: activityPath,
    root,
    sessionId: operation.sessionId ?? ""
  })
  const output = statusOutput(operation, root, readiness, residentActivity, analytics)
  return operation.format === "human"
    ? humanStatusReceipt(operation, output, formatActivityHuman, formatAnalyticsHuman)
    : output
})
