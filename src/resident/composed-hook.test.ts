import { it } from "@effect/vitest"
import { expect } from "vitest"
import { Deferred, Effect, Fiber } from "effect"
import { ComposedHookRuntime, runComposedHookEffect } from "@hapsland/hook-runtime/resident/composed-hook"
import { HookOutput } from "@hapsland/hook-runtime/resident/hook-output"
import type { DirectAdvicee } from "@hapsland/native-observation/direct-event/observation"
import { adaptComposedHookIdentity } from "@hapsland/native-observation/direct-event/adapter"
import {
  ResidentIpcError,
  ResidentUpdateNotice,
  type AdviceeCollectionOutcome
} from "@hapsland/resident-transport/resident/client"
import { residentPaths } from "@hapsland/resident-transport/resident/paths"
import { hookMonotonicMillis } from "@hapsland/resident-transport/resident/hook-clock"
import * as TestClock from "effect/testing/TestClock"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const input = (kind: "stop" | "background", agentRuntime: "claude-code" | "codex-cli" = "claude-code") => ({
  kind,
  agentRuntime,
  event: {},
  statePath: "/fixture/state",
  activityPath: "/fixture/activity"
})
const hookAdvicee = {
  agentRuntime: "claude-code",
  agentRuntimeVersion: "2.1.218",
  sessionId: "session",
  turnId: null,
  toolUseId: "tool",
  subagentId: null
} as const
const unused = () => Effect.die("unexpected hook port")
const runtime = (
  client: Partial<ComposedHookRuntime["Service"]["client"]>,
  advicee: Extract<DirectAdvicee, { agentRuntime: "codex-cli" | "claude-code" }> = hookAdvicee
) =>
  ComposedHookRuntime.of({
    now: Effect.succeed(0),
    startedAt: 0,
    identity: () => Effect.succeed({ root: "/fixture", advicee }),
    client: {
      resolveComposedRootEffect: (root) => Effect.succeed(root),
      recordAdviceSubmissionAndFinalizeEffect: unused,
      registerComposedEditEffect: unused,
      composedStopBoundaryEffect: unused,
      beginComposedSubmissionEffect: unused,
      claimComposedBackgroundEffect: unused,
      collectAdviceeOutcomeEffect: unused,
      makeResidentReviewExecutionContextEffect: () =>
        Effect.succeed({
          statePath: "/fixture/state",
          activityPath: "/fixture/activity",
          userConfigPath: null,
          credential: null,
          controlled: {}
        }),
      markComposedUserPromptEffect: unused,
      releaseComposedSubmissionEffect: unused,
      releaseComposedBackgroundEffect: unused,
      retireComposedFinishPermitsEffect: unused,
      ...client
    }
  })
const finding: AdviceeCollectionOutcome = {
  status: "advice",
  advice: {
    output: { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "review finding" } },
    token: "advice",
    lifetime: "origin",
    paths: residentPaths("/fixture/resident"),
    root: "/fixture",
    advicee: hookAdvicee,
    activityPath: undefined,
    findingCount: 1
  }
}

it.effect("counts startup elapsed time against the unchanged absolute Stop budget", () =>
  Effect.gen(function* () {
    const finished: Array<boolean> = []
    const deadlines: Array<number> = []
    const service = runtime({
      composedStopBoundaryEffect: (operation, _root, _advicee, _token, close = false) =>
        Effect.sync(() => {
          if (operation === "finish-stop") finished.push(close)
          return true
        })
    })
    yield* TestClock.adjust("104050 millis")
    yield* runComposedHookEffect(input("stop")).pipe(
      Effect.provideService(ComposedHookRuntime, { ...service, startedAt: 100_000, now: hookMonotonicMillis }),
      Effect.provideService(
        HookOutput,
        HookOutput.of({
          writeEncoded: unused,
          write: (_value, deadlineAt) =>
            Effect.sync(() => {
              deadlines.push(deadlineAt)
              return "written" as const
            })
        })
      )
    )
    expect(deadlines).toEqual([104_200])
    expect(finished).toEqual([true])
  })
)

