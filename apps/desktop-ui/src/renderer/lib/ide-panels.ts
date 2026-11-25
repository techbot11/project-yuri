// Yuri IDE: the tabbed panes' ids. One panel per session, per open file, per diff (working tree, staged and
// per-commit diffs of a file are separate tabs), per pull request and per plain terminal; opening something
// already open focuses it.

export type OpenRequest =
  | { kind: 'session'; sessionId: string }
  | { kind: 'file'; projectId: string; path: string; line?: number; column?: number }
  | { kind: 'diff'; projectId: string; path: string; staged: boolean; commit?: string; oldPath?: string }
  | { kind: 'pr'; projectId: string; number: number }
  | { kind: 'terminal'; terminalId: string }
  | { kind: 'task'; taskId: string }
  | { kind: 'plans' }

export type PanelRef =
  | { kind: 'session'; sessionId: string }
  | { kind: 'file'; projectId: string; path: string }
  | { kind: 'diff'; projectId: string; path: string; staged: boolean; commit?: string }
  | { kind: 'pr'; projectId: string; number: number }
  | { kind: 'terminal'; terminalId: string }
  | { kind: 'task'; taskId: string }
  | { kind: 'plans' }

export const sessionPanelId = (id: string): string => `session:${id}`
export const filePanelId = (projectId: string, path: string): string => `file:${projectId}:${encodeURIComponent(path)}`
export const diffPanelId = (projectId: string, path: string, staged: boolean, commit?: string): string =>
  `diff:${projectId}:${commit ? `c${commit}` : staged ? 1 : 0}:${encodeURIComponent(path)}`
export const prPanelId = (projectId: string, n: number): string => `pr:${projectId}:${n}`
export const terminalPanelId = (id: string): string => `terminal:${id}`
export const taskPanelId = (id: string): string => `task:${id}`

export function panelIdFor(r: OpenRequest): string {
  switch (r.kind) {
    case 'session': return sessionPanelId(r.sessionId)
    case 'file': return filePanelId(r.projectId, r.path)
    case 'diff': return diffPanelId(r.projectId, r.path, r.staged, r.commit)
    case 'pr': return prPanelId(r.projectId, r.number)
    case 'terminal': return terminalPanelId(r.terminalId)
    case 'task': return taskPanelId(r.taskId)
    case 'plans': return 'plans'
  }
}

export function parsePanelId(id: string): PanelRef | null {
  const [kind, a, b, c] = id.split(':')
  if (kind === 'session' && a) return { kind, sessionId: a }
  if (kind === 'terminal' && a) return { kind, terminalId: a }
  if (kind === 'task' && a) return { kind, taskId: a }
  if (id === 'plans') return { kind: 'plans' }
  if (kind === 'pr' && a && b && /^\d+$/.test(b)) return { kind, projectId: a, number: Number(b) }
  try {
    if (kind === 'diff' && a && b && /^c[0-9a-f]{7,64}$/i.test(b) && c !== undefined) return { kind, projectId: a, path: decodeURIComponent(id.slice(`diff:${a}:${b}:`.length)), staged: false, commit: b.slice(1) }
    if (kind === 'file' && a && b !== undefined) return { kind, projectId: a, path: decodeURIComponent(id.slice(`file:${a}:`.length)) }
    if (kind === 'diff' && a && (b === '0' || b === '1') && c !== undefined) return { kind, projectId: a, path: decodeURIComponent(id.slice(`diff:${a}:${b}:`.length)), staged: b === '1' }
  } catch { return null }
  return null
}

export const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
