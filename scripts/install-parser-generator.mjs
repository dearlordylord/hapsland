import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { mkdir, writeFile, rename, rm } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parserGeneratorMetadata, parserGeneratorPath, verifiedParserGenerator } from "./native-binding-source.mjs"

export async function installParserGenerator(root) {
  const profile = `${process.platform}-${process.arch}`
  const metadata = parserGeneratorMetadata(root, "vendor/tree-sitter-typescript/grammar.patch")
  const release = metadata.profiles[profile]
  if (!release) throw new Error(`Unsupported parser generator profile: ${profile}`)
  try {
    return verifiedParserGenerator(root, metadata, profile)
  } catch {
    // Provision only through this explicit command; ordinary builds stay offline.
  }
  const response = await fetch(
    `https://github.com/tree-sitter/tree-sitter/releases/download/v${metadata.generatorVersion}/${release.asset}`,
    { signal: AbortSignal.timeout(60000) }
  )
  if (!response.ok) throw new Error(`Parser generator download failed: HTTP ${response.status}`)
  const archive = Buffer.from(await response.arrayBuffer())
  if (createHash("sha256").update(archive).digest("hex") !== release.archiveSha256)
    throw new Error("Parser generator archive failed SHA256 verification")
  const binary = gunzipSync(archive)
  if (createHash("sha256").update(binary).digest("hex") !== release.binarySha256)
    throw new Error("Parser generator binary failed SHA256 verification")
  const output = parserGeneratorPath(root, metadata, profile)
  await mkdir(dirname(output), { recursive: true })
  const temporary = `${output}.${process.pid}.tmp`
  try {
    await writeFile(temporary, binary, { mode: 0o755 })
    await rename(temporary, output)
  } finally {
    await rm(temporary, { force: true })
  }
  return verifiedParserGenerator(root, metadata, profile)
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  console.log(await installParserGenerator(resolve(import.meta.dirname, "..")))
