import type { RoundCloseReason } from "@hapsland/activity-observation/activity/status"
import { hookProcessStartedAt, hookMonotonicMillis } from "@hapsland/resident-transport/resident/hook-clock"
import { hookAnswerDeadline } from "@hapsland/runtime-environment/runtime/hook-timing"
import { createHash, randomUUID } from "node:crypto"
import { stat } from "node:fs/promises"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Context from "effect/Context"
import * as Layer from "effect/Layer"
import { HookOutput } from "./hook-output.ts"
import { recordActivity } from "@hapsland/activity-observation/activity/status"
import { adaptComposedHookIdentity } from "@hapsland/native-observation/direct-event/adapter"
import type { CodexAgentRuntimeVersion } from "@hapsland/native-observation/direct-event/observation"
import type { ResidentControlledOptions } from "@hapsland/resident-transport/resident/protocol"
import {
  type AdviceeCollectionOutcome,
  recordAdviceSubmissionAndFinalizeEffect,
  ResidentStartup,
  ResidentUpdateNotice,
  registerComposedEditEffect,
  composedStopBoundaryEffect,
  beginComposedSubmissionEffect,
  claimComposedBackgroundEffect,
  collectAdviceeOutcomeEffect,
  makeResidentReviewExecutionContextEffect,
  markComposedUserPromptEffect,
  releaseComposedSubmissionEffect,
  resolveComposedRootEffect,
  releaseComposedBackgroundEffect,
  retireComposedFinishPermitsEffect
} from "@hapsland/resident-transport/resident/client"
import { resolveResidentPaths } from "@hapsland/resident-transport/resident/paths"
import { claudeStopHostOutput } from "@hapsland/delivery-output/direct-event/claude-output"

type BoundClient<F> = F extends (...args: infer Args) => Effect.Effect<infer A, infer E, unknown>
  ? (...args: Args) => Effect.Effect<A, E>
  : never

export class ComposedHookRuntime extends Context.Service<
  ComposedHookRuntime,
  {
    readonly now: Effect.Effect<number>
    readonly startedAt: number
    readonly identity: typeof adaptComposedHookIdentity
    readonly client: {
      readonly resolveComposedRootEffect: BoundClient<typeof resolveComposedRootEffect>
      readonly recordAdviceSubmissionAndFinalizeEffect: BoundClient<typeof recordAdviceSubmissionAndFinalizeEffect>
      readonly registerComposedEditEffect: BoundClient<typeof registerComposedEditEffect>
      readonly composedStopBoundaryEffect: BoundClient<typeof composedStopBoundaryEffect>
      readonly beginComposedSubmissionEffect: BoundClient<typeof beginComposedSubmissionEffect>
      readonly claimComposedBackgroundEffect: BoundClient<typeof claimComposedBackgroundEffect>
      readonly collectAdviceeOutcomeEffect: BoundClient<typeof collectAdviceeOutcomeEffect>
      readonly makeResidentReviewExecutionContextEffect: BoundClient<typeof makeResidentReviewExecutionContextEffect>
      readonly markComposedUserPromptEffect: BoundClient<typeof markComposedUserPromptEffect>
      readonly releaseComposedSubmissionEffect: BoundClient<typeof releaseComposedSubmissionEffect>
      readonly releaseComposedBackgroundEffect: BoundClient<typeof releaseComposedBackgroundEffect>
      readonly retireComposedFinishPermitsEffect: BoundClient<typeof retireComposedFinishPermitsEffect>
    }
  }
>()("Hapsland/ComposedHookRuntime") {}

export const composedHookRuntimeLayer = Layer.effect(
  ComposedHookRuntime,
  Effect.gen(function* () {
    const startup = yield* ResidentStartup
    return ComposedHookRuntime.of({
      now: hookMonotonicMillis,
      startedAt: hookProcessStartedAt,
      identity: adaptComposedHookIdentity,
      client: {
        resolveComposedRootEffect,
        recordAdviceSubmissionAndFinalizeEffect,
        registerComposedEditEffect: (...args) =>
          registerComposedEditEffect(...args).pipe(Effect.provideService(ResidentStartup, startup)),
        composedStopBoundaryEffect,
        beginComposedSubmissionEffect,
        claimComposedBackgroundEffect: (...args) =>
          claimComposedBackgroundEffect(...args).pipe(Effect.provideService(ResidentStartup, startup)),
        collectAdviceeOutcomeEffect,
        makeResidentReviewExecutionContextEffect,
        markComposedUserPromptEffect: (...args) =>
          markComposedUserPromptEffect(...args).pipe(Effect.provideService(ResidentStartup, startup)),
        releaseComposedSubmissionEffect,
        releaseComposedBackgroundEffect,
        retireComposedFinishPermitsEffect
      }
    })
  })
)

