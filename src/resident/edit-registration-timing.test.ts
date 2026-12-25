import { describe, expect, it, vi } from "vitest"
import { Effect } from "effect"
import { join } from "node:path"
import { chmod, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { advicee, makeReviewGitFixture, put } from "@hapsland/build-tooling/test-support/test-fixtures"
import { monotonicNow } from "@hapsland/resident-transport/resident/hook-clock"
import { residentPaths } from "@hapsland/resident-transport/resident/paths"
import { EDIT_PERMIT_EXPIRY_MS } from "@hapsland/runtime-environment/runtime/hook-catalog"
import { adaptClaudeDirectEvent } from "@hapsland/native-observation/direct-event/adapter"
import type { DirectAdvicee, NativeEditMetadata } from "@hapsland/native-observation/direct-event/observation"
import { readActivity } from "@hapsland/activity-observation/activity/status"
import { acquireResidentFixture, type ResidentRuntime } from "./runtime-fixture.ts"

const clock = vi.hoisted(() => ({ offset: 0 }))
vi.mock("@hapsland/resident-transport/resident/hook-clock", async (importOriginal) => {
  const original = await importOriginal<typeof import("@hapsland/resident-transport/resident/hook-clock")>()
  return { ...original, monotonicNow: () => original.monotonicNow() + clock.offset }
})

const resident = async () => {
  clock.offset = 0
  const root = await makeReviewGitFixture()
  const user = await put(root, "user.jsonc", JSON.stringify({ version: 1 }))
  const server = await acquireResidentFixture(residentPaths(join(root, "runtime")))
  return { root, user, server }
}

const register = (
  { root, user, server }: { root: string; user: string; server: ResidentRuntime },
  toolUseId: string,
  ageMs: number,
  hostTimeoutMs = 15_000
) =>
  Effect.runPromise(
    server.handle({
      requestRoute: "shared",
      operation: "register-edit",
      lifetime: server.lifetime,
      root,
      advicee: advicee({ toolUseId }),
      startedAt: monotonicNow() - ageMs,
      hostTimeoutMs,
      userConfigPath: user
    })
  )

const editPolicy = ({ root, server }: { root: string; server: ResidentRuntime }, toolUseId: string) =>
  Effect.runPromise(
    server.handle({
      requestRoute: "shared",
      operation: "edit-policy",
      lifetime: server.lifetime,
      root,
      advicee: advicee({ toolUseId })
    })
  )

const retire = ({ root, server }: { root: string; server: ResidentRuntime }, toolUseId: string) =>
  Effect.runPromise(
    server.handle({
      requestRoute: "shared",
      operation: "retire-edit",
      lifetime: server.lifetime,
      root,
      advicee: advicee({ toolUseId })
    })
  )

describe("pre-edit registration timing", () => {
  it("measures the late-registration window from the declared host timeout", async () => {
    const fixture = await resident()
    expect(await register(fixture, "short-host", 4_000, 5_000)).toEqual({
      status: "rejected-stale",
      reason: "LateInvocation"
    })
    expect(await register(fixture, "long-host", 4_000, 15_000)).toEqual({ status: "advanced" })
    expect(await register(fixture, "within-window", 11_900)).toEqual({ status: "advanced" })
    expect(await register(fixture, "after-window", 12_100)).toEqual({
      status: "rejected-stale",
      reason: "LateInvocation"
    })
  })

  it("keeps a permit for an edit waiting on a permission prompt", async () => {
    const fixture = await resident()
    expect(await register(fixture, "prompted", 100)).toEqual({ status: "advanced" })
    clock.offset = 31_000
    expect((await editPolicy(fixture, "prompted")).status).toBe("edit-policy")
  })

  it.each([
    ["permit-missing", async () => undefined],
    ["permit-late", async (fixture: Awaited<ReturnType<typeof resident>>) => register(fixture, "edit", 13_000)],
    [
      "permit-expired",
      async (fixture: Awaited<ReturnType<typeof resident>>) => {
        await register(fixture, "edit", 100)
        clock.offset = EDIT_PERMIT_EXPIRY_MS
      }
    ],
    [
      "permit-rejected",
      async (fixture: Awaited<ReturnType<typeof resident>>) => {
        await put(fixture.root, ".hapsland.jsonc", "{ not json")
        return register(fixture, "edit", 100)
      }
    ],
    [
      "root-changed",
      async (fixture: Awaited<ReturnType<typeof resident>>) => {
        await register(fixture, "edit", 100)
        await rename(fixture.root, `${fixture.root}-moved`)
        await makeReviewGitFixture().then((replacement) => rename(replacement, fixture.root))
      }
    ]
  ] as const)("refuses the edit policy with reason %s", async (reason, arrange) => {
    const fixture = await resident()
    await arrange(fixture)
    expect(await editPolicy(fixture, "edit")).toEqual({ status: "edit-policy-refused", reason })
  })

  it("names a root that stopped being the repository before registration root-changed", async () => {
    const fixture = await resident()
    await rm(join(fixture.root, ".git"), { recursive: true, force: true })
    expect(await register(fixture, "edit", 100)).toEqual({ status: "rejected-stale" })
    expect(await editPolicy(fixture, "edit")).toEqual({ status: "edit-policy-refused", reason: "root-changed" })
  })

  it("counts a root the resident could not check in time as a rejected registration", async () => {
    const fixture = await resident()
    expect(await register(fixture, "warm", 100)).toEqual({ status: "advanced" })
    const slowGit = await mkdtemp(join(tmpdir(), "slow-git-"))
    await writeFile(join(slowGit, "git"), "#!/bin/sh\nsleep 5\n")
    await chmod(join(slowGit, "git"), 0o700)
    const path = process.env.PATH ?? ""
    process.env.PATH = `${slowGit}:${path}`
    try {
      expect(await register(fixture, "edit", 100)).toEqual({ status: "rejected-stale" })
    } finally {
      process.env.PATH = path
      await rm(slowGit, { recursive: true, force: true })
    }
    expect(await editPolicy(fixture, "edit")).toEqual({ status: "edit-policy-refused", reason: "permit-rejected" })
  })

  it("names a post-edit root check that Git did not answer as a rejection, not a changed root", async () => {
    const fixture = await resident()
    expect(await register(fixture, "edit", 100)).toEqual({ status: "advanced" })
    const slowGit = await mkdtemp(join(tmpdir(), "slow-git-"))
    await writeFile(join(slowGit, "git"), "#!/bin/sh\nsleep 5\n")
    await chmod(join(slowGit, "git"), 0o700)
    const path = process.env.PATH ?? ""
    process.env.PATH = `${slowGit}:${path}`
    try {
      expect(await editPolicy(fixture, "edit")).toEqual({ status: "edit-policy-refused", reason: "permit-rejected" })
    } finally {
      process.env.PATH = path
      await rm(slowGit, { recursive: true, force: true })
    }
  })

  it("clears a remembered refusal when the identity registers again", async () => {
    const fixture = await resident()
    await register(fixture, "edit", 13_000)
    expect(await register(fixture, "edit", 100)).toEqual({ status: "advanced" })
    expect((await editPolicy(fixture, "edit")).status).toBe("edit-policy")
  })

  it("answers every read of a refused edit with the same refusal", async () => {
    const fixture = await resident()
    await register(fixture, "edit", 13_000)
    expect(await editPolicy(fixture, "edit")).toEqual({ status: "edit-policy-refused", reason: "permit-late" })
    expect(await editPolicy(fixture, "edit")).toEqual({ status: "edit-policy-refused", reason: "permit-late" })
  })

  it("names an unreadable configuration in the registration answer", async () => {
    const fixture = await resident()
    await put(fixture.root, ".hapsland.jsonc", "{ not json")
    expect(await register(fixture, "edit", 100)).toEqual({ status: "rejected-stale", reason: "InvalidConfiguration" })
  })

  it("names a repeat registration of an expired edit a rejection", async () => {
    const fixture = await resident()
    await register(fixture, "edit", 100)
    clock.offset = EDIT_PERMIT_EXPIRY_MS
    expect(await editPolicy(fixture, "edit")).toEqual({ status: "edit-policy-refused", reason: "permit-expired" })
    expect(await register(fixture, "edit", 100)).toEqual({ status: "rejected-stale", reason: "DuplicateTool" })
    expect(await editPolicy(fixture, "edit")).toEqual({ status: "edit-policy-refused", reason: "permit-rejected" })
  })

  it.each([
    ["refused", 13_000],
    ["registered", 100]
  ] as const)("reports a %s edit missing once it is retired", async (_case, registrationAgeMs) => {
    const fixture = await resident()
    await register(fixture, "edit", registrationAgeMs)
    expect(await retire(fixture, "edit")).toEqual({ status: "advanced" })
    expect(await editPolicy(fixture, "edit")).toEqual({ status: "edit-policy-refused", reason: "permit-missing" })
  })
})

describe("post-edit hook without a usable pre-edit registration", () => {
  const claudeEdit = (root: string, path: string) => ({
    hook_event_name: "PostToolUse",
    cwd: root,
    session_id: "slow-host-session",
    tool_use_id: "slow-host-edit",
    tool_name: "Write",
    tool_input: { file_path: path, content: "type Count = number\n" },
    tool_response: { filePath: path, content: "type Count = number\n", originalFile: null, userModified: false }
  })

  it.each([
    ["PostToolUse arrives with no PreToolUse registration", "permit-missing", undefined],
    ["PreToolUse registers after its window on a loaded host", "permit-late", 13_000]
  ] as const)("records and counts the reason when %s", async (_case, reason, registrationAgeMs) => {
    const fixture = await resident()
    const path = await put(fixture.root, "count.ts", "type Count = number\n")
    const activityPath = join(fixture.root, "activity")
    const observed: NativeEditMetadata[] = []
    const preEdit = (identity: DirectAdvicee) =>
      registrationAgeMs === undefined
        ? Effect.void
        : fixture.server.handle({
            requestRoute: "shared",
            operation: "register-edit",
            lifetime: fixture.server.lifetime,
            root: fixture.root,
            advicee: identity,
            startedAt: monotonicNow() - registrationAgeMs,
            hostTimeoutMs: 15_000,
            userConfigPath: fixture.user
          })
    const observation = await Effect.runPromise(
      adaptClaudeDirectEvent(claudeEdit(fixture.root, path), {
        observeNative: (metadata) => observed.push(metadata),
        capturePolicy: (root, identity) =>
          preEdit(identity).pipe(
            Effect.andThen(
              fixture.server.handle({
                requestRoute: "shared",
                operation: "edit-policy",
                lifetime: fixture.server.lifetime,
                root,
                advicee: identity
              })
            ),
            Effect.map((response) => {
              if (response.status !== "edit-policy-refused") throw new Error(`unexpected ${response.status}`)
              return { status: "refused", reason: response.reason } as const
            }),
            Effect.orDie
          )
      })
    )
    expect(observation).toBeUndefined()
    expect(observed.map((metadata) => metadata.candidates[0]?.selection)).toEqual([
      { status: "unavailable", diagnostic: { stage: "selection", code: "edit-policy-unavailable", args: { reason } } }
    ])
    await Effect.runPromise(
      fixture.server.handle({
        requestRoute: "shared",
        operation: "record-native",
        lifetime: fixture.server.lifetime,
        metadata: observed,
        userConfigPath: null,
        activityPath
      })
    )
    expect(
      readActivity({
        statePath: activityPath,
        root: fixture.root,
        sessionId: "slow-host-session",
        resident: { available: true, lifetime: fixture.server.lifetime }
      })
    ).toMatchObject({ kind: "incomplete", editPolicyRefusals: { [reason]: 1 } })
  })
})
