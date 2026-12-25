import {
  captureEditPolicy,
  captureNativeTarget,
  unobserved,
  type DirectCapture,
  type DirectCaptureOptions
} from "./capture-policy.ts"
import type { ConfigurationError } from "@hapsland/runtime-inputs/configuration/errors"
import {
  discoverPhysicalWorkingTreeRoot,
  discoverToolTargetRoot,
  discoverAbsoluteToolTargetRoot,
  absoluteToolTarget
} from "../repository/root.ts"
import { isAbsolute, relative, resolve, sep } from "node:path"
import * as Effect from "effect/Effect"
import type {
  NativeEditMetadata,
  DirectCandidate,
  DirectObservation,
  DirectAdvicee,
  CodexAgentRuntimeVersion
} from "./observation.ts"
import type { PostEditLocation, VerifiedPatchHunk } from "./edit-attribution.ts"
import { changedEnvelope, changedRanges } from "./changed-ranges.ts"
import { MAX_SOURCE_BYTES } from "./capture.ts"
import { nativeSelection, type EditFilePolicy } from "./selection.ts"

export const MAX_CODEX_COMMAND_BYTES = 65_536
export const MAX_CODEX_CANDIDATES = 16

const record = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0

// A child marker without a usable child ID cannot safely become parent advice.
const ambiguousAgentIdentity = (event: Readonly<Record<string, unknown>>): boolean =>
  !nonEmpty(event.agent_id) && (nonEmpty(event.agent_type) || nonEmpty(event.agent_transcript_path))

export const isCodexNativeApplyPatch = (value: unknown): boolean => {
  const event = record(value)
  return event?.hook_event_name === "PostToolUse" && event.tool_name === "apply_patch"
}

type PatchCandidate = { operation: DirectCandidate["operation"]; path: string; addedLines: string[]; moveTo?: string }
type PatchFrame = {
  candidates: PatchCandidate[]
  paths: Set<string>
  current?: PatchCandidate
  endOfFile?: true
  lastLine?: string
}
const patchOperation = (header: string | undefined): DirectCandidate["operation"] => {
  if (header === "Add") return "add"
  return header === "Update" ? "update" : "delete"
}
const addPatchFile = (frame: PatchFrame, header: RegExpExecArray): boolean => {
  const path = header[2]?.trim()
  if (path === undefined || path.length === 0 || frame.paths.has(path)) return false
  frame.paths.add(path)
  frame.current = { operation: patchOperation(header[1]), path, addedLines: [] }
  delete frame.endOfFile
  delete frame.lastLine
  frame.candidates.push(frame.current)
  return true
}
const patchContextLine = (line: string): boolean => line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")
const movePatchFile = (candidate: PatchCandidate, line: string): boolean => {
  if (candidate.operation !== "update" || line.slice("*** Move to: ".length).trim().length === 0) return false
  candidate.operation = "move"
  candidate.moveTo = line.slice("*** Move to: ".length).trim()
  return true
}
const addPatchBodyLine = (candidate: PatchCandidate, line: string): boolean => {
  if (!line.startsWith("+")) return false
  candidate.addedLines.push(line.slice(1))
  return true
}
const patchBodyLine = (candidate: PatchCandidate, line: string): boolean => {
  if (candidate.operation === "delete") return false
  if (candidate.operation === "add") return addPatchBodyLine(candidate, line)
  if (line.startsWith("@@")) return true
  if (!patchContextLine(line)) return false
  if (candidate.operation === "update" && line.startsWith("+")) candidate.addedLines.push(line.slice(1))
  return true
}
const endPatchFile = (frame: PatchFrame, candidate: PatchCandidate): boolean => {
  if (
    (candidate.operation !== "update" && candidate.operation !== "move") ||
    frame.lastLine === undefined ||
    !patchContextLine(frame.lastLine)
  )
    return false
  frame.endOfFile = true
  return true
}
const acceptPatchLine = (frame: PatchFrame, line: string): boolean => {
  const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line)
  if (header !== null) return addPatchFile(frame, header)
  if (frame.current === undefined) return false
  if (frame.endOfFile) return false
  if (line === "*** End of File") return endPatchFile(frame, frame.current)
  if (line.startsWith("*** Move to: ")) return movePatchFile(frame.current, line)
  if (line.startsWith("***")) return false
  frame.lastLine = line
  return patchBodyLine(frame.current, line)
}
const reviewablePatchCandidate = (candidate: PatchCandidate): boolean =>
  candidate.operation === "add" ||
  (candidate.operation === "update" && candidate.addedLines.some((line) => line.trim().length > 0))
