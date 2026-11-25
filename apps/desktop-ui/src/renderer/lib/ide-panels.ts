// Yuri IDE: the tabbed panes' ids. One panel per session, per open file and per diff (working tree and
// staged diffs of a file are separate tabs); opening something already open focuses it.

export type OpenRequest =
  | { kind: 'session'; sessionId: string }
  | { kind: 'file'; projectId: string; path: string; line?: number; column?: number }
  | { kind: 'diff'; projectId: string; path: string; staged: boolean }

export type PanelRef =
  | { kind: 'session'; sessionId: string }
  | { kind: 'file'; projectId: string; path: string }
  | { kind: 'diff'; projectId: string; path: string; staged: boolean }

export const sessionPanelId = (id: string): string => `session:${id}`
export const filePanelId = (projectId: string, path: string): string => `file:${projectId}:${encodeURIComponent(path)}`
export const diffPanelId = (projectId: string, path: string, staged: boolean): string => `diff:${projectId}:${staged ? 1 : 0}:${encodeURIComponent(path)}`

export function panelIdFor(r: OpenRequest): string {
  if (r.kind === 'session') return sessionPanelId(r.sessionId)
  return r.kind === 'file' ? filePanelId(r.projectId, r.path) : diffPanelId(r.projectId, r.path, r.staged)
}

export function parsePanelId(id: string): PanelRef | null {
  const [kind, a, b, c] = id.split(':')
  if (kind === 'session' && a) return { kind, sessionId: a }
  try {
    if (kind === 'file' && a && b !== undefined) return { kind, projectId: a, path: decodeURIComponent(id.slice(`file:${a}:`.length)) }
    if (kind === 'diff' && a && (b === '0' || b === '1') && c !== undefined) return { kind, projectId: a, path: decodeURIComponent(id.slice(`diff:${a}:${b}:`.length)), staged: b === '1' }
  } catch { return null }
  return null
}

export const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
