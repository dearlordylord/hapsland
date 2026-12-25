import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { configuredRules } from "@hapsland/build-tooling/test-support/default-rules"
import { piHookCommand } from "@hapsland/runtime-environment/runtime/hook-catalog"
import { PI_EDIT_COLLECTION_WINDOW_MS } from "@hapsland/hook-runtime/pi/transport"
import {
  setupInstalledPi,
  cleanupInstalledPi,
  cleanupPiFixtures,
  installedCommand,
  fixture,
  input,
  before,
  result
} from "@hapsland/build-tooling/test-support/pi-installed"

const withForeignAmbientResidentTarget = async (environment: NodeJS.ProcessEnv, run: () => Promise<void>) => {
  const ambientHome = mkdtempSync(join(tmpdir(), "haps-pi-ambient-"))
  const environmentKeys = ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"] as const
  const previousEnvironment = new Map<string, string | undefined>()
  for (const key of environmentKeys) previousEnvironment.set(key, environment[key])
  try {
    environment.HOME = ambientHome
    for (const key of environmentKeys.slice(1)) environment[key] = join(ambientHome, key.toLowerCase())
    mkdirSync(join(ambientHome, ".local", "share", "hapsland"), { recursive: true, mode: 0o700 })
    writeFileSync(
      join(ambientHome, ".local", "share", "hapsland", "resident-target.json"),
      `${JSON.stringify({
        version: 1,
        build: "foreign-installed-build",
        command: { executable: join(ambientHome, "foreign-resident-never-run"), args: [] }
      })}\n`,
      { mode: 0o600, flag: "wx" }
    )
    await run()
  } finally {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete environment[key]
      else environment[key] = value
    }
    rmSync(ambientHome, { recursive: true, force: true })
  }
}

