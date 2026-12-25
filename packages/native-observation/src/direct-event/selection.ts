import { spawn } from "node:child_process"
import { gitOutput } from "../repository/root.ts"
import * as Schema from "effect/Schema"
import { lstat, realpath } from "node:fs/promises"
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import * as Effect from "effect/Effect"
import { matchesAnyGlob } from "@hapsland/runtime-inputs/matcher/glob"
import { admitCandidateFile, selectFile } from "@hapsland/runtime-inputs/configuration/decision"
import { protectedPathReason } from "../policy/file-policy.ts"
import { rootLanguageForPath } from "./languages/path-language.ts"
import type { EditPolicyRead, NativeSelection, PhysicalRootIdentity } from "./observation.ts"

export type DirectFilePolicy = {
  /** The already-resolved, highest-precedence include list. Empty selects nothing. */
  readonly includes: ReadonlyArray<string>
  /** Already-accumulated exclusions from every configuration layer. */
  readonly excludes: ReadonlyArray<string>
  readonly languages?: ReadonlyArray<string>
  readonly contextIncludes?: ReadonlyArray<string>
  readonly contextExcludes?: ReadonlyArray<string>
}

export type EditFilePolicy = { readonly filePolicy: DirectFilePolicy }

export const DEFAULT_DIRECT_FILE_POLICY: DirectFilePolicy = { includes: ["**/*"], excludes: [] }

/** Stream candidate names and retain only selected paths; skipped counts distinct names. Callers must apply configured policy and normal physical admission before source reads.
 * Match named-path Git-ignore semantics: repository .gitignore, without user-global or info exclusions.
 * A bounded Git observation failure is a discovery failure, never an empty selection.
 */
export const discoverWorkingTreeCandidates = Effect.fn("DirectEvent.discoverWorkingTreeCandidates")(function* (
  root: string,
  selected: (path: string) => boolean
) {
  const unavailable = () => new Error("Working-tree candidate discovery unavailable")
  const paths = new Set<string>()
  let skipped = 0
  let pending = ""
  yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        const child = spawn(
          "git",
          [
            "--literal-pathspecs",
            "-C",
            root,
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--deduplicate",
            "--exclude-per-directory=.gitignore"
          ],
          { env: process.env, stdio: ["ignore", "pipe", "ignore"] }
        )
        let failed = false
        child.once("error", () => {
          failed = true
        })
        const closed = new Promise<boolean>((resolve) => {
          child.once("close", (code) => resolve(!failed && code === 0))
        })
        child.stdout.setEncoding("utf8")
        return { child, closed }
      },
      catch: unavailable
    }),
    ({ child, closed }) =>
      Effect.callback<void, Error>((resume) => {
        const consume = (chunk: unknown) => {
          try {
            if (typeof chunk !== "string") {
              resume(Effect.fail(unavailable()))
              return
            }
            pending += chunk
            let start = 0
            for (let end = pending.indexOf("\0"); end !== -1; end = pending.indexOf("\0", start)) {
              const path = pending.slice(start, end)
              if (path.length > 0) {
                if (selected(path)) paths.add(path)
                else skipped++
              }
              start = end + 1
            }
            pending = pending.slice(start)
          } catch {
            resume(Effect.fail(unavailable()))
          }
        }
        const failed = () => resume(Effect.fail(unavailable()))
        child.stdout.on("data", consume)
        child.stdout.once("error", failed)
        void closed.then((success) =>
          resume(success && pending.length === 0 ? Effect.void : Effect.fail(unavailable()))
        )
        return Effect.sync(() => {
          child.stdout.off("data", consume)
          child.stdout.off("error", failed)
        })
      }).pipe(Effect.timeoutOrElse({ duration: 2_000, orElse: () => Effect.fail(unavailable()) })),
    ({ child, closed }) =>
      Effect.sync(() => {
        child.kill("SIGKILL")
      }).pipe(Effect.andThen(Effect.promise(() => closed)), Effect.asVoid)
  )
  return { paths: [...paths].sort(), skipped }
})

export type EligiblePath = { readonly relativePath: string; readonly absolutePath: string }

class PathSelectionError extends Schema.TaggedError<PathSelectionError>()("PathSelectionError", {}) {}
const fileObservation = Effect.fn("DirectEvent.pathObservation")(<A>(read: () => Promise<A>) =>
  Effect.tryPromise({ try: read, catch: () => new PathSelectionError() }).pipe(Effect.uninterruptible)
)

