import { ResidentUpdateNotice } from "@hapsland/resident-transport/resident/client"
import * as Effect from "effect/Effect"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { makeReviewGitFixture } from "@hapsland/build-tooling/test-support/test-fixtures"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { runHookProgram } from "../../packages/hook-runtime/src/hooks/program.ts"
import { parseHookArguments } from "@hapsland/hook-runtime/hooks/command"
import { commandHooks } from "@hapsland/runtime-environment/runtime/hook-catalog"

const ports = vi.hoisted(() => ({
  input: vi.fn(),
  composed: vi.fn(),
  pi: vi.fn(),
  adaptClaude: vi.fn(),
  policy: vi.fn(),
  claude: vi.fn(),
  codex: vi.fn(),
  ready: vi.fn(),
  write: vi.fn(),
  retire: vi.fn(),
  submit: vi.fn()
}))
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>()
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) =>
      args[0] === 0 ? ports.input(...args) : actual.readFileSync(...args)
  }
})
vi.mock("../../packages/hook-runtime/src/pi/transport.ts", () => ({ runPiHook: ports.pi }))
vi.mock("@hapsland/native-observation/direct-event/adapter", () => ({ adaptClaudeDirectEvent: ports.adaptClaude }))
vi.mock("@hapsland/resident-transport/resident/client", async () => {
  const Context = await import("effect/Context")
  class ResidentUpdateNotice extends Context.Service<
    ResidentUpdateNotice,
    { readonly eligible: boolean; readonly record: Effect.Effect<void> }
  >()("hapsland/ResidentUpdateNotice") {}
  return { ResidentUpdateNotice, residentStartupLayer: (await import("effect/Layer")).empty }
})
vi.mock("@hapsland/resident-transport/resident/edit-policy-read", () => ({
  readComposedEditPolicyEffect: (...args: unknown[]) => ports.policy(...args)
}))
vi.mock("../../packages/hook-runtime/src/hooks/direct.ts", () => ({
  makeDirectHookDispatch: () => ({
    runDirectCodexHook: ports.codex,
    runDirectBoundedHook: ports.claude,
    isDirectEventReady: ports.ready,
    retireNativeEditPermits: ports.retire
  })
}))
vi.mock("../../packages/hook-runtime/src/resident/composed-hook.ts", async () => ({
  composedHookRuntimeLayer: (await import("effect/Layer")).empty,
  runComposedHookEffect: ports.composed
}))
vi.mock("../../packages/hook-runtime/src/resident/direct-hook-output.ts", async () => ({
  directHookSubmissionLayer: (await import("effect/Layer")).empty,
  submitDirectHookOutput: ports.submit
}))
vi.mock("../../packages/hook-runtime/src/resident/hook-output.ts", async (original) => {
  const actual = await original<typeof import("../../packages/hook-runtime/src/resident/hook-output.ts")>()
  return {
    ...actual,
    hookOutputLayer: (await import("effect/Layer")).succeed(actual.HookOutput, {
      writeEncoded: ports.write,
      write: ports.write
    })
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  ports.retire.mockReturnValue(Effect.void)
  ports.input.mockReturnValue('{"fixture":true}')
  ports.composed.mockReturnValue(Effect.void)
  ports.pi.mockReturnValue(Effect.succeed({ status: "empty" }))
  ports.adaptClaude.mockReturnValue(Effect.succeed({ observation: undefined, metadata: undefined, policy: undefined }))
  ports.policy.mockReturnValue(Effect.succeed({ status: "refused", reason: "resident-unavailable" }))
  ports.claude.mockReturnValue(Effect.succeed({ channel: "claude" }))
  ports.codex.mockReturnValue(Effect.succeed({ handled: true, output: { channel: "codex" } }))
  ports.ready.mockReturnValue(false)
  ports.write.mockReturnValue(Effect.succeed("written"))
  ports.submit.mockReturnValue(Effect.succeed("written"))
  vi.stubEnv("REVIEW_STATE_PATH", "/tmp/fixture-state")
  vi.stubEnv("REVIEW_ACTIVITY_PATH", "/tmp/fixture-activity")
  vi.stubEnv("REVIEW_USER_CONFIG_PATH", "/tmp/fixture-user.json")
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})
const runWithoutHostTimeout = async (flags: string[], startedAt = performance.now()) => {
  const options = await parseHookArguments(flags)
  expect(options).toBeDefined()
  await runHookProgram(options!, startedAt)
}
const run = (flags: string[], startedAt?: number, hostTimeoutMs = 5_000) =>
  runWithoutHostTimeout([...flags, `--host-timeout-ms=${hostTimeoutMs}`], startedAt)

it.each([{ flags: ["--opencode-hook"] }, { flags: ["--codex-hook"] }])(
  "retires $flags before reading input",
  async ({ flags }) => {
    await runWithoutHostTimeout(flags)
    expect(ports.input).not.toHaveBeenCalled()
    expect(ports.codex).not.toHaveBeenCalled()
    expect(ports.composed).not.toHaveBeenCalled()
    if (flags[0] === "--codex-hook") expect(ports.write).toHaveBeenCalledWith("{}\n", expect.any(Number))
    else expect(ports.write).not.toHaveBeenCalled()
  }
)
it("refuses an unsupported explicit composed Codex version before reading or writing", async () => {
  await run(["--codex-hook", "--composed-edit-hook", "--codex-version=unsupported"])
  expect(ports.input).not.toHaveBeenCalled()
  expect(ports.write).not.toHaveBeenCalled()
})
it.each(["before-edit", "background", "stop", "prompt", "interrupt"])(
  "routes composed %s with permissive invalid JSON",
  async (kind) => {
    ports.input.mockReturnValue("invalid JSON")
    await run([`--composed-${kind}-hook`, "--composed-host=claude-code"])
    expect(ports.composed).toHaveBeenCalledWith({
      kind,
      agentRuntime: "claude-code",
      event: undefined,
      codexVersion: "0.155.1",
      hostTimeoutMs: 5_000,
      statePath: "/tmp/fixture-state",
      activityPath: "/tmp/fixture-activity",
      userConfigPath: "/tmp/fixture-user.json"
    })
    expect(ports.write).not.toHaveBeenCalled()
  }
)
it("routes direct Claude with its checked observation", async () => {
  await run(["--claude-hook", "--composed-edit-hook", "--claude-version=2.1.293"])
  expect(ports.adaptClaude).toHaveBeenCalledWith(
    { fixture: true },
    { userConfigPath: "/tmp/fixture-user.json", capturePolicy: expect.any(Function) },
    "2.1.293"
  )
  expect(ports.write).toHaveBeenCalledWith('{"channel":"claude"}\n', expect.any(Number))
})
it.each([
  { case: "an attributed edit", source: "export interface Item { value: number }\n", attributed: true },
  { case: "an edit whose source no longer matches", source: "export interface Other {}\n", attributed: false }
])(
  "hands Claude's registered policy and final native metadata to dispatch for $case",
  async ({ source, attributed }) => {
    const actual = await vi.importActual<typeof import("@hapsland/native-observation/direct-event/adapter")>(
      "@hapsland/native-observation/direct-event/adapter"
    )
    ports.adaptClaude.mockImplementation(actual.adaptClaudeDirectEvent)
    const root = await makeReviewGitFixture()
    const path = join(root, "types.ts")
    await writeFile(path, source)
    const registered = {
      filePolicy: { includes: ["**/*"], excludes: [] },
      credentialEnvVar: "FIXTURE_CREDENTIAL",
      sessionAnalytics: true
    }
    ports.policy.mockReturnValue(Effect.succeed({ status: "policy", policy: registered }))
    ports.input.mockReturnValue(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        cwd: root,
        session_id: "session-a",
        tool_use_id: "tool-a",
        tool_name: "Edit",
        tool_input: { file_path: path, old_string: "value: string", new_string: "value: number", replace_all: false },
        tool_response: {
          filePath: path,
          oldString: "value: string",
          newString: "value: number",
          originalFile: "export interface Item { value: string }\n",
          replaceAll: false,
          userModified: false
        }
      })
    )
    await run(["--claude-hook", "--composed-edit-hook", "--claude-version=2.1.293"])
    const [observation, , , , , editPolicy, deliveryCwd, metadata] = ports.claude.mock.calls[0]!
    if (attributed) expect(observation).toMatchObject({ root, candidates: [{ path: "types.ts" }] })
    else expect(observation).toBeUndefined()
    expect(editPolicy).toEqual(registered)
    expect(deliveryCwd).toBe(root)
    expect(metadata).toEqual({
      root,
      rootIdentity: expect.any(Object),
      advicee: expect.objectContaining({ agentRuntime: "claude-code", toolUseId: "tool-a" }),
      candidates: [{ position: 0, operation: "update", path: "types.ts", selection: { status: "selected" } }],
      ...(attributed ? {} : { diagnostic: { stage: "observation", code: "attribution-unavailable", args: {} } })
    })
    expect(ports.retire).toHaveBeenCalledTimes(attributed ? 0 : 1)
  }
)
it("routes direct Codex with its explicit supported version", async () => {
  await run(["--codex-hook", "--composed-edit-hook", "--codex-version=0.156.0"])
  expect(ports.codex).toHaveBeenCalledWith(
    { fixture: true },
    "0.156.0",
    undefined,
    "/tmp/fixture-state",
    "/tmp/fixture-activity",
    "/tmp/fixture-user.json"
  )
  expect(ports.write).toHaveBeenCalledWith('{"channel":"codex"}\n', expect.any(Number))
})
it("submits a ready direct result through the delivery boundary", async () => {
  ports.ready.mockReturnValue(true)
  await run(["--codex-hook", "--composed-edit-hook"])
  expect(ports.submit).toHaveBeenCalledWith(
    { channel: "codex" },
    { composed: true, claude: false, deadlineAt: expect.any(Number) }
  )
  expect(ports.write).not.toHaveBeenCalled()
})
it("keeps an unhandled Codex event empty", async () => {
  ports.codex.mockReturnValue(Effect.succeed({ handled: false }))
  await run(["--codex-hook", "--composed-edit-hook"])
  expect(ports.write).toHaveBeenCalledWith("{}\n", expect.any(Number))
})
it("returns the Pi unavailable response when its transport fails", async () => {
  ports.pi.mockReturnValue(Effect.fail(new Error("fixture transport failure")))
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true)
  await run(["--pi-hook"])
  expect(stdout).toHaveBeenCalledWith('{"status":"unavailable"}\n')
  expect(ports.write).not.toHaveBeenCalled()
})
it("omits absent optional runtime configuration", async () => {
  vi.stubEnv("REVIEW_USER_CONFIG_PATH", undefined)
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true)
  await run(["--pi-hook"])
  expect(ports.pi).toHaveBeenCalledWith(
    { fixture: true },
    { hostTimeoutMs: 5_000, statePath: "/tmp/fixture-state", activityPath: "/tmp/fixture-activity" }
  )
  expect(stdout).toHaveBeenCalledWith('{"status":"empty"}\n')
})
it("preserves quiet composed failure output", async () => {
  ports.composed.mockReturnValue(Effect.fail(new Error("fixture composed failure")))
  await run(["--composed-stop-hook"])
  expect(ports.write).not.toHaveBeenCalled()
})
it("interrupts the scoped Claude watchdog after successful writing", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never)
  await run(["--claude-hook", "--composed-edit-hook"])
  expect(exit).not.toHaveBeenCalled()
})
it("joins the Claude watchdog when writing times out", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never)
  ports.write.mockReturnValue(Effect.succeed("timed-out"))
  await run(["--claude-hook", "--composed-edit-hook"], -10_000)
  expect(exit).toHaveBeenCalledWith(0)
})
it.each([
  { host: "codex", hostTimeoutMs: 10_000, answerWithinMs: 8_500 },
  { host: "claude", hostTimeoutMs: 5_000, answerWithinMs: 3_500 }
])(
  "answers the $host post-edit hook with host timeout $hostTimeoutMs within $answerWithinMs ms of its start",
  async ({ host, hostTimeoutMs, answerWithinMs }) => {
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never)
    await run([`--${host}-hook`, "--composed-edit-hook"], 1_000, hostTimeoutMs)
    expect(ports.write).toHaveBeenCalledWith(expect.any(String), 1_000 + answerWithinMs)
  }
)
it.each(["claude", "codex", "pi"])("preserves the %s malformed input response", async (host) => {
  ports.input.mockReturnValue("invalid JSON")
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true)
  await run([`--${host}-hook`, ...(host === "pi" ? [] : ["--composed-edit-hook"])])
  if (host === "claude") expect(ports.write).toHaveBeenCalledWith("{}\n", expect.any(Number))
  if (host === "codex")
    expect(ports.write).toHaveBeenCalledWith(
      '{"systemMessage":"Review unavailable: invalid or unsupported Codex PostToolUse input."}\n',
      expect.any(Number)
    )
  if (host === "pi")
    expect(stdout).toHaveBeenCalledWith(
      '{"version":1,"error":{"code":"invalid_request","message":"input does not satisfy a supported command contract"}}\n'
    )
})

