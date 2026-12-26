import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve, dirname } from "node:path"
import { nativeInputRecipe, patchedParserDirectory, retainNativeInputBundle } from "./native-input-bundle.mjs"
import { nativeTaskPlans, observeNativeTaskInputs } from "./native-task-inputs.mjs"
import {
  parserGeneratorPath,
  verifiedParserGenerator,
  buildDeclaredParserSources,
  patchParserSources
} from "./native-binding-source.mjs"

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")
const write = (root, path, value) => {
  const file = resolve(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, value)
  return file
}
const binding = (profile) => {
  const bytes = Buffer.alloc(24)
  if (profile === "linux-arm64") {
    bytes.write("7f454c46", 0, "hex")
    bytes.writeUInt16LE(183, 18)
  } else {
    bytes.write("cffaedfe", 0, "hex")
    bytes.writeUInt32LE(0x0100000c, 4)
  }
  return bytes
}

test("patched parser refuses upstream binaries and binds generated output to grammar and generator", async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "hapsland-patched-parser-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const host = `${process.platform}-${process.arch}`
  const producer = {
    kind: "package-binding",
    package: "parser-fixture",
    sourcePatch: "vendor/parser/grammar.patch",
    localBuild: "build/Release/parser.node",
    publishedPrebuild: "prebuilds/{profile}/parser.node",
    profiles: { "linux-arm64": { sourceBuild: true }, "darwin-arm64": { sourceBuild: true } }
  }
  const manifest = {
    name: "@hapsland/fixture",
    dependencies: { "parser-fixture": "1.0.0" },
    hapsland: {
      domain: "fixture",
      nativeAssets: [{ source: "src/loader.ts", path: "native/prebuilt/{profile}/parser.node", producer }]
    }
  }
  const node = { path: resolve(root, "packages/fixture"), manifest }
  const graph = { packages: new Map([[manifest.name, node]]), release: {} }
  write(root, "packages/fixture/package.json", JSON.stringify(manifest))
  write(root, "node_modules/parser-fixture/package.json", JSON.stringify({ name: "parser-fixture", version: "1.0.0" }))
  write(root, "node_modules/node-addon-api/package.json", JSON.stringify({ name: "node-addon-api", version: "8.0.0" }))
  write(root, "node_modules/node-addon-api/napi.h", "headers")
  write(root, "node_modules/parser-fixture/build/Release/parser.node", binding(host))
  for (const profile of Object.keys(producer.profiles))
    write(root, `node_modules/parser-fixture/prebuilds/${profile}/parser.node`, binding(profile))
  write(root, "bun.lock", "locked")
  write(root, producer.sourcePatch, "grammar patch")
  const generator = { generatorVersion: "0.24.7", grammarDependencies: ["grammar-fixture"] }
  write(
    root,
    "node_modules/grammar-fixture/package.json",
    JSON.stringify({ name: "grammar-fixture", version: "1.0.0" })
  )
  write(root, "node_modules/grammar-fixture/grammar.js", "upstream grammar")
  write(root, "vendor/parser/generator.json", JSON.stringify(generator))
  cpSync(resolve(import.meta.dirname), resolve(root, "scripts"), {
    recursive: true,
    filter: (path) => !path.includes("node_modules") && !path.includes("test-support")
  })
  for (const profile of Object.keys(producer.profiles)) {
    const plans = nativeTaskPlans(root, graph, profile)
    await assert.rejects(observeNativeTaskInputs(root, graph, plans[0]), /Missing, stale or corrupt/)
  }
  const plans = nativeTaskPlans(root, graph, host)
  const recipe = nativeInputRecipe(root, plans, host)
  const directory = patchedParserDirectory(root, recipe, producer.package)
  write(directory, producer.localBuild, binding(host))
  write(directory, "typescript/src/parser.c", "generated")
  write(
    directory,
    ".parser-source-receipt.json",
    JSON.stringify({
      recipe: recipe.digest,
      outputSha256: hash(binding(host)),
      generated: [{ path: "typescript/src/parser.c", sha256: hash("generated") }]
    })
  )
  const accepted = await observeNativeTaskInputs(root, graph, plans[0])
  assert.equal(accepted.assets[0].input.selected.requested, resolve(directory, producer.localBuild))
  write(directory, "typescript/src/parser.c", "changed generated source")
  await assert.rejects(observeNativeTaskInputs(root, graph, plans[0]), /generated source changed/)
  write(directory, "typescript/src/parser.c", "generated")
  write(root, producer.sourcePatch, "changed grammar patch")
  assert.notEqual(nativeInputRecipe(root, plans, host).digest, recipe.digest)
  await assert.rejects(observeNativeTaskInputs(root, graph, plans[0]), /Missing, stale or corrupt/)
  write(root, producer.sourcePatch, "grammar patch")
  write(root, "vendor/parser/generator.json", JSON.stringify({ generatorVersion: "changed" }))
  assert.notEqual(nativeInputRecipe(root, plans, host).digest, recipe.digest)
  await assert.rejects(observeNativeTaskInputs(root, graph, plans[0]), /Missing, stale or corrupt/)
  write(root, "vendor/parser/generator.json", JSON.stringify(generator))
  write(root, "node_modules/grammar-fixture/grammar.js", "changed dependency grammar")
  assert.notEqual(nativeInputRecipe(root, plans, host).digest, recipe.digest)
  await assert.rejects(observeNativeTaskInputs(root, graph, plans[0]), /Missing, stale or corrupt/)
  write(root, "node_modules/grammar-fixture/grammar.js", "upstream grammar")
  rmSync(directory, { recursive: true, force: true })
  const supplied = write(root, "supplier.node", binding(host))
  retainNativeInputBundle(root, recipe, [supplied])
  await buildDeclaredParserSources(root, plans, host, {}, { patchedOnly: true })
  const retained = await observeNativeTaskInputs(root, graph, plans[0])
  assert.equal(retained.assets[0].input.recipe.digest, recipe.digest)
})