it.effect.each([
  { kind: "before-edit", hostTimeoutMs: 15_000, answerBy: 14_500 },
  { kind: "before-edit", hostTimeoutMs: 7_000, answerBy: 6_500 },
  { kind: "before-edit", hostTimeoutMs: undefined, answerBy: 3_500 },
  { kind: "stop", hostTimeoutMs: 5_000, answerBy: 5_200 },
  { kind: "prompt", hostTimeoutMs: 4_000, answerBy: 3_500 },
  { kind: "interrupt", hostTimeoutMs: 5_000, answerBy: 5_000 }
] as const)(
  "answers a $kind hook with host timeout $hostTimeoutMs by its deadline",
  ({ kind, hostTimeoutMs, answerBy }) =>
    Effect.gen(function* () {
      const deadlines: Array<number> = []
      yield* runComposedHookEffect({
        ...input("stop"),
        kind,
        ...(hostTimeoutMs === undefined ? {} : { hostTimeoutMs })
      }).pipe(
        Effect.provideService(ComposedHookRuntime, {
          ...runtime({}),
          startedAt: 1_000,
          identity: () => Effect.succeed(undefined)
        }),
        Effect.provideService(
          HookOutput,
          HookOutput.of({
            writeEncoded: unused,
            write: (_value, deadlineAt) =>
              Effect.sync(() => {
                deadlines.push(deadlineAt)
                return "written" as const
              })
          })
        )
      )
      expect(deadlines).toEqual([answerBy])
    })
)

it.effect("collects Codex background advice until its deadline", () =>
  Effect.gen(function* () {
    let now = 1_000
    const deadlines: Array<number> = []
    const service = runtime(
      {
        claimComposedBackgroundEffect: () => Effect.succeed(true),
        releaseComposedBackgroundEffect: () => Effect.succeed(true),
        collectAdviceeOutcomeEffect: (_root, _advicee, _dispatch, _paths, _mode, deadlineAt) =>
          Effect.sync(() => {
            deadlines.push(deadlineAt)
            now = deadlineAt
            return { status: "empty" } as const
          })
      },
      {
        agentRuntime: "codex-cli",
        agentRuntimeVersion: "0.155.1",
        sessionId: "session",
        turnId: "turn",
        toolUseId: "tool",
        subagentId: null
      }
    )
    yield* runComposedHookEffect({ ...input("background", "codex-cli"), hostTimeoutMs: 25_000 }).pipe(
      Effect.provideService(ComposedHookRuntime, { ...service, startedAt: 1_000, now: Effect.sync(() => now) }),
      Effect.provideService(HookOutput, HookOutput.of({ writeEncoded: unused, write: unused }))
    )
    expect(deadlines).toEqual([21_000])
  })
)

it.effect("finishes the acquired Stop attempt when collection is interrupted", () =>
  Effect.gen(function* () {
    const collecting = yield* Deferred.make<void>()
    const finished: Array<boolean> = []
    const service = runtime({
      composedStopBoundaryEffect: (operation, _root, _advicee, _token, close = false) =>
        Effect.sync(() => {
          if (operation === "finish-stop") finished.push(close)
          return true
        }),
      collectAdviceeOutcomeEffect: () => Deferred.succeed(collecting, undefined).pipe(Effect.andThen(Effect.never))
    })
    const hook = yield* runComposedHookEffect(input("stop")).pipe(
      Effect.provideService(ComposedHookRuntime, service),
      Effect.provideService(HookOutput, HookOutput.of({ writeEncoded: unused, write: unused })),
      Effect.forkChild
    )
    yield* Deferred.await(collecting)
    yield* Fiber.interrupt(hook)
    expect(finished).toEqual([true])
  })
)

it.effect("releases a background claim even when interrupted during its acquisition acknowledgement", () =>
  Effect.gen(function* () {
    const claiming = yield* Deferred.make<void>()
    const acknowledged = yield* Deferred.make<void>()
    let releases = 0
    const service = runtime(
      {
        claimComposedBackgroundEffect: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(claiming, undefined)
            yield* Deferred.await(acknowledged)
            return true
          }),
        releaseComposedBackgroundEffect: () =>
          Effect.sync(() => {
            releases += 1
            return true
          }),
        collectAdviceeOutcomeEffect: () => Effect.never
      },
      {
        agentRuntime: "codex-cli",
        agentRuntimeVersion: "0.155.1",
        sessionId: "session",
        turnId: "turn",
        toolUseId: "tool",
        subagentId: null
      }
    )
    const hook = yield* runComposedHookEffect(input("background", "codex-cli")).pipe(
      Effect.provideService(ComposedHookRuntime, service),
      Effect.provideService(HookOutput, HookOutput.of({ writeEncoded: unused, write: unused })),
      Effect.forkChild
    )
    yield* Deferred.await(claiming)
    const interrupting = yield* Fiber.interrupt(hook).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.succeed(acknowledged, undefined)
    yield* Fiber.join(interrupting)
    expect(releases).toBe(1)
  })
)

