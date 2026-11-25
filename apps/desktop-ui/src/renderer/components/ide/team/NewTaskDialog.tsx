// Yuri IDE team mode: New Task (what needs doing, how involved the user wants to be, which roles the lead
// may hire) and the role library (built-in roles editable and switchable, custom roles added and deleted).

import { useMemo, useState } from 'react'
import '../../../styles/ide-team.css'
import { useIdeStore } from '../../../stores/ide'
import { useIdeWorkspace } from '../../../stores/ideWorkspace'
import { ideRequest } from '../../../lib/ide-messages'
import { LEAD_ROLE, rolesForNewTask } from '../../../lib/ide-team'
import type { IdeApprovalMode, IdeTask, IdeTaskRole } from '../../../lib/ide-types'
import {
  Binoculars, Bug, ClipboardList, Compass, Database, DraftingCompass, FlaskConical, Gauge, Globe, Hammer, Layers, Lock,
  Microscope, PenTool, Rocket, Scale, ScrollText, Sparkles, Terminal, Wrench, type LucideIcon,
} from 'lucide-react'

const ICONS: Record<string, LucideIcon> = {
  compass: Compass, clipboard: ClipboardList, drafting: DraftingCompass, layers: Layers, hammer: Hammer, wrench: Wrench, terminal: Terminal,
  pen: PenTool, binoculars: Binoculars, microscope: Microscope, scale: Scale, flask: FlaskConical, bug: Bug, gauge: Gauge, lock: Lock,
  database: Database, globe: Globe, scroll: ScrollText, rocket: Rocket, sparkles: Sparkles,
}
export const ROLE_ICON_NAMES = Object.keys(ICONS)
export function RoleIcon({ icon, className }: { icon?: string; className?: string }) {
  const I = (icon && ICONS[icon]) || Sparkles
  return <I className={className} aria-hidden />
}


export function NewTaskDialog({ projectId, onClose }: { projectId: string; onClose(): void }) {
  const state = useIdeStore((s) => s.state)
  const project = state?.projects.find((p) => p.id === projectId) ?? null
  const rootId = project?.parentProjectId ?? projectId
  const initial = useMemo(() => (state ? rolesForNewTask(state.settings, rootId) : []), [state, rootId])
  const [title, setTitle] = useState('')
  const [brief, setBrief] = useState('')
  const [mode, setMode] = useState<IdeApprovalMode>('gated')
  const [picked, setPicked] = useState<Set<string>>(() => new Set(initial.filter((r) => r.checked).map((r) => r.role.id)))
  const [remember, setRemember] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [library, setLibrary] = useState(false)
  if (!state || !project) return null

  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const enough = picked.size >= 2
  const start = async () => {
    setBusy(true); setError(null)
    try {
      const r = await ideRequest<{ task: IdeTask }>('ide_tasks_create', { projectId, title: title.trim() || 'Untitled task', brief, approvalMode: mode, roleIds: [...picked], rememberForProject: remember })
      onClose()
      useIdeWorkspace.getState().open({ kind: 'task', taskId: r.task.id })
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }

  if (library) return <RoleLibrary onClose={() => setLibrary(false)} />
  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <form className="ide-dialog ide-newtask" onMouseDown={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); void start() }}>
        <h3>New task <span className="ide-hint">in {project.name}{project.parentProjectId ? ' (worktree)' : ''}</span></h3>
        <label className="ide-field">Title<input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Untitled task" /></label>
        <label className="ide-field">What needs doing
          <textarea value={brief} onChange={(e) => setBrief(e.target.value)} rows={5} placeholder="Describe the outcome, not the steps. The team works out how." autoFocus />
          <span className="ide-hint">A lead agent reads this, decides which roles the work needs, and hires them.</span>
        </label>
        <fieldset className="ide-choice">
          <legend>How much do you want to be involved</legend>
          <label><input type="radio" name="mode" checked={mode === 'gated'} onChange={() => setMode('gated')} />Gated <span className="ide-hint">Stops for your approval at each handoff.</span></label>
          <label><input type="radio" name="mode" checked={mode === 'autonomous'} onChange={() => setMode('autonomous')} />Autonomous <span className="ide-hint">Runs end to end. You can still interrupt anyone.</span></label>
        </fieldset>
        <fieldset className="ide-choice ide-newtask-roles">
          <legend>Team <button type="button" className="ide-link" onClick={() => setLibrary(true)}>Change</button></legend>
          {initial.map(({ role, offForRepo }) => {
            const lead = role.name === LEAD_ROLE
            return (
              <label key={role.id} title={offForRepo ? 'Switched off for this repository.' : role.description}>
                <input type="checkbox" checked={lead || picked.has(role.id)} disabled={lead} onChange={() => toggle(role.id)} />
                <RoleIcon icon={role.icon} className="ide-role-icon" />
                {role.label}
                {lead && <span className="ide-role-tag">lead</span>}
                {role.writes && <span className="ide-role-tag">writes</span>}
                {offForRepo && <span className="ide-role-tag">off for repo</span>}
              </label>
            )
          })}
          <label><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Remember this selection for this repository</label>
          <span className="ide-hint">Every hire inherits this repo’s CLAUDE.md, your skills and your plugins.</span>
        </fieldset>
        {!enough && <div className="ide-shared" role="status">Pick at least one role besides the lead.</div>}
        {error && <div className="ide-error" role="alert">{error}</div>}
        <div className="ide-dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn" disabled={busy || !brief.trim() || !enough}>{busy ? 'Starting…' : 'Start task'}</button>
        </div>
      </form>
    </div>
  )
}

