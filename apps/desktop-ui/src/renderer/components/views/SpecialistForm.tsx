import { useState, useEffect } from 'react'
import {
  type SpecialistUI,
  type SpecialistPermissionUI,
  useSpecialistsStore,
} from '../../stores/specialists'
import { useSettingsStore } from '../../stores/settings'
import { useIntegrationsStore } from '../../stores/integrations'
import { useConnectionStore } from '../../stores/connection'
import { autoModeHint, levelSupport, levelLabel } from '../../lib/team/specialist-ui'
import type { SpecialistPrefillUI, SpecialistImportSourceUI } from '../../lib/team/imports'
import { Icon } from '../ui'
import { Overlay } from './connector-ui'
import ModelPicker from '../ui/ModelPicker'
import Switch from '../ui/Switch'
import { DEFAULT_TIME_LIMIT, INSTRUCTIONS_MAX, instructionsTooLong, pickColor, SPECIALIST_COLORS, SPECIALIST_TIME_LIMITS, type SpecialistColor, type SpecialistTimeLimit } from '../../lib/team/specialist-ui'

const STARTER_TEMPLATES = {
  'Code reviewer': {
    name: 'Code reviewer',
    goodAt: 'Reviewing diffs and pull requests — bugs, risky changes, missing tests.',
    instructions:
      'Review like a senior engineer on this repo. Lead with anything blocking, then nits. Cite file:line. Never edit files.',
    permission: 'readonly' as SpecialistPermissionUI,
  },
  Researcher: {
    name: 'Researcher',
    goodAt: 'Finding things out on the web and in docs, then writing a short brief with sources.',
    instructions:
      'Search widely, prefer primary sources, keep the brief under 300 words, and link everything.',
    permission: 'ask' as SpecialistPermissionUI,
  },
}

const PERMISSION_OPTIONS: SpecialistPermissionUI[] = ['readonly', 'ask', 'edits']
// Every effort shared-types accepts; the buttons a model doesn't offer are disabled.
const EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh', 'max']

const newRequestId = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

export interface SpecialistFormProps {
  editing?: SpecialistUI
  prefill?: SpecialistPrefillUI
  source?: SpecialistImportSourceUI
  projectDirs: string[]
  onSend: (msg: Record<string, unknown>) => void
  onClose: () => void
}

