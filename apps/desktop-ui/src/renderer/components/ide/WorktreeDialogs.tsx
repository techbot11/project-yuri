import { useEffect, useState } from 'react'
import { ideRequest } from '../../lib/ide-messages'
import type { IdeGitBranches, IdeProject, IdeTerminal, IdeWorktreeSuggestion } from '../../lib/ide-types'
import { useIdeWorkspace } from '../../stores/ideWorkspace'

const dirName = (b: string): string => b.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'worktree'

/** Runs a command in a new terminal of `projectId` and opens its tab (the worktree setup script). */
export async function runInTerminal(projectId: string, name: string, command: string): Promise<void> {
  const t = await ideRequest<IdeTerminal>('ide_terminals_create', { projectId, name, command })
  useIdeWorkspace.getState().open({ kind: 'terminal', terminalId: t.id })
}

/** What creating a worktree left to say: files copied by .worktreeinclude, and the setup terminal. */
export type WorktreeCreated = { project: IdeProject; setupCommand: string | null; copied: string[] }

/** Creates a worktree and, when the project has a setup script, runs it in a terminal the user can watch. */
export async function createWorktree(projectId: string, o: { branch: string; newBranch: boolean; base?: string }): Promise<WorktreeCreated> {
  const r = await ideRequest<WorktreeCreated>('ide_worktrees_create', { projectId, ...o })
  if (r.setupCommand) await runInTerminal(r.project.id, 'Worktree setup', r.setupCommand)
  return r
}

/** Deletes a worktree project (cleanup script first, in the daemon); asks again before discarding changes. Null = done or cancelled. */
export async function deleteWorktree(p: IdeProject): Promise<string | null> {
  if (!window.confirm(`Delete worktree ${p.worktreeBranch ?? p.name}?\n\nThe folder ${p.path} is removed; the branch is kept.`)) return null
  try {
    await ideRequest('ide_worktrees_remove', { projectId: p.id })
    return null
  } catch (e) {
    if ((e as { code?: string }).code !== 'dirty') return (e as Error).message
    if (!window.confirm(`${p.worktreeBranch ?? p.name} has changes that are not committed.\n\nDiscard them and delete the worktree? This cannot be undone.`)) return null
    try { await ideRequest('ide_worktrees_remove', { projectId: p.id, force: true }); return null } catch (e2) { return (e2 as Error).message }
  }
}

export function CreateWorktreeDialog({ project, onClose, onCreated }: { project: IdeProject; onClose(): void; onCreated(r: WorktreeCreated): void }) {
  const [suggestion, setSuggestion] = useState<IdeWorktreeSuggestion | null>(null)
  const [branches, setBranches] = useState<IdeGitBranches | null>(null)
  const [mode, setMode] = useState<'new' | 'existing'>('new')
  const [branch, setBranch] = useState('')
  const [base, setBase] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    void ideRequest<IdeWorktreeSuggestion>('ide_worktrees_suggest', { projectId: project.id }).then((s) => {
      if (!alive) return
      setSuggestion(s); setBranch(s.branch); setBase(s.baseBranch ?? '')
    }, (e) => setError((e as Error).message))
    void ideRequest<IdeGitBranches>('ide_git_branches', { projectId: project.id }).then((b) => { if (alive) setBranches(b) }, () => {})
    return () => { alive = false }
  }, [project.id])

  const free = (branches?.local ?? []).filter((b) => !suggestion?.unavailableBranches.includes(b))
  const create = async () => {
    setBusy(true); setError(null)
    try {
      onCreated(await createWorktree(project.id, mode === 'new'
        ? { branch: branch.trim(), newBranch: true, ...(base.trim() ? { base: base.trim() } : {}) }
        : { branch, newBranch: false }))
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }

  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <form className="ide-dialog" onMouseDown={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); void create() }}>
        <h3>New worktree in {project.name}</h3>
        <p className="ide-dialog-text">A second checkout of this repository, in its own folder, on its own branch.</p>
        <fieldset className="ide-choice">
          <legend>Branch</legend>
          <label><input type="radio" name="wt-mode" checked={mode === 'new'} onChange={() => { setMode('new'); setBranch(suggestion?.branch ?? '') }} />New branch</label>
          <label><input type="radio" name="wt-mode" checked={mode === 'existing'} disabled={!free.length} onChange={() => { setMode('existing'); setBranch(free[0] ?? '') }} />Existing branch</label>
        </fieldset>
        {mode === 'new'
          ? <>
              <label className="ide-field">Branch name<input autoFocus value={branch} onChange={(e) => setBranch(e.target.value)} aria-label="Branch name" /></label>
              <label className="ide-field">Creates branch from<input value={base} onChange={(e) => setBase(e.target.value)} placeholder="HEAD" aria-label="Base branch" /></label>
            </>
          : <label className="ide-field">Checks out
              <select value={branch} onChange={(e) => setBranch(e.target.value)} aria-label="Existing branch">
                {free.map((b) => <option key={b} value={b}>{b}</option>)}
              </select>
            </label>}
        {branch.trim() && <div className="ide-hint">Folder: <code>.worktree/{dirName(branch.trim())}</code></div>}
        {error && <div className="ide-error" role="alert">{error}</div>}
        <div className="ide-dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn" disabled={busy || !branch.trim() || !suggestion}>{busy ? 'Creating…' : 'Create worktree'}</button>
        </div>
      </form>
    </div>
  )
}

/** Setup and cleanup scripts for the project's worktrees (bash; run in the worktree with YURI_IDE_* set). */
export function ProjectScriptsDialog({ project, onClose }: { project: IdeProject; onClose(): void }) {
  const [setup, setSetup] = useState(project.worktreeSetup ?? '')
  const [cleanup, setCleanup] = useState(project.worktreeCleanup ?? '')
  const [error, setError] = useState<string | null>(null)
  const save = async () => {
    try {
      await ideRequest('ide_projects_update', { id: project.id, patch: { worktreeSetup: setup.trim() ? setup : null, worktreeCleanup: cleanup.trim() ? cleanup : null } })
      onClose()
    } catch (e) { setError((e as Error).message) }
  }
  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <form className="ide-dialog ide-dialog-wide" onMouseDown={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); void save() }}>
        <h3>Setup and cleanup — {project.name}</h3>
        <p className="ide-dialog-text">
          Bash scripts run in a worktree of this project. Setup runs in a terminal after a worktree is created; cleanup runs before
          one is deleted, and if it fails the worktree is kept. Both see YURI_IDE_ROOT_PATH, YURI_IDE_WORKTREE_PATH and YURI_IDE_WORKTREE_BRANCH.
          Files listed in the project&apos;s <code>.worktreeinclude</code> (gitignored ones, like <code>.env</code>) are copied into new worktrees.
        </p>
        <label className="ide-field">Worktree setup<textarea rows={4} value={setup} onChange={(e) => setSetup(e.target.value)} placeholder="pnpm install" spellCheck={false} /></label>
        <label className="ide-field">Worktree cleanup<textarea rows={3} value={cleanup} onChange={(e) => setCleanup(e.target.value)} placeholder="docker compose down" spellCheck={false} /></label>
        {error && <div className="ide-error" role="alert">{error}</div>}
        <div className="ide-dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn">Save</button>
        </div>
      </form>
    </div>
  )
}
