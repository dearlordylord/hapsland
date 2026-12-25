import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { discoverPhysicalWorkingTreeRoot, rootRelativePath } from "@hapsland/native-observation/repository/root"
import { ReviewSettingsService, settingsSource } from "@hapsland/review-definition/runtime/review-settings"
import type { ReviewSettingsSnapshot } from "@hapsland/review-definition/runtime/review-settings"
import { CredentialResolver } from "@hapsland/credential-storage/credentials/owner"
import { reviewDecisionModelLayer } from "@hapsland/review-execution/review-providers/live"
import {
  prepareSourceLine,
  preparedSourceLineStillCurrent,
  preparedProviderInput,
  candidateReviewInput,
  evaluatePrepared,
  type PreparedSource,
  type EvaluationEvidence
} from "@hapsland/review-execution/direct-event/pipeline"
import { loadReviewSettings } from "@hapsland/review-definition/runtime/review-config"
import { canonicalValue, incompleteObservationReasons } from "@hapsland/review-definition/direct-event/model"
import { findingFromProbability } from "@hapsland/review-definition/rules/decision"

export interface RuleCheckRequest {
  readonly path: string
  readonly line: number
  readonly id?: string | undefined
  readonly ids?: ReadonlyArray<string> | undefined
}
/** Only an administration plan can construct this trusted, independently policy-resolved context. */
export interface EffectiveRuleCandidate {
  readonly settings: ReviewSettingsSnapshot
  readonly stillCurrent: Effect.Effect<boolean, unknown>
}

const resolveRuleCheckContext = Effect.fn("Rules.resolveCheckContext")(function* (
  request: RuleCheckRequest,
  cwd: string,
  candidate: EffectiveRuleCandidate | undefined
) {
  if (!Number.isSafeInteger(request.line) || request.line < 1)
    return yield* Effect.fail(new Error("--line must be a positive one-based integer."))
  const repository = yield* discoverPhysicalWorkingTreeRoot(cwd)
  const path = rootRelativePath(repository.root, repository.physicalCwd, request.path)
  if (path === undefined) return yield* Effect.fail(new Error("--path must stay inside the current Git working tree."))
  const userConfigPath = Option.getOrUndefined(yield* Config.option(Config.NonEmptyString("REVIEW_USER_CONFIG_PATH")))
  const settingsService = yield* ReviewSettingsService
  const settings =
    candidate?.settings ?? (yield* settingsService.capture(settingsSource(repository.root, userConfigPath)))
  if (settings.source.root !== repository.root)
    return yield* Effect.fail(new Error("Candidate settings must belong to the selected physical repository."))
  const requestedIds = request.ids ?? (request.id === undefined ? undefined : [request.id])
  const rules = (settings.rules ?? []).filter((rule) => requestedIds === undefined || requestedIds.includes(rule.id))
  if (request.ids?.some((id) => !rules.some((rule) => rule.id === id)))
    return yield* Effect.fail(
      new Error("Every selected rule must be enabled. Run hapsland rules list to inspect rules.")
    )
  if (request.id !== undefined && rules.length === 0)
    return yield* Effect.fail(
      new Error(`Rule '${request.id}' is not enabled. Run hapsland rules list to inspect rules.`)
    )
  return { repository, path, settings, rules }
})
const noSelectionReason = (
  ambiguous: boolean,
  readyCount: number,
  reasons: ReadonlyArray<string>,
  ruleCount: number
): string => {
  if (ambiguous || readyCount > 1 || reasons.includes("ambiguous-update")) return "ambiguous-line"
  if (ruleCount === 0) return "no-enabled-rules"
  if (reasons.includes("missing-evidence")) return "missing-evidence"
  return reasons[0] ?? "no-eligible-declaration"
}

const capturedSelection = (prepared: PreparedSource) => ({
  declaration: {
    name: prepared.input.declaration.name,
    kind: prepared.input.declaration.kind,
    location: prepared.input.rootLocation
  },
  relatedSources: [...new Set(candidateReviewInput(prepared.input)?.nodes.map((node) => node.domain) ?? [])],
  input: preparedProviderInput(prepared)
})

