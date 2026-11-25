// Yuri IDE: the keyboard shortcuts sheet. Every shortcut by group; "Change" records a new key combination,
// "Reset" puts the default back, "Off" turns one off. Overrides are saved in IDE settings; a binding two
// actions share is marked.

import { useEffect, useState } from 'react'
import '../../../styles/ide-extras.css'
import { useIdeStore } from '../../../stores/ide'
import { ideRequest } from '../../../lib/ide-messages'
import { IDE_HOTKEYS, bindingFromEvent, prettyBinding, resolveHotkeys } from '../../../lib/ide-hotkeys'

/** ⌘⇧Y is Yuri's own mode switch (the Dashboard handles it), so it is shown but not rebindable. */
const FIXED = new Set(['backToYuri'])

export default function ShortcutsDialog({ onClose }: { onClose(): void }) {
  const overrides = useIdeStore((s) => s.state?.settings.hotkeys ?? {})
  const { bindings, conflicts } = resolveHotkeys(overrides)
  const clashing = new Set(conflicts.flat())
  const [recording, setRecording] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const save = (next: Record<string, string>) => void ideRequest('ide_settings_update', { patch: { hotkeys: next } }).catch((e) => setError((e as Error).message))

  useEffect(() => {
    if (!recording) return
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopPropagation()
      if (e.key === 'Escape') { setRecording(null); return }
      const b = bindingFromEvent(e)
      if (!b) return
      save({ ...overrides, [recording]: b })
      setRecording(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [recording, overrides])   // eslint-disable-line react-hooks/exhaustive-deps

  const groups = [...new Set(IDE_HOTKEYS.map((h) => h.group))]
  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <div className="ide-dialog ide-x-dialog" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="Keyboard shortcuts">
        <h3>Keyboard shortcuts</h3>
        {error && <div className="ide-error" role="alert">{error}</div>}
        {conflicts.length > 0 && <div className="ide-shared" role="status">Some shortcuts share a key: only the first one runs.</div>}
        <div className="ide-x-body">
          <div className="ide-keys">
            {groups.map((g) => [
              <div key={`g:${g}`} className="ide-task-label ide-keys-group">{g}</div>,
              ...IDE_HOTKEYS.filter((h) => h.group === g).flatMap((h) => [
                <span key={`l:${h.id}`}>{h.label}</span>,
                <span key={`k:${h.id}`} data-conflict={clashing.has(h.id) ? '' : undefined}><kbd>{recording === h.id ? 'Press keys…' : prettyBinding(bindings[h.id] ?? '')}</kbd></span>,
                <span key={`a:${h.id}`} className="ide-keys-actions">
                  {!FIXED.has(h.id) && <>
                    <button type="button" className="ide-link" onClick={() => setRecording(h.id)}>Change</button>
                    {h.id in overrides && <button type="button" className="ide-link" onClick={() => { const n = { ...overrides }; delete n[h.id]; save(n) }}>Reset</button>}
                    {bindings[h.id] && <button type="button" className="ide-link" onClick={() => save({ ...overrides, [h.id]: '' })}>Off</button>}
                  </>}
                </span>,
              ]),
            ])}
          </div>
        </div>
        <div className="ide-dialog-actions"><button type="button" className="btn" onClick={onClose}>Close</button></div>
      </div>
    </div>
  )
}
