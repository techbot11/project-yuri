// Yuri IDE settings: new sessions' view and permission mode, notifications, keep-awake, auto-archive, zoom, and
// links to the role library and the shortcuts sheet. Saved in IDE settings (`ide_settings_update`).

import { useState } from 'react'
import '../../../styles/ide-extras.css'
import { useIdeStore } from '../../../stores/ide'
import { ideRequest } from '../../../lib/ide-messages'
import type { IdePermissionMode, IdeSettings } from '../../../lib/ide-types'

const MODES: { id: IdePermissionMode; label: string }[] = [
  { id: 'ask', label: 'Ask' }, { id: 'accept-edits', label: 'Accept edits' }, { id: 'plan', label: 'Plan' }, { id: 'auto', label: 'Auto' },
  { id: 'full-access', label: 'Full access (runs everything without asking)' },
]

export default function SettingsDialog({ onClose, onShortcuts, onRoles }: { onClose(): void; onShortcuts(): void; onRoles(): void }) {
  const s = useIdeStore((st) => st.state?.settings) as IdeSettings | undefined
  const [error, setError] = useState<string | null>(null)
  if (!s) return null
  const save = (patch: Partial<IdeSettings>) => { setError(null); void ideRequest('ide_settings_update', { patch }).catch((e) => setError((e as Error).message)) }
  const toggle = (key: 'autoArchive' | 'keepAwake' | 'notifyDone' | 'notifyNeedsYou', label: string, hint: string) => (
    <label className="ide-settings-row">
      <span>{label}<span className="ide-hint">{hint}</span></span>
      <input type="checkbox" checked={s[key] !== false} onChange={(e) => save({ [key]: e.target.checked })} />
    </label>
  )
  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <div className="ide-dialog ide-x-dialog" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="Settings">
        <h3>Yuri IDE settings</h3>
        {error && <div className="ide-error" role="alert">{error}</div>}
        <div className="ide-x-body">
          <div className="ide-task-label">Sessions</div>
          <label className="ide-settings-row"><span>New sessions open in</span>
            <select value={s.defaultView} onChange={(e) => save({ defaultView: e.target.value === 'terminal' ? 'terminal' : 'chat' })}>
              <option value="chat">Chat</option><option value="terminal">Terminal</option>
            </select>
          </label>
          <label className="ide-settings-row"><span>Claude Code chat permission mode<span className="ide-hint">For new chat sessions; each session can change its own.</span></span>
            <select value={s.chatDefaults.claude?.permissionMode ?? 'ask'} onChange={(e) => save({ chatDefaults: { ...s.chatDefaults, claude: { ...s.chatDefaults.claude, permissionMode: e.target.value as IdePermissionMode } } })}>
              {MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
          </label>
          {toggle('autoArchive', 'Archive idle sessions', 'Sessions nobody used for 5 days leave the sidebar (never pinned or running ones). They stay in History.')}
          <div className="ide-task-label">While agents work</div>
          {toggle('keepAwake', 'Keep the Mac awake', 'Only while a session is working, and for a minute after.')}
          {toggle('notifyDone', 'Notify when a session finishes', 'Not for the session you are looking at.')}
          {toggle('notifyNeedsYou', 'Notify when a session needs you', 'Approvals, questions and team gates. The Dock badge counts them.')}
          <p className="ide-hint">Answering approvals by voice follows the notch's Voice approvals switch (your voice only, never "always").</p>
          <div className="ide-task-label">Appearance</div>
          <label className="ide-settings-row"><span>Zoom<span className="ide-hint">⌘= / ⌘- / ⌘0</span></span>
            <span>
              <button type="button" className="btn" onClick={() => save({ zoom: Math.max(0.5, Math.round(((s.zoom ?? 1) - 0.1) * 10) / 10) })} aria-label="Zoom out">−</button>
              <span className="ide-x-meta"> {Math.round((s.zoom ?? 1) * 100)}% </span>
              <button type="button" className="btn" onClick={() => save({ zoom: Math.min(2, Math.round(((s.zoom ?? 1) + 0.1) * 10) / 10) })} aria-label="Zoom in">+</button>
            </span>
          </label>
          <div className="ide-dialog-actions">
            <button type="button" className="btn" onClick={onShortcuts}>Keyboard shortcuts…</button>
            <button type="button" className="btn" onClick={onRoles}>Team roles…</button>
          </div>
        </div>
        <div className="ide-dialog-actions"><button type="button" className="btn" onClick={onClose}>Done</button></div>
      </div>
    </div>
  )
}
