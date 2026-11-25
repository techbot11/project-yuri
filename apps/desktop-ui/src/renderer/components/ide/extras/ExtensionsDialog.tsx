// Yuri IDE: what each agent has installed — Claude Code's skills (yours, the project's, and those plugins bring),
// plugins, MCP servers and sub-agents, and its plugin marketplaces; opencode's agents, commands and MCP servers
// (read-only: opencode has no install CLI). Every change runs the agent's own CLI, only when clicked.

import { useEffect, useState } from 'react'
import '../../../styles/ide-extras.css'
import { useIdeStore } from '../../../stores/ide'
import { ideRequest } from '../../../lib/ide-messages'
import { ideNative } from '../../../lib/ide-sidebar'
import type { ActionResult, ExtItem, ExtList, Marketplace } from '../../../lib/ide-extras'

type Agent = 'claude' | 'opencode'
const SECTIONS: Record<Agent, { key: string; label: string }[]> = {
  claude: [{ key: 'skills', label: 'Skills' }, { key: 'plugins', label: 'Plugins' }, { key: 'mcp', label: 'MCP servers' }, { key: 'agents', label: 'Agents' }, { key: 'market', label: 'Marketplaces' }],
  opencode: [{ key: 'agents', label: 'Agents' }, { key: 'commands', label: 'Commands' }, { key: 'mcp', label: 'MCP servers' }],
}