const directPatchCandidate = (candidate: PatchCandidate): DirectCandidate => {
  if (candidate.operation === "add" || candidate.operation === "update") {
    return {
      operation: candidate.operation,
      path: candidate.path,
      addedLines: Object.freeze([...candidate.addedLines])
    }
  }
  return {
    operation: candidate.operation,
    path: candidate.path,
    addedLines: [],
    ...(candidate.moveTo === undefined ? {} : { moveTo: candidate.moveTo })
  }
}
const patchLines = (command: string): string[] | undefined => {
  if (Buffer.byteLength(command, "utf8") > MAX_CODEX_COMMAND_BYTES) return undefined
  const lines = command.replaceAll("\r\n", "\n").split("\n")
  // Ignore only the conventional single terminal line terminator.
  if (lines.at(-1) === "") lines.pop()
  if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch") return undefined
  return lines
}
export const nativeDirectCandidates = (command: string): ReadonlyArray<DirectCandidate> | undefined => {
  const lines = patchLines(command)
  if (lines === undefined) return undefined
  const frame: PatchFrame = { candidates: [], paths: new Set() }
  for (const line of lines.slice(1, -1)) {
    if (!acceptPatchLine(frame, line)) return undefined
  }
  if (frame.candidates.length < 1 || frame.candidates.length > MAX_CODEX_CANDIDATES) return undefined
  if (!frame.candidates.some(reviewablePatchCandidate)) return undefined
  return frame.candidates.map(directPatchCandidate)
}

const canonicalGitRoot = Effect.fn("DirectEvent.canonicalGitRoot")((cwd: string) =>
  discoverPhysicalWorkingTreeRoot(cwd).pipe(Effect.option)
)
export const verifyObservationRoot = Effect.fn("DirectEvent.verifyRoot")(function* (
  observation: Pick<DirectObservation, "root" | "rootIdentity">
) {
  const current = yield* discoverPhysicalWorkingTreeRoot(observation.root).pipe(Effect.option)
  if (current._tag === "None") return false
  return (
    current.value.root === observation.root &&
    current.value.rootIdentity.rootDevice === observation.rootIdentity.rootDevice &&
    current.value.rootIdentity.rootInode === observation.rootIdentity.rootInode &&
    current.value.rootIdentity.gitDirectory === observation.rootIdentity.gitDirectory &&
    current.value.rootIdentity.gitDevice === observation.rootIdentity.gitDevice &&
    current.value.rootIdentity.gitInode === observation.rootIdentity.gitInode
  )
})

type EventRecord = Readonly<Record<string, unknown>>
type IdentifiedEvent = EventRecord & { readonly session_id: string; readonly cwd: string; readonly agent_id?: string }
type ToolEvent = IdentifiedEvent & { readonly turn_id: string; readonly tool_use_id: string }
const validChildIdentity = (event: EventRecord): event is EventRecord & { readonly agent_id?: string } =>
  !(event.agent_id !== undefined && !nonEmpty(event.agent_id)) && !ambiguousAgentIdentity(event)
const identifiedEvent = (event: EventRecord | undefined): event is IdentifiedEvent =>
  event !== undefined && nonEmpty(event.session_id) && nonEmpty(event.cwd) && validChildIdentity(event)
const codexToolEvent = (event: EventRecord | undefined): event is ToolEvent =>
  identifiedEvent(event) &&
  event.hook_event_name === "PostToolUse" &&
  nonEmpty(event.turn_id) &&
  nonEmpty(event.tool_use_id)
const outsideParent = (path: string): boolean => path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)
const patchFailed = (response: EventRecord | undefined): boolean =>
  response?.success === false || response?.is_error === true
const patchSucceeded = (event: EventRecord, response: EventRecord | undefined): boolean =>
  response?.success === true ||
  (typeof event.tool_response === "string" &&
    /(?:^|\n)Success\. (?:Updated|Added|Deleted) the following files:/u.test(event.tool_response))
