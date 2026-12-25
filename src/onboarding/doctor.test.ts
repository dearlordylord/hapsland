import { bunExecutable } from "@hapsland/runtime-environment/runtime/bun-runtime"
import { createInstallationPackageFixture } from "@hapsland/build-tooling/test-support/installation-package"
import { ConfigProvider, Effect } from "effect"
import { it as effectIt } from "@effect/vitest"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync, spawnSync } from "../../scripts/test-harness/process.mjs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  installCodexIntegration,
  previewCodexInstallation,
  previewCodexUpdate,
  updateCodexIntegration
} from "@hapsland/administration/onboarding/codex-installation"
import { canonicalJson } from "@hapsland/administration/onboarding/hook-reconciliation"
import { createHash } from "node:crypto"
import { diagnoseInstalledIntegration, type DoctorCheck } from "@hapsland/administration/onboarding/doctor"

const runDoctor = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))))
  )

const roots: Array<string> = []
const previousEnvironment = new Map<string, string | undefined>()
const setEnvironment = (name: string, value: string) => {
  if (!previousEnvironment.has(name)) previousEnvironment.set(name, process.env[name])
  process.env[name] = value
}
const readyCheck = (stage: string): DoctorCheck => ({ stage, status: "ready", observed: "fixture" })

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  for (const [name, value] of previousEnvironment) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  previousEnvironment.clear()
})

