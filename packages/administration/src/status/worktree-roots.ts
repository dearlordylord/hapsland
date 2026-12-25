import { realpathSync } from "node:fs"
import * as Effect from "effect/Effect"
import { execFileClosedStdin } from "@hapsland/runtime-environment/process/closed-stdin"

const physicalPath = (path: string): ReadonlyArray<string> => {
  try {
    return [realpathSync(path)]
  } catch {
    return []
  }
}

export const listWorktreeRoots = Effect.fn("Status.listWorktreeRoots")(function* (root: string) {
  const result = yield* execFileClosedStdin("git", ["-C", root, "worktree", "list", "--porcelain"], {
    env: process.env,
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024
  })
  if (!result.succeeded) return []
  return result.stdout
    .split("\n")
    .flatMap((line) => (line.startsWith("worktree ") ? physicalPath(line.slice("worktree ".length)) : []))
})
