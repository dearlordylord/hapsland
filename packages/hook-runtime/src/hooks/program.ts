import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import type { NativeEditMetadata } from "@hapsland/native-observation/direct-event/observation"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Ref from "effect/Ref"
import { makeUpdateNoticeOutput, UPDATE_REQUIRED_TEXT } from "../resident/update-notice.ts"
import * as Option from "effect/Option"
import { readFileSync } from "node:fs"
import { adaptClaudeDirectEvent } from "@hapsland/native-observation/direct-event/adapter"
import {
  isCodexAgentRuntimeVersion,
  isClaudeAgentRuntimeVersion
} from "@hapsland/native-observation/direct-event/observation"
import { runPiHook } from "../pi/transport.ts"
import { hookMonotonicMillis } from "@hapsland/resident-transport/resident/hook-clock"
import type { ResidentEditPolicy } from "@hapsland/resident-transport/resident/protocol"
import { residentStartupLayer, ResidentUpdateNotice } from "@hapsland/resident-transport/resident/client"
import {
  readComposedEditPolicyEffect,
  editFilePolicyRead
} from "@hapsland/resident-transport/resident/edit-policy-read"
import { HookOutput, hookOutputLayer } from "../resident/hook-output.ts"
import { directHookSubmissionLayer, submitDirectHookOutput } from "../resident/direct-hook-output.ts"
import { composedHookRuntimeLayer, runComposedHookEffect, type ComposedHookKind } from "../resident/composed-hook.ts"
import { controlledOptions } from "@hapsland/resident-transport/resident/controlled-options"
import {
  statePathConfig,
  activityPathConfig,
  userConfigPathConfig
} from "@hapsland/runtime-inputs/runtime/input-settings"
import { machineClockLayer } from "@hapsland/runtime-environment/runtime/machine-clock"
import { shortestCommandHookTimeoutMs } from "@hapsland/runtime-environment/runtime/hook-catalog"
import { hookAnswerDeadline, hookExitDeadline } from "@hapsland/runtime-environment/runtime/hook-timing"
import { makeDirectHookDispatch } from "./direct.ts"
import type { HookArguments } from "./arguments.ts"

const composedKind = (options: HookArguments): ComposedHookKind | undefined => {
  if (options["composed-before-edit-hook"]) return "before-edit"
  if (options["composed-background-hook"]) return "background"
  if (options["composed-stop-hook"]) return "stop"
  if (options["composed-prompt-hook"]) return "prompt"
  if (options["composed-interrupt-hook"]) return "interrupt"
  return undefined
}

const unsupportedCodexVersion = (options: HookArguments, kind: ComposedHookKind | undefined): boolean => {
  if (!options["codex-hook"]) return false
  if (!options["composed-edit-hook"] && kind === undefined) return false
  const version = options["codex-version"]
  return version !== undefined && !isCodexAgentRuntimeVersion(version)
}

const retiredChannel = (options: HookArguments, kind: ComposedHookKind | undefined): boolean =>
  options["opencode-hook"] || (options["codex-hook"] && !options["composed-edit-hook"] && kind === undefined)

const readHookInput = Effect.try({ try: () => readFileSync(0, "utf8"), catch: () => new Error("could not read stdin") })

const readHookContext = Effect.fn("Hook.readContext")(function* (options: HookArguments, hostTimeoutMs: number) {
  const input = yield* readHookInput
  const statePath = yield* statePathConfig
  const activityPath = yield* activityPathConfig
  const userConfigPath = Option.getOrUndefined(yield* userConfigPathConfig)
  const controlled = options["controlled-reviewer"] ? yield* controlledOptions : undefined
  return { input, hostTimeoutMs, statePath, activityPath, userConfigPath, controlled }
})
type HookContext = Effect.Success<ReturnType<typeof readHookContext>>
type DirectDispatch = ReturnType<typeof makeDirectHookDispatch>
type CodexVersion = Parameters<DirectDispatch["runDirectCodexHook"]>[1]

const hookRuntimeOptions = ({ hostTimeoutMs, statePath, activityPath, userConfigPath, controlled }: HookContext) => ({
  hostTimeoutMs,
  statePath,
  activityPath,
  ...(userConfigPath === undefined ? {} : { userConfigPath }),
  ...(controlled === undefined ? {} : { controlled })
})