const normalizedPatchHeader = (line: string, paths: ReadonlyMap<string, string>): string => {
  const header = /^(\*\*\* (?:Add|Update|Delete) File: )(.+)$/u.exec(line)
  if (header === null) return line
  return `${header[1]}${paths.get(header[2]!.trim()) ?? header[2]}`
}
const normalizedPatchCommand = (
  command: string,
  candidates: ReadonlyArray<DirectCandidate>,
  normalized: ReadonlyArray<DirectCandidate>
): string => {
  const paths = new Map(candidates.map((candidate, index) => [candidate.path, normalized[index]!.path] as const))
  return command
    .split("\n")
    .map((line) => normalizedPatchHeader(line, paths))
    .join("\n")
}
const codexAdvicee = (
  event: ToolEvent,
  agentRuntimeVersion: CodexAgentRuntimeVersion
): Extract<DirectAdvicee, { agentRuntime: "codex-cli" }> =>
  Object.freeze({
    agentRuntime: "codex-cli",
    agentRuntimeVersion,
    sessionId: event.session_id,
    turnId: event.turn_id,
    toolUseId: event.tool_use_id,
    subagentId: event.agent_id ?? null
  })
/** Explicit native directory arguments override the event base, never the hook process cwd. */
const codexToolBase = (event: IdentifiedEvent): string | undefined => {
  const input = record(event.tool_input)
  const bases = [input?.cwd, input?.workdir].filter((base) => base !== undefined)
  if (bases.some((base) => !nonEmpty(base) || (base as string).includes("\0"))) return undefined
  if (bases.length === 0) return event.cwd
  const resolved = bases.map((base) => resolve(event.cwd, base as string))
  return resolved.every((base) => base === resolved[0]) ? resolved[0] : undefined
}
const codexPatchInput = (event: ToolEvent) => {
  const input = record(event.tool_input)
  if (input === undefined || !nonEmpty(input.command)) return undefined
  const response = record(event.tool_response)
  if (patchFailed(response)) return undefined
  const candidates = nativeDirectCandidates(input.command)
  if (candidates === undefined) return undefined
  return { command: input.command, response, candidates }
}
/** Strictly adapts the bounded native patch profile for the selected agent runtime version. */
export const adaptCodexDirectEvent = Effect.fn("DirectEvent.adaptCodexDirectEvent")(function* (
  value: unknown,
  agentRuntimeVersion: CodexAgentRuntimeVersion = "0.155.1"
) {
  const event = record(value)
  if (!codexToolEvent(event) || !isCodexNativeApplyPatch(event)) return undefined
  const patch = codexPatchInput(event)
  if (patch === undefined) return undefined
  const { candidates, response } = patch
  const base = codexToolBase(event)
  if (base === undefined) return undefined
  const absolutePaths = yield* Effect.forEach(candidates, (candidate) => absoluteToolTarget(base, candidate.path)).pipe(
    Effect.option
  )
  if (absolutePaths._tag === "None") return undefined
  const discoveries = yield* Effect.forEach(
    absolutePaths.value,
    (path) => discoverAbsoluteToolTargetRoot(path).pipe(Effect.option),
    { concurrency: 4 }
  )
  const root = discoveries.find((discovered) => discovered._tag === "Some")
  if (root === undefined) return undefined
  const normalized = candidates.map((candidate, index) => {
    const absolutePath = absolutePaths.value[index]!
    const path = relative(root.value.root, absolutePath)
    const moveTo = "moveTo" in candidate && candidate.moveTo !== undefined ? resolve(base, candidate.moveTo) : undefined
    const normalizedMoveTo =
      moveTo === undefined
        ? undefined
        : outsideParent(relative(root.value.root, moveTo))
          ? moveTo
          : relative(root.value.root, moveTo).replaceAll(sep, "/")
    return {
      ...candidate,
      path: outsideParent(path) ? absolutePath : path.replaceAll(sep, "/"),
      ...(normalizedMoveTo === undefined ? {} : { moveTo: normalizedMoveTo })
    }
  })
  const command = normalizedPatchCommand(patch.command, candidates, normalized)
  return Object.freeze({
    root: root.value.root,
    rootIdentity: root.value.rootIdentity,
    advicee: codexAdvicee(event, agentRuntimeVersion),
    candidates: Object.freeze(normalized.map((candidate) => Object.freeze(candidate))),
    candidateRoots: Object.freeze(
      discoveries.map((discovered) =>
        discovered._tag === "None"
          ? null
          : Object.freeze({ root: discovered.value.root, rootIdentity: discovered.value.rootIdentity })
      )
    ),
    ...(patchSucceeded(event, response) ? { nativePatchCommand: command } : {})
  } satisfies DirectObservation)
})
/** Identity-only adaptation for later reply opportunities. It never supplies paths. */
export const adaptCodexReply = Effect.fn("DirectEvent.adaptCodexReply")(function* (
  value: unknown,
  agentRuntimeVersion: CodexAgentRuntimeVersion = "0.155.1"
) {
  const event = record(value)
  if (!codexToolEvent(event)) return undefined
  const root = yield* canonicalGitRoot(event.cwd)
  if (root._tag === "None") return undefined
  return Object.freeze({ root: root.value.root, advicee: codexAdvicee(event, agentRuntimeVersion) })
})
type ComposedEventName = "PreToolUse" | "PostToolUse" | "Stop" | "SubagentStop" | "UserPromptSubmit" | "Interrupt"
type ComposedHost = "codex-cli" | "claude-code"
const composedToolMatches = (event: EventRecord, agentRuntime: ComposedHost): boolean => {
  if (!nonEmpty(event.tool_use_id)) return false
  if (agentRuntime === "codex-cli")
    return event.tool_name === "apply_patch" || (event.hook_event_name === "PostToolUse" && event.tool_name === "Bash")
  return event.tool_name === "Edit" || event.tool_name === "Write"
}
const composedEventMatches = (event: IdentifiedEvent, agentRuntime: ComposedHost, name: ComposedEventName): boolean => {
  if (event.hook_event_name !== name) return false
  if (name === "SubagentStop" && !nonEmpty(event.agent_id)) return false
  if (name === "PostToolUse" || name === "PreToolUse") return composedToolMatches(event, agentRuntime)
  return true
}
const deliveryOpportunity = (value: unknown): string => (nonEmpty(value) ? value : "delivery-opportunity")
const composedAdvicee = (
  event: IdentifiedEvent,
  agentRuntime: ComposedHost,
  codexVersion: CodexAgentRuntimeVersion,
  claudeVersion: string
): DirectAdvicee => {
  if (agentRuntime === "codex-cli")
    return {
      agentRuntime,
      agentRuntimeVersion: codexVersion,
      sessionId: event.session_id,
      turnId: deliveryOpportunity(event.turn_id),
      toolUseId: deliveryOpportunity(event.tool_use_id),
      subagentId: event.agent_id ?? null
    }
  return {
    agentRuntime,
    agentRuntimeVersion: claudeVersion,
    sessionId: event.session_id,
    turnId: null,
    toolUseId: deliveryOpportunity(event.tool_use_id),
    subagentId: event.agent_id ?? null
  }
}
const composedTargetPaths = (event: IdentifiedEvent, agentRuntime: ComposedHost): ReadonlyArray<string> => {
  const input = record(event.tool_input)
  if (agentRuntime === "claude-code") return typeof input?.file_path === "string" ? [input.file_path] : []
  return typeof input?.command === "string"
    ? (nativeDirectCandidates(input.command)?.map((candidate) => candidate.path) ?? [])
    : []
}
const composedEditRoots = Effect.fn("DirectEvent.composedEditRoots")(function* (
  event: IdentifiedEvent,
  agentRuntime: ComposedHost
) {
  const base = agentRuntime === "codex-cli" ? codexToolBase(event) : event.cwd
  if (base === undefined) return undefined
  const editRoots: string[] = []
  for (const target of composedTargetPaths(event, agentRuntime)) {
    const discovered = yield* discoverToolTargetRoot(base, target).pipe(Effect.option)
    if (discovered._tag === "Some" && !editRoots.includes(discovered.value.root)) editRoots.push(discovered.value.root)
  }
  return editRoots
})
/** Identity-only mapping for composed background, Stop, and prompt hooks. */
export const adaptComposedHookIdentity = Effect.fn("DirectEvent.adaptComposedHookIdentity")(function* (
  value: unknown,
  agentRuntime: ComposedHost,
  eventName: ComposedEventName,
  codexVersion: CodexAgentRuntimeVersion = "0.155.1",
  claudeVersion: string = "2.1.218"
) {
  const event = record(value)
  if (!identifiedEvent(event) || !composedEventMatches(event, agentRuntime, eventName)) return undefined
  const editRoots = eventName === "PreToolUse" ? yield* composedEditRoots(event, agentRuntime) : []
  if (editRoots === undefined) return undefined
  const root = yield* canonicalGitRoot(event.cwd)
  return Object.freeze({
    root: editRoots[0] ?? (root._tag === "Some" ? root.value.root : resolve(event.cwd)),
    advicee: Object.freeze(composedAdvicee(event, agentRuntime, codexVersion, claudeVersion)),
    ...(eventName === "PreToolUse" ? { editRoots: Object.freeze(editRoots) } : {})
  })
})

