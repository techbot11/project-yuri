import { useEffect, useMemo, useState } from 'react'
import { useSettingsStore, type SettingsConfig, type SettingsUpdate } from '../../stores/settings'
import { useVaultStore } from '../../stores/vault'
import { useConnectionStore } from '../../stores/connection'
import { useThinkerStore } from '../../stores/thinker'
import { useLessonsStore } from '../../stores/lessons'
import {
  addFallback, agentOptions, capabilityNotes, draftForAgent, effortOptions, fallbackCandidates, fromSetting, MAX_FALLBACKS,
  opencodeOnly, setTierModel, toUpdate, withLiveStatus,
  type AgentDraft, type AgentId, type BrainForm, type AgentInfo, type Effort, type Tier, type TierDraft,
} from '../../lib/brain-choice'

// Re-export types for use in other components
export type { AgentInfo, AgentId, TierDraft }
import { Section, Switch } from '../ui'
import ModelPicker from '../ui/ModelPicker'

/**
 * The Settings sections for what used to be environment variables (.env). They
 * save to ~/.yuri/config.json through the daemon, which validates and answers;
 * these show the daemon's answer, never an optimistic guess.
 */

const VOICES = [
  { name: 'Kore', desc: 'Warm, quick, high-energy. The default.' },
  { name: 'Aoede', desc: 'Breezy and easy-going.' },
  { name: 'Leda', desc: 'Youthful and bright.' },
  { name: 'Zephyr', desc: 'Soft and airy.' },
  { name: 'Puck', desc: 'Playful and fast-paced.' },
  { name: 'Charon', desc: 'Calm and supportive.' },
  { name: 'Fenrir', desc: 'Bold and confident.' },
  { name: 'Orus', desc: 'Firm and steady.' },
  { name: 'Kira', desc: 'Cool and confident, US West Coast. Uses a newer voice model.' },
]

const LANGUAGES = [
  ['en-IN', 'English (India)'], ['en-US', 'English (US)'], ['en-GB', 'English (UK)'],
  ['hi-IN', 'Hindi'], ['gu-IN', 'Gujarati'], ['mr-IN', 'Marathi'], ['ta-IN', 'Tamil'], ['te-IN', 'Telugu'],
  ['bn-IN', 'Bengali'], ['es-ES', 'Spanish'], ['fr-FR', 'French'], ['de-DE', 'German'], ['ja-JP', 'Japanese'],
] as const

interface Props {
  settings: SettingsConfig
  onSave: (update: SettingsUpdate) => void
}

/** A draft that follows the saved value until the user edits it. */
function useDraft<T>(saved: T): [T, (v: T) => void, boolean] {
  const [draft, setDraft] = useState(saved)
  const key = JSON.stringify(saved)
  // A save (or one made in another window) changes `saved`; the draft follows it.
  useEffect(() => { setDraft(JSON.parse(key) as T) }, [key])
  return [draft, setDraft, JSON.stringify(draft) !== key]
}

/** What the daemon said about the last save, shown under the section it concerns. */
function SaveResult({ match }: { match: RegExp }) {
  const errors = useSettingsStore((s) => s.errors).filter((e) => match.test(e))
  const restart = useSettingsStore((s) => s.restart).filter((r) => match.test(r))
  return (
    <>
      {errors.map((e) => <p key={e} className="ferror">{e}</p>)}
      {restart.length > 0 && <p className="fok">Saved. Restart Yuri to apply the new {restart.join(' and ')}.</p>}
    </>
  )
}