/** Manual review shares capture, graph, evidence admission, credentials and model execution with hooks. */
export const checkRuleAtLine = Effect.fn("Rules.checkAtLine")(function* (
  request: RuleCheckRequest,
  cwd: string,
  observation: {
    readonly retainFreshness?: (check: Effect.Effect<boolean, unknown>) => void
    readonly observeRequest?: () => void
  } = {},
  candidate?: EffectiveRuleCandidate
) {
  const { repository, path, settings, rules } = yield* resolveRuleCheckContext(request, cwd, candidate)
  const selection = { root: repository.root, rootIdentity: repository.rootIdentity, path, line: request.line }
  const omissions: Array<{ path: string; declaration: string; reason: string }> = []
  const context = {
    settings,
    rules,
    observePreparationOmission: (path: string, declaration: string, reason: string) => {
      omissions.push({ path, declaration, reason })
    }
  }
  const preparation = yield* prepareSourceLine(selection, context)
  const ready = preparation.outcomes.flatMap((outcome) => (outcome.status === "ready" ? [outcome.prepared] : []))
  const base = {
    version: 1 as const,
    operation: "rule-check" as const,
    repository: repository.root,
    path,
    line: request.line,
    provider: settings.reviewServiceIdentity,
    requestSettings: { backend: settings.backend, apiBase: settings.apiBase, destination: settings.destination },
    effectiveRules: rules.map((rule) => ({
      id: rule.id,
      definitionDigest: rule.definitionDigest,
      threshold: rule.threshold,
      languages: rule.languages,
      selection: rule.applicability
    })),
    omissions,
    analysis: preparation.observation.outcomes.map((outcome) =>
      outcome.status === "observed"
        ? { status: outcome.status, path: outcome.path, analysis: outcome.analysis }
        : outcome
    ),
    results: [] as ReadonlyArray<{
      ruleId: string
      probability: number
      threshold: number
      finding: boolean
      message: string
    }>
  }
  const preparationReasons = [
    ...new Set([
      ...incompleteObservationReasons(preparation.observation.outcomes),
      ...omissions.map((omission) => omission.reason)
    ])
  ]
  if (ready.length !== 1) {
    const reason = noSelectionReason(preparation.ambiguousLine, ready.length, preparationReasons, rules.length)
    return {
      ...base,
      status: "skipped" as const,
      classifierCalls: 0,
      reason,
      explanation:
        "No request sent. Choose a line inside one supported declaration and inspect the selection/evidence reasons below."
    }
  }
  const prepared = ready[0]!
  const captured = { ...base, ...capturedSelection(prepared) }
  const credentials = yield* CredentialResolver
  const credential = yield* credentials.resolve({
    root: repository.root,
    envVar: settings.credentialEnvVar,
    environmentOnly: settings.configuration.policy.credentialEnvVar.origin.layer !== "built-in"
  })
  if (credential.status !== "present")
    return {
      ...captured,
      status: "unavailable" as const,
      classifierCalls: 0,
      reason: `credential-${credential.status}`,
      explanation: `No request sent. Check ${settings.credentialEnvVar}, the project key file or native saved credentials as configured.`
    }
  let classifierCalls = 0
  let stale = false
  let answers: Extract<EvaluationEvidence, { kind: "validated-answers" }>["answers"] = []
  let outcome: Extract<EvaluationEvidence, { kind: "evaluation-outcome" }>["outcome"] | undefined
  const freshnessContext = { settings, rules }
  const settingsStillCurrent =
    candidate?.stillCurrent ??
    loadReviewSettings(repository.root, {
      userConfigPath: settings.source.userConfiguration,
      projectConfigPath: settings.source.projectConfiguration
    }).pipe(
      Effect.map(
        (current) =>
          canonicalValue({ ...current, source: undefined }) === canonicalValue({ ...settings, source: undefined })
      ),
      Effect.catch(() => Effect.succeed(false))
    )
  const stillCurrent = Effect.gen(function* () {
    return (
      (yield* settingsStillCurrent) && (yield* preparedSourceLineStillCurrent(selection, prepared, freshnessContext))
    )
  }).pipe(Effect.catch(() => Effect.succeed(false)))
  observation.retainFreshness?.(stillCurrent)
  const beforeDispatch = Effect.gen(function* () {
    stale = !(yield* stillCurrent)
    if (stale) return yield* Effect.fail(new Error("Selected source changed before dispatch"))
  })
  const evaluated = yield* evaluatePrepared(prepared, beforeDispatch, (evidence) => {
    if (evidence.kind === "model-input") {
      classifierCalls++
      observation.observeRequest?.()
    }
    if (evidence.kind === "validated-answers") answers = evidence.answers
    if (evidence.kind === "evaluation-outcome") outcome = evidence.outcome
  }).pipe(
    Effect.provide(reviewDecisionModelLayer(settings)),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ [settings.credentialEnvVar]: credential.value })))
  )
  if (evaluated.status !== "evaluated")
    return {
      ...captured,
      status: "unavailable" as const,
      classifierCalls,
      reason: stale ? "stale" : (outcome ?? evaluated.status),
      explanation: "No valid current classifier result. This is not a passing check."
    }
  if (!(yield* stillCurrent))
    return {
      ...captured,
      status: "unavailable" as const,
      classifierCalls,
      reason: "stale",
      explanation: "Source changed during review. Run the check again; these probabilities are not a current result."
    }
  return {
    ...captured,
    status: "evaluated" as const,
    classifierCalls,
    results: prepared.input.rules.map((rule) => {
      const probability = answers.find((answer) => answer.ruleId === rule.id)!.probability
      return {
        ruleId: rule.id,
        probability,
        threshold: rule.threshold,
        finding: findingFromProbability(probability, rule.threshold),
        message: rule.message
      }
    }),
    explanation:
      "Reviewed the enclosing declaration and bounded related code with the configured classifier. One example does not establish rule accuracy."
  }
})

