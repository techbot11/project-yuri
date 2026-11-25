// Yuri IDE: moving a file to the Trash. The daemon resolves and checks the path against a registered
// project first; main checks again that it is never something whose loss would be a disaster.

import { isAbsolute, normalize, sep } from 'path'

/** True for an absolute path at least two folders below `/` that is not the home folder or above it. */
export function isTrashable(p: unknown, home: string): p is string {
  if (typeof p !== 'string' || !isAbsolute(p) || p.includes('\0')) return false
  const n = normalize(p).replace(/\/+$/, '')
  const h = normalize(home).replace(/\/+$/, '')
  if (!n || n === h || h.startsWith(n + sep)) return false
  return n.split(sep).filter(Boolean).length >= 3
}
