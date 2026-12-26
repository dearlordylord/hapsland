import { createRequire } from "node:module"
import { dirname, resolve, basename } from "node:path"
import { readFileSync, cpSync, mkdirSync, rmSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { runBuildProcess } from "./build-process.mjs"
import { validateNativeBinary } from "./native-task-receipt.mjs"
import {
  nativeInputRecipe,
  nativeInputDirectory,
  readNativeInputBundle,
  patchedParserDirectory,
  patchedParserBinding
} from "./native-input-bundle.mjs"

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
export const parserGeneratorMetadata = (root, patch) =>
  JSON.parse(readFileSync(resolve(root, dirname(patch), "generator.json"), "utf8"))
export const parserGeneratorPath = (root, metadata, profile = `${process.platform}-${process.arch}`) =>
  resolve(root, ".tools/tree-sitter", metadata.generatorVersion, profile, "tree-sitter")
export function verifiedParserGenerator(root, metadata, profile) {
  const binary = parserGeneratorPath(root, metadata, profile)
  let bytes
  try {
    bytes = readFileSync(binary)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    throw new Error("Missing pinned parser generator; run node scripts/install-parser-generator.mjs")
  }
  if (sha256(bytes) !== metadata.profiles[profile]?.binarySha256)
    throw new Error("Parser generator failed SHA256 verification; run node scripts/install-parser-generator.mjs")
  return binary
}

export async function patchParserSources(root, staging, patch, metadata, environment) {
  await runBuildProcess(
    "git",
    ["apply", "--no-index", "--unsafe-paths", `--directory=${staging}`, resolve(root, patch)],
    { cwd: root, env: environment, timeout: 5000 }
  )
  if (sha256(readFileSync(resolve(staging, metadata.grammarFile))) !== metadata.patchedGrammarSha256)
    throw new Error("Patched grammar does not match its pinned source digest")
}

async function buildPatchedParser(root, plans, asset, profile, environment, packageDirectory) {
  const recipe = nativeInputRecipe(root, plans, profile)
  if (patchedParserBinding(root, recipe, asset.producer)) return
  if (profile !== `${process.platform}-${process.arch}` || process.version !== `v${recipe.node}`)
    throw new Error(`Patched parser production requires ${profile} and Node ${recipe.node}`)
  const metadata = parserGeneratorMetadata(root, asset.producer.sourcePatch)
  const packageMetadata = JSON.parse(readFileSync(resolve(packageDirectory, "package.json"), "utf8"))
  if (packageMetadata.name !== metadata.package || packageMetadata.version !== metadata.version)
    throw new Error("Parser grammar patch does not match the installed package")
  if (sha256(readFileSync(resolve(root, asset.producer.sourcePatch))) !== metadata.grammarPatchSha256)
    throw new Error("Parser grammar patch failed SHA256 verification")
  const generator = verifiedParserGenerator(root, metadata, profile)
  const version = await runBuildProcess(generator, ["--version"], {
    cwd: root,
    env: environment,
    stdio: "pipe",
    timeout: 5000
  })
  if (!version.stdout.startsWith(`tree-sitter ${metadata.generatorVersion} `))
    throw new Error("Parser generator version disagrees with its pinned metadata")
  const target = patchedParserDirectory(root, recipe, asset.producer.package)
  mkdirSync(dirname(target), { recursive: true })
  const staging = mkdtempSync(resolve(dirname(target), ".parser-source-"))
  let preserve = false
  try {
    cpSync(packageDirectory, staging, {
      recursive: true,
      filter: (path) => !["build", "prebuilds", "node_modules", "node-addon-api"].includes(basename(path))
    })
    const require = createRequire(resolve(packageDirectory, "package.json"))
    for (const name of ["node-addon-api", ...(metadata.grammarDependencies ?? [])]) {
      const selected = dirname(require.resolve(`${name}/package.json`))
      const link = resolve(staging, "node_modules", name)
      mkdirSync(dirname(link), { recursive: true })
      if (name === "node-addon-api") cpSync(selected, link, { recursive: true })
      else symlinkSync(selected, link, "dir")
    }
    await patchParserSources(root, staging, asset.producer.sourcePatch, metadata, environment)
    for (const dialect of ["typescript", "tsx"])
      await runBuildProcess(generator, ["generate"], {
        cwd: resolve(staging, dialect),
        env: environment,
        timeout: 60000
      })
    await compileBinding(staging, environment)
    const output = resolve(staging, asset.producer.localBuild)
    validateNativeBinary(output, profile)
    writeFileSync(
      resolve(staging, ".parser-source-receipt.json"),
      JSON.stringify({
        recipe: recipe.digest,
        outputSha256: sha256(readFileSync(output)),
        generated: ["typescript", "tsx"].map((dialect) => ({
          path: `${dialect}/src/parser.c`,
          sha256: sha256(readFileSync(resolve(staging, dialect, "src/parser.c")))
        }))
      })
    )
    rmSync(target, { recursive: true, force: true })
    renameSync(staging, target)
  } catch (error) {
    preserve = error.groupUnresolved === true
    throw error
  } finally {
    if (!preserve) rmSync(staging, { recursive: true, force: true })
  }
}
async function compileBinding(directory, environment) {
  const sdk = resolve(dirname(process.execPath), "..")
  const gyp = resolve(sdk, "lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js")
  readFileSync(resolve(sdk, "include/node/node_api.h"))
  await runBuildProcess(process.execPath, [gyp, "rebuild", `--nodedir=${sdk}`], {
    cwd: directory,
    env: environment,
    timeout: 120000
  })
}

export async function buildDeclaredParserSources(root, plans, profile, environment, { patchedOnly = false } = {}) {
  for (const plan of plans)
    for (const { asset } of plan.assets) {
      if (asset.producer.kind !== "package-binding" || asset.producer.profiles[profile].sourceBuild !== true) continue
      const require = createRequire(resolve(plan.node.path, "package.json"))
      const directory = dirname(require.resolve(`${asset.producer.package}/package.json`))
      if (asset.producer.sourcePatch) {
        if (patchedOnly) {
          const recipe = nativeInputRecipe(root, plans, profile)
          try {
            readNativeInputBundle(nativeInputDirectory(root, recipe), recipe)
            continue
          } catch (error) {
            if (error.code !== "ENOENT") throw error
          }
        }
        await buildPatchedParser(root, plans, asset, profile, environment, directory)
      } else if (!patchedOnly) {
        await compileBinding(directory, environment)
        validateNativeBinary(resolve(directory, asset.producer.localBuild), profile)
      }
    }
}
