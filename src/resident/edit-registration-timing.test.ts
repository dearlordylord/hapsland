import { describe, expect, it, vi } from "vitest"
import { Effect } from "effect"
import { join } from "node:path"
import { rename } from "node:fs/promises"
import { advicee, makeReviewGitFixture, put } from "@hapsland/build-tooling/test-support/test-fixtures"
import { monotonicNow } from "@hapsland/resident-transport/resident/hook-clock"
import { residentPaths } from "@hapsland/resident-transport/resident/paths"
import { EDIT_PERMIT_EXPIRY_MS } from "@hapsland/resident-runtime/resident/composed-delivery"
import { acquireResidentFixture, type ResidentRuntime } from "./runtime-fixture.ts"

// The resident reads this offset through the shared machine clock, so a test can
// age a permit past its deadline without waiting.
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

describe("pre-edit registration timing", () => {
  it("measures the late-registration window from the declared host timeout", async () => {
    const fixture = await resident()
    // A 4 s hook, as measured on a loaded machine: late under a 5 s host timeout.
    expect(await register(fixture, "short-host", 4_000, 5_000)).toEqual({
      status: "rejected-stale",
      reason: "StaleInvocation"
    })
    expect(await register(fixture, "long-host", 4_000, 15_000)).toEqual({ status: "advanced" })
    expect(await register(fixture, "within-window", 11_900)).toEqual({ status: "advanced" })
    expect(await register(fixture, "after-window", 12_100)).toEqual({
      status: "rejected-stale",
      reason: "StaleInvocation"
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

  it("clears a remembered refusal when the identity registers again", async () => {
    const fixture = await resident()
    await register(fixture, "edit", 13_000)
    expect(await register(fixture, "edit", 100)).toEqual({ status: "advanced" })
    expect((await editPolicy(fixture, "edit")).status).toBe("edit-policy")
  })
})