const runComposed = Effect.fn("Hook.runComposed")(function* (
  options: HookArguments,
  kind: ComposedHookKind,
  codexVersion: CodexVersion,
  context: HookContext
) {
  let event: unknown
  try {
    event = JSON.parse(context.input)
  } catch {
    event = undefined
  }
  yield* runComposedHookEffect({
    kind,
    agentRuntime: options["composed-host"] === "claude-code" ? "claude-code" : "codex-cli",
    event,
    codexVersion,
    ...(options["claude-version"] === undefined ? {} : { claudeVersion: options["claude-version"] }),
    ...hookRuntimeOptions(context)
  })
})

const hookCallerCwd = (event: unknown): string | undefined =>
  event !== null && typeof event === "object" && "cwd" in event && typeof event.cwd === "string" ? event.cwd : undefined

const runClaudeNative = Effect.fn("Hook.runClaudeNative")(function* (
  options: HookArguments,
  context: HookContext,
  dispatch: DirectDispatch,
  event: unknown,
  deadline: number
) {
  const { statePath, activityPath, userConfigPath, controlled } = context
  if (!options["composed-edit-hook"]) return {}
  let editPolicy: ResidentEditPolicy | undefined
  let metadata: NativeEditMetadata | undefined
  const callerCwd = hookCallerCwd(event)
  const observation = yield* adaptClaudeDirectEvent(
    event,
    {
      ...(userConfigPath === undefined ? {} : { userConfigPath }),
      observeNative: (value) => {
        metadata = value
      },
      capturePolicy: (root, advicee, path) =>
        readComposedEditPolicyEffect(root, advicee, deadline, undefined, [path]).pipe(
          Effect.map((read) => {
            if (read.status === "policy") editPolicy = read.policy
            return editFilePolicyRead(read)
          })
        )
    },
    options["claude-version"]
  )
  if (observation === undefined)
    yield* dispatch.retireNativeEditPermits(event, "claude-code", undefined, options["claude-version"])
  return yield* dispatch
    .runDirectBoundedHook(
      observation,
      controlled,
      statePath,
      activityPath,
      userConfigPath,
      editPolicy,
      callerCwd,
      metadata
    )
    .pipe(Effect.catch(() => Effect.succeed({})))
})

const runNative = Effect.fn("Hook.runNative")(function* (
  options: HookArguments,
  codexVersion: CodexVersion,
  context: HookContext,
  dispatch: DirectDispatch,
  deadline: number
) {
  const event = yield* Effect.try({
    try: () => JSON.parse(context.input) as unknown,
    catch: () => new Error("stdin is not valid JSON")
  })
  const { statePath, activityPath, userConfigPath, controlled } = context
  if (options["pi-hook"])
    return yield* runPiHook(event, hookRuntimeOptions(context)).pipe(
      Effect.catch(() => Effect.succeed({ status: "unavailable" }))
    )
  if (options["claude-hook"]) return yield* runClaudeNative(options, context, dispatch, event, deadline)
  if (options["codex-hook"]) {
    const direct = yield* dispatch.runDirectCodexHook(
      event,
      codexVersion,
      controlled,
      statePath,
      activityPath,
      userConfigPath
    )
    return direct.handled ? direct.output : {}
  }
  return {}
})

const invalidInputOutput = (options: HookArguments, kind: ComposedHookKind | undefined) => {
  if (kind !== undefined) return undefined
  if (options["claude-hook"] || options["opencode-hook"]) return {}
  if (options["codex-hook"])
    return { systemMessage: "Review unavailable: invalid or unsupported Codex PostToolUse input." }
  return {
    version: 1,
    error: { code: "invalid_request", message: "input does not satisfy a supported command contract" }
  }
}

const writeHookResult = Effect.fn("Hook.writeResult")(function* (
  options: HookArguments,
  kind: ComposedHookKind | undefined,
  output: unknown,
  deadline: number,
  dispatch: DirectDispatch
) {
  if (dispatch.isDirectEventReady(output))
    return yield* submitDirectHookOutput(output, {
      composed: options["composed-edit-hook"],
      claude: options["claude-hook"],
      deadlineAt: deadline
    })
  if (kind !== undefined) return
  if (!options["claude-hook"] && !options["codex-hook"]) return
  return yield* (yield* HookOutput).writeEncoded(
    typeof output === "string" ? output : `${JSON.stringify(output)}\n`,
    deadline
  )
})

const writePiResult = (
  options: HookArguments,
  kind: ComposedHookKind | undefined,
  output: unknown,
  dispatch: DirectDispatch
) => {
  if (options["pi-hook"] && kind === undefined && !dispatch.isDirectEventReady(output))
    process.stdout.write(JSON.stringify(output) + "\n")
}