export function VoiceSettings({ onSave, settings }: Props) {
  const { voiceName, language, systemPrompt } = settings.voice
  const [lang, setLang, langDirty] = useDraft(language)
  const [prompt, setPrompt, promptDirty] = useDraft(systemPrompt)

  return (
    <Section title="Her voice" note="Saved to config.json. A change reconnects her voice for a moment.">
      <div className="field">
        <label htmlFor="voice">Voice</label>
        <select
          id="voice"
          value={voiceName}
          onChange={(e) => e.target.value !== voiceName && onSave({ voice: { voiceName: e.target.value } })}
        >
          {VOICES.map((v) => <option key={v.name} value={v.name}>{v.name} — {v.desc}</option>)}
        </select>
        <span className="fhint">{VOICES.find((v) => v.name === voiceName)?.desc ?? 'A voice set outside this list.'}</span>
      </div>

      <div className="field" style={{ marginTop: 14 }}>
        <label htmlFor="lang">Language she speaks</label>
        <input id="lang" type="text" list="lang-options" value={lang} onChange={(e) => setLang(e.target.value)} placeholder="en-IN" />
        <datalist id="lang-options">
          {LANGUAGES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </datalist>
        <span className="fhint">A language code like en-IN or gu-IN. She answers only in this language.</span>
      </div>
      <div className="frow" style={{ marginTop: 0 }}>
        <button type="button" className="btn" disabled={!langDirty} onClick={() => onSave({ voice: { language: lang } })}>Save language</button>
      </div>

      <div className="field" style={{ marginTop: 14 }}>
        <label htmlFor="persona">Personality</label>
        <textarea id="persona" rows={8} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        <span className="fhint">Who she is and how she sounds. Her tools and working rules are added after this automatically. Empty restores the default.</span>
      </div>
      <div className="frow" style={{ marginTop: 0 }}>
        <button type="button" className="btn" disabled={!promptDirty} onClick={() => onSave({ voice: { systemPrompt: prompt } })}>Save personality</button>
        <button type="button" className="btn" onClick={() => onSave({ voice: { systemPrompt: '' } })}>Restore default</button>
      </div>
      <SaveResult match={/language|voice|personality|prompt/i} />
    </Section>
  )
}

const TIERS: Array<{ tier: Tier; label: string; hint: string }> = [
  { tier: 'fast', label: 'Fast model', hint: 'Quick lookups and short fact checks.' },
  { tier: 'deep', label: 'Deep model', hint: 'Analysis, comparison, planning — anything multi-step.' },
  { tier: 'max', label: 'Max model', hint: 'Big builds and architecture, only when she is asked to go all out.' },
]

export function TierField({ id, label, hint, info, agents, tier, noneLabel, onChange }: {
  id: string; label: string; hint: string; info: AgentInfo; agents: AgentInfo[]
  tier: TierDraft; noneLabel?: string; onChange: (t: TierDraft) => void
}) {
  const efforts = effortOptions(agents, info.agent, tier.model)
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <ModelPicker id={id} models={info.models} value={tier.model} none={noneLabel} onChange={(m) => onChange(setTierModel(agents, info.agent, tier, m))} />
      {efforts.length > 0 && (
        <select aria-label={`${label} reasoning effort`} value={tier.effort} onChange={(e) => onChange({ ...tier, effort: e.target.value as Effort })}>
          {efforts.map((e) => <option key={e} value={e}>{e === 'default' ? 'Effort: default' : `Effort: ${e}`}</option>)}
        </select>
      )}
      {hint && <span className="fhint">{hint}</span>}
    </div>
  )
}

export function AgentSelect({ id, label, value, agents, allowed, onChange, includeDefault }: {
  id: string; label: string; value: AgentId | ''; agents: AgentInfo[]; allowed?: AgentId[]; onChange: (a: AgentId | '') => void; includeDefault?: boolean
}) {
  const options = agentOptions(agents).filter((o) => !allowed || o.agent === value || allowed.includes(o.agent))
  const current = value ? options.find((o) => o.agent === value) : undefined
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value as AgentId | '')}>
        {includeDefault && <option value="">Use default (primary brain)</option>}
        {options.map((o) => (
          <option key={o.agent} value={o.agent} disabled={o.disabled && o.agent !== value}>
            {o.label}{o.disabled ? ` — ${o.reason}` : ''}
          </option>
        ))}
      </select>
      {current?.disabled && <span className="fhint">{current.reason}. Pick another agent, or she falls back to the next one.</span>}
    </div>
  )
}

function Notes({ info }: { info: AgentInfo | undefined }) {
  if (!info) return null
  return <>{capabilityNotes(info).map((n) => <p key={n} className="fhint">{n}</p>)}</>
}

