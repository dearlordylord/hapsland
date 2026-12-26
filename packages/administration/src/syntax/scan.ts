import { rootLanguageForPath } from "@hapsland/native-observation/direct-event/languages/path-language"
import * as Effect from "effect/Effect"
import { discoverPhysicalWorkingTreeRoot } from "@hapsland/native-observation/repository/root"
import {
  discoverWorkingTreeCandidates,
  eligibleNamedPath,
  DEFAULT_DIRECT_FILE_POLICY
} from "@hapsland/native-observation/direct-event/selection"
import { captureStable } from "@hapsland/native-observation/direct-event/capture"
import {
  inspectTypeScriptSyntax,
  type SyntaxDiagnostic
} from "@hapsland/source-analysis/direct-event/languages/native-parser"

/** Local parser coverage only. This command never prepares rules or constructs a reviewer. */
export const scanSyntax = Effect.fn("Syntax.scan")(function* (cwd: string) {
  const repository = yield* discoverPhysicalWorkingTreeRoot(cwd)
  const candidates = yield* discoverWorkingTreeCandidates(
    repository.root,
    (path) => rootLanguageForPath(path) === "typescript"
  )
  const groups = new Map<string, SyntaxDiagnostic[]>()
  const unavailable: { path: string; reason: string }[] = []
  let scannedFiles = 0
  for (const path of candidates.paths.sort()) {
    const selected = yield* eligibleNamedPath(
      repository.root,
      path,
      DEFAULT_DIRECT_FILE_POLICY,
      repository.rootIdentity
    )
    if (selected === undefined) {
      unavailable.push({ path, reason: "path-not-admitted" })
      continue
    }
    const captured = yield* captureStable(repository.root, selected, {}, repository.rootIdentity)
    if (captured.status !== "captured") {
      unavailable.push({ path, reason: captured.diagnostic.code })
      continue
    }
    scannedFiles += 1
    for (const diagnostic of inspectTypeScriptSyntax(path, captured.capture.text)) {
      const shape = diagnostic.shape.join(" > ")
      const records = groups.get(shape) ?? []
      records.push(diagnostic)
      groups.set(shape, records)
    }
  }
  return {
    version: 1,
    operation: "syntax-scan",
    scannedFiles,
    errors: [...groups.values()].reduce((total, records) => total + records.length, 0),
    groups: [...groups.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([shape, records]) => ({ shape, records })),
    unavailable
  }
})
