// Yuri IDE: moving a file to the Trash. The daemon resolves and checks the path against a registered
// project first; main checks again, without trusting the renderer: the path must sit strictly inside one of
// the roots the daemon wrote to ~/.yuri/ide/trash-roots.json (projects, worktrees, the Claude skill / agent /
// transcript folders), with its parent folder's symlinks followed, and never be the home folder or above.

import { readFileSync, realpathSync } from 'fs'
import { basename, dirname, isAbsolute, join, normalize, sep } from 'path'

/** The daemon's allow-list; [] when it is missing or unreadable, so every trash is refused (fails closed). */
export function readTrashRoots(file: string): string[] {
  try {
    const roots = (JSON.parse(readFileSync(file, 'utf8')) as { roots?: unknown }).roots
    return Array.isArray(roots) ? roots.filter((r): r is string => typeof r === 'string' && isAbsolute(r)) : []
  } catch { return [] }
}

const real = (p: string): string | null => { try { return realpathSync(p) } catch { return null } }

/** True for an absolute path strictly inside a root, at least three folders below `/`, not home or above it. */
export function isTrashable(p: unknown, home: string, roots: string[]): p is string {
  if (typeof p !== 'string' || !isAbsolute(p) || p.includes('\0')) return false
  const n = normalize(p).replace(/\/+$/, '')
  const h = normalize(home).replace(/\/+$/, '')
  if (!n || n === h || h.startsWith(n + sep) || n.split(sep).filter(Boolean).length < 3) return false
  // The parent's real folder: a symlinked folder inside a project cannot reach outside it. The item itself is
  // not resolved, so a symlink file is moved as a link, never its target.
  const parent = real(dirname(n))
  if (!parent) return false
  const target = join(parent, basename(n))
  // A root as wide as the home folder (or above it) or shallower than three folders is ignored, even if the file says so.
  return roots.some((r) => {
    const rr = real(r)
    if (!rr || rr === h || h.startsWith(rr + sep) || rr.split(sep).filter(Boolean).length < 3) return false
    return target.startsWith(rr + sep)
  })
}