const changedWholeLines = (before: string, after: string): ReadonlyArray<string> => {
  const prior = new Set(before.split(/\r?\n/u).map((line) => line.trim()))
  return after.split(/\r?\n/u).filter((line) => line.trim().length > 0 && !prior.has(line.trim()))
}

const boundedSource = (value: unknown): value is string =>
  typeof value === "string" && Buffer.byteLength(value, "utf8") <= MAX_SOURCE_BYTES

// The resident IPC bound on verified hunks.
const MAX_VERIFIED_HUNKS = 64

/**
 * The changed ranges of `after`, or one enclosing range when only whitespace changed, when every
 * change is a deletion, or when the ranges cannot be listed within the hunk bound.
 */
const boundedChangedRanges = (before: string, after: string) => {
  const ranges = changedRanges(before, after)
  return ranges !== undefined && ranges.some(([start, end]) => start < end) && ranges.length <= MAX_VERIFIED_HUNKS
    ? ranges
    : [changedEnvelope(before, after)]
}

/** Locations of increasing offsets in one source, scanned once. */
const forwardLocator = (source: string) => {
  let cursor = 0
  let line = 1
  let column = 1
  const advance = (target: number) => {
    for (; cursor < target; cursor += 1) {
      if (source[cursor] === "\n") {
        line += 1
        column = 1
      } else column += 1
    }
    return { line, column }
  }
  return (start: number, end: number): PostEditLocation => ({ start: advance(start), end: advance(end) })
}