const portableRelative = (root: string, candidate: string): EligiblePath | undefined => {
  if (candidate.length === 0 || candidate.includes("\0")) return undefined
  const absolutePath = resolve(root, candidate)
  const path = relative(root, absolutePath)
  if (path.length === 0 || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    return undefined
  }
  return { relativePath: path.replaceAll(sep, "/"), absolutePath }
}

export type PathEligibilityReason =
  | "repository-boundary"
  | "sensitive"
  | "generated-or-vendor"
  | "file-extension"
  | "excluded"
  | "empty-includes"
  | "not-included"
  | "language-not-enabled"
  | "git-administrative-path"
  | "unsafe-file-kind"
  | "git-ignored"
  | "path-observation-unavailable"

const languageAllowed = (path: string, policy: DirectFilePolicy): boolean =>
  policy.languages === undefined || policy.languages.includes(rootLanguageForPath(path) ?? "")

/** Pure path-policy decision shared by initial capture and queued dispatch. */
const directFilePolicyReason = (path: string, policy: DirectFilePolicy): PathEligibilityReason | undefined => {
  const gate = protectedPathReason(path)
  const languageEnabled = languageAllowed(path, policy)
  const decision = selectFile({
    protected: gate !== undefined,
    excluded: matchesAnyGlob(policy.excludes, path),
    includesEmpty: policy.includes.length === 0,
    included: matchesAnyGlob(policy.includes, path) && languageEnabled
  })
  if (decision === "selected") return undefined
  if (decision === "protected") return gate
  if (decision === "not-included" && matchesAnyGlob(policy.includes, path) && !languageEnabled)
    return "language-not-enabled"
  return decision
}

export const selectedByDirectFilePolicy = (path: string, policy: DirectFilePolicy): boolean =>
  directFilePolicyReason(path, policy) === undefined

const equalToOrWithin = (parent: string, candidate: string): boolean => {
  const path = relative(parent, candidate)
  return path.length === 0 || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

const unsafeAncestorType = (status: Awaited<ReturnType<typeof lstat>>, final: boolean): boolean =>
  final ? !status.isFile() : !status.isDirectory()
const hasSymlinkOrNonDirectoryAncestor = Effect.fn("DirectEvent.inspectAncestors")(function* (
  root: string,
  path: string
) {
  let current = root
  const segments = path.split("/")
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    if (segment === undefined) return true
    current = join(current, segment)
    const status = yield* fileObservation(() => lstat(current))
    if (status.isSymbolicLink()) return true
    if (unsafeAncestorType(status, index === segments.length - 1)) return true
  }
  return false
})

const inspectPhysicalCandidate = Effect.fn("DirectEvent.inspectPhysicalCandidate")(function* (
  root: string,
  normalized: EligiblePath
) {
  if (yield* hasSymlinkOrNonDirectoryAncestor(root, normalized.relativePath))
    return { physicalSafe: false, gitAllowed: false }
  if ((yield* fileObservation(() => realpath(normalized.absolutePath))) !== normalized.absolutePath)
    return { physicalSafe: false, gitAllowed: false }
  const tracked = (yield* gitOutput(root, ["ls-files", "-z", "--", normalized.relativePath]))
    .split("\0")
    .includes(normalized.relativePath)
  if (tracked) return { physicalSafe: true, gitAllowed: true }
  // Only per-directory ignores participate; global excludes and .git/info/exclude are omitted.
  const ignored = (yield* gitOutput(root, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-per-directory=.gitignore",
    "-z",
    "--",
    normalized.relativePath
  ]))
    .split("\0")
    .includes(normalized.relativePath)
  return { physicalSafe: true, gitAllowed: !ignored }
})

const physicalCandidateSelection = (normalized: EligiblePath, safe: { physicalSafe: boolean; gitAllowed: boolean }) => {
  const admission = admitCandidateFile({ gitAdmin: false, ...safe })
  if (admission === "refuseFileKind") return { status: "denied" as const, reason: "unsafe-file-kind" as const }
  if (admission === "refuseGitIgnore") return { status: "denied" as const, reason: "git-ignored" as const }
  if (admission === "refuseGitAdmin") return { status: "denied" as const, reason: "git-administrative-path" as const }
  return { status: "selected" as const, path: normalized }
}

/**
 * Selects one event-named path without walking source directories. Only tracked
 * state and per-directory .gitignore files participate in Git ignore checks.
 */
