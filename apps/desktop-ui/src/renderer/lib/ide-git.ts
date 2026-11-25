// Yuri IDE: pure helpers for the Changes panel and the shared-folder warning.

import type { IdeGitFile, IdeSession, IdeState } from './ide-types'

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