it.effect("collects accepted Bash advice without registering edits or starting review work", () =>
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "hapsland-bash-delivery-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
    )
    const calls: string[] = []
    const advicee = {
      agentRuntime: "codex-cli",
      agentRuntimeVersion: "0.155.1",
      sessionId: "session",
      turnId: "turn",
      toolUseId: "bash",
      subagentId: null
    } as const
    const accepted: AdviceeCollectionOutcome = { status: "advice", advice: { ...finding.advice, advicee } }
    const service = runtime(
      {
        claimComposedBackgroundEffect: () =>
          Effect.sync(() => {
            calls.push("claim")
            return true
          }),
        collectAdviceeOutcomeEffect: (_root, target, _dispatch, _paths, mode) =>
          Effect.sync(() => {
            expect(target).toEqual(advicee)
            expect(mode).toBe("ordinary")
            calls.push("collect")
            return accepted
          }),
        beginComposedSubmissionEffect: (_advice, surface) =>
          Effect.sync(() => {
            expect(surface).toBe("background")
            calls.push("submit")
            return true
          }),
        recordAdviceSubmissionAndFinalizeEffect: () =>
          Effect.sync(() => {
            calls.push("acknowledge")
            return true
          }),
        releaseComposedBackgroundEffect: () =>
          Effect.sync(() => {
            calls.push("release")
            return true
          })
      },
      advicee
    )
    yield* runComposedHookEffect({
      ...input("background", "codex-cli"),
      event: { hook_event_name: "PostToolUse", tool_name: "Bash" },
      activityPath: join(directory, "activity")
    }).pipe(
      Effect.provideService(ComposedHookRuntime, service),
      Effect.provideService(
        HookOutput,
        HookOutput.of({
          writeEncoded: unused,
          write: (value) =>
            Effect.sync(() => {
              expect(value).toEqual(accepted.advice.output)
              calls.push("write")
              return "written" as const
            })
        })
      )
    )
    // All admission/prompt/Stop ports remain the failing `unused` implementations.
    expect(calls).toEqual(["claim", "collect", "submit", "write", "acknowledge", "release"])
  }).pipe(Effect.scoped)
)

it.effect("preserves Stop continuation when output observation is interrupted after submission starts", () =>
  Effect.gen(function* () {
    const writing = yield* Deferred.make<void>()
    const finished: Array<boolean> = []
    const service = runtime({
      composedStopBoundaryEffect: (operation, _root, _advicee, _token, close = false) =>
        Effect.sync(() => {
          if (operation === "finish-stop") finished.push(close)
          return true
        }),
      collectAdviceeOutcomeEffect: () => Effect.succeed(finding),
      beginComposedSubmissionEffect: () => Effect.succeed(true)
    })
    const hook = yield* runComposedHookEffect(input("stop")).pipe(
      Effect.provideService(ComposedHookRuntime, service),
      Effect.provideService(
        HookOutput,
        HookOutput.of({
          writeEncoded: unused,
          write: () => Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.never))
        })
      ),
      Effect.forkChild
    )
    yield* Deferred.await(writing)
    yield* Fiber.interrupt(hook)
    expect(finished).toEqual([false])
  })
)

it.effect("releases a refused submission and closes its Stop attempt", () =>
  Effect.gen(function* () {
    const finished: Array<boolean> = []
    let releases = 0
    const service = runtime({
      composedStopBoundaryEffect: (operation, _root, _advicee, _token, close = false) =>
        Effect.sync(() => {
          if (operation === "finish-stop") finished.push(close)
          return true
        }),
      collectAdviceeOutcomeEffect: () => Effect.succeed(finding),
      beginComposedSubmissionEffect: () => Effect.succeed(true),
      releaseComposedSubmissionEffect: () =>
        Effect.sync(() => {
          releases += 1
          return true
        })
    })
    yield* runComposedHookEffect(input("stop")).pipe(
      Effect.provideService(ComposedHookRuntime, service),
      Effect.provideService(HookOutput, HookOutput.of({ writeEncoded: unused, write: () => Effect.succeed("failed") }))
    )
    expect(releases).toBe(1)
    expect(finished).toEqual([true])
  })
)