const replacementHunks = (
  path: string,
  original: string,
  expected: string,
  oldText: string,
  newText: string,
  replaceAll: boolean
): ReadonlyArray<VerifiedPatchHunk> | undefined => {
  const changed = boundedChangedRanges(oldText, newText)
  // A pure deletion leaves no changed text, so its whole replacement locates the declaration it left.
  const ranges = changed.every(([start, end]) => start === end) ? [[0, newText.length] as const] : changed
  const occurrenceHunks = (perOccurrence: ReadonlyArray<readonly [number, number]>) => {
    const locate = forwardLocator(expected)
    const hunks: VerifiedPatchHunk[] = []
    let search = 0
    let shift = 0
    while (true) {
      const beforeStart = original.indexOf(oldText, search)
      if (beforeStart < 0) break
      // Refuse before allocating more hunk objects. A frequent-token replace_all
      // can otherwise grow work quadratically.
      if (hunks.length + perOccurrence.length > MAX_VERIFIED_HUNKS) return undefined
      const offset = beforeStart + shift
      for (const [start, end] of perOccurrence)
        hunks.push({ path, verified: true, location: locate(offset + start, offset + end) })
      if (!replaceAll) break
      search = beforeStart + oldText.length
      shift += newText.length - oldText.length
    }
    return hunks
  }
  return (
    occurrenceHunks(ranges) ?? (ranges.length > 1 ? occurrenceHunks([changedEnvelope(oldText, newText)]) : undefined)
  )
}

const writeHunks = (path: string, original: string, expected: string): ReadonlyArray<VerifiedPatchHunk> => {
  const locate = forwardLocator(expected)
  return boundedChangedRanges(original, expected).map(([start, end]) => ({
    path,
    verified: true,
    location: locate(start, end)
  }))
}

type ClaudeEvent = IdentifiedEvent & { readonly tool_name: "Edit" | "Write"; readonly tool_use_id: string }
const claudeEvent = (event: EventRecord | undefined): event is ClaudeEvent =>
  identifiedEvent(event) &&
  event.hook_event_name === "PostToolUse" &&
  (event.tool_name === "Edit" || event.tool_name === "Write") &&
  nonEmpty(event.tool_use_id) &&
  event.turn_id === undefined
const claudeFileInput = (input: EventRecord | undefined): input is EventRecord & { readonly file_path: string } =>
  input !== undefined && nonEmpty(input.file_path) && isAbsolute(input.file_path)
