import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { baseName, parsePanelId } from '../../lib/ide-panels'

/** A pane tab: its name (a session's live name), a dot while a file has unsaved edits, and close. */
export default function PanelTab({ api }: IDockviewPanelHeaderProps) {
  const ref = parsePanelId(api.id)
  const sessionName = useIdeStore((s) => (ref?.kind === 'session' ? s.state?.sessions.find((x) => x.id === ref.sessionId)?.name : undefined))
  const dirty = useIdeWorkspace((s) => !!s.dirty[api.id])
  const title = ref?.kind === 'session' ? sessionName ?? 'Session' : ref ? `${baseName(ref.path)}${ref.kind === 'diff' ? (ref.staged ? ' (staged)' : ' (diff)') : ''}` : api.title ?? ''
  const close = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (dirty && !window.confirm(`Discard unsaved changes to ${title}?`)) return
    api.close()
  }
  return (
    <div className="ide-tab" data-kind={ref?.kind} title={ref && ref.kind !== 'session' ? ref.path : title}
      onMouseDown={(e) => { if (e.button === 1) close(e) }}>
      <span className="ide-tab-title">{title}</span>
      {dirty
        ? <button type="button" className="ide-tab-close" data-dirty="" onClick={close} aria-label={`Close ${title} (unsaved)`}>●</button>
        : <button type="button" className="ide-tab-close" onClick={close} aria-label={`Close ${title}`}>×</button>}
    </div>
  )
}