export function BrainSettings({ onSave, settings, onSend }: Props & { onSend: (msg: Record<string, unknown>) => void }) {
  const list = useSettingsStore((s) => s.thinkerModels)
  const live = useThinkerStore((s) => s.statuses)
  const connected = useConnectionStore((s) => s.link === 'up')
  // Ask the daemon what each agent can run. Only once the daemon link is up (voice need not be) —
  // a message sent while it is down is dropped — and again whenever it reopens.
  useEffect(() => { if (connected) onSend({ type: 'get_thinker_models' }) }, [onSend, connected])

  const agents = useMemo(() => {
    if (!list) return []
    return withLiveStatus(list.agents.length > 0 ? list.agents : opencodeOnly(list.providers), live)
  }, [list, live])
  // Agent defaults are filled at render; the draft is keyed on what is saved, so a refreshed
  // list never wipes an unsaved edit.
  const saved = useMemo(() => fromSetting(settings.brain, settings.thinker, agents), [settings.brain, settings.thinker, agents])
  const [edit, setEdit] = useState<BrainForm | null>(null)
  const savedKey = JSON.stringify([settings.brain ?? null, settings.thinker])
  useEffect(() => { setEdit(null) }, [savedKey])
  const form = edit ?? saved
  const setForm = (f: BrainForm) => setEdit(f)
  const dirty = edit !== null && JSON.stringify(edit) !== JSON.stringify(saved)
  const info = (a: AgentId) => agents.find((x) => x.agent === a)

  if (list === null) {
    return (
      <Section title="Her brain" note="Which agent thinks for her, with which models.">
        <p className="fhint">{connected ? 'Asking each agent what it can run…' : "Waiting for Yuri's daemon…"}</p>
      </Section>
    )
  }

  const setPrimary = (patch: Partial<AgentDraft>) => setForm({ ...form, primary: { ...form.primary, ...patch } })
  const setFallback = (i: number, next: AgentDraft) => setForm({ ...form, fallbacks: form.fallbacks.map((f, j) => (j === i ? next : f)) })
  const candidates = fallbackCandidates(form, agents)
  const primaryInfo = info(form.primary.agent)

  return (
    <Section title="Her brain" note="The agent she thinks with, its models, and who takes over if it can't answer. Saved to config.json and applied at once.">
      <AgentSelect
        id="brain-agent" label="Brain" value={form.primary.agent} agents={agents}
        onChange={(a) => { if (!a) return; const i = info(a); if (i) setForm({ ...form, primary: draftForAgent(i), fallbacks: form.fallbacks.filter((f) => f.agent !== a) }) }}
      />
      <Notes info={primaryInfo} />
      {primaryInfo && TIERS.map((t) => (
        <TierField
          key={t.tier} id={`brain-${t.tier}`} label={t.label} hint={t.hint} info={primaryInfo} agents={agents}
          tier={form.primary[t.tier]}
          noneLabel={t.tier === 'max' ? 'None (use deep)' : primaryInfo.agent === 'opencode' ? (t.tier === 'deep' ? 'opencode default' : 'Same as deep') : undefined}
          onChange={(v) => setPrimary({ [t.tier]: v })}
        />
      ))}

      <h4 className="flabel" style={{ marginTop: 18 }}>Fallbacks</h4>
      <p className="fhint">Tried in order when the brain above is unavailable or out of quota. Each runs its deep model.</p>
      {form.fallbacks.map((f, i) => {
        const fi = info(f.agent)
        return (
          <div key={f.agent}>
            <AgentSelect
              id={`brain-fb-${i}`} label={`Fallback ${i + 1}`} value={f.agent} agents={agents}
              allowed={[f.agent, ...candidates.map((c) => c.agent)]}
              onChange={(a) => { if (!a) return; const n = info(a); if (n) setFallback(i, draftForAgent(n)) }}
            />
            <Notes info={fi} />
            {fi && (
              <TierField
                id={`brain-fb-${i}-deep`} label={`Fallback ${i + 1} deep model`} hint="" info={fi} agents={agents} tier={f.deep}
                noneLabel={fi.agent === 'opencode' ? 'opencode default' : undefined}
                onChange={(v) => setFallback(i, { ...f, deep: v })}
              />
            )}
            <div className="frow" style={{ marginTop: 0 }}>
              <button type="button" className="linkbtn" onClick={() => setForm({ ...form, fallbacks: form.fallbacks.filter((_, j) => j !== i) })}>
                Remove fallback {i + 1}
              </button>
            </div>
          </div>
        )
      })}
      {form.fallbacks.length < MAX_FALLBACKS && candidates.length > 0 && (
        <div className="frow" style={{ marginTop: 0 }}>
          <button type="button" className="btn" onClick={() => setForm(addFallback(form, agents))}>Add a fallback</button>
        </div>
      )}

      <div style={{ marginTop: 14 }}>
        <Switch
          id="brain-smart" title="Smart model choice" checked={form.smartTiers}
          sub="Quick questions use the fast model, hard ones the deep model. Off: she always uses the deep model."
          onChange={(v) => setForm({ ...form, smartTiers: v })}
        />
      </div>

      <div className="frow">
        <button type="button" className="btn" disabled={!dirty} onClick={() => onSave(toUpdate(form))}>Save brain</button>
        <button type="button" className="btn" disabled={!settings.brain} onClick={() => onSave(toUpdate(null))}>Use opencode only (today&apos;s setup)</button>
        <button type="button" className="linkbtn" onClick={() => onSend({ type: 'get_thinker_models', force: true })}>Refresh list</button>
      </div>
      <SaveResult match={/brain|fallback|tier|effort|model|provider/i} />
    </Section>
  )
}