export default function SpecialistForm({
  editing,
  prefill,
  source,
  projectDirs,
  onSend,
  onClose,
}: SpecialistFormProps) {
  const link = useConnectionStore((s) => s.link)
  const linkUp = link === 'up'
  const opResults = useSpecialistsStore((s) => s.opResults)
  const thinkerModels = useSettingsStore((s) => s.thinkerModels)
  const connectors = useIntegrationsStore((s) => s.connectors)
  const specialists = useSpecialistsStore((s) => s.specialists)

  const availableAgents = thinkerModels?.agents ?? []
  const connectedConnectors = connectors
    .filter((c) => c.status === 'connected')
    .map((c) => c.manifest.id)

  const defaultAgentId = availableAgents[0]?.agent ?? 'claude'
  const defaultAgentInfo = availableAgents.find((a) => a.agent === defaultAgentId)
  const defaultModel = defaultAgentInfo?.models[0]?.model ?? 'sonnet'

  const [name, setName] = useState(prefill?.name ?? editing?.name ?? '')
  const [timeLimitMin, setTimeLimitMin] = useState<SpecialistTimeLimit>(editing?.timeLimitMin ?? DEFAULT_TIME_LIMIT)
  const [autoMode, setAutoMode] = useState(editing?.autoMode ?? false)
  const [color, setColor] = useState<SpecialistColor>(editing?.color ?? pickColor(specialists.filter((s) => s.enabled).map((s) => s.color)))
  const [goodAt, setGoodAt] = useState(prefill?.goodAt ?? editing?.goodAt ?? '')
  const [instructions, setInstructions] = useState(prefill?.instructions ?? editing?.instructions ?? '')
  const [agent, setAgent] = useState(prefill?.agent ?? editing?.agent ?? defaultAgentId)
  const [model, setModel] = useState(prefill?.model ?? editing?.model ?? defaultModel)
  const [effort, setEffort] = useState(editing?.effort ?? 'default')

  // The agent and model lists come from the daemon on request, and only Settings and the Agents tab asked for
  // them — after a reload the form opened with none (an empty Agent list, a bare text box for the model).
  const agentsLoading = thinkerModels === null
  useEffect(() => {
    if (linkUp && agentsLoading) onSend({ type: 'get_thinker_models' })
  }, [linkUp, agentsLoading, onSend])

  // A new specialist was seeded with the fallback 'claude'/'sonnet' before the list came; once it is here, move
  // to a real agent and model if those are not in it. An edit or an import keeps its own values.
  useEffect(() => {
    if (agentsLoading || editing || prefill || !availableAgents.length) return
    const info = availableAgents.find((a) => a.agent === agent) ?? availableAgents[0]
    if (info.agent !== agent) setAgent(info.agent)
    if (!info.models.some((m) => m.model === model)) setModel(info.models[0]?.model ?? '')
  }, [agentsLoading]) // eslint-disable-line react-hooks/exhaustive-deps
  const [permission, setPermission] = useState<SpecialistPermissionUI>(
    prefill?.permission ?? editing?.permission ?? 'readonly'
  )
  const [folders, setFolders] = useState<string[]>(editing?.folders ?? [])
  const [chosenConnectors, setChosenConnectors] = useState<string[]>(
    editing?.connectors ?? []
  )
  const [skills, setSkills] = useState<string[]>(editing?.skills ?? [])
  const [newSkillText, setNewSkillText] = useState('')

  const [saveRequestId, setSaveRequestId] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})

  const currentAgentInfo = availableAgents.find((a) => a.agent === agent)
  const currentLevelSupport = levelSupport(currentAgentInfo)
  // Default (no variant) runs on every model; any other effort only where the model offers it.
  const modelEfforts = currentAgentInfo?.models.find((m) => m.model === model)?.efforts
  const effortOffered = (eff: string): boolean =>
    eff === 'default' || !modelEfforts || (modelEfforts as readonly string[]).includes(eff)

  // A new agent or model may not offer the chosen effort: fall back to Default rather than keep a disabled,
  // still-selected button that the save then refuses ("This effort is not offered").
  useEffect(() => {
    if (!effortOffered(effort)) setEffort('default')
  }, [agent, model, modelEfforts]) // eslint-disable-line react-hooks/exhaustive-deps

  // When changing agent, adapt model and effort choices
  const handleAgentChange = (newAgent: string) => {
    setAgent(newAgent)
    const info = availableAgents.find((a) => a.agent === newAgent)
    if (info && info.models.length > 0) {
      setModel(info.models[0].model)
    }
    const sup = levelSupport(info)
    if (!sup[permission].ok) {
      if (sup.readonly.ok) setPermission('readonly')
      else if (sup.ask.ok) setPermission('ask')
      else if (sup.edits.ok) setPermission('edits')
    }
  }

  const applyTemplate = (templateKey: keyof typeof STARTER_TEMPLATES) => {
    const tmpl = STARTER_TEMPLATES[templateKey]
    setName(tmpl.name)
    setGoodAt(tmpl.goodAt)
    setInstructions(tmpl.instructions)
    if (currentLevelSupport[tmpl.permission].ok) {
      setPermission(tmpl.permission)
    }
  }

  // Handle opResult from save
  useEffect(() => {
    if (!saveRequestId) return
    const res = opResults[saveRequestId]
    if (!res) return

    if (res.ok) {
      onClose()
    } else if (res.errors) {
      setFieldErrors(res.errors)
      setSaveRequestId(null)
    }
  }, [saveRequestId, opResults, onClose])

  const toggleConnector = (connId: string) => {
    setChosenConnectors((prev) =>
      prev.includes(connId) ? prev.filter((c) => c !== connId) : [...prev, connId]
    )
  }

  const toggleFolder = (f: string) => {
    setFolders((prev) =>
      prev.includes(f) ? prev.filter((p) => p !== f) : [...prev, f]
    )
  }

  const addSkill = () => {
    const trimmed = newSkillText.trim()
    if (trimmed && !skills.includes(trimmed)) {
      setSkills((prev) => [...prev, trimmed])
      setNewSkillText('')
    }
  }

  const removeSkill = (sk: string) => {
    setSkills((prev) => prev.filter((s) => s !== sk))
  }

  const isOverLimit = instructionsTooLong(instructions)

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault()
    if (isOverLimit) {
      setFieldErrors({ instructions: `Instructions must be at most ${INSTRUCTIONS_MAX.toLocaleString()} characters` })
      return
    }
    setFieldErrors({})
    const reqId = newRequestId('spec')
    setSaveRequestId(reqId)

    const payload = {
      name: name.trim(),
      color,
      timeLimitMin,
      autoMode,
      goodAt: goodAt.trim(),
      instructions: instructions.trim(),
      agent,
      model,
      effort,
      permission,
      folders,
      connectors: chosenConnectors,
      skills,
    }

    if (editing) {
      onSend({
        type: 'update_specialist',
        requestId: reqId,
        id: editing.id,
        patch: payload,
        // Reviewing a "Changed on disk" update: the file's new hash, so the button clears once saved.
        ...(source ? { source } : {}),
      })
    } else {
      onSend({
        type: 'create_specialist',
        requestId: reqId,
        // Inside `input`, where the daemon reads it: beside it, every import was saved with no source.
        input: source ? { ...payload, source } : payload,
      })
    }
  }

  const title = editing ? `Edit ${editing.name}` : source ? 'Review imported agent' : 'New specialist'

  return (
    <Overlay title={title} head={<h2>{title}</h2>} onClose={onClose}>
      <form className="rt-form" onSubmit={handleSave} autoComplete="off">
        {!editing && (
          <div className="field">
            <span className="flabel">Starter templates</span>
            <div className="chips">
              <button
                type="button"
                className="chip"
                onClick={() => applyTemplate('Code reviewer')}
              >
                Code reviewer
              </button>
              <button
                type="button"
                className="chip"
                onClick={() => applyTemplate('Researcher')}
              >
                Researcher
              </button>
            </div>
          </div>
        )}

        <div className="field">
          <label htmlFor="f-name">Name</label>
          <input
            id="f-name"
            type="text"
            value={name}
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Code reviewer"
            required
          />
          {fieldErrors.name && <div className="ferror">{fieldErrors.name}</div>}
        </div>

        <div className="field">
          <span className="flabel">Colour</span>
          <div className="chips" role="group" aria-label="Colour">
            {SPECIALIST_COLORS.map(({ id, hex }) => (
              <button
                key={id}
                type="button"
                aria-pressed={color === id}
                aria-label={id}
                title={id}
                onClick={() => setColor(id)}
                style={{
                  width: 28,
                  height: 28,
                  minWidth: 28,
                  padding: 0,
                  borderRadius: '50%',
                  background: hex,
                  border: color === id ? '2px solid var(--ink)' : '2px solid transparent',
                }}
              />
            ))}
          </div>
        </div>

        <div className="fgrid">
          <div className="field">
            <label htmlFor="f-agent">Agent</label>
            <div className="selwrap">
              <select
                id="f-agent"
                value={agentsLoading ? '' : agent}
                disabled={agentsLoading}
                onChange={(e) => handleAgentChange(e.target.value)}
              >
                {agentsLoading && <option value="">Loading agents…</option>}
                {availableAgents.map((a) => (
                  <option key={a.agent} value={a.agent}>
                    {a.agent === 'claude'
                      ? 'Claude Code'
                      : a.agent === 'agy'
                      ? 'Antigravity (agy)'
                      : a.agent}
                  </option>
                ))}
              </select>
            </div>
            {fieldErrors.agent && <div className="ferror">{fieldErrors.agent}</div>}
          </div>

          <div className="field">
            <label htmlFor="f-model">Model</label>
            {agentsLoading ? (
              <div className="selwrap">
                <select id="f-model" disabled value="">
                  <option value="">Loading models…</option>
                </select>
              </div>
            ) : (
              <ModelPicker
                id="f-model"
                models={currentAgentInfo?.models ?? []}
                value={model}
                onChange={setModel}
              />
            )}
            {fieldErrors.model && <div className="ferror">{fieldErrors.model}</div>}
          </div>
        </div>

        <div className="field">
          <span className="flabel">Effort</span>
          {agent === 'agy' ? (
            <span className="fhint">
              Antigravity effort is set by picking a -low or -high model.
            </span>
          ) : (
            <div className="seg" role="group" aria-label="Effort">
              {EFFORTS.map((eff) => (
                <button
                  key={eff}
                  type="button"
                  aria-pressed={effort === eff}
                  disabled={!effortOffered(eff)}
                  title={effortOffered(eff) ? undefined : 'This model has no such effort'}
                  onClick={() => setEffort(eff)}
                >
                  {eff}
                </button>
              ))}
            </div>
          )}
          {fieldErrors.effort && <div className="ferror">{fieldErrors.effort}</div>}
        </div>

        <div className="field">
          <label htmlFor="f-good">Good at</label>
          <input
            id="f-good"
            type="text"
            value={goodAt}
            maxLength={160}
            onChange={(e) => setGoodAt(e.target.value)}
            placeholder="One line — Yuri reads this to decide when to pick it"
            required
          />
          <span className="fhint">
            Yuri reads this line to pick a specialist when you don’t name one.
          </span>
          {fieldErrors.goodAt && <div className="ferror">{fieldErrors.goodAt}</div>}
        </div>

        <div className="field">
          <label htmlFor="f-instr">Instructions</label>
          <textarea
            id="f-instr"
            rows={4}
            value={instructions}
            onChange={(e) => {
              const val = e.target.value
              setInstructions(val)
              if (val.length > INSTRUCTIONS_MAX) {
                setFieldErrors((prev) => ({ ...prev, instructions: `Instructions must be at most ${INSTRUCTIONS_MAX.toLocaleString()} characters` }))
              } else {
                setFieldErrors((prev) => {
                  const next = { ...prev }
                  delete next.instructions
                  return next
                })
              }
            }}
            placeholder="How it should work, in your words"
          />
          <div className="tm-instr-foot">
            {fieldErrors.instructions ? <div className="ferror">{fieldErrors.instructions}</div> : <span />}
            <span className="tm-instr-count" data-over={isOverLimit || undefined}>
              {instructions.length.toLocaleString()} / {INSTRUCTIONS_MAX.toLocaleString()}
            </span>
          </div>
        </div>

        <div className="field">
          <span className="flabel">Permission level</span>
          <div className="seg" role="radiogroup" aria-label="Permission level">
            {PERMISSION_OPTIONS.map((opt) => {
              const sup = currentLevelSupport[opt]
              return (
                <button
                  key={opt}
                  type="button"
                  role="radio"
                  aria-checked={permission === opt}
                  aria-pressed={permission === opt}
                  disabled={!sup.ok}
                  title={!sup.ok ? sup.reason : undefined}
                  onClick={() => setPermission(opt)}
                >
                  {levelLabel(opt)}
                  {!sup.ok && ' (disabled)'}
                </button>
              )
            })}
          </div>
          {fieldErrors.permission && (
            <div className="ferror">{fieldErrors.permission}</div>
          )}
          {!currentLevelSupport[permission].ok && (
            <span className="fwarn">
              {currentLevelSupport[permission].reason}
            </span>
          )}
        </div>

        <div className="field">
          <Switch
            id="specialist-auto-mode"
            title="Auto mode"
            sub={autoModeHint(permission)}
            checked={autoMode}
            onChange={setAutoMode}
          />
          {fieldErrors.autoMode && <div className="ferror">{fieldErrors.autoMode}</div>}
        </div>

        <div className="field">
          <span className="flabel">Time limit</span>
          <div className="seg" role="radiogroup" aria-label="Time limit">
            {SPECIALIST_TIME_LIMITS.map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={timeLimitMin === m}
                aria-pressed={timeLimitMin === m}
                onClick={() => setTimeLimitMin(m)}
              >
                {m} min
              </button>
            ))}
          </div>
          <span className="fhint">The most one run may take. A run with no new step for 10 minutes is stopped sooner.</span>
          {fieldErrors.timeLimitMin && <div className="ferror">{fieldErrors.timeLimitMin}</div>}
        </div>

        <div className="field">
          <span className="flabel">Folders</span>
          {projectDirs.length > 0 ? (
            <>
            <div className="chips specialist-folder-chips">
              {projectDirs.map((dir) => (
                <button
                  key={dir}
                  type="button"
                  className="chip"
                  data-on={folders.includes(dir)}
                  aria-pressed={folders.includes(dir)}
                  onClick={() => toggleFolder(dir)}
                >
                  {folders.includes(dir) && (
                    <svg className="specialist-folder-check" viewBox="0 0 14 14" aria-hidden="true">
                      <path d="m2.5 7.2 3 3 6-6.2" />
                    </svg>
                  )}
                  {dir}
                </button>
              ))}
            </div>
            <span className="fhint">Click to choose. None chosen: it works only in Yuri's workspace.</span>
            </>
          ) : (
            <span className="fhint">
              No project folders configured in Settings.
            </span>
          )}
          {fieldErrors.folders && <div className="ferror">{fieldErrors.folders}</div>}
        </div>

        <div className="field">
          <span className="flabel">Connectors</span>
          {connectedConnectors.length > 0 ? (
            <div className="chips">
              {connectedConnectors.map((c) => (
                <button
                  key={c}
                  type="button"
                  className="chip"
                  data-on={chosenConnectors.includes(c)}
                  aria-pressed={chosenConnectors.includes(c)}
                  onClick={() => toggleConnector(c)}
                >
                  {c}
                </button>
              ))}
            </div>
          ) : (
            <span className="fhint">No connected integrations available.</span>
          )}
          {fieldErrors.connectors && (
            <div className="ferror">{fieldErrors.connectors}</div>
          )}
        </div>

        <div className="field">
          <span className="flabel">Skills</span>
          {skills.length > 0 && (
            <div className="chips" style={{ marginBottom: 6 }}>
              {skills.map((sk) => (
                <span key={sk} className="chip" style={{ display: 'inline-flex', gap: 6 }}>
                  {sk}
                  <button
                    type="button"
                    style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                    onClick={() => removeSkill(sk)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              value={newSkillText}
              onChange={(e) => setNewSkillText(e.target.value)}
              placeholder="Add skill name (e.g. superpowers)"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  addSkill()
                }
              }}
            />
            <button type="button" className="btn" onClick={addSkill}>
              Add
            </button>
          </div>
        </div>

        <div className="frow" style={{ marginTop: 16 }}>
          <button
            type="submit"
            className="btn primary"
            disabled={!linkUp || saveRequestId !== null || isOverLimit}
          >
            {editing ? 'Save changes' : <><Icon name="plus" /> Create specialist</>}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Overlay>
  )
}