type RuleCheckResult = Effect.Success<ReturnType<typeof checkRuleAtLine>>
const selectionDetails = (result: RuleCheckResult): string[] => {
  if (!("declaration" in result)) return []
  return [
    `Selected ${result.declaration.kind} ${result.declaration.name}; full declaration plus bounded related code.`,
    `Related source: ${result.relatedSources.join(", ") || "none"}`
  ]
}
const ruleResultDetails = (rule: RuleCheckResult["results"][number]): string =>
  `${rule.finding ? "FINDING" : "clear"} ${rule.ruleId}: probability ${rule.probability}, threshold > ${rule.threshold}${rule.finding ? ` — ${rule.message}` : ""}`
const analysisDetails = (outcome: RuleCheckResult["analysis"][number]): string[] => {
  if (outcome.status === "incomplete")
    return [`Selection: ${"diagnostic" in outcome ? outcome.diagnostic.code : outcome.reason}`]
  if (outcome.analysis.status !== "incomplete") return []
  return outcome.analysis.failures.map(
    (failure) => `Analysis${failure.root === undefined ? "" : ` (${failure.root})`}: ${failure.reason}`
  )
}
export const formatRuleCheck = (result: RuleCheckResult): string => {
  const lines = [
    `${result.path}:${result.line} — ${result.status}`,
    `Classifier: ${result.provider.model}; requests: ${result.classifierCalls}`,
    ...selectionDetails(result),
    ...("reason" in result ? [`Reason: ${result.reason}`] : []),
    ...result.results.map(ruleResultDetails),
    ...result.omissions.map((omission) => `Skipped ${omission.declaration}: ${omission.reason}`),
    ...result.analysis.flatMap(analysisDetails),
    result.explanation,
    "Use --json to inspect the captured classifier input and results. No resident or agent session was started."
  ]
  return lines.join("\n") + "\n"
}
