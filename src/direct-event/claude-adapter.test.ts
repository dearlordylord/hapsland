import { configuredRules } from "@hapsland/build-tooling/test-support/default-rules"
import { describe, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import { mkdtemp, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { adaptClaudeDirectEvent } from "@hapsland/native-observation/direct-event/adapter"
import { makeReviewGitFixture as makeGitFixture } from "@hapsland/build-tooling/test-support/test-fixtures"
import { decodeResidentRequest } from "@hapsland/resident-transport/resident/protocol"
import { MAX_SOURCE_BYTES } from "@hapsland/native-observation/direct-event/capture"
import { prepareObservation } from "@hapsland/review-execution/direct-event/pipeline"
import { DEFAULT_BACKEND, DEFAULT_DESTINATION } from "@hapsland/review-definition/runtime/review-config"

const base = (root: string, path: string) => ({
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

describe("Claude Code direct adapter", () => {
  it("discovers an edited target in another Git working copy independently of cwd", async () => {
    const cwd = await makeGitFixture()
    const targetRoot = await makeGitFixture()
    const path = join(targetRoot, "types.ts")
    await writeFile(path, "export interface Item { value: number }\n")
    expect(await Effect.runPromise(adaptClaudeDirectEvent(base(cwd, path)))).toMatchObject({
      root: targetRoot,
      candidates: [{ path: "types.ts", operation: "update" }]
    })
  })
  it("reviews only the declaration changed by a verified Edit", async () => {
    const root = await makeGitFixture()
    const path = join(root, "types.ts")
    const original = "interface A { value: string }\ninterface B { count: string }\n"
    const expected = "interface A { value: string }\ninterface B { count: number }\n"
    await writeFile(path, expected)
    const event = {
      ...base(root, path),
      tool_input: { file_path: path, old_string: "count: string", new_string: "count: number", replace_all: false },
      tool_response: {
        filePath: path,
        oldString: "count: string",
        newString: "count: number",
        originalFile: original,
        replaceAll: false,
        userModified: false
      }
    }
    const observation = await Effect.runPromise(adaptClaudeDirectEvent(event))
    expect(observation?.verifiedPostEditHunks?.hunks).toHaveLength(1)
    if (observation === undefined) throw new Error("fixture observation missing")
    const prepared = await Effect.runPromise(
      prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings: { backend: DEFAULT_BACKEND, destination: DEFAULT_DESTINATION },
        rules: configuredRules
      })
    )
    expect(
      prepared.outcomes
        .filter((item) => item.status === "ready")
        .map((item) => (item.status === "ready" ? item.prepared.input.declaration.name : ""))
    ).toEqual(["B"])
  })
  it.each(["Edit", "Write"])("attributes a %s Update when its replacement line already exists", async (toolName) => {
    const root = await makeGitFixture()
    const path = join(root, "types.ts")
    const original = "interface A {\n  value: string\n}\ninterface B {\n  value: number\n}\n"
    const expected = "interface A {\n  value: number\n}\ninterface B {\n  value: number\n}\n"
    await writeFile(path, expected)
    const event =
      toolName === "Edit"
        ? {
            ...base(root, path),
            tool_input: {
              file_path: path,
              old_string: "value: string",
              new_string: "value: number",
              replace_all: false
            },
            tool_response: {
              filePath: path,
              oldString: "value: string",
              newString: "value: number",
              originalFile: original,
              replaceAll: false,
              userModified: false
            }
          }
        : {
            ...base(root, path),
            tool_name: "Write",
            tool_input: { file_path: path, content: expected },
            tool_response: { filePath: path, content: expected, originalFile: original, userModified: false }
          }
    const observation = await Effect.runPromise(adaptClaudeDirectEvent(event))
    expect(observation?.candidates[0]?.addedLines).toEqual([])
    expect(observation?.verifiedPostEditHunks?.hunks).toHaveLength(1)
    if (observation === undefined) throw new Error("fixture observation missing")
    const prepared = await Effect.runPromise(
      prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings: { backend: DEFAULT_BACKEND, destination: DEFAULT_DESTINATION },
        rules: configuredRules
      })
    )
    expect(
      prepared.outcomes
        .filter((item) => item.status === "ready")
        .map((item) => (item.status === "ready" ? item.prepared.input.declaration.name : ""))
    ).toEqual(["A"])
  })
  describe("names why an ordinary Edit in a large workspace reaches no review", () => {
    const preparedChange = async (
      expected: string,
      toolName: "Edit" | "Write",
      input: Record<string, unknown>,
      response: Record<string, unknown>
    ) => {
      const root = await makeGitFixture()
      const path = join(root, "edited.ts")
      await writeFile(path, expected)
      const event = {
        ...base(root, path),
        tool_name: toolName,
        tool_input: { file_path: path, ...input },
        tool_response: { filePath: path, ...response, userModified: false }
      }
      const observation = await Effect.runPromise(adaptClaudeDirectEvent(event))
      if (observation === undefined) throw new Error("fixture observation missing")
      const prepared = await Effect.runPromise(
        prepareObservation(observation, {
          controlledWriter: true,
          advicee: observation.advicee,
          settings: { backend: DEFAULT_BACKEND, destination: DEFAULT_DESTINATION },
          rules: configuredRules
        })
      )
      return {
        ready: prepared.outcomes.flatMap((item) =>
          item.status === "ready" ? [item.prepared.input.declaration.name] : []
        ),
        failures: prepared.observation.outcomes.flatMap((item) =>
          item.status === "observed" && item.analysis.status === "incomplete" ? item.analysis.failures : []
        )
      }
    }
    const preparedEdit = (original: string, oldString: string, newString: string) =>
      preparedChange(
        original.replace(oldString, newString),
        "Edit",
        { old_string: oldString, new_string: newString, replace_all: false },
        { oldString, newString, originalFile: original, replaceAll: false }
      )
    const preparedWrite = (original: string, content: string) =>
      preparedChange(content, "Write", { content }, { content, originalFile: original })
    const functionOnlyTypeFailures = [{ root: undefined, reason: "no-declarations" }]

    it("reviews a type edited in a file that imports types from a workspace package", async () => {
      const original = [
        'import type { Spell } from "@scope/catalog"',
        "export interface Book {",
        "  spells: ReadonlyArray<Spell>",
        "}",
        "export interface Slot {",
        "  level: string",
        "}",
        ""
      ].join("\n")
      const result = await preparedEdit(original, "  level: string", "  level: number")
      expect(result.ready).toEqual(["Slot"])
      expect(result.failures.map((failure) => failure.reason)).not.toContain("import")
      expect(result.failures.map((failure) => failure.reason)).not.toContain("ambiguous-update")
    })

    it("names the graph limit that refuses a function with too many related declarations", async () => {
      const helpers = Array.from({ length: 17 }, (_, index) => `function helper${index}(): number { return ${index} }`)
      const original = [
        ...helpers,
        "export function total(): number {",
        `  return ${helpers.map((_, index) => `helper${index}()`).join(" + ")}`,
        "}",
        ""
      ].join("\n")
      const result = await preparedEdit(original, "  return helper0()", "  return 1 + helper0()")
      expect(result.ready).toEqual([])
      expect(result.failures).toContainEqual({ root: "total", reason: "reference-limit" })
      expect(result.failures.map((failure) => failure.reason)).not.toContain("missing-evidence")
    })

    it("names a change outside every supported declaration", async () => {
      const original = [
        'import { run } from "./run"',
        "export interface Options {",
        "  count: number",
        "}",
        "export function value(): number {",
        "  return 1",
        "}",
        'describe("value", () => {',
        '  it("runs", () => run())',
        "})",
        ""
      ].join("\n")
      const result = await preparedEdit(original, '  it("runs", () => run())', '  it("runs twice", () => run())')
      expect(result.ready).toEqual([])
      expect(new Set(result.failures.map((failure) => failure.reason))).toEqual(new Set(["outside-declaration"]))
    })

    it("names a change that crosses a declaration boundary", async () => {
      const original = [
        "export interface Options {",
        "  count: number",
        "}",
        "export function first(): number {",
        "  return 1",
        "}",
        "export function second(): number {",
        "  return 2",
        "}",
        ""
      ].join("\n")
      const result = await preparedEdit(
        original,
        "  return 1\n}\nexport function second(): number {",
        "  return 10 }\nexport function second(): string {"
      )
      expect(result.ready).toEqual([])
      expect(new Set(result.failures.map((failure) => failure.reason))).toEqual(new Set(["crosses-declaration"]))
    })

    it("reviews every declaration rewritten whole by one Edit", async () => {
      const first = (value: number) => `export function first(): number {\n  return ${value}\n}`
      const second = (value: number) => `export function second(): number {\n  return ${value}\n}`
      const result = await preparedEdit(
        `${first(1)}\n${second(2)}\n`,
        `${first(1)}\n${second(2)}`,
        `${first(10)}\n${second(20)}`
      )
      expect(result.ready).toEqual(["first", "second"])
      expect(result.failures).toEqual(functionOnlyTypeFailures)
    })

    it("reviews adjacent one-line declarations that one Edit rewrites", async () => {
      const result = await preparedEdit(
        "export interface A { value: string }\nexport interface B { value: string }\n",
        "export interface A { value: string }\nexport interface B { value: string }",
        "export interface A { value: number }\nexport interface B { value: number }"
      )
      expect(result.ready).toEqual(["A", "B"])
    })

    const fn = (name: string, value: number) => `function ${name}(): number {\n  return ${value}\n}`

    it("does not review the unchanged declaration that anchors an insertion", async () => {
      const result = await preparedEdit(
        `${fn("anchor", 1)}\n`,
        fn("anchor", 1),
        `${fn("anchor", 1)}\n${fn("added", 2)}`
      )
      expect(result.ready).toEqual(["added"])
      expect(result.failures).toEqual(functionOnlyTypeFailures)
    })

    it.each(["Edit", "Write"] as const)("reviews the changes of one %s, not what lies between them", async (tool) => {
      const file = (a: number, c: number) => `${fn("a", a)}\n${fn("b", 2)}\n${fn("c", c)}\n`
      const before = file(1, 3)
      const after = file(10, 30)
      const result = await (tool === "Edit" ? preparedEdit(before, before, after) : preparedWrite(before, after))
      expect(result.ready).toEqual(["a", "c"])
      expect(result.failures).toEqual(functionOnlyTypeFailures)
    })

    it("reviews a declaration inserted after another beside an unrelated change", async () => {
      const before = `${fn("parse", 1)}\n\n${fn("render", 2)}\n`
      const after = `${fn("parse", 10)}\n\n${fn("render", 2)}\n\n${fn("format", 3)}\n`
      const result = await preparedWrite(before, after)
      expect(result.ready).toEqual(["parse", "format"])
      expect(result.failures).toEqual(functionOnlyTypeFailures)
    })

    it("reviews each declaration one Write inserts", async () => {
      const before = `${fn("parse", 1)}\n\n${fn("render", 2)}\n`
      const after = `${fn("parse", 1)}\n\n${fn("lex", 4)}\n\n${fn("render", 2)}\n\n${fn("format", 3)}\n`
      const result = await preparedWrite(before, after)
      expect(result.ready).toEqual(["lex", "format"])
      expect(result.failures).toEqual(functionOnlyTypeFailures)
    })

    it("keeps a change complete beside a deletion in the same function and a blank line", async () => {
      const before = `function total(): number {\n  const unused = 1\n  const kept = 2\n  return kept\n}\n${fn("other", 1)}\n`
      const after = `function total(): number {\n  const kept = 2\n  return kept + 1\n}\n\n${fn("other", 1)}\n`
      const result = await preparedWrite(before, after)
      expect(result.ready).toEqual(["total"])
      expect(result.failures).toEqual(functionOnlyTypeFailures)
    })

    it("reviews the function a Write only deletes from", async () => {
      const result = await preparedWrite(
        "function sum(a: number, b: number): number {\n  return a + b\n}\n",
        "function sum(a: number): number {\n  return a\n}\n"
      )
      expect(result.ready).toEqual(["sum"])
      expect(result.failures).toEqual(functionOnlyTypeFailures)
    })

    it("reviews the function an Edit deletes a line from", async () => {
      const result = await preparedEdit(
        "function total(): number {\n  const unused = 1\n  return 2\n}\n",
        "  const unused = 1\n  return 2",
        "  return 2"
      )
      expect(result.ready).toEqual(["total"])
      expect(result.failures).toEqual(functionOnlyTypeFailures)
    })
  })

  it("bounds replace_all attribution before materializing frequent-token hunks", async () => {
    const root = await makeGitFixture()
    const path = join(root, "many.ts")
    const original = "a".repeat(65)
    await writeFile(path, "b".repeat(65))
    const event = {
      ...base(root, path),
      tool_input: { file_path: path, old_string: "a", new_string: "b", replace_all: true },
      tool_response: {
        filePath: path,
        oldString: "a",
        newString: "b",
        originalFile: original,
        replaceAll: true,
        userModified: false
      }
    }
    expect(await Effect.runPromise(adaptClaudeDirectEvent(event))).toBeUndefined()
    await writeFile(path, "b".repeat(64))
    const accepted = { ...event, tool_response: { ...event.tool_response, originalFile: "a".repeat(64) } }
    expect((await Effect.runPromise(adaptClaudeDirectEvent(accepted)))?.verifiedPostEditHunks?.hunks).toHaveLength(64)
  })
  it("selects configured files before the first source read", async () => {
    const root = await makeGitFixture()
    await writeFile(join(root, ".hapsland.jsonc"), '{"version":1,"excludes":["excluded.ts"]}\n')
    const userConfigPath = join(root, "user-selection.jsonc")
    await writeFile(userConfigPath, '{"version":1,"excludes":["user-excluded.ts"]}\n')
    await writeFile(join(root, ".gitignore"), "ignored.ts\n")
    const reads: string[] = []
    const options = {
      userConfigPath,
      captureHooks: {
        sourceRead: (path: string) => {
          reads.push(path)
        }
      }
    }
    const eventFor = async (name: string) => {
      const path = join(root, name)
      const content = "export type Item = string;\n"
      await writeFile(path, content)
      return {
        ...base(root, path),
        tool_name: "Write",
        tool_input: { file_path: path, content },
        tool_response: { filePath: path, content, originalFile: null, userModified: false }
      }
    }
    for (const name of ["excluded.ts", "user-excluded.ts", ".env.local", "ignored.ts"]) {
      expect(await Effect.runPromise(adaptClaudeDirectEvent(await eventFor(name), options))).toBeUndefined()
      expect(reads, name).toEqual([])
    }
    expect(
      (await Effect.runPromise(adaptClaudeDirectEvent(await eventFor("allowed.ts"), options)))?.candidates
    ).toMatchObject([{ path: "allowed.ts" }])
    expect(reads).toEqual(["allowed.ts", "allowed.ts"])
  })

  it("attributes a completed Edit to the exact tool call and carries the changed line", async () => {
    const root = await makeGitFixture()
    const path = join(root, "item.ts")
    await writeFile(path, "export interface Item { value: number }\n")
    const event = base(root, path)
    const observation = await Effect.runPromise(adaptClaudeDirectEvent(event, {}, "2.1.293"))
    expect(observation).toMatchObject({
      root,
      advicee: {
        agentRuntime: "claude-code",
        agentRuntimeVersion: "2.1.293",
        sessionId: "session-a",
        turnId: null,
        toolUseId: "tool-a",
        subagentId: null
      },
      candidates: [{ operation: "update", path: "item.ts", addedLines: ["export interface Item { value: number }"] }]
    })
    const admission = {
      requestRoute: "shared",
      operation: "admit",
      lifetime: "lifetime",
      observation,
      controlledWriter: true,
      dispatch: { statePath: "/tmp/state", userConfigPath: null, credential: null, controlled: null }
    }
    expect(decodeResidentRequest(JSON.stringify({ ...admission, composed: true }))?.operation).toBe("admit")
    expect(decodeResidentRequest(JSON.stringify(admission))).toBeUndefined()
    expect(await Effect.runPromise(adaptClaudeDirectEvent({ ...event, tool_use_id: "" }))).toBeUndefined()
    expect(await Effect.runPromise(adaptClaudeDirectEvent({ ...event, turn_id: "invented" }))).toBeUndefined()
  })

  it("accepts a completed Write and rejects mismatched or failed file state", async () => {
    const root = await makeGitFixture()
    const path = join(root, "item.ts")
    const content = "export type Item = { value: number };\n"
    await writeFile(path, content)
    const event = {
      ...base(root, path),
      tool_name: "Write",
      tool_input: { file_path: path, content },
      tool_response: { filePath: path, content, originalFile: null, userModified: false }
    }
    expect((await Effect.runPromise(adaptClaudeDirectEvent(event)))?.candidates).toEqual([
      { operation: "add", path: "item.ts", addedLines: ["export type Item = { value: number };", ""] }
    ])
    expect(
      await Effect.runPromise(
        adaptClaudeDirectEvent({ ...event, tool_response: { ...event.tool_response, userModified: true } })
      )
    ).toBeUndefined()
    await writeFile(path, "different")
    expect(await Effect.runPromise(adaptClaudeDirectEvent(event))).toBeUndefined()
  })

  it("rejects targets outside Git, symlink, and oversized source before an adapter read", async () => {
    const root = await makeGitFixture()
    const other = await mkdtemp(join(tmpdir(), "haps-outside-"))
    const outside = join(other, "other.ts")
    const content = "export type Item = string;\n"
    await writeFile(outside, content)
    const eventFor = (path: string, text = content) => ({
      ...base(root, path),
      tool_name: "Write",
      tool_input: { file_path: path, content: text },
      tool_response: { filePath: path, content: text, originalFile: null, userModified: false }
    })
    expect(await Effect.runPromise(adaptClaudeDirectEvent(eventFor(outside)))).toBeUndefined()
    const linked = join(root, "linked.ts")
    await symlink(outside, linked)
    expect(await Effect.runPromise(adaptClaudeDirectEvent(eventFor(linked)))).toBeUndefined()
    const oversized = join(root, "oversized.ts")
    const large = `export type Huge = "${"x".repeat(MAX_SOURCE_BYTES)}";\n`
    await writeFile(oversized, large)
    expect(await Effect.runPromise(adaptClaudeDirectEvent(eventFor(oversized, large)))).toBeUndefined()
    expect(await Effect.runPromise(adaptClaudeDirectEvent(eventFor(oversized, content)))).toBeUndefined()
  })

  it("rejects replace-all expansion beyond the source bound", async () => {
    const root = await makeGitFixture()
    const path = join(root, "item.ts")
    await writeFile(path, "updated")
    const event = base(root, path)
    expect(
      await Effect.runPromise(
        adaptClaudeDirectEvent({
          ...event,
          tool_input: { file_path: path, old_string: "x", new_string: "z".repeat(1_000), replace_all: true },
          tool_response: {
            filePath: path,
            oldString: "x",
            newString: "z".repeat(1_000),
            originalFile: "x".repeat(1_000),
            replaceAll: true,
            userModified: false
          }
        })
      )
    ).toBeUndefined()
  })
})

