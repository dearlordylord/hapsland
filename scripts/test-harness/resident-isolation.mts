import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, afterEach, vi } from "vitest"

const hostEnvironment = { ...process.env }
const residentDirectory = mkdtempSync(join(tmpdir(), "haps-test-resident-"))
process.env.REVIEW_RESIDENT_DIR = residentDirectory
afterAll(() => rmSync(residentDirectory, { recursive: true, force: true }))

const userResidentResolutions: Array<string> = []
afterEach(() => {
  if (userResidentResolutions.length > 0)
    throw new Error(`Test resolved the user's resident directory: ${userResidentResolutions.splice(0).join(", ")}`)
})

vi.mock("@hapsland/resident-transport/resident/paths", async (importOriginal) => {
  const { ConfigProvider, Effect } = await import("effect")
  const original = await importOriginal<typeof import("@hapsland/resident-transport/resident/paths")>()
  const resolveWith = (environment: Record<string, string | undefined>) =>
    Effect.runSync(
      original
        .resolveResidentPaths()
        .pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))))
    ).directory
  const userResidentDirectories = new Set([resolveWith(hostEnvironment), resolveWith({})])
  return {
    ...original,
    resolveResidentPaths: () =>
      original.resolveResidentPaths().pipe(
        Effect.tap(({ directory }) => {
          if (!userResidentDirectories.has(resolve(directory))) return Effect.void
          userResidentResolutions.push(directory)
          return Effect.die(new Error(`Test resolved the user's resident directory ${directory}`))
        })
      )
  }
})