export type ComposedHookKind = "background" | "stop" | "prompt" | "before-edit" | "interrupt"
export type ComposedHookHost = "codex-cli" | "claude-code"

const record = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined
const digest = (value: string): string => createHash("sha256").update(value).digest("hex")
const codexPromptMarker = (turn: unknown): string | undefined =>
  typeof turn === "string" && turn.length > 0 ? digest(`codex-turn:${turn}`) : undefined
const claudePromptMarker = Effect.fn("ComposedHook.claudePromptMarker")(function* (
  event: Readonly<Record<string, unknown>>
) {
  if (typeof event.transcript_path !== "string" || event.transcript_path.length === 0)
    return digest(`claude-prompt:${event.session_id}:${event.prompt}`)
  const path = event.transcript_path
  const metadata = yield* Effect.tryPromise(() => stat(path)).pipe(Effect.catch(() => Effect.succeed(undefined)))
  return metadata === undefined
    ? digest(`claude-prompt:${event.session_id}:${path}:${event.prompt}`)
    : digest(`claude-prompt:${event.session_id}:${path}:${metadata.size}:${event.prompt}`)
})
const promptMarker = Effect.fn("ComposedHook.promptMarker")(function* (
  event: Readonly<Record<string, unknown>>,
  agentRuntime: ComposedHookHost
): Effect.fn.Return<string | undefined> {
  if (typeof event.prompt !== "string") return undefined
  if (agentRuntime === "codex-cli") return codexPromptMarker(event.turn_id)
  return yield* claudePromptMarker(event)
})
const admissionGrace = (agentRuntime: ComposedHookHost): number => (agentRuntime === "claude-code" ? 5_000 : 2_000)
// Abandoned permits that the Interrupt hook fails to retire stay until the next Stop, and every
// post-edit hook in the next turn waits seconds on them. The retirement therefore spends the hook's
// whole budget rather than a best-effort 250 ms: the catalog gives Interrupt 5 s, and answering by
// 4 s leaves a second for the process to exit under load.
const INTERRUPT_HOOK_DEADLINE_MS = 4_000
const hookDeadline = (kind: ComposedHookKind, startedAt: number, hostTimeoutMs: number | undefined): number => {
  if (kind === "before-edit" && hostTimeoutMs !== undefined) return hookAnswerDeadline(startedAt, hostTimeoutMs)
  if (kind === "background") return startedAt + 20_000
  if (kind === "interrupt") return startedAt + INTERRUPT_HOOK_DEADLINE_MS
  return startedAt + (kind === "stop" ? 4_200 : 2_500)
}
const hookEventName = (kind: ComposedHookKind, event: Readonly<Record<string, unknown>>) => {
  if (kind === "before-edit") return "PreToolUse" as const
  if (kind === "background") return "PostToolUse" as const
  if (kind === "interrupt") return "Interrupt" as const
  if (kind === "stop") return event.hook_event_name === "SubagentStop" ? ("SubagentStop" as const) : ("Stop" as const)
  return "UserPromptSubmit" as const
}
const submissionOutput = (
  advice: Extract<AdviceeCollectionOutcome, { status: "advice" }>["advice"],
  agentRuntime: ComposedHookHost,
  kind: ComposedHookKind
) => {
  const message = advice.output.hookSpecificOutput.additionalContext
  if (agentRuntime === "claude-code") return claudeStopHostOutput(advice.output, advice.findingCount)
  if (kind === "background") return advice.output
  return advice.findingCount > 0 ? { decision: "block", reason: message } : { systemMessage: message }
}