describe("offline installed integration doctor", () => {
  effectIt.effect("doctor honors the caller provider and sanitizes configuration source failures", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "doctor-provider-"))
      roots.push(root)
      const options = {
        installation: { codexHome: root, codexExecutable: bunExecutable() },
        repository: readyCheck("file-selection"),
        credential: readyCheck("credential-accessibility")
      }
      const empty = yield* diagnoseInstalledIntegration(options).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ REVIEW_RESIDENT_DIR: "" }, { preserveEmptyStrings: true }))
        ),
        Effect.result
      )
      expect(empty).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ResidentEndpointError", operation: "resolveConfiguration" }
      })
      const privateDetail = "synthetic-private-doctor-configuration"
      const unavailable = yield* diagnoseInstalledIntegration(options).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.make(() => Effect.fail(new ConfigProvider.SourceError({ message: privateDetail })))
          )
        ),
        Effect.result
      )
      expect(unavailable).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "CodexInstallationError", reason: "Codex installation configuration is invalid" }
      })
      expect(JSON.stringify(unavailable)).not.toContain(privateDetail)
    })
  )

  it("asks for a Codex update when installed PreToolUse hooks predate the current hook catalog", async () => {
    const root = mkdtempSync(join(tmpdir(), "doctor-catalog-"))
    roots.push(root)
    const codexHome = join(root, "codex home")
    const fakeCodex = join(root, "codex")
    writeFileSync(
      fakeCodex,
      "#!/bin/sh\nif [ \"$1\" = features ]; then printf 'hooks stable true\\n'; exit 0; fi\nprintf 'codex-cli 0.155.1\\n'\n",
      { mode: 0o700 }
    )
    chmodSync(fakeCodex, 0o700)
    setEnvironment("REVIEW_INSTALL_RUNTIME", bunExecutable())
    setEnvironment("REVIEW_INSTALL_ENTRYPOINT", createInstallationPackageFixture(root))
    setEnvironment("REVIEW_RESIDENT_DIR", join(root, "runtime"))
    const request = { codexHome, codexExecutable: fakeCodex }
    const approve = (proposal: unknown) => {
      const digest = (proposal as { proposal?: { digest?: string } }).proposal?.digest
      if (digest === undefined) throw new Error("preview omitted its digest")
      return digest
    }
    await runDoctor(
      installCodexIntegration({
        ...request,
        proposalDigest: approve(await runDoctor(previewCodexInstallation(request)))
      })
    )
    const hookDefinitions = async () => {
      const result = await runDoctor(
        diagnoseInstalledIntegration({
          installation: request,
          repository: readyCheck("file-selection"),
          credential: readyCheck("credential-accessibility")
        })
      )
      return { result, check: result.checks.find((check) => check.stage === "hook-definitions") }
    }
    expect((await hookDefinitions()).check).toMatchObject({ status: "ready" })
    const installedCodex = readFileSync(fakeCodex, "utf8")
    writeFileSync(fakeCodex, installedCodex.replace("codex-cli 0.155.1", "codex-cli 0.160.0"), { mode: 0o700 })
    expect((await hookDefinitions()).check).toMatchObject({ status: "ready" })
    writeFileSync(fakeCodex, installedCodex, { mode: 0o700 })
    const hooksPath = join(codexHome, "hooks.json")
    const hooks = JSON.parse(readFileSync(hooksPath, "utf8"))
    const recordPath = join(codexHome, ".hapsland", "installation-v1.json")
    const record = JSON.parse(readFileSync(recordPath, "utf8"))
    for (const [event, fingerprint, previousFlag] of [
      ["PreToolUse", "preToolUse", " --pre-edit-host-timeout-ms=$1"],
      ["Stop", "stop", ""]
    ] as const) {
      const group = hooks.hooks[event][0]
      group.hooks[0].command = group.hooks[0].command.replace(/ --host-timeout-ms=(\d+)/, previousFlag)
      record.hookGroups[event] = group
      record.composedFingerprints[fingerprint] = createHash("sha256")
        .update(`installation-v1:hook\0${canonicalJson(group)}`)
        .digest("hex")
    }
    writeFileSync(hooksPath, JSON.stringify(hooks))
    writeFileSync(recordPath, JSON.stringify(record))

    const outdated = await hookDefinitions()
    expect(outdated.result.status).toBe("not-ready")
    expect(outdated.result.checks.find((check) => check.stage === "configuration-ownership")?.status).toBe("ready")
    expect(outdated.check).toEqual({
      stage: "hook-definitions",
      status: "missing",
      observed: "installed PreToolUse, Stop hooks predate this package",
      action: "run hapsland update codex, then restart Codex"
    })
    expect(outdated.result.nextSteps).toContainEqual({
      stage: "hook-definitions",
      action: "run hapsland update codex, then restart Codex"
    })
    await runDoctor(
      updateCodexIntegration({ ...request, proposalDigest: approve(await runDoctor(previewCodexUpdate(request))) })
    )
    expect((await hookDefinitions()).check).toMatchObject({ status: "ready" })
  })

  it("diagnoses exact ownership and drift without mutations, provider calls, or secret disclosure", async () => {
    const root = mkdtempSync(join(tmpdir(), "doctor-"))
    roots.push(root)
    const codexHome = join(root, "codex home")
    const runtime = join(root, "runtime")
    const fakeCodex = join(root, "codex")
    writeFileSync(
      fakeCodex,
      "#!/bin/sh\nif [ \"$1\" = features ]; then printf 'hooks stable true\\n'; exit 0; fi\nprintf 'codex-cli 0.155.1\\n'\n",
      { mode: 0o700 }
    )
    chmodSync(fakeCodex, 0o700)
    setEnvironment("REVIEW_INSTALL_RUNTIME", bunExecutable())
    setEnvironment("REVIEW_INSTALL_ENTRYPOINT", createInstallationPackageFixture(root))
    setEnvironment("REVIEW_RESIDENT_DIR", runtime)

    const request = { codexHome, codexExecutable: fakeCodex }
    const preview = (await runDoctor(previewCodexInstallation(request))) as { proposal?: { digest?: string } }
    expect(preview.proposal?.digest).toBeTypeOf("string")
    const proposalDigest = preview.proposal?.digest
    if (proposalDigest === undefined) throw new Error("installation preview omitted its digest")
    const installed = await runDoctor(installCodexIntegration({ ...request, proposalDigest }))
    expect(installed).toMatchObject({ status: "installed" })
    const configBefore = readFileSync(join(codexHome, "config.toml"), "utf8")
    const hooksBefore = readFileSync(join(codexHome, "hooks.json"), "utf8")
    const secret = "doctor-secret-must-not-appear"
    execFileSync("git", ["init", "--quiet", "--initial-branch=master", root])
    const publicDoctor = spawnSync(bunExecutable(), ["--no-env-file", "packages/cli-entry/src/cli.ts", "--doctor"], {
      cwd: process.cwd(),
      input: JSON.stringify({ version: 1, operation: "doctor", cwd: root, ...request }),
      encoding: "utf8",
      env: { ...process.env, TYPESAFE_API_KEY: secret }
    })
    expect(publicDoctor.status).toBe(0)
    const publicResult = JSON.parse(publicDoctor.stdout) as { checks: Array<DoctorCheck> }
    expect(publicResult.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "credential-accessibility",
          status: "ready",
          observed: {
            inspectedContext: "doctor-process",
            configuredEnvironmentVariable: "TYPESAFE_API_KEY",
            doctorProcessEnvironment: "present",
            actualHookAccessibility: "requires-host-environment-verification",
            savedCredentialAccessibility: "not-selected-environment-precedence",
            selectedSource: "environment"
          }
        })
      ])
    )
    expect(publicDoctor.stdout).not.toContain(secret)
    const credentialHelper = join(root, "interaction-required-helper.mjs")
    writeFileSync(
      credentialHelper,
      `#!/usr/bin/env node
if (process.argv[2] === "get") console.log('{"version":1,"status":"interaction-required"}');
else console.log('{"version":1,"status":"available"}');
`,
      { mode: 0o700 }
    )
    const savedCredentialDoctor = spawnSync(
      bunExecutable(),
      ["--no-env-file", "packages/cli-entry/src/cli.ts", "--doctor"],
      {
        cwd: process.cwd(),
        input: JSON.stringify({ version: 1, operation: "doctor", cwd: root, ...request }),
        encoding: "utf8",
        env: {
          ...process.env,
          TYPESAFE_API_KEY: undefined,
          XDG_CONFIG_HOME: join(root, "config"),
          REVIEW_USER_CONFIG_PATH: join(root, "user.jsonc"),
          REVIEW_CREDENTIAL_HELPER: credentialHelper,
          REVIEW_CREDENTIAL_STATE_PATH: join(root, "credential-state.json")
        }
      }
    )
    const savedCredentialResult = JSON.parse(savedCredentialDoctor.stdout) as { checks: Array<DoctorCheck> }
    expect(savedCredentialResult.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "credential-accessibility",
          status: "missing",
          observed: expect.objectContaining({
            selectedSource: "saved",
            savedCredentialAccessibility: "interaction-required",
            actualHookAccessibility: "unavailable"
          }),
          action: expect.stringContaining("background hooks never prompt")
        })
      ])
    )
    const result = await runDoctor(
      diagnoseInstalledIntegration({
        installation: request,
        repository: readyCheck("file-selection"),
        credential: {
          stage: "credential-accessibility",
          status: "ready",
          observed: { source: "environment", accessible: true }
        }
      })
    )
    expect(result).toMatchObject({
      operation: "doctor",
      status: "unknown",
      offline: true,
      readOnly: true,
      providerCalls: 0,
      checks: expect.arrayContaining([
        expect.objectContaining({ stage: "package", status: "ready" }),
        expect.objectContaining({ stage: "parser", status: "ready" }),
        expect.objectContaining({ stage: "runtime", status: "ready" }),
        expect.objectContaining({ stage: "host", status: "ready" }),
        expect.objectContaining({ stage: "configuration-ownership", status: "ready" }),
        expect.objectContaining({ stage: "resident", status: "unknown" }),
        expect.objectContaining({ stage: "host-trust", status: "unknown" }),
        expect.objectContaining({ stage: "credential-accessibility", status: "ready" }),
        expect.objectContaining({ stage: "file-selection", status: "ready" })
      ])
    })
    expect(result.nextSteps.map((step) => step.stage)).toEqual(expect.arrayContaining(["resident", "host-trust"]))
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe(configBefore)
    expect(readFileSync(join(codexHome, "hooks.json"), "utf8")).toBe(hooksBefore)

    const hookPath = process.env.REVIEW_INSTALL_ENTRYPOINT!
    const hookBytes = readFileSync(hookPath)
    rmSync(hookPath)
    try {
      const missingHook = await runDoctor(
        diagnoseInstalledIntegration({
          installation: request,
          repository: readyCheck("file-selection"),
          credential: readyCheck("credential-accessibility")
        })
      )
      expect(missingHook.status).toBe("not-ready")
      expect(missingHook.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: "runtime",
            status: "unsupported",
            action: expect.stringContaining(hookPath)
          })
        ])
      )
      expect(missingHook.nextSteps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: "runtime", action: expect.stringContaining("reinstall") })
        ])
      )
      expect(readFileSync(join(codexHome, "hooks.json"), "utf8")).toBe(hooksBefore)
    } finally {
      writeFileSync(hookPath, hookBytes)
    }

    const hooks = JSON.parse(hooksBefore) as { hooks: { PostToolUse: Array<unknown> } }
    hooks.hooks.PostToolUse.push(hooks.hooks.PostToolUse[0])
    writeFileSync(join(codexHome, "hooks.json"), `${JSON.stringify(hooks)}\n`)
    const drift = await runDoctor(
      diagnoseInstalledIntegration({
        installation: request,
        repository: readyCheck("file-selection"),
        credential: readyCheck("credential-accessibility")
      })
    )
    expect(drift).toMatchObject({
      status: "not-ready",
      checks: expect.arrayContaining([
        expect.objectContaining({ stage: "configuration-ownership", status: "conflict" })
      ])
    })
    const unsupportedWithDrift = await runDoctor(
      diagnoseInstalledIntegration({
        installation: { ...request, codexExecutable: "/bin/true" },
        repository: readyCheck("file-selection"),
        credential: readyCheck("credential-accessibility")
      })
    )
    expect(unsupportedWithDrift).toMatchObject({
      checks: expect.arrayContaining([
        expect.objectContaining({ stage: "host", status: "unsupported" }),
        expect.objectContaining({ stage: "configuration-ownership", status: "conflict" })
      ])
    })
  })
})