const claudeResponseMatches = (input: EventRecord, response: EventRecord | undefined): response is EventRecord =>
  response !== undefined &&
  input.file_path === response.filePath &&
  response.userModified === false &&
  response.success !== false &&
  response.is_error !== true
const boundedClaudeEdit = (input: EventRecord, response: EventRecord): boolean =>
  boundedSource(input.old_string) &&
  boundedSource(input.new_string) &&
  boundedSource(response.originalFile) &&
  boundedSource(response.oldString) &&
  boundedSource(response.newString)
const boundedClaudeWrite = (input: EventRecord, response: EventRecord): boolean =>
  boundedSource(input.content) &&
  boundedSource(response.content) &&
  (response.originalFile === null || boundedSource(response.originalFile))
const boundedClaudeSource = (event: ClaudeEvent, input: EventRecord, response: EventRecord): boolean =>
  event.tool_name === "Edit" ? boundedClaudeEdit(input, response) : boundedClaudeWrite(input, response)
type ClaudeEditInput = EventRecord & {
  readonly old_string: string
  readonly new_string: string
  readonly replace_all?: boolean
}
const claudeEditInput = (input: EventRecord): input is ClaudeEditInput =>
  nonEmpty(input.old_string) &&
  nonEmpty(input.new_string) &&
  (input.replace_all === undefined || typeof input.replace_all === "boolean")
const claudeEditMatches = (
  input: ClaudeEditInput,
  response: EventRecord
): response is EventRecord & { readonly originalFile: string } =>
  typeof response.originalFile === "string" &&
  response.oldString === input.old_string &&
  response.newString === input.new_string &&
  input.replace_all === response.replaceAll
const replacementWithinBudget = (original: string, input: ClaudeEditInput): boolean => {
  if (input.replace_all !== true) return true
  const occurrences = original.split(input.old_string).length - 1
  const estimated =
    Buffer.byteLength(original) +
    occurrences * (Buffer.byteLength(input.new_string) - Buffer.byteLength(input.old_string))
  return estimated <= MAX_SOURCE_BYTES
}
type VerifiedClaudeChange = {
  readonly candidate: Extract<DirectCandidate, { operation: "add" | "update" }>
  readonly verifiedHunks?: ReadonlyArray<VerifiedPatchHunk>
}
const expectedClaudeEdit = (original: string, input: ClaudeEditInput, text: string): string | undefined => {
  if (!original.includes(input.old_string) || !replacementWithinBudget(original, input)) return undefined
  const expected =
    input.replace_all === true
      ? original.replaceAll(input.old_string, input.new_string)
      : original.replace(input.old_string, input.new_string)
  if (!boundedSource(expected) || text !== expected || expected === original) return undefined
  return expected
}
const verifiedClaudeEdit = (
  input: EventRecord,
  response: EventRecord,
  path: string,
  relativePath: string,
  text: string
): VerifiedClaudeChange | undefined => {
  if (!claudeEditInput(input) || !claudeEditMatches(input, response)) return undefined
  const original = response.originalFile
  const expected = expectedClaudeEdit(original, input, text)
  if (expected === undefined) return undefined
  const verifiedHunks = replacementHunks(
    relativePath,
    original,
    expected,
    input.old_string,
    input.new_string,
    input.replace_all === true
  )
  if (verifiedHunks === undefined) return undefined
  return { candidate: { operation: "update", path, addedLines: changedWholeLines(original, expected) }, verifiedHunks }
}
const claudeWriteContent = (
  input: EventRecord,
  response: EventRecord,
  text: string
): input is EventRecord & { readonly content: string } =>
  typeof input.content === "string" && input.content === response.content && text === input.content
const claudeWriteOriginal = (
  response: EventRecord,
  text: string
): response is EventRecord & { readonly originalFile: string | null } =>
  (response.originalFile === null || typeof response.originalFile === "string") && response.originalFile !== text
