import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { beforeEach, expect, it, vi } from "vitest"
import { makeGitFixture } from "@hapsland/build-tooling/test-support/test-fixtures"
import { ResidentStartup } from "@hapsland/resident-transport/resident/client"
import { runPiHook } from "../../packages/hook-runtime/src/pi/transport.ts"

const ports = vi.hoisted(() => ({
  policy: vi.fn(),
  record: vi.fn(),
  dispatch: vi.fn(),
  admit: vi.fn(),
  collect: vi.fn()
}))
vi.mock("@hapsland/resident-transport/resident/client", async (original) => ({
  ...(await original<typeof import("@hapsland/resident-transport/resident/client")>()),
  recordNativeMetadataEffect: ports.record,
  makeResidentReviewExecutionContextEffect: ports.dispatch,
  admitObservationEffect: ports.admit,
  collectAdviceeOutcomeEffect: ports.collect
}))
vi.mock("@hapsland/resident-transport/resident/edit-policy-read", () => ({
  readComposedEditPolicyEffect: ports.policy
}))

const registered = {
  filePolicy: { includes: ["**/*"], excludes: [] },
  credentialEnvVar: "FIXTURE_CREDENTIAL",
  sessionAnalytics: true
}
const options = { hostTimeoutMs: 30_000, statePath: "/state", activityPath: "/activity", userConfigPath: "/user" }
const edit = async (source: string) => {
  const root = await makeGitFixture()
  await writeFile(join(root, "a.ts"), source)
  return {
    root,
    event: {
      operation: "edit",
      cwd: root,
      session_id: "session",
      tool_use_id: "tool",
      host_version: "1.0.0",
      tool_name: "edit",
      isError: false,
      input: { path: "a.ts", edits: [{ oldText: "old", newText: "revised" }] },
      details: { patch: "--- a.ts\n+++ a.ts\n@@ -1,1 +1,1 @@\n-function old() {}\n+function revised() {}\n" }
    }
  }
}
const unused = () => Effect.die("unexpected startup operation")
const startup = Layer.succeed(
  ResidentStartup,
  ResidentStartup.of({
    selectedBuild: Effect.succeed(undefined),
    now: Effect.succeed(100),
    prepare: unused,
    probe: unused,
    launch: unused,
    wait: unused,
    clearDiagnostic: unused,
    diagnostic: unused
  })
)
const run = (event: unknown) =>
  Effect.runPromise(runPiHook(event, options).pipe(Effect.provide(startup), Effect.provide(NodeFileSystem.layer)))

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv("REVIEW_RESIDENT_DIR", "/fixture/resident")
  ports.policy.mockReturnValue(Effect.succeed({ status: "policy", policy: registered }))
  ports.record.mockReturnValue(Effect.void)
  ports.dispatch.mockReturnValue(Effect.succeed({ statePath: "/state", credential: null }))
  ports.admit.mockReturnValue(Effect.succeed({ status: "accepted" }))
  ports.collect.mockReturnValue(Effect.succeed({ status: "empty" }))
})

it("prepares Pi's review dispatch from the policy its pre-edit hook registered", async () => {
  const { root, event } = await edit("function revised() {}\n")
  expect(await run(event)).toEqual({ status: "empty" })
  expect(ports.dispatch).toHaveBeenCalledWith(root, "/state", "/activity", "/user", undefined, registered)
  expect(ports.record).not.toHaveBeenCalled()
})

it("records Pi's final native metadata when the edit cannot be attributed", async () => {
  const { root, event } = await edit("function unrelated() {}\n")
  expect(await run(event)).toEqual({ status: "incomplete" })
  expect(ports.dispatch).not.toHaveBeenCalled()
  expect(ports.record).toHaveBeenCalledWith(
    [
      expect.objectContaining({
        root,
        candidates: [{ position: 0, operation: "update", path: "a.ts", selection: { status: "selected" } }],
        diagnostic: { stage: "observation", code: "attribution-unavailable", args: {} }
      })
    ],
    "/user",
    "/activity",
    expect.anything()
  )
})
