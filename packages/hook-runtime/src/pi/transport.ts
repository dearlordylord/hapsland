import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { adaptPiDirectEvent, adaptPiHookIdentity } from "@hapsland/native-observation/direct-event/pi-adapter"
import { hookProcessStartedAt } from "@hapsland/resident-transport/resident/hook-clock"
import { resolveResidentPaths, type ResidentPaths } from "@hapsland/resident-transport/resident/paths"
import {
  recordNativeMetadataEffect,
  recordAdviceSubmissionAndFinalizeEffect,
  admitObservationEffect,
  beginComposedSubmissionEffect,
  collectAdviceeOutcomeEffect,
  composedStopBoundaryEffect,
  inspectResidentEffect,
  makeResidentReviewExecutionContextEffect,
  readComposedEditPolicyEffect,
  registerComposedEditEffect,
  residentRequestEffect,
  resolveComposedRootEffect,
  type AdviceeCollectionOutcome
} from "@hapsland/resident-transport/resident/client"
import type {
  ResidentControlledOptions,
  ResidentReviewExecutionContext
} from "@hapsland/resident-transport/resident/protocol"
import type { NativeEditMetadata, DirectAdvicee } from "@hapsland/native-observation/direct-event/observation"

/** Pi has an awaited boundary, with a four-second Hapsland wait inside its five-second resident fence. */
export const PI_FINISH_DEADLINE_MS = 4_000
const now = Clock.monotonicTimeNanos.pipe(Effect.map((n) => Number(n) / 1_000_000))
const object = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
type Options = {
  hostTimeoutMs?: number
  statePath: string
  activityPath: string
  userConfigPath?: string
  controlled?: ResidentControlledOptions
}
type Context = {
  root: string
  advicee: DirectAdvicee
  paths: ResidentPaths
  event: Record<string, unknown>
  options: Options
}
const empty = { status: "empty" } as const
const incomplete = { status: "incomplete" } as const
const before = Effect.fn("Pi.register")(function* ({ root, advicee, paths, options }: Context) {
  if (options.hostTimeoutMs === undefined) return incomplete
  const admitted = yield* registerComposedEditEffect(
    root,
    advicee,
    hookProcessStartedAt,
    options.hostTimeoutMs,
    paths,
    options.activityPath,
    options.userConfigPath
  )
  return { status: admitted ? "registered" : "incomplete" }
})
const retire = Effect.fn("Pi.retire")(function* ({ root, advicee, paths }: Context) {
  const owner = yield* inspectResidentEffect(paths)
  if (owner.lifetime !== undefined)
    yield* residentRequestEffect(paths, {
      requestRoute: "shared",
      operation: "retire-edit",
      lifetime: owner.lifetime,
      root,
      advicee,
      startedAt: hookProcessStartedAt
    })
  return { status: "retired" }
})
const acknowledge = Effect.fn("Pi.acknowledge")(function* ({ root, advicee, paths, options, event }: Context) {
  if (typeof event.token !== "string" || typeof event.lifetime !== "string") return incomplete
  const acknowledged = yield* recordAdviceSubmissionAndFinalizeEffect({
    paths,
    token: event.token,
    lifetime: event.lifetime,
    root,
    advicee,
    activityPath: options.activityPath,
    findingCount: 0,
    output: { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "" } }
  })
  if (typeof event.stopToken === "string")
    yield* composedStopBoundaryEffect("finish-stop", root, advicee, event.stopToken, event.continued !== true, paths)
  return { status: acknowledged ? "acknowledged" : "uncertain" }
})
const close = Effect.fn("Pi.close")(function* ({ root, advicee, paths }: Context) {
  const token = randomUUID()
  if (yield* composedStopBoundaryEffect("begin-stop", root, advicee, token, false, paths))
    yield* composedStopBoundaryEffect("finish-stop", root, advicee, token, true, paths, "abandoned-stop")
  return { status: "closed" }
})
const admitEdit = Effect.fn("Pi.admit")(function* (context: Context) {
  const { event, paths, options } = context
  let metadata: NativeEditMetadata | undefined
  let skippedOtherRoot = false
  let policy: import("@hapsland/resident-transport/resident/protocol").ResidentEditPolicy | undefined
  const observation = yield* adaptPiDirectEvent(event, {
    observeNative: (value) => {
      metadata = skippedOtherRoot
        ? {
            ...value,
            admission: "skipped-other-root",
            candidates: value.candidates.map((candidate) => ({ ...candidate, selection: { status: "not-evaluated" } }))
          }
        : value
    },
    capturePolicy: (root, advicee, path) =>
      readComposedEditPolicyEffect(root, advicee, paths, [path], (outcome) => {
        skippedOtherRoot = outcome === "skipped-other-root"
      }).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
        Effect.map((selected) => {
          policy = selected
          return selected?.filePolicy
        })
      )
  })
  if (observation === undefined) {
    if (metadata !== undefined)
      yield* recordNativeMetadataEffect([metadata], options.userConfigPath, options.activityPath, paths).pipe(
        Effect.catch(() => Effect.void)
      )
    return undefined
  }
  const sourceDispatch = yield* makeResidentReviewExecutionContextEffect(
    observation.root,
    options.statePath,
    options.activityPath,
    options.userConfigPath,
    options.controlled,
    policy
  ).pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (sourceDispatch === undefined) {
    if (metadata !== undefined)
      yield* recordNativeMetadataEffect(
        [{ ...metadata, diagnostic: { stage: "admission", code: "dispatch-unavailable", args: {} } }],
        options.userConfigPath,
        options.activityPath,
        paths
      ).pipe(Effect.catch(() => Effect.void))
    return undefined
  }
  const dispatch = { ...sourceDispatch, deliveryCwd: typeof event.cwd === "string" ? resolve(event.cwd) : context.root }
  const admitted = yield* admitObservationEffect(observation, true, dispatch, paths)
  return admitted.status === "accepted" ? dispatch : undefined
})
type Advice = Extract<AdviceeCollectionOutcome, { status: "advice" }>["advice"]
const offerAdvice = Effect.fn("Pi.offer")(function* (context: Context, advice: Advice, stopToken: string | undefined) {
  const finish = stopToken !== undefined
  const continued = finish && advice.findingCount > 0
  if (advice.findingCount > 0 && !(yield* beginComposedSubmissionEffect(advice, finish ? "stop" : "edit")))
    return incomplete
  return {
    status: "advice",
    text: advice.output.hookSpecificOutput.additionalContext,
    token: advice.token,
    lifetime: advice.lifetime,
    findingCount: advice.findingCount,
    continued,

    ...(stopToken === undefined ? {} : { stopToken })
  }
})
const finishFacts = (token: string | undefined, time: number, deadline: number) =>
  token === undefined ? undefined : { token, deadlineReached: time >= deadline - 750 }
