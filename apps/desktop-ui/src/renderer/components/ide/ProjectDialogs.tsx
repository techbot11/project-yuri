// Yuri IDE: editing a project (name, colour, badge, group) and creating / editing a group (name, gradient).
// The daemon re-checks every field (project-patch.ts); Home keeps its name and stays out of groups.

import { useState } from 'react'
import { ideRequest } from '../../lib/ide-messages'
import { GROUP_GRADIENTS, PROJECT_COLORS, customGradient, gradientCss, gradientStops } from '../../lib/ide-gradients'
import { HOME_ID } from '../../lib/ide-sidebar'
import { useIdeStore } from '../../stores/ide'
import type { IdeGroup, IdeProject } from '../../lib/ide-types'

export function EditProjectDialog({ project, onClose }: { project: IdeProject; onClose(): void }) {
  const groups = useIdeStore((s) => s.state?.groups ?? [])
  const isHome = project.id === HOME_ID
  const [name, setName] = useState(project.name)
  const [color, setColor] = useState(project.color)
  const [badge, setBadge] = useState(project.badge ?? '')
  const [groupId, setGroupId] = useState(project.groupId ?? '')
  const [error, setError] = useState<string | null>(null)
  const save = async () => {
    const patch: Record<string, unknown> = { color, badge }
    if (!isHome) { patch.name = name; if (!project.parentProjectId) patch.groupId = groupId || null }
    try { await ideRequest('ide_projects_update', { id: project.id, patch }); onClose() } catch (e) { setError((e as Error).message) }
  }
  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <form className="ide-dialog" onMouseDown={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); void save() }}>
        <h3>{isHome ? 'Home' : 'Edit project'}</h3>
        {!isHome && <label className="ide-field">Name<input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus /></label>}
        <fieldset className="ide-choice">
          <legend>Colour</legend>
          <div className="ide-swatches">
            {PROJECT_COLORS.map((c) => (
              <button key={c} type="button" className="ide-swatch" style={{ background: c }} aria-label={`Colour ${c}`} aria-pressed={color.toLowerCase() === c} onClick={() => setColor(c)} />
            ))}
            <input type="color" value={color} onChange={(e) => setColor(e.target.value)} aria-label="Custom colour" />
          </div>
        </fieldset>
        <label className="ide-field">Badge<input value={badge} maxLength={2} onChange={(e) => setBadge(e.target.value.toUpperCase())} placeholder="Two letters, optional" /></label>
        {!isHome && !project.parentProjectId && (
          <label className="ide-field">Group
            <select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
              <option value="">No group</option>
              {[...groups].sort((a, b) => a.order - b.order).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </label>
        )}
        {error && <div className="ide-error" role="alert">{error}</div>}
        <div className="ide-dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn">Save</button>
        </div>
      </form>
    </div>
  )
}

/** New group (no `group`) or edit one; a new group can take a project straight away (`addProjectId`). */
export function GroupDialog({ group, addProjectId, onClose }: { group?: IdeGroup; addProjectId?: string; onClose(): void }) {
  const [name, setName] = useState(group?.name ?? '')
  const [gradient, setGradient] = useState(group?.gradient ?? GROUP_GRADIENTS[0]!.id)
  const stops = gradientStops(gradient)
  const [error, setError] = useState<string | null>(null)
  const save = async () => {
    if (!name.trim()) { setError('Give the group a name'); return }
    try {
      if (group) await ideRequest('ide_groups_update', { id: group.id, patch: { name, gradient } })
      else {
        const g = await ideRequest<IdeGroup>('ide_groups_create', { name, gradient })
        if (addProjectId) await ideRequest('ide_projects_update', { id: addProjectId, patch: { groupId: g.id } })
      }
      onClose()
    } catch (e) { setError((e as Error).message) }
  }
  const custom = (from: string, to: string) => { const id = customGradient(from, to); if (id) setGradient(id) }
  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <form className="ide-dialog" onMouseDown={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); void save() }}>
        <h3>{group ? 'Edit group' : 'New group'}</h3>
        <label className="ide-field">Name<input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} autoFocus /></label>
        <fieldset className="ide-choice">
          <legend>Gradient</legend>
          <div className="ide-swatches">
            {GROUP_GRADIENTS.map((g) => (
              <button key={g.id} type="button" className="ide-swatch ide-swatch-wide" style={{ background: gradientCss(g.id) }} title={g.label} aria-label={g.label} aria-pressed={gradient === g.id} onClick={() => setGradient(g.id)} />
            ))}
          </div>
          <div className="ide-swatches">
            <span className="ide-hint">Custom</span>
            <input type="color" value={stops.from} onChange={(e) => custom(e.target.value, stops.to)} aria-label="Gradient start colour" />
            <input type="color" value={stops.to} onChange={(e) => custom(stops.from, e.target.value)} aria-label="Gradient end colour" />
            <span className="ide-swatch ide-swatch-wide" style={{ background: gradientCss(gradient) }} aria-hidden />
          </div>
        </fieldset>
        {error && <div className="ide-error" role="alert">{error}</div>}
        <div className="ide-dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn">{group ? 'Save' : 'Create group'}</button>
        </div>
      </form>
    </div>
  )
}