export const inspectNamedPath = Effect.fn("DirectEvent.inspectNamedPath")(function* (
  root: string,
  candidate: string,
  policy: DirectFilePolicy = DEFAULT_DIRECT_FILE_POLICY,
  rootIdentity: PhysicalRootIdentity | undefined = undefined
) {
  const normalized = portableRelative(root, candidate)
  if (normalized === undefined) return { status: "denied" as const, reason: "repository-boundary" as const }
  const reason = directFilePolicyReason(normalized.relativePath, policy)
  if (reason !== undefined) return { status: "denied" as const, reason }
  // A linked worktree or --separate-git-dir repository need not use a literal
  // `.git` directory. The structured Git identity is the authoritative
  // administrative subtree, and this path-boundary check happens before lstat
  // or any source capture.
  const gitAdmin = rootIdentity !== undefined && equalToOrWithin(rootIdentity.gitDirectory, normalized.absolutePath)
  if (admitCandidateFile({ gitAdmin, physicalSafe: true, gitAllowed: true }) !== "candidateAllowed")
    return { status: "denied" as const, reason: "git-administrative-path" as const }
  const safe = yield* inspectPhysicalCandidate(root, normalized).pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (safe === undefined) return { status: "denied" as const, reason: "path-observation-unavailable" as const }
  return physicalCandidateSelection(normalized, safe)
})

export const eligibleNamedPath = Effect.fn("DirectEvent.eligibleNamedPath")(function* (
  root: string,
  candidate: string,
  policy: DirectFilePolicy = DEFAULT_DIRECT_FILE_POLICY,
  rootIdentity: PhysicalRootIdentity | undefined = undefined
) {
  const selection = yield* inspectNamedPath(root, candidate, policy, rootIdentity)
  return selection.status === "selected" ? selection.path : undefined
})

export const resolvedDirectFilePolicy = (policy: {
  readonly includes: ReadonlyArray<{ readonly value: string }>
  readonly excludes: ReadonlyArray<{ readonly value: string }>
  readonly protectedExcludes?: ReadonlyArray<{ readonly value: string }>
  readonly languages?: { readonly value: ReadonlyArray<string> }
  readonly contextIncludes?: ReadonlyArray<{ readonly value: string }>
  readonly contextExcludes?: ReadonlyArray<{ readonly value: string }>
}): DirectFilePolicy => ({
  includes: policy.includes.map(({ value }) => value),
  excludes: [...policy.excludes, ...(policy.protectedExcludes ?? [])].map(({ value }) => value),
  ...(policy.languages === undefined ? {} : { languages: policy.languages.value }),
  contextIncludes: (policy.contextIncludes ?? policy.includes).map(({ value }) => value),
  contextExcludes: [...(policy.contextExcludes ?? policy.excludes), ...(policy.protectedExcludes ?? [])].map(
    ({ value }) => value
  )
})

/** Supporting reads retain the canonical gate and privacy exclusions, without root-language restriction. */
export const contextDirectFilePolicy = (policy: DirectFilePolicy): DirectFilePolicy => ({
  includes: policy.contextIncludes ?? policy.includes,
  excludes: policy.contextExcludes ?? policy.excludes
})

/** Convert only an observed selection branch into bounded native facts, without reading source. */
export const nativeSelection = Effect.fn("DirectEvent.nativeSelection")(function* (
  root: string,
  candidate: { readonly operation: string; readonly path: string },
  read: EditPolicyRead<EditFilePolicy>,
  rootIdentity: PhysicalRootIdentity
): Effect.fn.Return<NativeSelection> {
  if (read.status === "skipped-other-root") return { status: "not-evaluated" }
  if (read.status === "refused")
    return {
      status: "unavailable",
      diagnostic: { stage: "selection", code: "edit-policy-unavailable", args: { reason: read.reason } }
    }
  const policy = read.policy.filePolicy
  if (candidate.operation !== "add" && candidate.operation !== "update")
    return { status: "excluded", diagnostic: { stage: "selection", code: "unsupported-operation", args: {} } }
  const decision = yield* inspectNamedPath(root, candidate.path, policy, rootIdentity)
  if (decision.status === "selected") return { status: "selected" }
  if (decision.reason === "file-extension")
    return {
      status: "excluded",
      diagnostic: {
        stage: "selection",
        code: decision.reason,
        args: { extension: extname(candidate.path).slice(0, 256) }
      }
    }
  if (decision.reason === "path-observation-unavailable")
    return { status: "unavailable", diagnostic: { stage: "selection", code: decision.reason, args: {} } }
  return { status: "excluded", diagnostic: { stage: "selection", code: decision.reason, args: {} } }
})