export function AdvancedSettings({ onSave, settings }: Props) {
  const [draft, setDraft, dirty] = useDraft({
    port: String(settings.server.port),
    host: settings.server.host,
    opencodePort: settings.opencode.port ? String(settings.opencode.port) : '',
  })
  const save = () => onSave({
    server: { port: Number(draft.port), host: draft.host },
    opencode: { port: draft.opencodePort.trim() ? draft.opencodePort.trim() : null },
  })
  return (
    <Section title="Advanced" note="Where Yuri listens. These take effect after a restart.">
      <div className="field">
        <label htmlFor="adv-port">Daemon port</label>
        <input id="adv-port" type="number" min={1024} max={65535} value={draft.port} onChange={(e) => setDraft({ ...draft, port: e.target.value })} />
        <span className="fhint">How the windows reach her daemon. Default 9600.</span>
      </div>
      <div className="field">
        <label htmlFor="adv-host">Daemon host</label>
        <input id="adv-host" type="text" value={draft.host} onChange={(e) => setDraft({ ...draft, host: e.target.value })} />
        <span className="fhint">Keep localhost — anything else exposes her daemon to your network.</span>
      </div>
      <div className="field">
        <label htmlFor="adv-oc">opencode port</label>
        <input id="adv-oc" type="number" min={1024} max={65535} value={draft.opencodePort} placeholder="automatic" onChange={(e) => setDraft({ ...draft, opencodePort: e.target.value })} />
        <span className="fhint">Empty picks a free port each start, so it never clashes with your own opencode server.</span>
      </div>
      <div className="frow" style={{ marginTop: 0 }}>
        <button type="button" className="btn" disabled={!dirty} onClick={save}>Save</button>
      </div>
      <SaveResult match={/port|host/i} />
    </Section>
  )
}