type Collection = { deadline: number; stopToken: string | undefined; surface: "turn-end" | "ordinary" }
const beginCollection = Effect.fn("Pi.beginCollection")(function* ({ event, root, advicee, paths }: Context) {
  const finish = event.operation === "finish"
  const deadline = (yield* now) + (finish ? PI_FINISH_DEADLINE_MS : 250)
  const stopToken = finish ? randomUUID() : undefined
  if (
    stopToken !== undefined &&
    !(yield* composedStopBoundaryEffect("begin-stop", root, advicee, stopToken, false, paths))
  )
    return undefined
  return { deadline, stopToken, surface: finish ? ("turn-end" as const) : ("ordinary" as const) }
})
const pollCollection = Effect.fn("Pi.pollCollection")(function* (
  context: Context,
  dispatch: ResidentReviewExecutionContext,
  collection: Collection
) {
  const { root, advicee, paths } = context
  const { deadline, stopToken, surface } = collection
  while ((yield* now) < deadline - 150) {
    const outcome = yield* collectAdviceeOutcomeEffect(
      root,
      advicee,
      dispatch,
      paths,
      surface,
      deadline,
      finishFacts(stopToken, yield* now, deadline)
    )
    if (outcome.status === "advice") return yield* offerAdvice(context, outcome.advice, stopToken)
    if (outcome.status === "empty") break
    yield* Effect.sleep("50 millis")
  }
  return undefined
})
const closeCollection = Effect.fn("Pi.closeCollection")(function* (
  { root, advicee, paths }: Context,
  { deadline, stopToken }: Collection
) {
  if (stopToken === undefined) return
  const reason = (yield* now) >= deadline - 750 ? "deadline" : "no-advice"
  yield* composedStopBoundaryEffect("finish-stop", root, advicee, stopToken, true, paths, reason)
})
const collect = Effect.fn("Pi.collect")(function* (context: Context, dispatch: ResidentReviewExecutionContext) {
  const collection = yield* beginCollection(context)
  if (collection === undefined) return { status: "unavailable" }
  const offer = yield* pollCollection(context, dispatch, collection)
  if (offer !== undefined) return offer
  yield* closeCollection(context, collection)
  return empty
})
const review = Effect.fn("Pi.review")(function* (context: Context) {
  const { event, options } = context
  const root =
    event.operation === "edit"
      ? context.root
      : yield* resolveComposedRootEffect(context.root, context.advicee, context.paths)
  if (event.operation === "edit") {
    const dispatch = yield* admitEdit(context)
    return dispatch === undefined ? incomplete : yield* collect({ ...context, root }, dispatch)
  }
  const sourceDispatch = yield* makeResidentReviewExecutionContextEffect(
    root,
    options.statePath,
    options.activityPath,
    options.userConfigPath,
    options.controlled
  )
  const dispatch = { ...sourceDispatch, deliveryCwd: typeof event.cwd === "string" ? resolve(event.cwd) : context.root }
  return yield* collect({ ...context, root }, dispatch)
})
const handlers = { before, retire, ack: acknowledge, close, edit: review, finish: review }
export const runPiHook = Effect.fn("Pi.transport")(function* (input: unknown, options: Options) {
  const event = object(input)
  if (event === undefined || typeof event.operation !== "string" || !Object.hasOwn(handlers, event.operation))
    return incomplete
  const identity = yield* adaptPiHookIdentity(event)
  if (identity === undefined) return incomplete
  const paths = yield* resolveResidentPaths()
  return yield* handlers[event.operation as keyof typeof handlers]({ ...identity, paths, event, options })
})