const hostVersionScripts = {
  claude: "#!/bin/sh\nprintf '2.1.357 (Claude Code)\\n'\n",
  codex:
    "#!/bin/sh\nif [ \"$1\" = features ]; then printf 'hooks stable true\\n'; exit 0; fi\nprintf 'codex-cli 0.155.1\\n'\n",
  pi: "#!/bin/sh\nprintf '0.70.2\\n'\n"
} as const

describe("configured rule files", () => {
  it.each(["claude", "codex", "pi"] as const)("%s doctor names each one it cannot read", (host) => {
    const root = mkdtempSync(join(tmpdir(), "doctor-rules-"))
    roots.push(root)
    const repository = join(root, "repository")
    execFileSync("git", ["init", "--quiet", "--initial-branch=master", repository])
    const home = join(root, "home")
    const defaults = join(home, ".config", "hapsland", "rules", "defaults")
    mkdirSync(defaults, { recursive: true })
    const missing = join(defaults, "split_correlations.json")
    const unreadable = join(defaults, "absence_confusion.json")
    mkdirSync(unreadable)
    writeFileSync(
      join(home, ".config", "hapsland", "config.jsonc"),
      JSON.stringify({ version: 1, rules: [missing, unreadable] })
    )
    const executable = join(root, host)
    writeFileSync(executable, hostVersionScripts[host], { mode: 0o700 })
    const doctor = spawnSync(bunExecutable(), ["--no-env-file", "packages/cli-entry/src/cli.ts", "--doctor"], {
      cwd: process.cwd(),
      input: JSON.stringify({
        version: 1,
        operation: "doctor",
        cwd: repository,
        host,
        [`${host}Home`]: join(root, `${host}-home`),
        [`${host}Executable`]: executable
      }),
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: undefined,
        XDG_STATE_HOME: undefined,
        REVIEW_USER_CONFIG_PATH: undefined,
        CLAUDE_CONFIG_DIR: undefined,
        REVIEW_RESIDENT_DIR: join(root, "runtime"),
        REVIEW_INSTALL_RUNTIME: bunExecutable(),
        REVIEW_INSTALL_ENTRYPOINT: createInstallationPackageFixture(root)
      }
    })
    expect(doctor.status, doctor.stderr).toBe(0)
    const result = JSON.parse(doctor.stdout) as { status: string; checks: Array<DoctorCheck> }
    expect(result.status).toBe("not-ready")
    const ruleFiles = result.checks.find((check) => check.stage === "rule-files")
    expect(ruleFiles).toMatchObject({ status: "missing", action: expect.stringContaining("restore") })
    expect(ruleFiles?.observed).toEqual(expect.stringContaining(`rule file missing: ${missing}`))
    expect(ruleFiles?.observed).toEqual(expect.stringContaining(`rule file unreadable: ${unreadable}`))
  })
})