it.each(["codex", "claude"])(
  "renders an authorized incompatibility notice in model-visible %s output",
  async (host) => {
    const warning = Effect.gen(function* () {
      yield* (yield* ResidentUpdateNotice).record
      return {}
    })
    if (host === "codex") ports.codex.mockReturnValue(warning.pipe(Effect.map((output) => ({ handled: true, output }))))
    else ports.claude.mockReturnValue(warning)
    await run([`--${host}-hook`, "--composed-edit-hook"])
    const encoded = ports.write.mock.calls.at(-1)?.[0]
    expect(JSON.parse(encoded)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: expect.stringContaining("hapsland update")
      }
    })
  }
)
it("uses a background opportunity without creating a stop continuation for an update notice", async () => {
  ports.composed.mockReturnValue(
    Effect.gen(function* () {
      yield* (yield* ResidentUpdateNotice).record
    })
  )
  await run(["--composed-background-hook", "--composed-host=claude-code"])
  expect(ports.write).toHaveBeenCalledWith(
    expect.objectContaining({
      hookSpecificOutput: expect.objectContaining({ additionalContext: expect.stringContaining("hapsland update") })
    }),
    expect.any(Number)
  )
})
it("renders Pi update guidance without inventing an advice delivery token", async () => {
  ports.pi.mockReturnValue(
    Effect.gen(function* () {
      yield* (yield* ResidentUpdateNotice).record
      return { status: "unavailable" }
    })
  )
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true)
  await run(["--pi-hook"])
  const output = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))
  expect(output).toEqual({ status: "update-required", text: expect.stringContaining("hapsland update") })
  expect(output).not.toHaveProperty("deliveryToken")
})

