// Yuri IDE: pure helpers for the Changes panel and the shared-folder warning.

import type { IdeGitBranches, IdeGitFile, IdeGitStatus, IdeScript, IdeSession, IdeState } from './ide-types'

/** Staged and working-tree lists; a file staged and then edited again is in both. */
export function splitChanges(files: IdeGitFile[]): { staged: IdeGitFile[]; changes: IdeGitFile[] } {
  return {
    staged: files.filter((x) => x.staged),
    changes: files.filter((x) => x.untracked || (x.worktree !== null && x.worktree !== ' ')),
  }
}

/** The one-letter badge: U untracked, A added, D deleted, R renamed, ! conflicted, else M. */
export function statusLetter(x: IdeGitFile, staged: boolean): 'M' | 'A' | 'D' | 'R' | 'U' | '!' {
  if (x.untracked) return 'U'
  if (x.index === 'U' || x.worktree === 'U' || (x.index === 'A' && x.worktree === 'A') || (x.index === 'D' && x.worktree === 'D')) return '!'
  const c = staged ? x.index : x.worktree
  return c === 'A' ? 'A' : c === 'D' ? 'D' : c === 'R' || c === 'C' ? 'R' : 'M'
}

const norm = (p: string) => p.replace(/\/+$/, '')

/** Sessions working in `cwd` right now: not archived, and their process has not ended. */
export function liveSessionsIn(state: IdeState, exited: Record<string, number | null>, cwd: string): IdeSession[] {
  return state.sessions.filter((s) => s.archivedAt === null && !(s.id in exited) && norm(s.cwd) === norm(cwd))
}

/** A branch-safe worktree name from `base` that is not taken yet (`name`, `name-2`, …). */
export function worktreeName(base: string, taken: string[]): string {
  const slug = base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 50) || 'work'
  const used = new Set(taken)
  if (!used.has(slug)) return slug
  for (let n = 2; ; n++) if (!used.has(`${slug}-${n}`)) return `${slug}-${n}`
}

/** What typing `query` + Enter in the branch picker does: switch to a local branch, track a remote one, or create. */
export function branchMatch(query: string, b: IdeGitBranches | null): { local?: string; remote?: string } {
  const q = query.trim()
  if (!q || !b) return {}
  if (b.local.includes(q)) return { local: q }
  const remote = b.remote.find((r) => r.replace(/^[^/]+\//, '') === q)
  return remote ? { remote } : {}
}

/** The commit form's button: Commit, or (nothing staged, no message) Publish Branch / Sync Changes. */
export function syncAction(status: IdeGitStatus | null, stagedCount: number, message: string): 'commit' | 'publish' | 'sync' {
  if (stagedCount > 0 || message.trim() || !status) return 'commit'
  if (status.branch && !status.upstream && status.hasRemote) return 'publish'
  return status.ahead > 0 || status.behind > 0 ? 'sync' : 'commit'
}

/** At most `max` output lines for a toast. */
export function trimOutput(raw: string, max = 12): string {
  const lines = raw.trimEnd().split('\n')
  return lines.length <= max ? lines.join('\n') : `${lines.slice(0, max).join('\n')}\n…(+${lines.length - max} more lines)`
}

/** The run-script palette's filter: name or command contains every word of the query. */
export function filterScripts(query: string, scripts: IdeScript[]): IdeScript[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return scripts.filter((s) => words.every((w) => s.name.toLowerCase().includes(w) || s.command.toLowerCase().includes(w)))
}
