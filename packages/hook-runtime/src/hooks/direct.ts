import type * as FileSystem from "effect/FileSystem"
import { resolve } from "node:path"
import { nativeSelection } from "@hapsland/native-observation/direct-event/selection"
import { candidateRootObservation } from "@hapsland/native-observation/direct-event/target-observation"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import {
  adaptCodexDirectEvent,
  adaptCodexReply,
  adaptComposedHookIdentity,
  isCodexNativeApplyPatch
} from "@hapsland/native-observation/direct-event/adapter"
import type {
  EditPolicyRead,
  NativeEditMetadata,
  CodexAgentRuntimeVersion,
  DirectObservation
} from "@hapsland/native-observation/direct-event/observation"
import type { ClaudeHostOutput } from "@hapsland/delivery-output/direct-event/claude-output"
import type { ResidentControlledOptions, ResidentEditPolicy } from "@hapsland/resident-transport/resident/protocol"
import { hookMonotonicMillis } from "@hapsland/resident-transport/resident/hook-clock"
import { recordActivity } from "@hapsland/activity-observation/activity/status"
import { recordDemoTraceEffect } from "@hapsland/activity-observation/activity/demo-trace"
import {
  recordNativeMetadataEffect,
  admitObservationEffect,
  admitAndCollectEffect,
  ensureResidentEffect,
  makeResidentReviewExecutionContextEffect,
  readComposedEditPolicyEffect,
  editFilePolicyRead,
  retireComposedEditEffect,
  type ResidentStartup,
  type CollectedAdvice
} from "@hapsland/resident-transport/resident/client"

export interface DirectHookOptions {
  readonly deadline: number
  readonly controlledWriter: boolean
  readonly composedEdit: boolean
}

const recordUnavailableDispatchMetadata = (
  observation: DirectObservation,
  userConfigPath: string | undefined,
  activityPath: string
) => {
  const metadata = observation.nativeMetadata?.map((metadata) => ({
    ...metadata,
    diagnostic: { stage: "admission" as const, code: "dispatch-unavailable" as const, args: {} }
  }))
  return metadata === undefined ? Effect.void : recordNativeMetadataEffect(metadata, userConfigPath, activityPath)
}