const hooksInstalledWithoutHostTimeout = Object.entries(commandHooks).flatMap(([runtime, hooks]) =>
  Object.entries(hooks).map(([name, { event, flags }]) => ({ hook: `${runtime} ${name}`, event, flags: [...flags] }))
)
const noticeOpportunities: ReadonlySet<string> = new Set(["PreToolUse", "PostToolUse", "UserPromptSubmit"])
it.each(hooksInstalledWithoutHostTimeout)(
  "tells the user to update the $hook hook installed without its host timeout, and does no work",
  async ({ event, flags }) => {
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never)
    await runWithoutHostTimeout(flags)
    expect(ports.input).toHaveBeenCalledTimes(1)
    expect(ports.composed).not.toHaveBeenCalled()
    expect(ports.claude).not.toHaveBeenCalled()
    expect(ports.codex).not.toHaveBeenCalled()
    const written = ports.write.mock.calls.map(([value]) => (typeof value === "string" ? JSON.parse(value) : value))
    expect(written).toEqual(
      noticeOpportunities.has(event)
        ? [
            {
              hookSpecificOutput: {
                hookEventName: event,
                additionalContext: expect.stringContaining("hapsland update")
              }
            }
          ]
        : []
    )
  }
)
it("tells the user to update a Pi hook run without its host timeout, and does no work", async () => {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true)
  await runWithoutHostTimeout(["--pi-hook"])
  expect(ports.pi).not.toHaveBeenCalled()
  expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toEqual({
    status: "update-required",
    text: expect.stringContaining("hapsland update")
  })
})

