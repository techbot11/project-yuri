// Yuri IDE command palette (⌘⇧P), project picker (⌘O) and session picker (⌘⇧O, or `#` in the project
// picker): the reference's ranking. Lower scores rank first; prefix beats substring beats a subsequence.

import type { IdeProject, IdeSession } from './ide-types'

export const PALETTE_MAX = 50

export interface PaletteCommand { id: string; label: string; group: string; hotkey?: string; keywords?: string[]; run(): void }

/** Matches `query` as an in-order subsequence of `target` (lower is tighter); null when it is not one. */
export function subsequenceScore(target: string, query: string): number | null {
  let ti = 0, qi = 0, score = 0, last = -2
  while (ti < target.length && qi < query.length) {
    if (target[ti] === query[qi]) { score += ti; if (ti === last + 1) score -= 4; last = ti; qi++ }
    ti++
  }
  return qi === query.length ? score : null
}

export function scoreCommand(c: Pick<PaletteCommand, 'label' | 'group' | 'keywords'>, query: string): number {
  if (!query) return 0
  const q = query.toLowerCase(), label = c.label.toLowerCase(), group = c.group.toLowerCase()
  if (label === q) return -1
  if (label.startsWith(q)) return label.length
  const i = label.indexOf(q)
  if (i !== -1) return 1e3 + i * 10 + label.length
  const g = group.indexOf(q)
  if (g !== -1) return 5e3 + g * 10 + label.length
  for (const kw of c.keywords ?? []) { const k = kw.toLowerCase().indexOf(q); if (k !== -1) return 7e3 + k * 10 }
  const seq = subsequenceScore(label, q)
  return seq !== null ? 1e4 + seq : Number.POSITIVE_INFINITY
}

export function rankCommands<T extends Pick<PaletteCommand, 'label' | 'group' | 'keywords'>>(commands: T[], query: string): T[] {
  const q = query.trim()
  if (!q) return commands
  return commands.map((c) => ({ c, s: scoreCommand(c, q) })).filter((r) => Number.isFinite(r.s)).sort((a, b) => a.s - b.s).map((r) => r.c)
}

function scoreProject(p: IdeProject, query: string): number {
  const q = query.toLowerCase(), name = p.name.toLowerCase(), path = p.path.toLowerCase()
  if (name.startsWith(q)) return name.length
  const n = name.indexOf(q)
  if (n !== -1) return 5e3 + n * 10 + name.length
  const pi = path.indexOf(q)
  if (pi !== -1) return 1e4 + pi * 10 + path.length
  const ns = subsequenceScore(name, q)
  if (ns !== null) return 15e3 + ns
  const ps = subsequenceScore(path, q)
  return ps !== null ? 2e4 + ps : -1
}

export function rankProjects(projects: IdeProject[], query: string): IdeProject[] {
  if (!query.trim()) return projects.slice(0, PALETTE_MAX)
  return projects.map((p) => ({ p, s: scoreProject(p, query.trim()) })).filter((r) => r.s >= 0)
    .sort((a, b) => a.s - b.s || a.p.name.length - b.p.name.length).slice(0, PALETTE_MAX).map((r) => r.p)
}

function scoreSession(s: IdeSession, query: string): number {
  const q = query.toLowerCase(), name = s.name.toLowerCase()
  if (name.startsWith(q)) return name.length
  const i = name.indexOf(q)
  if (i !== -1) return 5e3 + i * 10 + name.length
  const sub = subsequenceScore(name, q)
  return sub !== null ? 15e3 + sub : -1
}

/** Sessions for the picker: the focused project's first; with no query, newest first. */
export function rankSessions(sessions: IdeSession[], query: string, activeProjectId: string | null): IdeSession[] {
  const here = (s: IdeSession) => (s.projectId === activeProjectId ? 0 : 1)
  if (!query.trim()) return [...sessions].sort((a, b) => here(a) - here(b) || b.createdAt - a.createdAt).slice(0, PALETTE_MAX)
  return sessions.map((s) => ({ s, sc: scoreSession(s, query.trim()) })).filter((r) => r.sc >= 0)
    .sort((a, b) => a.sc - b.sc || here(a.s) - here(b.s) || a.s.name.length - b.s.name.length).slice(0, PALETTE_MAX).map((r) => r.s)
}
