import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import {
  commandHooks,
  commandHookFlags,
  commandHookGroup,
  commandHookGroups,
  commandHookTimeoutMs,
  piHookCommand,
  piHooks
} from "@hapsland/runtime-environment/runtime/hook-catalog"
import { EDIT_PERMIT_EXPIRY_MS } from "@hapsland/runtime-environment/runtime/hook-timing"
import { parseHookArguments } from "@hapsland/hook-runtime/hooks/command"
import { createPiExtension } from "@hapsland/pi-extension/pi/extension"

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it("generates installed command groups with ownership, bounded async delivery and no Codex prompt", () => {
  const options = {
    command: "hapsland",
    editMarker: "owned-edit",
    composedMarker: "owned-composed",
    controlledReviewer: true,
    versionFlag: "--codex-version=0.160.0"
  }
  const post = commandHookGroup("codex", "PostToolUse", options)
  expect(post.hooks).toEqual([
    {
      type: "command",
      command:
        "hapsland --codex-hook --controlled-reviewer --controlled-writer --composed-edit-hook --host-timeout-ms=10000 owned-edit --codex-version=0.160.0",
      timeout: 10
    },
    {
      type: "command",
      command:
        "hapsland --composed-background-hook --composed-host=codex-cli --controlled-reviewer --host-timeout-ms=25000 owned-composed --codex-version=0.160.0",
      timeout: 25,
      async: true
    }
  ])
  expect(() => commandHookGroup("codex", "UserPromptSubmit", options)).toThrow("No installed codex hook")
  expect(commandHookGroup("claude", "UserPromptSubmit", options).hooks[0]?.command).toContain("--composed-prompt-hook")
  expect(commandHookGroup("codex", "PreToolUse", options).hooks[0]?.command).toMatch(/^exec /)
})

it.each(
  Object.entries(commandHooks).flatMap(([runtime, hooks]) =>
    Object.entries(hooks).map(([name, hook]) => [`${runtime} ${name}`, hook] as const)
  )
)("tells the %s hook the host timeout it is installed with", async (_hook, hook) => {
  expect((await parseHookArguments(commandHookFlags(hook)))?.["host-timeout-ms"]).toBe(commandHookTimeoutMs(hook))
})

it("tells every Pi hook call the timeout the extension enforces", async () => {
  expect((await parseHookArguments(piHookCommand.flags))?.["host-timeout-ms"]).toBe(piHookCommand.timeoutMs)
})

it("Pi registers every catalog callback once", () => {
  const registered: string[] = []
  createPiExtension()({
    on: (event) => {
      registered.push(event)
    }
  })
  expect(registered.sort()).toEqual(
    Object.values(piHooks)
      .map((hook) => hook.event)
      .sort()
  )
  expect(new Set(registered).size).toBe(registered.length)
  expect(Object.values(commandHooks.codex).some((hook) => String(hook.event) === "UserPromptSubmit")).toBe(false)
})

it("Pi keeps a registered edit reviewable for exactly the resident permit lifetime", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-permit-"))
  roots.push(root)
  const operations = join(root, "operations")
  const hook = join(root, "hook.cjs")
  writeFileSync(
    hook,
    `let input="";process.stdin.on("data",b=>input+=b);process.stdin.on("end",()=>{const event=JSON.parse(input);require("node:fs").appendFileSync(${JSON.stringify(operations)},event.operation+"\\n");const response={before:{status:"registered"},edit:{status:"advice",text:"finding",token:"token",lifetime:"lifetime"},ack:{status:"acknowledged"}}[event.operation]??{status:"empty"};process.stdout.write(JSON.stringify(response))})`
  )
  type PiHandler = Parameters<Parameters<ReturnType<typeof createPiExtension>>[0]["on"]>[1]
  const handlers = new Map<string, PiHandler>()
  createPiExtension({ command: [process.execPath, hook] })({
    on: (event, handler) => {
      handlers.set(event, handler)
    }
  })
  const context = { cwd: root, sessionManager: { getSessionId: () => "session" } }
  const call = (toolCallId: string) => ({ toolName: piHooks.toolCall.tool, toolCallId, input: { path: "value.ts" } })
  const finished = (toolCallId: string) => ({
    ...call(toolCallId),
    isError: false,
    content: [{ type: "text", text: "edited" }]
  })
  let now = 1_000
  vi.spyOn(performance, "now").mockImplementation(() => now)
  await handlers.get(piHooks.toolCall.event)!(call("kept"), context)
  await handlers.get(piHooks.toolCall.event)!(call("expired"), context)
  now += EDIT_PERMIT_EXPIRY_MS - 1
  expect(await handlers.get(piHooks.toolResult.event)!(finished("kept"), context)).toEqual({
    content: [
      { type: "text", text: "edited" },
      { type: "text", text: "finding" }
    ]
  })
  now += 1
  expect(await handlers.get(piHooks.toolResult.event)!(finished("expired"), context)).toBeUndefined()
  expect(readFileSync(operations, "utf8").trim().split("\n")).toEqual(["before", "before", "edit", "ack"])
})

it.each([
  ["codex", "0.160.0", ["PreToolUse", "PostToolUse", "Stop", "SubagentStop"]],
  ["claude", "2.1.334", ["PreToolUse", "PostToolUse", "Stop", "SubagentStop", "UserPromptSubmit"]],
  ["claude", "2.1.335", ["PreToolUse", "PostToolUse", "Stop", "SubagentStop", "UserPromptSubmit", "Interrupt"]]
] as const)("registers the %s %s events in catalog order", (runtime, version, events) => {
  const options = { command: "hapsland", editMarker: "owned-edit", composedMarker: "owned-composed" }
  expect(Object.keys(commandHookGroups(runtime, version, options))).toEqual(events)
})
