import { activityRepositoryKey } from "./storage.ts"

export type ActivityRoot =
  | { readonly identity: "cwd" | "worktree"; readonly repositoryKey: string; readonly path: string }
  | { readonly identity: "unlisted"; readonly repositoryKey: string }

const identityRank: Record<ActivityRoot["identity"], number> = { cwd: 0, worktree: 1, unlisted: 2 }
const sortKey = (root: ActivityRoot) => (root.identity === "unlisted" ? root.repositoryKey : root.path)
const compareActivityRoots = (left: ActivityRoot, right: ActivityRoot): number =>
  identityRank[left.identity] - identityRank[right.identity] || sortKey(left).localeCompare(sortKey(right))

const namedRoot = (identity: "cwd" | "worktree", path: string): [string, ActivityRoot] => {
  const repositoryKey = activityRepositoryKey(path)
  return [repositoryKey, { identity, repositoryKey, path }]
}

export const namedActivityRoots = <T extends object>(
  byRepositoryKey: ReadonlyMap<string, T>,
  root: string,
  worktrees: ReadonlyArray<string> = []
): ReadonlyArray<ActivityRoot & T> => {
  const named = new Map([...worktrees.map((path) => namedRoot("worktree", path)), namedRoot("cwd", root)])
  return [...byRepositoryKey]
    .map(([repositoryKey, value]): ActivityRoot & T => ({
      ...value,
      ...(named.get(repositoryKey) ?? { identity: "unlisted", repositoryKey })
    }))
    .sort(compareActivityRoots)
}

const rootLabel = (root: ActivityRoot): string => {
  if (root.identity === "unlisted") return `root unlisted ${root.repositoryKey.slice(0, 12)}`
  return `root ${root.path}${root.identity === "cwd" ? " (cwd)" : ""}`
}

export const perRootLines = <R extends ActivityRoot>(
  roots: ReadonlyArray<R>,
  text: (root: R) => string
): ReadonlyArray<string> =>
  roots.some((root) => root.identity !== "cwd") ? roots.map((root) => `${rootLabel(root)}: ${text(root)}`) : []