it("suppresses update notices at Stop and child Stop without producing an edit-event projection", async () => {
  ports.composed.mockReturnValue(
    Effect.gen(function* () {
      const notice = yield* ResidentUpdateNotice
      expect(notice.eligible).toBe(false)
      yield* notice.record
    })
  )
  for (const event of ["Stop", "SubagentStop"]) {
    ports.input.mockReturnValue(JSON.stringify({ hook_event_name: event }))
    await run(["--composed-stop-hook", "--composed-host=codex-cli", "--codex-hook"])
  }
  expect(ports.write).not.toHaveBeenCalled()
})

it.each([
  { input: { decision: "block", reason: "denied" }, kind: "block" },
  { input: { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "finding" } }, kind: "context" },
  { input: { systemMessage: "existing" }, kind: "system" },
  { input: { custom: true }, kind: "unchanged" },
  { input: { hookSpecificOutput: null }, kind: "unchanged" },
  { input: { hookSpecificOutput: { additionalContext: 1 } }, kind: "unchanged" },
  { input: null, kind: "unchanged" },
  { input: "native text", kind: "unchanged" },
  { input: [], kind: "unchanged" }
])("preserves native output decisions when an update notice is granted: $input", async ({ input, kind }) => {
  ports.codex.mockReturnValue(
    Effect.gen(function* () {
      yield* (yield* ResidentUpdateNotice).record
      return { handled: true, output: input }
    })
  )
  await run(["--codex-hook", "--composed-edit-hook"])
  const encoded = ports.write.mock.calls.at(-1)?.[0]
  const output = typeof input === "string" ? encoded : JSON.parse(encoded)
  if (kind === "block") {
    expect(output).toEqual({
      decision: "block",
      reason: expect.stringMatching(/^denied\n\nHapsland hooks are out of date/)
    })
  } else if (kind === "context") {
    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: expect.stringMatching(/^finding\n\nHapsland hooks are out of date/)
      }
    })
  } else if (kind === "system") {
    expect(output).toEqual({
      systemMessage: "existing",
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: expect.stringContaining("hapsland update")
      }
    })
  } else {
    expect(output).toEqual(input)
  }
})