const verifiedClaudeWrite = (
  input: EventRecord,
  response: EventRecord,
  path: string,
  relativePath: string,
  text: string
): VerifiedClaudeChange | undefined => {
  if (!claudeWriteContent(input, response, text) || !claudeWriteOriginal(response, input.content)) return undefined
  if (response.originalFile === null)
    return { candidate: { operation: "add", path, addedLines: input.content.split(/\r?\n/u) } }
  return {
    candidate: { operation: "update", path, addedLines: changedWholeLines(response.originalFile, input.content) },
    verifiedHunks: writeHunks(relativePath, response.originalFile, input.content)
  }
}
const verifiedClaudeChange = (
  event: ClaudeEvent,
  input: EventRecord,
  response: EventRecord,
  path: string,
  relativePath: string,
  text: string
): VerifiedClaudeChange | undefined =>
  event.tool_name === "Edit"
    ? verifiedClaudeEdit(input, response, path, relativePath, text)
    : verifiedClaudeWrite(input, response, path, relativePath, text)
const claudeAdvicee = (
  event: ClaudeEvent,
  claudeVersion: string
): Extract<DirectAdvicee, { agentRuntime: "claude-code" }> =>
  Object.freeze({
    agentRuntime: "claude-code",
    agentRuntimeVersion: claudeVersion,
    sessionId: event.session_id,
    turnId: null,
    toolUseId: event.tool_use_id,
    subagentId: event.agent_id ?? null
  })
const claudeHunkEvidence = (path: string, contentHash: string, hunks: ReadonlyArray<VerifiedPatchHunk> | undefined) =>
  hunks === undefined
    ? {}
    : {
        verifiedPostEditHunks: Object.freeze({
          path,
          contentHash,
          hunks: Object.freeze(hunks.map((hunk) => Object.freeze(hunk)))
        })
      }
const claudePayload = (event: ClaudeEvent) => {
  const input = record(event.tool_input)
  const response = record(event.tool_response)
  if (!claudeFileInput(input) || !claudeResponseMatches(input, response)) return undefined
  if (Buffer.byteLength(input.file_path) > 16_384 || !boundedClaudeSource(event, input, response)) return undefined
  return { input, response, path: input.file_path }
}
const claudeEditOperation = (event: ClaudeEvent, response: NonNullable<ReturnType<typeof record>>) =>
  event.tool_name === "Write" && response.originalFile === null ? "add" : "update"
/** Claude has no observed turn ID; preserve supplied child identity. */
export const adaptClaudeDirectEvent = Effect.fn("DirectEvent.adaptClaudeDirectEvent")(function* <
  Policy extends EditFilePolicy = EditFilePolicy
>(
  value: unknown,
  options: DirectCaptureOptions<Policy> = {},
  claudeVersion: string = "2.1.218"
): Effect.fn.Return<DirectCapture<Policy>, ConfigurationError> {
  const event = record(value)
  if (!claudeEvent(event)) return unobserved
  const payload = claudePayload(event)
  if (payload === undefined) return unobserved
  const { input, response, path } = payload
  const root = yield* discoverToolTargetRoot(event.cwd, path).pipe(Effect.option)
  if (root._tag === "None") return unobserved
  const relativePath = relative(root.value.root, root.value.absolutePath).replaceAll(sep, "/")
  const { read, policy } = yield* captureEditPolicy(
    options,
    root.value.root,
    claudeAdvicee(event, claudeVersion),
    root.value.absolutePath
  )
  const selection = yield* nativeSelection(
    root.value.root,
    { operation: "update", path: relativePath },
    read,
    root.value.rootIdentity
  )
  const metadata: NativeEditMetadata = {
    root: root.value.root,
    rootIdentity: root.value.rootIdentity,
    advicee: claudeAdvicee(event, claudeVersion),
    candidates: [{ position: 0, operation: claudeEditOperation(event, response), path: relativePath, selection }],
    ...(read.status === "skipped-other-root" ? { admission: read.status } : {})
  }
  if (selection.status !== "selected") return { observation: undefined, metadata, policy }
  const captured = yield* captureNativeTarget(
    metadata,
    { relativePath, absolutePath: root.value.absolutePath },
    options.captureHooks,
    (content): DirectObservation | undefined => {
      const change = verifiedClaudeChange(event, input, response, path, relativePath, content.text)
      if (change === undefined) return undefined
      return Object.freeze({
        nativeMetadata: [metadata],
        root: root.value.root,
        rootIdentity: root.value.rootIdentity,
        advicee: claudeAdvicee(event, claudeVersion),
        candidates: Object.freeze([Object.freeze({ ...change.candidate, path: relativePath })]),
        ...claudeHunkEvidence(relativePath, content.contentHash, change.verifiedHunks)
      })
    }
  )
  return { ...captured, policy }
})