it.effect("disables Claude background collection before acquiring any ports", () =>
  runComposedHookEffect(input("background")).pipe(
    Effect.provideService(ComposedHookRuntime, { ...runtime({}), identity: unused }),
    Effect.provideService(HookOutput, HookOutput.of({ writeEncoded: unused, write: unused }))
  )
)

it.effect("marks prompt identity without starting collection, including unavailable Claude transcripts", () =>
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "hapsland-prompt-marker-"))),
      (directory) => Effect.sync(() => rmSync(directory, { recursive: true, force: true }))
    )
    const transcript = join(directory, "transcript")
    yield* Effect.sync(() => writeFileSync(transcript, "native transcript"))
    const markers: Array<string> = []
    const cases = [
      { agentRuntime: "codex-cli", event: { prompt: "hello", turn_id: "turn" } },
      { agentRuntime: "codex-cli", event: { prompt: "hello", turn_id: "" } },
      { agentRuntime: "claude-code", event: { prompt: "hello" } },
      { agentRuntime: "claude-code", event: { prompt: "hello", transcript_path: `${transcript}-missing` } },
      { agentRuntime: "claude-code", event: { prompt: "hello", transcript_path: transcript } },
      { agentRuntime: "claude-code", event: { prompt: undefined } }
    ] as const
    for (const entry of cases) {
      let writes = 0
      yield* runComposedHookEffect({ ...input("stop", entry.agentRuntime), kind: "prompt", event: entry.event }).pipe(
        Effect.provideService(
          ComposedHookRuntime,
          runtime({
            markComposedUserPromptEffect: (_root, _advicee, marker, _paths, promptDigest) =>
              Effect.sync(() => {
                expect(promptDigest).toMatch(/^[a-f0-9]{64}$/u)
                markers.push(marker)
                return true
              })
          })
        ),
        Effect.provideService(
          HookOutput,
          HookOutput.of({
            writeEncoded: unused,
            write: (value) =>
              Effect.sync(() => {
                expect(value).toEqual({})
                writes++
                return "written" as const
              })
          })
        )
      )
      expect(writes).toBe(1)
    }
    expect(markers).toHaveLength(4)
    expect(new Set(markers).size).toBe(4)
  }).pipe(Effect.scoped)
)

it.effect("registers before-edit evidence with the installed host timeout without collecting advice", () =>
  Effect.gen(function* () {
    const calls: string[] = []
    yield* runComposedHookEffect({ ...input("stop"), kind: "before-edit", hostTimeoutMs: 15_000 }).pipe(
      Effect.provideService(
        ComposedHookRuntime,
        runtime({
          registerComposedEditEffect: (_root, _advicee, { hostTimeoutMs, answerBy }) =>
            Effect.sync(() => {
              calls.push(`register:${hostTimeoutMs}:${answerBy}`)
              return true
            })
        })
      ),
      Effect.provideService(
        HookOutput,
        HookOutput.of({
          writeEncoded: unused,
          write: () =>
            Effect.sync(() => {
              calls.push("quiet")
              return "written" as const
            })
        })
      )
    )
    expect(calls).toEqual(["register:15000:13500", "quiet"])
  })
)

it.effect("grants the hook update notice instead of registering a before-edit hook without its host timeout", () =>
  Effect.gen(function* () {
    const calls: string[] = []
    yield* runComposedHookEffect({ ...input("stop"), kind: "before-edit" }).pipe(
      Effect.provideService(
        ComposedHookRuntime,
        runtime({
          registerComposedEditEffect: () =>
            Effect.sync(() => {
              calls.push("register")
              return true
            })
        })
      ),
      Effect.provideService(ResidentUpdateNotice, {
        eligible: true,
        record: Effect.sync(() => {
          calls.push("notice")
        })
      }),
      Effect.provideService(
        HookOutput,
        HookOutput.of({
          writeEncoded: unused,
          write: (value) =>
            Effect.sync(() => {
              calls.push(`write:${JSON.stringify(value)}`)
              return "written" as const
            })
        })
      )
    )
    expect(calls).toEqual(["notice", "write:{}"])
  })
)

