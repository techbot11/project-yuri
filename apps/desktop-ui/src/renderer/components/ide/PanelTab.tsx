import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { baseName, parsePanelId } from '../../lib/ide-panels'

function tabTitle(ref: ReturnType<typeof parsePanelId>, sessionName: string | undefined, terminalName: string | undefined, fallback: string): string {
  switch (ref?.kind) {
    case 'session': return sessionName ?? 'Session'
    case 'terminal': return terminalName ?? 'Terminal'
    case 'pr': return `Pull request #${ref.number}`
    case 'file': return baseName(ref.path)
    case 'diff': return `${baseName(ref.path)}${ref.commit ? ` @ ${ref.commit.slice(0, 7)}` : ref.staged ? ' (staged)' : ' (diff)'}`
    default: return fallback
  }
}

/** A pane tab: its name (a session's live name), a dot while a file has unsaved edits, and close. */
export default function PanelTab({ api }: IDockviewPanelHeaderProps) {
  const ref = parsePanelId(api.id)
  const sessionName = useIdeStore((s) => (ref?.kind === 'session' ? s.state?.sessions.find((x) => x.id === ref.sessionId)?.name : undefined))
  const terminalName = useIdeStore((s) => (ref?.kind === 'terminal' ? s.state?.terminals.find((x) => x.id === ref.terminalId)?.name : undefined))
  const dirty = useIdeWorkspace((s) => !!s.dirty[api.id])
  const title = tabTitle(ref, sessionName, terminalName, api.title ?? '')
  const close = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (dirty && !window.confirm(`Discard unsaved changes to ${title}?`)) return
    api.close()
  }
  return (
    <div className="ide-tab" data-kind={ref?.kind} title={ref && (ref.kind === 'file' || ref.kind === 'diff') ? ref.path : title}
      onMouseDown={(e) => { if (e.button === 1) close(e) }}>
      <span className="ide-tab-title">{title}</span>
      {dirty
        ? <button type="button" className="ide-tab-close" data-dirty="" onClick={close} aria-label={`Close ${title} (unsaved)`}>●</button>
        : <button type="button" className="ide-tab-close" onClick={close} aria-label={`Close ${title}`}>×</button>}
    </div>
  )
}