/** Where her memory lives: the app's own folder, or the user's Obsidian vault. */
export function MemoryVaultSettings({ onSend }: { onSend: (msg: Record<string, unknown>) => void }) {
  const s = useVaultStore((st) => st.settings)
  const [vaultPath, setVaultPath] = useState('')
  const [subfolder, setSubfolder] = useState('Yuri')
  const [confirm, setConfirm] = useState<null | { memoryVault: Record<string, unknown> }>(null)

  // Re-asked whenever the daemon link (re)opens: one sent while it is down is dropped.
  const linkUp = useConnectionStore((st) => st.link === 'up')
  useEffect(() => { if (linkUp) onSend({ type: 'get_vault_settings' }) }, [onSend, linkUp])
  useEffect(() => {
    if (s?.current.kind === 'obsidian') { setVaultPath(s.current.vaultPath); setSubfolder(s.current.subfolder) }
  }, [s])

  if (!s) return null
  const connected = s.current.kind === 'obsidian'
  const yuri = (window as any).yuri
  const pick = async () => { const p = await yuri?.pickFolder?.(); if (p) setVaultPath(p) }
  const apply = (memoryVault: Record<string, unknown>, moveExisting: boolean) => {
    onSend({ type: 'update_vault_settings', memoryVault, moveExisting })
    setConfirm(null)
  }

  return (
    <div className="vaultset">
      <p className="fhint" style={{ marginTop: 0 }}>
        {connected ? <>Connected to Obsidian — her notes are in <code>{s.roots.writeRoot}</code>, and she can read the rest of the vault.</>
          : <>Managed by Yuri in <code>{s.roots.writeRoot}</code>.</>}
      </p>
      {!s.writeAvailable && <p className="ferror">The vault folder is missing — reconnect it below.</p>}
      {s.detectedVaults.length > 0 && (
        <div className="field">
          <label htmlFor="vault-detected">Obsidian vaults on this Mac</label>
          <select id="vault-detected" value={vaultPath} onChange={(e) => setVaultPath(e.target.value)}>
            <option value="">Choose…</option>
            {s.detectedVaults.map((v) => <option key={v.path} value={v.path}>{v.name} — {v.path}</option>)}
          </select>
        </div>
      )}
      <div className="fgrid">
        <div className="field">
          <label htmlFor="vault-path">Vault folder</label>
          <input id="vault-path" type="text" value={vaultPath} onChange={(e) => setVaultPath(e.target.value)} placeholder="/Users/you/Documents/MyVault" />
        </div>
        <div className="field">
          <label htmlFor="vault-sub">Her folder inside it</label>
          <input id="vault-sub" type="text" value={subfolder} onChange={(e) => setSubfolder(e.target.value)} />
        </div>
      </div>
      <div className="frow">
        <button type="button" className="btn" onClick={pick}>Choose folder…</button>
        <button type="button" className="btn primary" disabled={!vaultPath.trim()}
          onClick={() => setConfirm({ memoryVault: { kind: 'obsidian', vaultPath: vaultPath.trim(), subfolder: subfolder.trim() || 'Yuri' } })}>
          {connected ? 'Update' : 'Connect Obsidian'}
        </button>
        {connected && (
          <>
            <button type="button" className="btn" onClick={() => yuri?.openExternalUri?.(`obsidian://open?path=${encodeURIComponent(s.roots.writeRoot)}`)}>Open in Obsidian</button>
            <button type="button" className="btn" onClick={() => setConfirm({ memoryVault: { kind: 'app' } })}>Disconnect</button>
          </>
        )}
      </div>
      {confirm && (
        <div>
          <p className="fhint">Move her existing notes to the new location? Files already there are never overwritten.</p>
          <div className="frow">
            <button type="button" className="btn primary" onClick={() => apply(confirm.memoryVault, true)}>Move notes</button>
            <button type="button" className="btn" onClick={() => apply(confirm.memoryVault, false)}>Start empty there</button>
            <button type="button" className="btn" onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  )
}

interface NotchBridge {
  getNotchSettings?: () => Promise<{ enabled?: boolean; shortcut?: string } | null>
  setNotchSettings?: (patch: Record<string, unknown>) => Promise<unknown>
  onNotchSettings?: (cb: (s: { enabled?: boolean; shortcut?: string }) => void) => () => void
}

/**
 * The notch's master switch. The notch keeps its own settings file (~/.yuri/notch.json,
 * owned by main, not the daemon); its other options live in the notch itself.
 */
export function NotchSettingsSection() {
  const [state, setState] = useState<{ enabled: boolean; shortcut: string } | null>(null)
  useEffect(() => {
    const b = (window as unknown as { yuri?: NotchBridge }).yuri
    const take = (s: { enabled?: boolean; shortcut?: string } | null | undefined) =>
      setState({ enabled: s?.enabled === true, shortcut: s?.shortcut ?? 'Alt+Space' })
    void b?.getNotchSettings?.().then(take)
    return b?.onNotchSettings?.(take)
  }, [])

  const set = (enabled: boolean) => {
    const b = (window as unknown as { yuri?: NotchBridge }).yuri
    void b?.setNotchSettings?.({ enabled })
  }

  return (
    <Section title="Notch" note="Yuri lives in the notch instead of the menu bar. Turning it off brings the tray back.">
      <Switch
        id="settings-notch"
        title="Live in the notch"
        sub={state ? `Open it with ${state.shortcut.replace('Alt', '⌥').replace('Cmd', '⌘').replace('+', ' ')} or by hovering the notch. Its other options are in the notch.` : 'Reading…'}
        checked={state?.enabled ?? false}
        disabled={!state}
        onChange={set}
      />
    </Section>
  )
}

const LESSON_SOURCE: Record<string, string> = { spoken: 'you said so', ui: 'your feedback', implicit: 'how her offers landed', yuri: 'she noted it herself' }

/**
 * What Yuri learned from feedback (daemon lesson store). Shown so it is never a hidden
 * profile: each one says where it came from and how it scores, and Delete removes it for
 * good. Only lessons that score above zero reach her prompt.
 */
export function LessonsSettings({ onSend }: { onSend: (msg: Record<string, unknown>) => void }) {
  const lessons = useLessonsStore((st) => st.lessons)
  if (lessons === null) return null
  return (
    <>
      <PlaybookChanges onSend={onSend} />
      {lessons.length === 0
        ? <p className="fhint" style={{ marginTop: 0 }}>Nothing yet. Corrections you give her, and how her offers land, show up here.</p>
        : <LessonList lessons={lessons} onSend={onSend} />}
    </>
  )
}

function LessonList({ lessons, onSend }: { lessons: NonNullable<ReturnType<typeof useLessonsStore.getState>['lessons']>; onSend: (msg: Record<string, unknown>) => void }) {
  return (
    <ul className="lessons">
      {lessons.map((l) => (
        <li key={l.id} className="lesson">
          <div className="lesson-text selectable">{l.text}</div>
          <div className="lesson-meta">
            {LESSON_SOURCE[l.source] ?? l.source} · {l.score > 0 ? `score ${l.score}` : 'not used'}
            {l.helpful + l.not_helpful > 0 && ` · ${l.helpful} helpful, ${l.not_helpful} not`}
          </div>
          <button type="button" className="btn danger" onClick={() => onSend({ type: 'delete_lesson', id: l.id })} aria-label={`Delete lesson: ${l.text}`}>
            Delete
          </button>
        </li>
      ))}
    </ul>
  )
}

/** "Changed by Yuri · Undo": her own playbook edits from the last 7 days. Undo restores the file
 *  exactly as it was, and the daemon refuses it (with a message) if the playbook changed since. */
function PlaybookChanges({ onSend }: { onSend: (msg: Record<string, unknown>) => void }) {
  const changes = useLessonsStore((st) => st.changes)
  if (changes.length === 0) return null
  return (
    <ul className="lessons playbook-changes">
      {changes.map((c) => (
        <li key={c.id} className="lesson">
          <div className="lesson-text">
            Changed by Yuri · {c.kind === 'append' ? 'added' : 'rewrote'} the “{c.section}” section of her playbook
          </div>
          <div className="lesson-meta">
            {new Date(c.ts).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}
            {c.revertedAt !== undefined && ' · undone'}
          </div>
          {c.revertedAt === undefined && (
            <button type="button" className="btn" onClick={() => onSend({ type: 'undo_playbook_change', versionId: c.id })}>Undo</button>
          )}
        </li>
      ))}
    </ul>
  )
}

/**
 * Settings → Awareness. What she notices around you stays on this Mac (30 days, frames never stored).
 * Browser page addresses are a separate opt-in: an address can carry an id, and the first lookup makes
 * macOS ask for permission to control that browser — so the prompt only ever follows this switch.
 */
export function AwarenessSettings({ settings, onSave }: Props) {
  const a = settings.awareness ?? { enabled: true, urls: false }
  return (
    <>
      <Switch
        id="awareness-enabled" title="Notice what I'm working on" checked={a.enabled}
        sub="The app and window title in front of you, and your agent sessions' notable moments. Kept on this Mac for 30 days; she uses it to answer “what was I doing?” and to offer help."
        onChange={(v) => onSave({ awareness: { enabled: v } })}
      />
      <Switch
        id="awareness-urls" title="Include browser page addresses" checked={a.enabled && a.urls} disabled={!a.enabled}
        sub="Safari, Chrome and Arc only, without the part after “?”. macOS will ask once per browser for permission to read its address."
        onChange={(v) => onSave({ awareness: { urls: v } })}
      />
    </>
  )
}