it.effect("closes an empty or unavailable Stop opportunity without attempting submission", () =>
  Effect.gen(function* () {
    for (const outcome of [{ status: "empty" as const }, undefined]) {
      const calls: string[] = []
      yield* runComposedHookEffect(input("stop")).pipe(
        Effect.provideService(
          ComposedHookRuntime,
          runtime({
            composedStopBoundaryEffect: (operation, _root, _advicee, _token, close, _paths, _reason) =>
              Effect.sync(() => {
                calls.push(operation)
                if (operation === "finish-stop") expect(close).toBe(true)
                return true
              }),
            collectAdviceeOutcomeEffect: () =>
              outcome === undefined
                ? Effect.fail(new ResidentIpcError({ message: "fixture unavailable" }))
                : Effect.succeed(outcome)
          })
        ),
        Effect.provideService(
          HookOutput,
          HookOutput.of({
            writeEncoded: unused,
            write: (value) =>
              Effect.sync(() => {
                expect(value).toEqual({})
                calls.push("quiet")
                return "written" as const
              })
          })
        )
      )
      expect(calls).toEqual(["begin-stop", "finish-stop", "quiet"])
    }
  })
)

const interruptHook = (reason: string) =>
  Effect.gen(function* () {
    const cwd = mkdtempSync(join(tmpdir(), "interrupt hook "))
    const calls: string[] = []
    const retired: Array<{ readonly root: string; readonly advicee: DirectAdvicee; readonly startedAt: number }> = []
    yield* runComposedHookEffect({
      kind: "interrupt",
      agentRuntime: "claude-code",
      claudeVersion: "2.1.357",
      // The field set Claude Code 2.1.357 sends when the user denies an edit at its permission prompt.
      event: {
        hook_event_name: "Interrupt",
        session_id: "session",
        cwd,
        transcript_path: join(cwd, "transcript.jsonl"),
        prompt_id: "prompt",
        permission_mode: "default",
        source: "user",
        reason,
        via: "terminal"
      },
      statePath: "/fixture/state",
      activityPath: "/fixture/activity"
    }).pipe(
      Effect.provideService(ComposedHookRuntime, {
        ...runtime({
          retireComposedFinishPermitsEffect: (root, advicee, startedAt) =>
            Effect.sync(() => {
              calls.push("retire")
              retired.push({ root, advicee, startedAt })
              return true
            })
        }),
        startedAt: 1_234.5,
        identity: adaptComposedHookIdentity
      }),
      Effect.provideService(
        HookOutput,
        HookOutput.of({
          writeEncoded: unused,
          write: (value) =>
            Effect.sync(() => {
              calls.push(`write:${JSON.stringify(value)}`)
              return "written" as const
            })
        })
      ),
      Effect.ensuring(Effect.sync(() => rmSync(cwd, { recursive: true, force: true })))
    )
    return { cwd, calls, retired }
  })

it.effect.each(["permission_denied", "stop"])(
  "retires the main thread's permits started before an Interrupt with reason %s without opening Stop",
  (reason) =>
    Effect.gen(function* () {
      const { cwd, calls, retired } = yield* interruptHook(reason)
      expect(calls).toEqual(["retire", "write:{}"])
      expect(retired).toEqual([
        {
          root: cwd,
          advicee: {
            agentRuntime: "claude-code",
            agentRuntimeVersion: "2.1.357",
            sessionId: "session",
            turnId: null,
            toolUseId: "delivery-opportunity",
            subagentId: null
          },
          startedAt: 1_234.5
        }
      ])
    })
)

// Claude Code 2.1.357 documents Interrupt reasons stop, permission_denied, rewind and other.
// Only permission_denied and stop were observed to end a turn whose edits had all settled, so
// a permit left at another reason may belong to an edit still running. It waits for Stop,
// round closure or expiry instead.
it.effect.each(["rewind", "other"])("retires nothing at an Interrupt with reason %s", (reason) =>
  Effect.gen(function* () {
    const { calls } = yield* interruptHook(reason)
    expect(calls).toEqual(["write:{}"])
  })
)