test("parser source generation accepts only the pinned binary bytes", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "hapsland-generator-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = `${process.platform}-${process.arch}`
  const metadata = { generatorVersion: "0.24.7", profiles: { [profile]: { binarySha256: hash("pinned generator") } } }
  const binary = parserGeneratorPath(root, metadata, profile)
  write(root, binary, "pinned generator")
  assert.equal(verifiedParserGenerator(root, metadata, profile), binary)
  writeFileSync(binary, "other generator")
  assert.throws(() => verifiedParserGenerator(root, metadata, profile), /failed SHA256/)
})

test("grammar patch applies inside ignored build staging rather than silently skipping it", async (t) => {
  const root = process.cwd()
  mkdirSync(resolve(root, ".test-runs"), { recursive: true })
  const staging = mkdtempSync(resolve(root, ".test-runs/parser-patch-regression-"))
  t.after(() => rmSync(staging, { recursive: true, force: true }))
  const patch = write(
    staging,
    "change.patch",
    [
      "diff --git a/grammar.js b/grammar.js",
      "--- a/grammar.js",
      "+++ b/grammar.js",
      "@@ -1 +1 @@",
      "-upstream grammar",
      "+patched grammar",
      ""
    ].join("\n")
  )
  write(staging, "grammar.js", "upstream grammar\n")
  const metadata = { grammarFile: "grammar.js", patchedGrammarSha256: hash("patched grammar\n") }
  await patchParserSources(root, staging, patch, metadata, process.env)
  write(staging, "grammar.js", "upstream grammar\n")
  await assert.rejects(
    patchParserSources(root, staging, patch, { ...metadata, patchedGrammarSha256: hash("wrong grammar") }, process.env),
    /does not match its pinned source digest/
  )
})
