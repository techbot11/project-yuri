// Yuri IDE: pure helpers for the files view, search results and quick open.

import type { IdeSearchMatch, IdeSymbol } from './ide-types'

export const parentOf = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')
export const joinRel = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name)
export const baseOf = (rel: string): string => rel.slice(rel.lastIndexOf('/') + 1)

/** `~/…` for paths in the home folder, as the reference's Copy path does. */
export function displayPath(abs: string, home: string): string {
  const h = home.replace(/\/+$/, '')
  return h && (abs === h || abs.startsWith(`${h}/`)) ? `~${abs.slice(h.length)}` : abs
}

/** A cut/copied entry may go into `destDir` unless that is the entry itself or inside it. */
export const canPasteInto = (src: string, destDir: string): boolean => destDir !== src && !destDir.startsWith(`${src}/`)

export const parseGlobs = (raw: string): string[] => raw.split(',').map((s) => s.trim()).filter(Boolean)

export function groupMatches(matches: IdeSearchMatch[]): { path: string; matches: IdeSearchMatch[] }[] {
  const by = new Map<string, IdeSearchMatch[]>()
  for (const m of matches) {
    const list = by.get(m.path)
    if (list) list.push(m)
    else by.set(m.path, [m])
  }
  return [...by].map(([path, list]) => ({ path, matches: list }))
}

/** Subsequence match, higher is better: contiguous runs, word starts and the basename count more. null = no match. */
export function fuzzyScore(query: string, target: string): number | null {
  const q = query.toLowerCase()
  if (!q) return 0
  const t = target.toLowerCase()
  const baseStart = target.lastIndexOf('/') + 1
  const base0 = t.slice(baseStart)
  // The query inside the file name beats any scattered match across the path.
  if (base0.includes(q)) {
    const stem = base0.includes('.') ? base0.slice(0, base0.indexOf('.')) : base0
    return 100 + (stem === q ? 30 : base0.startsWith(q) ? 20 : 10) + q.length * 3 - target.length * 0.01
  }
  let score = 0
  let ti = 0
  let run = 0
  for (const ch of q) {
    const found = t.indexOf(ch, ti)
    if (found === -1) return null
    run = found === ti ? run + 1 : 1
    score += 1 + run * 2
    const prev = target[found - 1]
    if (found === 0 || prev === '/' || prev === '-' || prev === '_' || prev === '.' || (prev && prev === prev.toLowerCase() && target[found] !== target[found]!.toLowerCase())) score += 3
    if (found >= baseStart) score += 2
    ti = found + 1
  }
  return Math.min(score, 99) - target.length * 0.01
}

export function rankFiles(query: string, files: string[], limit = 50): string[] {
  if (!query.trim()) return files.slice(0, limit)
  return files.map((f) => [f, fuzzyScore(query.trim(), f)] as const).filter((x): x is readonly [string, number] => x[1] !== null)
    .sort((a, b) => b[1] - a[1]).slice(0, limit).map(([f]) => f)
}

export function rankSymbols(query: string, symbols: IdeSymbol[], limit = 50): IdeSymbol[] {
  if (!query.trim()) return symbols.slice(0, limit)
  return symbols.map((s) => [s, fuzzyScore(query.trim(), s.name)] as const).filter((x): x is readonly [IdeSymbol, number] => x[1] !== null)
    .sort((a, b) => b[1] - a[1] || a[0].name.length - b[0].name.length).slice(0, limit).map(([s]) => s)
}