const answerOutdatedHook = Effect.gen(function* () {
  // Read the event as a current hook would, so a host writing a large one never meets a closed pipe.
  yield* Effect.ignore(readHookInput)
  yield* (yield* ResidentUpdateNotice).record
  return {}
})

const startWatchdog = Effect.fn("Hook.startWatchdog")(function* (
  options: HookArguments,
  startedAt: number,
  hostTimeoutMs: number
) {
  if (!options["claude-hook"] && !options["opencode-hook"]) return undefined
  return yield* Effect.sleep(
    Math.max(0, hookExitDeadline(startedAt, hostTimeoutMs) - (yield* hookMonotonicMillis))
  ).pipe(Effect.andThen(Effect.sync(() => process.exit(0))), Effect.forkScoped)
})

const hookNoticeEvent = (kind: ComposedHookKind | undefined): string =>
  kind === "before-edit" ? "PreToolUse" : kind === "prompt" ? "UserPromptSubmit" : "PostToolUse"
const attachUpdateNotice = Effect.fn("Hook.attachUpdateNotice")(function* (
  options: HookArguments,
  kind: ComposedHookKind | undefined,
  granted: Ref.Ref<boolean>,
  noticeOutput: typeof HookOutput.Service,
  output: unknown,
  deadline: number
) {
  if (kind !== undefined && (yield* Ref.get(granted))) yield* noticeOutput.write({}, deadline)
  if (options["pi-hook"] && (yield* Ref.getAndSet(granted, false)))
    return { status: "update-required", text: UPDATE_REQUIRED_TEXT }
  return output
})
/** Wire the hook capability without any administration or review execution. */
export const runHookProgram = async (options: HookArguments, startedAt: number): Promise<void> => {
  const kind = composedKind(options)
  if (unsupportedCodexVersion(options, kind)) return
  if (options["claude-version"] !== undefined && !isClaudeAgentRuntimeVersion(options["claude-version"])) return
  const codexVersion = isCodexAgentRuntimeVersion(options["codex-version"]) ? options["codex-version"] : "0.155.1"
  const hostTimeoutMs = options["host-timeout-ms"]
  const answerTimeoutMs = hostTimeoutMs ?? shortestCommandHookTimeoutMs
  const deadline = hookAnswerDeadline(startedAt, answerTimeoutMs)
  const dispatch = makeDirectHookDispatch({
    deadline,
    controlledWriter: options["controlled-writer"],
    composedEdit: options["composed-edit-hook"]
  })
  const program = Effect.gen(function* () {
    // Retired channels cannot read input, start a resident or dispatch work.
    if (retiredChannel(options, kind)) return {}
    if (hostTimeoutMs === undefined) return yield* answerOutdatedHook
    const context = yield* readHookContext(options, hostTimeoutMs)
    if (kind !== undefined) return yield* runComposed(options, kind, codexVersion, context)
    return yield* runNative(options, codexVersion, context, dispatch, deadline)
  }).pipe(Effect.catchCause(() => Effect.succeed(invalidInputOutput(options, kind))))
  const run = Effect.gen(function* () {
    const watchdog = yield* startWatchdog(options, startedAt, answerTimeoutMs)
    const granted = yield* Ref.make(false)
    const event = hookNoticeEvent(kind)
    const noticeOutput = makeUpdateNoticeOutput(yield* HookOutput, granted, event)
    let output = yield* program.pipe(
      Effect.provideService(ResidentUpdateNotice, {
        eligible: kind !== "stop" && kind !== "interrupt",
        record: kind === "stop" || kind === "interrupt" ? Effect.void : Ref.set(granted, true)
      }),
      Effect.provideService(HookOutput, noticeOutput)
    )
    output = yield* attachUpdateNotice(options, kind, granted, noticeOutput, output, deadline)
    const written = yield* writeHookResult(options, kind, output, deadline, dispatch).pipe(
      Effect.provideService(HookOutput, noticeOutput)
    )
    if (written === "timed-out" && watchdog !== undefined) yield* Fiber.join(watchdog)
    writePiResult(options, kind, output, dispatch)
  }).pipe(Effect.scoped)
  await Effect.runPromise(
    run.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))),
      Effect.provide(directHookSubmissionLayer),
      Effect.provide(composedHookRuntimeLayer),
      Effect.provide(hookOutputLayer),
      Effect.provide(residentStartupLayer),
      Effect.provide(machineClockLayer),
      Effect.provide(NodeFileSystem.layer)
    )
  )
}