// Claude Code's hook reference defines both reasons as ends of the main turn: `stop` is Esc, Ctrl+C
// or a stop request, and `permission_denied` is a denial that ends the turn, including Esc at a
// permission prompt. Claude Code 2.1.357 was observed to have settled the turn's edits after both,
// so retirement keys on `reason` alone, whoever denied (`source`, observed `user`) and wherever
// (`via`, observed `terminal`). A denial sent with feedback typed after Tab does not end the turn
// and fires no Interrupt; that edit's permit waits for the turn's Stop.
const settledInterruptReasons: ReadonlySet<unknown> = new Set(["permission_denied", "stop"])

const noticeHooksWithoutHostTimeoutAreOutdated = Effect.gen(function* () {
  const notice = yield* Effect.serviceOption(ResidentUpdateNotice)
  if (Option.isSome(notice) && notice.value.eligible) yield* notice.value.record
})

export const runComposedHookEffect = Effect.fn("ComposedHook.run")(function* (input: {
  readonly kind: ComposedHookKind
  readonly agentRuntime: ComposedHookHost
  readonly event: unknown
  readonly codexVersion?: CodexAgentRuntimeVersion
  readonly claudeVersion?: string
  readonly hostTimeoutMs?: number
  readonly statePath: string
  readonly activityPath: string
  readonly userConfigPath?: string
  readonly controlled?: ResidentControlledOptions
}) {
  const runtime = yield* ComposedHookRuntime
  const {
    resolveComposedRootEffect,
    recordAdviceSubmissionAndFinalizeEffect,
    registerComposedEditEffect,
    composedStopBoundaryEffect,
    beginComposedSubmissionEffect,
    claimComposedBackgroundEffect,
    collectAdviceeOutcomeEffect,
    makeResidentReviewExecutionContextEffect,
    markComposedUserPromptEffect,
    releaseComposedSubmissionEffect,
    releaseComposedBackgroundEffect,
    retireComposedFinishPermitsEffect
  } = runtime.client
  const deadlineAt = hookDeadline(input.kind, runtime.startedAt, input.hostTimeoutMs)
  const output = yield* HookOutput
  const writeJson = output.write
  let beforeQuiet = () => Effect.void
  const quiet = () =>
    Effect.gen(function* () {
      yield* beforeQuiet()
      if (input.kind !== "background") yield* writeJson({}, deadlineAt)
    })
  if (input.agentRuntime === "claude-code" && input.kind === "background") return
  if (input.kind === "interrupt" && !settledInterruptReasons.has(record(input.event)?.reason)) return yield* quiet()
  const resolveIdentity = Effect.fn("ComposedHook.resolveIdentity")(function* () {
    const event = record(input.event)
    if (event === undefined) return undefined
    const eventName = hookEventName(input.kind, event)
    const identity = yield* runtime
      .identity(event, input.agentRuntime, eventName, input.codexVersion, input.claudeVersion)
      .pipe(Effect.catch(() => Effect.succeed(undefined)))
    if (identity === undefined) return undefined
    return { event, eventName, ...identity }
  })
  const context = yield* resolveIdentity()
  if (context === undefined) return yield* quiet()
  const { event, eventName, root: callerRoot, advicee } = context
  let root = callerRoot
  const paths = yield* resolveResidentPaths()

  const handleNotification = Effect.fn("ComposedHook.handleNotification")(function* () {
    if (input.kind === "before-edit") {
      const hostTimeoutMs = input.hostTimeoutMs
      if (hostTimeoutMs === undefined) {
        yield* noticeHooksWithoutHostTimeoutAreOutdated
        return true
      }
      for (const targetRoot of context.editRoots ?? [root]) {
        yield* registerComposedEditEffect(
          targetRoot,
          advicee,
          { startedAt: runtime.startedAt, hostTimeoutMs, answerBy: deadlineAt },
          paths,
          input.activityPath,
          input.userConfigPath ?? undefined
        ).pipe(Effect.catch(() => Effect.succeed(false)))
      }
      return true
    }
    if (input.kind === "interrupt") {
      yield* retireComposedFinishPermitsEffect(root, advicee, runtime.startedAt, deadlineAt, paths).pipe(
        Effect.catch(() => Effect.succeed(false))
      )
      return true
    }
    if (input.kind === "prompt") {
      const marker = yield* promptMarker(event, input.agentRuntime)
      if (marker !== undefined) {
        const promptDigest = digest(String(event.prompt))
        yield* markComposedUserPromptEffect(root, advicee, marker, paths, promptDigest).pipe(
          Effect.catch(() => Effect.succeed(false))
        )
      }
      return true
    }
    return false
  })
  if (yield* handleNotification()) return yield* quiet()
  root = yield* resolveComposedRootEffect(root, advicee, paths).pipe(Effect.catch(() => Effect.succeed(root)))
  const initializeChildRound = Effect.fn("ComposedHook.initializeChildRound")(function* () {
    // stop_hook_active means a prior hook requested continuation. It must not
    // bypass this virtual round's remaining wait, cleanup, or four-request budget.
    // Some agents never receive UserPromptSubmit. Identity can initialize only
    // their first virtual round; a closed virtual round requires fresh edit occurrence evidence.
    if ((eventName === "SubagentStop" || input.kind === "background") && advicee.subagentId !== null) {
      yield* markComposedUserPromptEffect(
        root,
        advicee,
        digest(`subagent:${input.agentRuntime}:${advicee.sessionId}:${advicee.subagentId}`),
        paths,
        undefined,
        true
      ).pipe(Effect.catch(() => Effect.succeed(false)))
    }
  })
  const initializeCodexStop = Effect.fn("ComposedHook.initializeCodexStop")(function* () {
    // Codex's native turn ID is only a fallback marker for the candidate's Stop
    // budget, not evidence that a virtual round started or ended. Initialize
    // missing state if UserPromptSubmit could not reach the resident; ensure mode
    // preserves an existing virtual round budget even if the runtime turn ID changed.
    const runtimeTurnId = event.turn_id
    if (
      input.kind === "stop" &&
      input.agentRuntime === "codex-cli" &&
      typeof runtimeTurnId === "string" &&
      runtimeTurnId.length > 0
    ) {
      yield* markComposedUserPromptEffect(
        root,
        advicee,
        digest(`codex-turn:${runtimeTurnId}`),
        paths,
        undefined,
        true
      ).pipe(Effect.catch(() => Effect.succeed(false)))
    }
  })
  yield* initializeChildRound()
  yield* initializeCodexStop()
  const sourceDispatch = yield* makeResidentReviewExecutionContextEffect(
    root,
    input.statePath,
    input.activityPath,
    input.userConfigPath,
    input.controlled
  ).pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (sourceDispatch === undefined) return yield* quiet()
  const dispatch = { ...sourceDispatch, deliveryCwd: callerRoot }

  const collectAndSubmit = Effect.fn("ComposedHook.collectAndSubmit")(function* () {
    const collectorKind = input.kind === "background" ? "background" : "stop"
    const stopToken = collectorKind === "stop" ? randomUUID() : undefined
    let continued = false
    let closeReason: RoundCloseReason = "no-advice"
    let stopFinished = false
    const finishStop = () =>
      Effect.gen(function* () {
        if (stopToken === undefined || stopFinished) return
        stopFinished = yield* composedStopBoundaryEffect(
          "finish-stop",
          root,
          advicee,
          stopToken,
          !continued,
          paths,
          closeReason
        ).pipe(Effect.catch(() => Effect.succeed(false)))
      })
    const acquireStop = Effect.fn("ComposedHook.acquireStop")(function* () {
      if (stopToken === undefined) return true
      const acquired = yield* Effect.acquireRelease(
        composedStopBoundaryEffect("begin-stop", root, advicee, stopToken).pipe(
          Effect.catch(() => Effect.succeed(false))
        ),
        (acquired) =>
          Effect.gen(function* () {
            if (acquired && (continued || stopFinished || (yield* runtime.now) < deadlineAt - 550)) yield* finishStop()
          })
      )
      if (!acquired) return false
      beforeQuiet = finishStop
      return true
    })
    if (!(yield* acquireStop())) return yield* quiet()
    const backgroundToken = collectorKind === "background" ? randomUUID() : undefined
    if (backgroundToken !== undefined) {
      const acquired = yield* Effect.acquireRelease(
        claimComposedBackgroundEffect(root, advicee, backgroundToken, paths).pipe(
          Effect.catch(() => Effect.succeed(false))
        ),
        (acquired) =>
          acquired
            ? releaseComposedBackgroundEffect(root, advicee, backgroundToken, paths).pipe(
                Effect.asVoid,
                Effect.catch(() => Effect.void)
              )
            : Effect.void
      )
      if (!acquired) return yield* quiet()
    }

    const admissionGraceAt = Math.min(deadlineAt, (yield* runtime.now) + admissionGrace(input.agentRuntime))
    const recordSubmission = Effect.fn("ComposedHook.recordSubmission")(function* (
      advice: Extract<AdviceeCollectionOutcome, { status: "advice" }>["advice"],
      written: "written" | "failed" | "uncertain"
    ) {
      if (written === "written") {
        recordActivity({
          statePath: input.activityPath,
          root,
          advicee,
          lifetime: advice.lifetime,
          stage: "submitted",
          submittedFindings: advice.findingCount
        })
        yield* recordAdviceSubmissionAndFinalizeEffect(advice).pipe(Effect.catch(() => Effect.succeed(false)))
      } else if (written === "failed")
        yield* releaseComposedSubmissionEffect(advice).pipe(Effect.catch(() => Effect.succeed(false)))
    })
    const prepareStopOutput = Effect.fn("ComposedHook.prepareStopOutput")(function* (
      advice: Extract<AdviceeCollectionOutcome, { status: "advice" }>["advice"]
    ) {
      if (collectorKind === "stop" && advice.findingCount === 0) {
        // A zero-finding delivery here carries operational failure notices.
        closeReason = "unavailable"
        yield* finishStop()
      }
      // Once output may have started, interruption is an uncertain submission.
      // Preserve the Stop attempt unless the output port proves a pre-write refusal.
      if (collectorKind === "stop" && advice.findingCount > 0) continued = true
    })
    const submitAdvice = Effect.fn("ComposedHook.submitAdvice")(function* (
      advice: Extract<AdviceeCollectionOutcome, { status: "advice" }>["advice"]
    ) {
      if (advice.findingCount > 0) {
        const begun = yield* beginComposedSubmissionEffect(advice, collectorKind).pipe(
          Effect.catch(() => Effect.succeed(false))
        )
        if (!begun) {
          closeReason = "unavailable"
          yield* quiet()
          return true
        }
      }
      const output = submissionOutput(advice, input.agentRuntime, collectorKind)
      yield* prepareStopOutput(advice)
      const written = yield* writeJson(output, deadlineAt)
      if (written === "failed") {
        continued = false
        closeReason = "output-failed"
      }
      yield* recordSubmission(advice, written)
      return true
    })
    const collectOutcome = Effect.fn("ComposedHook.collectOutcome")(function* () {
      return yield* collectAdviceeOutcomeEffect(
        root,
        advicee,
        dispatch,
        paths,
        collectorKind === "stop" ? "turn-end" : "ordinary",
        deadlineAt,
        stopToken === undefined
          ? undefined
          : {
              token: stopToken,
              // Leave time for final eligibility checks, output authorization and write.
              deadlineReached: (yield* runtime.now) >= deadlineAt - 750
            }
      ).pipe(Effect.catch(() => Effect.succeed(undefined)))
    })
    const finishEmpty = Effect.fn("ComposedHook.finishEmpty")(function* (status: string) {
      if (status === "empty" && (collectorKind === "stop" || (yield* runtime.now) >= admissionGraceAt)) {
        if ((yield* runtime.now) >= deadlineAt - 200) closeReason = "deadline"
        yield* quiet()
        return true
      }
      return false
    })
    const pass = Effect.gen(function* () {
      if ((yield* runtime.now) >= deadlineAt - 150) {
        closeReason = "deadline"
        yield* quiet()
        return true
      }
      const outcome = yield* collectOutcome()
      if (outcome === undefined) {
        closeReason = "unavailable"
        yield* quiet()
        return true
      }
      if (outcome.status === "advice") return yield* submitAdvice(outcome.advice)
      return yield* finishEmpty(outcome.status)
    })
    yield* pass.pipe(Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (done) => done }))
  })
  yield* collectAndSubmit()
}, Effect.scoped)