export const makeDirectHookDispatch = (options: DirectHookOptions) => {
  const directHookDeadline = options.deadline
  const isControlledWriter = options.controlledWriter
  const isComposedEditHook = options.composedEdit
  type DirectHookDispatch = { readonly handled: false } | { readonly handled: true; readonly output: unknown }

  const recordCodexHookActivity = (
    subject: Pick<DirectObservation, "root" | "advicee"> | undefined,
    statePath: string,
    lifetime: string,
    stage: "unavailable" | "incomplete" | "skipped"
  ): void => {
    if (subject === undefined) return
    recordActivity({ statePath, root: subject.root, advicee: subject.advicee, lifetime, stage })
  }
  const recordCodexObservationTrace = Effect.fn("CodexHook.recordEditTrace")(function* (
    observation: DirectObservation | undefined
  ) {
    if (observation === undefined || !observation.candidates.some((candidate) => candidate.path === "session.ts"))
      return
    const path = yield* Config.option(Config.NonEmptyString("REVIEW_DEMO_BUDGET_PATH"))
    yield* recordDemoTraceEffect(Option.getOrUndefined(path), observation.root, observation.advicee, { kind: "edit" })
  })
  const admitCodexHookObservation = Effect.fn("CodexHook.admitObservation")(function* (
    observation: DirectObservation,
    dispatch: Effect.Success<ReturnType<typeof makeResidentReviewExecutionContextEffect>> | undefined,
    activityPath: string,
    lifetime: string
  ) {
    if (dispatch === undefined || !isControlledWriter) {
      recordCodexHookActivity(observation, activityPath, lifetime, "unavailable")
      return
    }
    yield* admitObservationEffect(observation, true, dispatch, directHookDeadline, undefined, isComposedEditHook).pipe(
      Effect.catch(() => {
        recordCodexHookActivity(observation, activityPath, lifetime, "unavailable")
        return Effect.void
      })
    )
  })
  const retireNativeEditPermits = Effect.fn("NativeHook.retireUnusedPermits")(function* (
    event: unknown,
    agentRuntime: "codex-cli" | "claude-code",
    version: CodexAgentRuntimeVersion = "0.155.1",
    claudeVersion?: string
  ) {
    if (event === null || typeof event !== "object" || Array.isArray(event)) return
    const identity = yield* adaptComposedHookIdentity(
      { ...event, hook_event_name: "PreToolUse" },
      agentRuntime,
      "PreToolUse",
      version,
      claudeVersion
    ).pipe(Effect.catch(() => Effect.succeed(undefined)))
    if (identity === undefined) return
    for (const root of identity.editRoots ?? [])
      yield* retireComposedEditEffect(root, identity.advicee).pipe(Effect.catch(() => Effect.succeed(false)))
  })
  type CodexDispatchOptions = {
    readonly statePath: string
    readonly activityPath: string
    readonly userConfigPath: string | undefined
    readonly controlled: ResidentControlledOptions | undefined
  }
  const resolveCodexDispatch = Effect.fn("CodexHook.resolveDispatch")(function* (
    projections: Map<string, NativeEditMetadata>,
    policies: ReadonlyMap<string, ResidentEditPolicy>,
    options: CodexDispatchOptions
  ) {
    let dispatch: import("@hapsland/resident-transport/resident/protocol").ResidentReviewExecutionContext | undefined
    const sourceContexts: import("@hapsland/resident-transport/resident/protocol").SourceReviewExecutionContext[] = []
    // Resolve review authority only after the source-free selection facts exist.
    for (const [root, metadata] of projections) {
      if (!metadata.candidates.some((candidate) => candidate.selection.status === "selected")) continue
      const selected = yield* makeResidentReviewExecutionContextEffect(
        root,
        options.statePath,
        options.activityPath,
        options.userConfigPath,
        options.controlled,
        policies.get(root)
      ).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (selected === undefined) {
        projections.set(root, {
          ...metadata,
          diagnostic: { stage: "admission", code: "dispatch-unavailable", args: {} }
        })
        continue
      }
      dispatch ??= selected
      sourceContexts.push({
        root,
        credential: selected.credential,
        sessionAnalytics: selected.sessionAnalytics === true
      })
    }
    return {
      metadata: [...projections.values()],
      dispatch: dispatch === undefined ? undefined : { ...dispatch, sourceContexts }
    }
  })
  const codexSourceDispatch = Effect.fn("CodexHook.sourceDispatch")(function* (
    observation: DirectObservation,
    options: CodexDispatchOptions
  ) {
    const projections = new Map<string, NativeEditMetadata>()
    const reads = new Map<string, EditPolicyRead<ResidentEditPolicy>>()
    for (let index = 0; index < observation.candidates.length; index += 1) {
      const single = candidateRootObservation(observation, index)
      if (single === undefined) continue
      if (!projections.has(single.root)) {
        const read = yield* readComposedEditPolicyEffect(
          single.root,
          single.advicee,
          directHookDeadline,
          undefined,
          observation.candidates.flatMap((candidate, position) =>
            observation.candidateRoots?.[position]?.root === single.root
              ? [resolve(observation.root, candidate.path)]
              : []
          )
        )
        reads.set(single.root, read)
        projections.set(single.root, {
          root: single.root,
          rootIdentity: single.rootIdentity,
          advicee: single.advicee,
          candidates: [],
          ...(read.status === "skipped-other-root" ? { admission: read.status } : {})
        })
      }
      const metadata = projections.get(single.root)!
      const candidate = single.candidates[0]!
      const selection = yield* nativeSelection(
        single.root,
        candidate,
        editFilePolicyRead(reads.get(single.root)!),
        single.rootIdentity
      )
      projections.set(single.root, {
        ...metadata,
        candidates: [
          ...metadata.candidates,
          {
            position: index,
            operation: candidate.operation,
            path: candidate.path,
            selection,
            ...("moveTo" in candidate && typeof candidate.moveTo === "string" ? { moveTo: candidate.moveTo } : {})
          }
        ]
      })
    }
    const policies = new Map(
      [...reads].flatMap(([root, read]) => (read.status === "policy" ? [[root, read.policy] as const] : []))
    )
    return yield* resolveCodexDispatch(projections, policies, options)
  })
  const codexObservationStage = (
    observation: DirectObservation | undefined,
    prepared: Effect.Success<ReturnType<typeof codexSourceDispatch>> | undefined
  ) =>
    observation === undefined
      ? "incomplete"
      : prepared?.metadata.length &&
          prepared.metadata.every(
            (metadata) =>
              metadata.admission === "skipped-other-root" ||
              metadata.candidates.every((candidate) => candidate.selection.status === "excluded")
          )
        ? "skipped"
        : "unavailable"
  type CodexPrepared = Effect.Success<ReturnType<typeof codexSourceDispatch>>
  const codexDispatchReady = (
    prepared: CodexPrepared | undefined
  ): prepared is CodexPrepared & { dispatch: NonNullable<CodexPrepared["dispatch"]> } =>
    prepared?.dispatch !== undefined && isControlledWriter
  const runDirectCodexHook = (
    nativeEvent: unknown,
    agentRuntimeVersion: CodexAgentRuntimeVersion,
    controlled: ResidentControlledOptions | undefined,
    statePath: string,
    activityPath: string,
    userConfigPath: string | undefined
  ): Effect.Effect<DirectHookDispatch, unknown, ResidentStartup | FileSystem.FileSystem> =>
    Effect.gen(function* () {
      if (!isCodexNativeApplyPatch(nativeEvent)) return { handled: false } as const
      const reply = yield* adaptCodexReply(nativeEvent, agentRuntimeVersion)
      const owner = yield* ensureResidentEffect(
        undefined,
        Math.max(1, directHookDeadline - (yield* hookMonotonicMillis) - 500)
      ).pipe(Effect.option)
      if (Option.isNone(owner)) {
        recordCodexHookActivity(reply, activityPath, "resident-unavailable", "unavailable")
        return { handled: true, output: {} } as const
      }
      const observation = yield* adaptCodexDirectEvent(nativeEvent, agentRuntimeVersion)
      const prepared =
        observation === undefined
          ? undefined
          : yield* codexSourceDispatch(observation, { statePath, activityPath, userConfigPath, controlled })
      yield* recordCodexObservationTrace(observation)
      // The direct dispatcher owns every native apply_patch event. Unsupported
      // shapes remain quiet and can never create review work.
      if (observation === undefined || !codexDispatchReady(prepared)) {
        if (prepared !== undefined)
          yield* recordNativeMetadataEffect(prepared.metadata, userConfigPath, activityPath).pipe(
            Effect.catch(() => Effect.void)
          )
        yield* retireNativeEditPermits(nativeEvent, "codex-cli", agentRuntimeVersion)
        recordCodexHookActivity(reply, activityPath, owner.value.lifetime, codexObservationStage(observation, prepared))
        return { handled: true, output: {} } as const
      }
      // Matching reads are not attribution. The hook command must explicitly be
      // installed with this controlled-writer assertion for the supported Add profile.
      yield* admitCodexHookObservation(
        { ...observation, nativeMetadata: prepared.metadata },
        prepared.dispatch,
        activityPath,
        owner.value.lifetime
      )
      return { handled: true, output: {} } as const
    })

  const runDirectBoundedHook = Effect.fn("ClaudeHook.collectBounded")(function* (
    observation: DirectObservation | undefined,
    controlled: ResidentControlledOptions | undefined,
    statePath: string,
    activityPath: string,
    userConfigPath: string | undefined,
    editPolicy?: import("@hapsland/resident-transport/resident/protocol").ResidentEditPolicy,
    deliveryCwd?: string,
    nativeMetadata?: NativeEditMetadata
  ): Effect.fn.Return<unknown, never, ResidentStartup> {
    if (!isControlledWriter) return {}
    const deadline = directHookDeadline
    const bounded = <A, E, R>(task: Effect.Effect<A, E, R>): Effect.Effect<A | undefined, never, R> =>
      Effect.gen(function* () {
        const time = Math.max(0, deadline - (yield* hookMonotonicMillis))
        if (time <= 0) return undefined
        return yield* task.pipe(
          Effect.timeoutOrElse({ duration: time, orElse: () => Effect.succeed(undefined) }),
          Effect.catch(() => Effect.succeed(undefined))
        )
      })
    if (observation === undefined) {
      if (nativeMetadata !== undefined)
        yield* bounded(recordNativeMetadataEffect([nativeMetadata], userConfigPath, activityPath))
      return {}
    }
    const dispatch = yield* bounded(
      makeResidentReviewExecutionContextEffect(
        observation.root,
        statePath,
        activityPath,
        userConfigPath,
        controlled,
        editPolicy
      )
    )
    if (dispatch === undefined) {
      yield* bounded(recordUnavailableDispatchMetadata(observation, userConfigPath, activityPath))
      return {}
    }
    const outcome = yield* bounded(
      admitAndCollectEffect(
        observation,
        { ...dispatch, ...(deliveryCwd === undefined ? {} : { deliveryCwd }) },
        deadline - 150
      )
    )
    return outcome?.status === "advice"
      ? { _tag: "DirectEventReady", value: outcome.advice.output, collected: outcome.advice }
      : {}
  })

  const isDirectEventReady = (
    value: unknown
  ): value is {
    readonly _tag: "DirectEventReady"
    readonly value: ClaudeHostOutput
    readonly collected: CollectedAdvice
  } =>
    typeof value === "object" &&
    value !== null &&
    "_tag" in value &&
    value._tag === "DirectEventReady" &&
    "value" in value

  return { runDirectCodexHook, runDirectBoundedHook, isDirectEventReady, retireNativeEditPermits }
}
