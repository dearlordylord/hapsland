import { API } from "typescript/unstable/sync"
import { createVirtualFileSystem } from "typescript/unstable/fs"
import { resolve } from "node:path"

/** Compare parser syntax with the pinned compiler, without resolving project dependencies. */
export const compilerSyntaxErrors = (path: string, source: string) => {
  const file = resolve(".test-runs/syntax-corpus", path)
  const config = resolve(".test-runs/syntax-corpus/tsconfig.json")
  const api = new API({
    cwd: process.cwd(),
    fs: createVirtualFileSystem({
      [file]: source,
      [config]: JSON.stringify({ compilerOptions: { noLib: true, noResolve: true }, files: [file] })
    })
  })
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] })
    try {
      const project = snapshot.getProject(config)
      if (project === undefined) throw new Error("Compiler corpus project was not loaded")
      return project.program.getSyntacticDiagnostics(file)
    } finally {
      snapshot.dispose()
    }
  } finally {
    api.close()
  }
}