describe.each(["source", "installed", ...(process.env.HAPSLAND_TEST_PI_ASSET ? ["candidate" as const] : [])] as const)(
  "Pi %s extension through command and resident",
  { timeout: 30_000 },
  (mode) => {
    beforeAll(() => setupInstalledPi(mode), 240_000)
    afterAll(cleanupInstalledPi)
    afterEach(cleanupPiFixtures)
    // Exhaustive multi-review waiting and continuation limits belong to composed-delivery.test.ts.
    // Value/evidence alternatives are owned by the source composition and adapter tests.
    if (mode === "source") {
      it.each(["clear", "unavailable"])("does not continue when review is %s", async (outcome) => {
        const control =
          outcome === "clear"
            ? {
                answers: Object.fromEntries(
                  configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0 }])
                )
              }
            : { failure: "offline reviewer unavailable" }
        const { root, call } = fixture(false, control)
        await call("tool_call", before)
        writeFileSync(join(root, "type.ts"), "type OrderCount = number\n")
        const native = await call("tool_result", result)
        const settled = await call("agent_before_settle", {
          entries: [],
          continue: false,
          context: { canContinue: true },
          outcome: "completed"
        })
        expect(native?.content?.slice(result.content.length) ?? []).toEqual([])
        expect(settled?.continue ?? false).toBe(false)
      })
    }

    // Finish-deadline expiration is owned by source; the compiled canary owns awaited delivery.
    if (mode === "source") {
      it("cuts off delayed work at finish and withholds its late finding from a fresh edit", async () => {
        const { root, call } = fixture(true)
        await call("tool_call", before)
        writeFileSync(join(root, "type.ts"), "type OrderCount = number\n")
        expect(await call("tool_result", result)).toBeUndefined()
        const other = {
          ...before,
          toolCallId: "second-unfinished",
          input: { path: "other.ts", edits: [{ oldText: "type Before = string", newText: "type OtherCount = number" }] }
        }
        await call("tool_call", other)
        writeFileSync(join(root, "other.ts"), "type OtherCount = number\n")
        expect(
          await call("tool_result", {
            ...result,
            ...other,
            details: {
              patch: "--- other.ts\n+++ other.ts\n@@ -1 +1 @@\n-type Before = string\n+type OtherCount = number\n"
            }
          })
        ).toBeUndefined()
        const cutoff = await call("agent_before_settle", {
          entries: [],
          continue: false,
          context: { canContinue: true },
          outcome: "completed"
        })
        expect(cutoff).toBeUndefined()
        await call("agent_settled", {})
        writeFileSync(join(root, "backend.gate"), "release\n")
        const newText = "type FreshCount = number"
        const fresh = {
          ...before,
          toolCallId: "after-cutoff",
          input: { path: "type.ts", edits: [{ oldText: "type OrderCount = number", newText }] }
        }
        await call("tool_call", fresh)
        writeFileSync(join(root, "type.ts"), `${newText}\n`)
        const output = await call("tool_result", {
          ...result,
          ...fresh,
          details: {
            patch: "--- type.ts\n+++ type.ts\n@@ -1 +1 @@\n-type OrderCount = number\n+type FreshCount = number\n"
          }
        })
        const settled = await call("agent_before_settle", {
          entries: [],
          continue: false,
          context: { canContinue: true },
          outcome: "completed"
        })
        const offered = JSON.stringify(output ?? settled)
        expect(offered).toContain("FreshCount")
        expect(offered).not.toContain("OrderCount")
        expect(offered).not.toContain("OtherCount")
      })
    }

    // Installed admitted session/root changes are exercised by the fault suite.
    if (mode === "source") {
      it("abandons admitted delayed work on session switch before reviewing a fresh edit", async () => {
        const { root, call, prepareResident } = fixture(true)
        await prepareResident()
        await call("tool_call", before)
        writeFileSync(join(root, "type.ts"), "type OrderCount = number\n")
        expect(await call("tool_result", result)).toBeUndefined()
        await call("session_before_switch", {})
        writeFileSync(join(root, "backend.gate"), "release\n")
        expect(await call("tool_result", result)).toBeUndefined()
        const fresh = { ...before, toolCallId: "after-admitted-switch" }
        await call("tool_call", fresh)
        const output = await call("tool_result", { ...result, ...fresh })
        const settled = await call("agent_before_settle", {
          entries: [],
          continue: false,
          context: { canContinue: true },
          outcome: "completed"
        })
        expect(output ?? settled).toBeDefined()
      })
    }

    if (mode === "source") {
      it("offers edit advice whose resident answer arrives after the edit collection window", async () => {
        const gates = mkdtempSync(join(tmpdir(), "haps-pi-gates-"))
        try {
          const admitGate = join(gates, "admit")
          const adviceGate = join(gates, "advice")
          const { root, call, prepareResident, waitForAdvice } = fixture(
            false,
            {},
            {
              env: {
                REVIEW_RESIDENT_ADMIT_RESPONSE_GATE_PATH: admitGate,
                REVIEW_RESIDENT_COLLECT_ADVICE_RESPONSE_GATE_PATH: adviceGate
              }
            }
          )
          const entered = (gate: string) =>
            expect.poll(() => existsSync(`${gate}.entered`), { timeout: 10_000, interval: 10 }).toBe(true)
          await prepareResident()
          for (const gate of [admitGate, adviceGate]) writeFileSync(`${gate}.enabled`, "")
          await call("tool_call", before)
          writeFileSync(join(root, "type.ts"), "type OrderCount = number\n")
          const output = call("tool_result", result)
          await entered(admitGate)
          await waitForAdvice()
          writeFileSync(`${admitGate}.release`, "")
          await entered(adviceGate)
          await new Promise((resolve) => setTimeout(resolve, 2 * PI_EDIT_COLLECTION_WINDOW_MS))
          writeFileSync(`${adviceGate}.release`, "")
          expect(JSON.stringify(await output)).toContain("type.ts :: OrderCount")
        } finally {
          rmSync(gates, { recursive: true, force: true })
        }
      })
    }

    // Composition mutations are owned by the source host-extension matrix;
    // Installed admitted epoch changes remain in the fault suite.
    if (mode === "source") {
      it.each(["replaced", "final-refusal", "aborted"])(
        "closes offered advice after %s composition and permits a fresh edit",
        async (composition) => {
          const { root, capturePath, call, prepareResident, waitForAdvice } = fixture(true)
          await prepareResident()
          await call("tool_call", before)
          writeFileSync(join(root, "type.ts"), "type OrderCount = number\n")
          expect(await call("tool_result", result)).toBeUndefined()
          writeFileSync(join(root, "backend.gate"), "release\n")
          // Composition needs an actual ready offer. Establish that precondition
          // through IPC rather than depending on classifier completion timing.
          await waitForAdvice()
          const offer = await call("agent_before_settle", {
            entries: [],
            continue: false,
            context: { canContinue: true },
            outcome: "completed"
          })
          expect(offer).toMatchObject({ continue: true })
          expect(offer.entries[0].content).toContain("type.ts :: OrderCount")
          // A later native extension controls the final aggregate; the Hapsland ack
          // establishes an offer, and these mutations must never be called visibility.
          const final = {
            ...offer,
            entries: composition === "replaced" ? [] : offer.entries,
            continue: false,
            context: { canContinue: composition !== "final-refusal" },
            outcome: composition === "aborted" ? "aborted" : "completed"
          }
          if (composition === "aborted") await call("agent_before_settle", final)
          expect(await call("agent_before_settle", { ...final, outcome: "completed" })).toBeUndefined()
          await call("agent_settled", final)
          const oldRequests = readFileSync(capturePath, "utf8")
          expect(await call("tool_result", result)).toBeUndefined()
          expect(readFileSync(capturePath, "utf8")).toBe(oldRequests)
          const fresh = {
            ...before,
            toolCallId: "fresh-after-composition",
            input: {
              path: "type.ts",
              edits: [{ oldText: "type OrderCount = number", newText: "type FreshCount = number" }]
            }
          }
          await call("tool_call", fresh)
          writeFileSync(join(root, "type.ts"), "type FreshCount = number\n")
          const native = await call("tool_result", {
            ...result,
            ...fresh,
            details: {
              patch: "--- type.ts\n+++ type.ts\n@@ -1 +1 @@\n-type OrderCount = number\n+type FreshCount = number\n"
            }
          })
          if (native === undefined) await waitForAdvice()
          const settled = await call("agent_before_settle", {
            entries: [],
            continue: false,
            context: { canContinue: true },
            outcome: "completed"
          })
          const freshOffer = JSON.stringify(native ?? settled)
          expect(freshOffer).toContain("type.ts :: FreshCount")
          expect(freshOffer).not.toContain("OrderCount")
        }
      )
    }

    // Value/evidence alternatives are owned by the source composition and adapter tests.
    if (mode === "source") {
      it("reviews a whole declaration replacement spanning omitted context between native hunks despite an ambient foreign resident target", async () =>
        withForeignAmbientResidentTarget(process.env, async () => {
          const { root, capturePath, call, prepareResident } = fixture()
          await prepareResident()
          const oldText =
            'export type OrderCount = {\n  options: {\n    timeoutMs: 1000,\n    cache: true,\n    strict: true,\n    trace: false,\n    debug: false,\n    locale: "en",\n    region: "eu",\n    mode: "safe",\n    format: "json",\n    compress: true,\n    secure: true,\n    retries: 3,\n  };\n};\n'
          const newText =
            'export type OrderCount = {\n  options: {\n    timeoutMs: 2000,\n    cache: true,\n    strict: true,\n    trace: false,\n    debug: false,\n    locale: "en",\n    region: "eu",\n    mode: "safe",\n    format: "json",\n    compress: true,\n    secure: true,\n    retries: 5,\n  };\n};\n'
          const patch =
            '--- type.ts\n+++ type.ts\n@@ -1,7 +1,7 @@\n export type OrderCount = {\n   options: {\n-    timeoutMs: 1000,\n+    timeoutMs: 2000,\n     cache: true,\n     strict: true,\n     trace: false,\n     debug: false,\n@@ -10,7 +10,7 @@\n     mode: "safe",\n     format: "json",\n     compress: true,\n     secure: true,\n-    retries: 3,\n+    retries: 5,\n   };\n };\n'
          const edit = { ...before, input: { path: "type.ts", edits: [{ oldText, newText }] } }
          await call("tool_call", edit)
          writeFileSync(join(root, "type.ts"), newText)
          const native = await call("tool_result", { ...result, ...edit, details: { patch } })
          const finish = await call("agent_before_settle", {
            entries: [],
            continue: false,
            context: { canContinue: true },
            outcome: "completed"
          })
          expect(existsSync(capturePath)).toBe(true)
          expect(JSON.stringify(native ?? finish)).toContain("type.ts :: OrderCount")
        }))
    }
    it.each(mode === "source" ? [true, false] : [false])(
      "awaits a delayed review at finish with canContinue=%s",
      async (canContinue) => {
        const { root, capturePath, call, prepareResident, waitForWork } = fixture(true)
        await prepareResident()
        await call("tool_call", before)
        writeFileSync(join(root, "type.ts"), "type OrderCount = number\n")
        expect(await call("tool_result", result)).toBeUndefined()
        await waitForWork(1)
        const finishing = call("agent_before_settle", {
          entries: [{ type: "existing" }],
          continue: false,
          context: { canContinue },
          outcome: "completed"
        })
        writeFileSync(join(root, "backend.gate"), "release\n")
        const settled = await finishing
        expect(settled).toMatchObject({ continue: true })
        expect(settled.entries[0]).toEqual({ type: "existing" })
        expect(settled.entries[1].content).toContain("type.ts :: OrderCount")
        expect(existsSync(capturePath)).toBe(true)
      }
    )
    it("reviews the post-edit source and preserves native content, consuming a permit once", async () => {
      const { root, capturePath, call } = fixture()
      // No source exists at before-tool time; only the native tool creates the post-image.
      await call("tool_call", before)
      expect(existsSync(capturePath)).toBe(false)
      writeFileSync(join(root, "type.ts"), "type OrderCount = number\n")
      const output = await call("tool_result", result)
      const settled = await call("agent_before_settle", {
        entries: [],
        continue: false,
        context: { canContinue: true },
        outcome: "completed"
      })
      expect(existsSync(capturePath)).toBe(true)
      if (output !== undefined) {
        expect(output.content[0]).toEqual(result.content[0])
        expect(output.structuredContent).toEqual(result.structuredContent)
        expect(output.content[1]).toMatchObject({ type: "text" })
        expect(output.content[1].text).toContain("type.ts :: OrderCount")
      } else {
        expect(settled).toMatchObject({ continue: true })
        expect(settled.entries[0].content).toContain("type.ts :: OrderCount")
      }
      const requests = readFileSync(capturePath, "utf8")
      expect(await call("tool_result", result)).toBeUndefined()
      expect(readFileSync(capturePath, "utf8")).toBe(requests)
    })
    // Value/evidence alternatives are owned by the source composition and adapter tests.
    if (mode === "source") {
      it.each(["write", "bash"])("does not infer edit evidence for unsupported %s", async (toolName) => {
        const { root, capturePath, call } = fixture()
        const event = { ...before, toolName }
        await call("tool_call", event)
        writeFileSync(join(root, "type.ts"), "type OrderCount = number\n")
        expect(await call("tool_result", { ...result, ...event })).toBeUndefined()
        expect(existsSync(capturePath)).toBe(false)
      })
    }

    // Value/evidence alternatives are owned by the source composition and adapter tests.
    if (mode === "source") {
      it("refuses a successful result without a before-tool permit", async () => {
        const { root, capturePath, call } = fixture()
        writeFileSync(join(root, "type.ts"), "type OrderCount = number\n")
        expect(await call("tool_result", result)).toBeUndefined()
        expect(existsSync(capturePath)).toBe(false)
        const child = spawnSync(
          installedCommand[0]!,
          [...installedCommand.slice(1), ...piHookCommand.flags, "--controlled-reviewer"],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              REVIEW_STATE_PATH: join(root, "state"),
              REVIEW_RESIDENT_DIR: join(root, "runtime"),
              REVIEW_CONTROL_JSON: JSON.stringify({
                capturePath,
                answers: Object.fromEntries(
                  configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0.9 }])
                )
              })
            },
            input: JSON.stringify({
              host_version: "1.0.0",
              operation: "edit",
              cwd: root,
              session_id: "pi-boundary-session",
              tool_use_id: before.toolCallId,
              tool_name: "edit",
              input,
              details: result.details,
              isError: false
            })
          }
        )
        expect(child.status).toBe(0)
        expect(existsSync(capturePath)).toBe(false)
      })
    }

    // Value/evidence alternatives are owned by the source composition and adapter tests.
    if (mode === "source") {
      it.each(["identity", "arguments", "source", "failed", "unicode"])(
        "does not review %s mismatches",
        async (variant) => {
          const { root, capturePath, call } = fixture()
          await call("tool_call", before)
          writeFileSync(
            join(root, "type.ts"),
            variant === "source" ? "type Other = boolean\n" : "type OrderCount = number\n"
          )
          const event = {
            ...result,
            ...(variant === "identity" ? { toolCallId: "another-edit" } : {}),
            ...(variant === "arguments" ? { input: { ...input, path: "another.ts" } } : {}),
            ...(variant === "failed" ? { isError: true } : {}),
            ...(variant === "unicode"
              ? { details: { patch: result.details.patch.replace("OrderCount", "OrdérCount") } }
              : {})
          }
          expect(await call("tool_result", event)).toBeUndefined()
          expect(existsSync(capturePath)).toBe(false)
        }
      )
    }

    // Installed admitted epoch changes and composition cleanup cover lifecycle retirement.
    if (mode === "source") {
      it.each([
        { name: "session_before_switch", event: {} },
        { name: "session_shutdown", event: {} },
        { name: "agent_settled", event: {} }
      ])("retires pending permits on $name", async ({ name, event }) => {
        const { root, capturePath, call, prepareResident } = fixture()
        await prepareResident()
        await call("agent_start", {})
        await call("tool_call", before)
        await call(name, event)
        writeFileSync(join(root, "type.ts"), "type OrderCount = number\n")
        expect(await call("tool_result", result)).toBeUndefined()
        expect(existsSync(capturePath)).toBe(false)
      })
    }
  }
)
