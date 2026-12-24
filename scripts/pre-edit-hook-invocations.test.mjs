import test from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"

const scripts = import.meta.dirname
const invokesBeforeEditHook = /--composed-before-edit-hook|'--composed-'\+kind\+'-hook'/
const carriesHostTimeout = /preEditHostTimeoutFlag\(|--pre-edit-host-timeout-ms=/

const harnessSources = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : harnessSources(path)
    return /\.m?js$/.test(entry.name) && !/\.test\.m?js$/.test(entry.name) ? [path] : []
  })

test("every script that builds a pre-edit hook command passes the host timeout", () => {
  const missing = harnessSources(scripts)
    .filter((path) => {
      const source = readFileSync(path, "utf8")
      return invokesBeforeEditHook.test(source) && !carriesHostTimeout.test(source)
    })
    .map((path) => relative(scripts, path))
  assert.deepEqual(missing, [], "a pre-edit hook without --pre-edit-host-timeout-ms never registers its edit")
})
