import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { execFileSync, spawnSync } from "../scripts/test-harness/process.mjs"
import { bunExecutable } from "@hapsland/runtime-environment/runtime/bun-runtime"
import { inspectTypeScriptSyntax } from "@hapsland/source-analysis/direct-event/languages/native-parser"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it("lists malformed syntax by shape through the local CLI without rules or classifier requests", () => {
  const root = mkdtempSync(join(tmpdir(), "hapsland-syntax-scan-"))
  roots.push(root)
  execFileSync("git", ["init", "--quiet", root])
  const source = 'type Broken = import("./private-literal").Remote<;\nexport function sound() { return 1 }\n'
  const expected = inspectTypeScriptSyntax("gap.ts", source)
  expect(expected.length).toBeGreaterThan(0)
  const validSource = 'type Selected = (typeof import("./private-literal").value)[number]\n'
  expect(inspectTypeScriptSyntax("valid.ts", validSource)).toEqual([])
  writeFileSync(join(root, "valid.ts"), validSource)
  writeFileSync(join(root, "gap.ts"), source)
  writeFileSync(join(root, "sound.tsx"), "export const sound = <div />\n")
  writeFileSync(join(root, "module.mts"), "export const count = 1\n")
  writeFileSync(join(root, "common.cts"), "export const count = 1\n")
  writeFileSync(join(root, ".gitignore"), "ignored.ts\n")
  writeFileSync(join(root, "ignored.ts"), source)
  const capturePath = join(root, "backend-calls")
  const child = spawnSync(bunExecutable(), ["packages/cli-entry/src/cli.ts", "syntax-scan", "--cwd", root], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      REVIEW_CONTROL_JSON: JSON.stringify({ capturePath }),
      REVIEW_USER_CONFIG_PATH: join(root, "missing-config.jsonc")
    }
  })
  expect(child.status, child.stderr).toBe(0)
  const output = JSON.parse(child.stdout)
  expect(output).toMatchObject({ operation: "syntax-scan", scannedFiles: 5, errors: expected.length, unavailable: [] })
  expect(output.groups.flatMap((group: { records: unknown[] }) => group.records)).toEqual(expected)
  expect(output.groups[0].shape).toBe(expected[0]!.shape.join(" > "))
  expect(child.stdout).not.toContain("private-literal")
  expect(child.stdout).not.toContain("return 1")
  expect(existsSync(capturePath)).toBe(false)
  expect(existsSync(join(root, "runtime"))).toBe(false)
})