export default function ExtensionsDialog({ projectId, onClose }: { projectId: string | null; onClose(): void }) {
  const project = useIdeStore((s) => s.state?.projects.find((p) => p.id === projectId) ?? null)
  const [agent, setAgent] = useState<Agent>('claude')
  const [section, setSection] = useState('skills')
  const [list, setList] = useState<ExtList | null>(null)
  const [markets, setMarkets] = useState<Marketplace[] | null>(null)
  const [updates, setUpdates] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [source, setSource] = useState('')

  const load = () => {
    setError(null)
    if (section === 'market') { setMarkets(null); void ideRequest<Marketplace[]>('ide_market_list').then(setMarkets).catch((e) => setError((e as Error).message)); return }
    setList(null)
    void ideRequest<ExtList>('ide_ext_list', { projectId, agent, section }).then(setList).catch((e) => setError((e as Error).message))
  }
  useEffect(load, [agent, section, projectId])   // eslint-disable-line react-hooks/exhaustive-deps

  /** Runs one CLI action; its own failure message is shown as is. */
  const act = async (key: string, type: string, payload: Record<string, unknown>, done: string) => {
    setBusy(key); setError(null); setNotice(null)
    try {
      const r = await ideRequest<ActionResult>(type, payload)
      if (!r.ok) setError(r.error); else { setNotice(done); load() }
    } catch (e) { setError((e as Error).message) } finally { setBusy(null) }
  }
  const trash = async (item: ExtItem) => {
    if (!item.sourcePath || !window.confirm(`Move “${item.name}” to the Trash?`)) return
    setError(null)
    try {
      const t = await ideRequest<{ path: string }>('ide_ext_trash_target', { projectId, sourcePath: item.sourcePath })
      const r = await (ideNative().trash?.(t.path) ?? Promise.resolve({ ok: false, error: 'Not available outside the app' }))
      if (!r.ok) throw new Error(r.error ?? 'Could not move it to the Trash')
      setNotice(`${item.name} moved to the Trash.`); load()
    } catch (e) { setError((e as Error).message) }
  }
  const checkUpdates = () => void ideRequest<{ ref: string; latestVersion: string; updateAvailable: boolean }[]>('ide_market_updates')
    .then((u) => { const m = Object.fromEntries(u.filter((x) => x.updateAvailable).map((x) => [x.ref, x.latestVersion])); setUpdates(m); setNotice(Object.keys(m).length ? `${Object.keys(m).length} update${Object.keys(m).length === 1 ? '' : 's'} available.` : 'Everything is up to date.') })
    .catch((e) => setError((e as Error).message))

  const row = (item: ExtItem, scope: 'global' | 'project') => (
    <div key={item.id} className="ide-x-row">
      <span className="ide-x-title" title={item.sourcePath}>{item.name}{item.version ? <span className="ide-x-meta"> {item.version}</span> : null}</span>
      <span className="ide-x-meta ide-x-desc" title={item.description}>{item.description}</span>
      {updates[item.name] && <span className="ide-role-tag">update {updates[item.name]}</span>}
      {item.canToggle && (
        <label className="ide-check"><input type="checkbox" checked={item.enabled} disabled={busy === item.id}
          onChange={() => void act(item.id, 'ide_ext_plugin', { action: item.enabled ? 'disable' : 'enable', ref: item.name }, `${item.name} ${item.enabled ? 'disabled' : 'enabled'}.`)} />Enabled</label>
      )}
      {agent === 'claude' && section === 'plugins' && <>
        <button type="button" className="btn" disabled={busy === item.id} onClick={() => void act(item.id, 'ide_ext_plugin', { action: 'update', ref: item.name }, `${item.name} updated.`)}>Update</button>
        <button type="button" className="btn" data-danger="" disabled={busy === item.id} onClick={() => window.confirm(`Uninstall ${item.name}?`) && void act(item.id, 'ide_ext_plugin', { action: 'uninstall', ref: item.name }, `${item.name} uninstalled.`)}>Uninstall</button>
      </>}
      {agent === 'claude' && section === 'mcp' && (
        <button type="button" className="btn" data-danger="" disabled={busy === item.id} onClick={() => window.confirm(`Remove the MCP server ${item.name}?`) && void act(item.id, 'ide_ext_mcp_remove', { name: item.name, scope, projectId }, `${item.name} removed.`)}>Remove</button>
      )}
      {agent === 'claude' && (section === 'skills' || section === 'agents') && item.canDelete && <button type="button" className="btn" data-danger="" onClick={() => void trash(item)}>Delete</button>}
    </div>
  )

  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <div className="ide-dialog ide-x-dialog" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="Extensions">
        <div className="ide-x-head">
          <h3>Extensions</h3>
          <div className="ide-side-tabs" role="tablist">
            {(['claude', 'opencode'] as Agent[]).map((a) => (
              <button key={a} type="button" role="tab" aria-selected={agent === a} data-on={agent === a ? '' : undefined} onClick={() => { setAgent(a); setSection(SECTIONS[a][0]!.key) }}>{a === 'claude' ? 'Claude Code' : 'opencode'}</button>
            ))}
          </div>
          {project && <span className="ide-x-meta">Project: {project.name}</span>}
        </div>
        <div className="ide-side-tabs ide-x-sections" role="tablist">
          {SECTIONS[agent].map((s) => <button key={s.key} type="button" role="tab" aria-selected={section === s.key} data-on={section === s.key ? '' : undefined} onClick={() => setSection(s.key)}>{s.label}</button>)}
        </div>
        {error && <div className="ide-error" role="alert">{error}</div>}
        {notice && <div className="ide-notice" role="status">{notice}</div>}
        <div className="ide-x-body">
          {section !== 'market' && !list && !error && <div className="ide-empty">Reading…</div>}
          {section !== 'market' && list && <>
            <div className="ide-task-label">Yours (every project)</div>
            {list.global.length ? list.global.map((i) => row(i, 'global')) : <div className="ide-hint">None.</div>}
            {project && <><div className="ide-task-label">This project</div>{list.project.length ? list.project.map((i) => row(i, 'project')) : <div className="ide-hint">None.</div>}</>}
            {list.groups?.map((g) => <div key={g.key}><div className="ide-task-label">From plugin {g.label}{g.version ? ` ${g.version}` : ''}</div>{g.items.map((i) => row(i, 'global'))}</div>)}
            {agent === 'claude' && section === 'plugins' && <div className="ide-dialog-actions"><button type="button" className="btn" onClick={checkUpdates}>Check for updates</button></div>}
            {agent === 'opencode' && <p className="ide-hint">opencode has no install command: change these in your opencode config.</p>}
          </>}
          {section === 'market' && <>
            <form className="ide-x-add" onSubmit={(e) => { e.preventDefault(); if (source.trim()) void act('add', 'ide_market_add', { source: source.trim(), scope: 'user' }, 'Marketplace added.').then(() => setSource('')) }}>
              <input value={source} onChange={(e) => setSource(e.target.value)} placeholder="owner/repo, a git URL or a folder" aria-label="Marketplace source" />
              <button type="submit" className="btn" disabled={!source.trim() || busy === 'add'}>Add marketplace</button>
              <button type="button" className="btn" disabled={busy === 'update-all'} onClick={() => void act('update-all', 'ide_market_update', {}, 'Marketplaces updated.')}>Update all</button>
            </form>
            {!markets && !error && <div className="ide-empty">Asking Claude Code…</div>}
            {markets?.map((m) => (
              <section key={m.name} className="ide-usage-card">
                <div className="ide-x-head">
                  <strong>{m.name}</strong><span className="ide-x-meta">{m.origin}</span>
                  <button type="button" className="btn" disabled={busy === `u:${m.name}`} onClick={() => void act(`u:${m.name}`, 'ide_market_update', { name: m.name }, `${m.name} updated.`)}>Update</button>
                  <button type="button" className="btn" data-danger="" disabled={busy === `r:${m.name}`} onClick={() => window.confirm(`Remove the marketplace ${m.name}?`) && void act(`r:${m.name}`, 'ide_market_remove', { name: m.name }, `${m.name} removed.`)}>Remove</button>
                </div>
                {m.plugins.map((pl) => (
                  <div key={pl.ref} className="ide-x-row">
                    <span className="ide-x-title">{pl.name}{pl.version ? <span className="ide-x-meta"> {pl.version}</span> : null}</span>
                    <span className="ide-x-meta ide-x-desc" title={pl.description}>{pl.description}</span>
                    {pl.installed
                      ? <span className="ide-role-tag">installed{pl.installedVersion ? ` ${pl.installedVersion}` : ''}</span>
                      : <button type="button" className="btn" disabled={busy === pl.ref} onClick={() => void act(pl.ref, 'ide_market_install', { ref: pl.ref, scope: 'user' }, `${pl.name} installed.`)}>Install</button>}
                  </div>
                ))}
              </section>
            ))}
          </>}
        </div>
        <div className="ide-dialog-actions"><button type="button" className="btn" onClick={onClose}>Close</button></div>
      </div>
    </div>
  )
}