const uid = () => `role-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
const blankRole = (): IdeTaskRole => ({ id: uid(), name: 'new-role', label: 'New role', icon: 'sparkles', description: '', systemPrompt: '', writes: false, requiredSkills: [], resources: [], enabled: true })
const list = (v: string): string[] => v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean)

/** The role library: the palette a lead may hire from. Built-ins can be edited and switched off but never deleted. */
export function RoleLibrary({ onClose }: { onClose(): void }) {
  const roles = useIdeStore((s) => s.state?.settings.taskRoles ?? [])
  const [selectedId, setSelectedId] = useState<string | null>(roles[0]?.id ?? null)
  const [error, setError] = useState<string | null>(null)
  const selected = roles.find((r) => r.id === selectedId) ?? roles[0] ?? null
  const enabled = roles.filter((r) => r.enabled || r.name === LEAD_ROLE).length
  const write = (next: IdeTaskRole[]) => { setError(null); void ideRequest('ide_roles_update', { taskRoles: next }).catch((e) => setError((e as Error).message)) }
  const patch = (id: string, p: Partial<IdeTaskRole>) => write(roles.map((r) => (r.id === id ? { ...r, ...p } : r)))
  const add = () => { const r = blankRole(); write([...roles, r]); setSelectedId(r.id) }
  const del = (id: string) => { if (window.confirm('Delete this role? Tasks already running keep it.')) { write(roles.filter((r) => r.id !== id)); setSelectedId(null) } }
  const lead = selected?.name === LEAD_ROLE

  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <div className="ide-dialog ide-roles" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="Role library">
        <div className="ide-roles-head">
          <h3>Role library</h3>
          <span className="ide-hint">The complete palette a lead may hire from — it cannot invent a role. Built-in roles can be edited and disabled but never deleted.</span>
          {enabled < 2 && <span className="ide-task-owed">Enable at least 2 roles, or no task can start.</span>}
          <button type="button" className="btn" onClick={add}>Add role</button>
        </div>
        <div className="ide-roles-body">
          <div className="ide-roles-list">
            {roles.map((r) => (
              <button key={r.id} type="button" data-on={selected?.id === r.id ? '' : undefined} data-off={!r.enabled && r.name !== LEAD_ROLE ? '' : undefined} onClick={() => setSelectedId(r.id)}>
                <RoleIcon icon={r.icon} className="ide-role-icon" />{r.label}
              </button>
            ))}
          </div>
          {selected && (
            <div className="ide-roles-edit" key={selected.id}>
              <div className="ide-roles-row">
                <label className="ide-field">Label<input defaultValue={selected.label} onBlur={(e) => e.target.value.trim() && patch(selected.id, { label: e.target.value.trim() })} /></label>
                <label className="ide-field">Name<input defaultValue={selected.name} disabled={!!selected.builtIn} onBlur={(e) => e.target.value.trim() && patch(selected.id, { name: e.target.value.trim().toLowerCase() })} /></label>
                <label className="ide-field">Icon
                  <select value={selected.icon ?? 'sparkles'} onChange={(e) => patch(selected.id, { icon: e.target.value })}>{ROLE_ICON_NAMES.map((n) => <option key={n} value={n}>{n}</option>)}</select>
                </label>
              </div>
              <label className="ide-field">When to hire this<textarea rows={2} defaultValue={selected.description} onBlur={(e) => patch(selected.id, { description: e.target.value })} /></label>
              <label className="ide-field">Prompt<textarea rows={8} defaultValue={selected.systemPrompt} onBlur={(e) => patch(selected.id, { systemPrompt: e.target.value })} /></label>
              <div className="ide-roles-row">
                <label className="ide-check"><input type="checkbox" checked={selected.writes} disabled={lead} onChange={(e) => patch(selected.id, { writes: e.target.checked })} />Edits files</label>
                <label className="ide-check"><input type="checkbox" checked={selected.enabled || lead} disabled={lead} onChange={(e) => patch(selected.id, { enabled: e.target.checked })} />Enabled</label>
              </div>
              <label className="ide-field">Required skills<input defaultValue={selected.requiredSkills.join(', ')} onBlur={(e) => patch(selected.id, { requiredSkills: list(e.target.value) })} placeholder="e.g. superpowers:test-driven-development" /></label>
              <label className="ide-field">Read first<input defaultValue={selected.resources.join(', ')} onBlur={(e) => patch(selected.id, { resources: list(e.target.value) })} placeholder="Files or folders (end a folder with /)" /></label>
              <div className="ide-dialog-actions">
                {selected.builtIn
                  ? <button type="button" className="btn" title="Restore this role's shipped prompt and settings" onClick={() => void ideRequest('ide_roles_reset', { roleId: selected.id }).catch((e) => setError((e as Error).message))}>Restore shipped</button>
                  : <button type="button" className="btn" data-danger="" onClick={() => del(selected.id)}>Delete role</button>}
              </div>
            </div>
          )}
        </div>
        {error && <div className="ide-error" role="alert">{error}</div>}
        <div className="ide-dialog-actions"><button type="button" className="btn" onClick={onClose}>Done</button></div>
      </div>
    </div>
  )
}