it("observes an excluded Claude candidate without reading its source", async () => {
  const root = await makeGitFixture()
  const path = join(root, "private.mjs")
  await writeFile(path, "PRIVATE_EXCLUDED_CLAUDE_SOURCE\n")
  const observed: Array<import("@hapsland/native-observation/direct-event/observation").NativeEditMetadata> = []
  let reads = 0
  expect(
    await Effect.runPromise(
      adaptClaudeDirectEvent(base(root, path), {
        observeNative: (metadata) => observed.push(metadata),
        captureHooks: {
          sourceRead: () => {
            reads += 1
          }
        }
      })
    )
  ).toBeUndefined()
  expect(reads).toBe(0)
  expect(observed[0]?.candidates).toEqual([
    {
      position: 0,
      operation: "update",
      path: "private.mjs",
      selection: {
        status: "excluded",
        diagnostic: { stage: "selection", code: "file-extension", args: { extension: ".mjs" } }
      }
    }
  ])
  expect(JSON.stringify(observed)).not.toContain("PRIVATE_EXCLUDED_CLAUDE_SOURCE")
})

it("records a source-free panic only when stable capture unexpectedly defects", async () => {
  const root = await makeGitFixture()
  const path = join(root, "types.ts")
  await writeFile(path, "export interface Item { value: number }\n")
  const observed: Array<import("@hapsland/native-observation/direct-event/observation").NativeEditMetadata> = []
  expect(
    await Effect.runPromise(
      adaptClaudeDirectEvent(base(root, path), {
        observeNative: (metadata) => observed.push(metadata),
        captureHooks: { betweenReads: () => Effect.die("PRIVATE_CAPTURE_ERROR") }
      })
    )
  ).toBeUndefined()
  expect(observed.map((metadata) => metadata.diagnostic).filter(Boolean)).toEqual([
    { stage: "capture", code: "panic", args: { boundary: "stable-capture" } }
  ])
  expect(JSON.stringify(observed)).not.toContain("PRIVATE_CAPTURE_ERROR")
})
