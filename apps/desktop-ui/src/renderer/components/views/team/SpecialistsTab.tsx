import { useRef, useState, useEffect } from 'react'
import {
  type SpecialistUI,
  useSpecialistsStore,
} from '../../../stores/specialists'
import { INSTRUCTIONS_MAX, instructionsTooLong, levelLabel, modelDisplayName, specialistHex } from '../../../lib/team/specialist-ui'
import { alwaysGrantsFor, grantLabel } from '../../../lib/team/rules'
import { useSettingsStore } from '../../../stores/settings'
import type { SpecialistImportUI } from '../../../stores/specialists'
import { Icon, Switch } from '../../ui'
import Markdown from '../../ui/Markdown'

const DELETE_CONFIRM_MS = 3000

export interface SpecialistsTabProps {
  onNewSpecialist: () => void
  onEditSpecialist: (s: SpecialistUI) => void
  onSend: (msg: Record<string, unknown>) => void
  linkUp: boolean
  onReviewImport: (offer: SpecialistImportUI, specialist?: SpecialistUI) => void
}

function SpecialistCard({
  specialist,
  yuriChangeReason,
  onEdit,
  onSend,
  linkUp,
  onReviewImport,
}: {
  specialist: SpecialistUI
  yuriChangeReason?: { versionId: string; reason: string }
  onEdit: () => void
  onSend: (msg: Record<string, unknown>) => void
  linkUp: boolean
  onReviewImport: (offer: SpecialistImportUI, specialist?: SpecialistUI) => void
}) {
  const [confirming, setConfirming] = useState(false)
  const thinkerModels = useSettingsStore((s) => s.thinkerModels)
  const modelName = modelDisplayName(thinkerModels?.agents, specialist.agent, specialist.model)
  // What you chose "Always" for on this specialist's permission cards. Removing one makes the next run ask again.
  const grants = alwaysGrantsFor(useSpecialistsStore((s) => s.policy), specialist.id)
  const removeGrant = (id: string) => onSend({ type: 'delete_specialist_rule', requestId: `grant-${Date.now().toString(36)}`, id })
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current)
  }, [])

  const handleToggle = () => {
    onSend({
      type: 'set_specialist_enabled',
      id: specialist.id,
      enabled: !specialist.enabled,
    })
  }

  const askDelete = () => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current)
    setConfirming(true)
    confirmTimer.current = setTimeout(() => setConfirming(false), DELETE_CONFIRM_MS)
  }

  const handleDelete = () => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current)
    setConfirming(false)
    onSend({
      type: 'delete_specialist',
      id: specialist.id,
    })
  }

  const handleUndo = (versionId: string) => {
    onSend({
      type: 'undo_specialist_change',
      versionId,
    })
  }

  const agentDisplay =
    specialist.agent === 'claude'
      ? 'Claude Code'
      : specialist.agent === 'agy'
      ? 'Antigravity'
      : specialist.agent

  return (
    <div className="row tm-spec sp-card" data-tone={!specialist.enabled ? 'dim' : ''}>
      <span className="tm-av" data-sp style={{ '--sp': specialistHex(specialist.color) } as React.CSSProperties}>
        {specialist.initials}
      </span>
      <div className="row-main">
        <span className="row-title">
          <span className="tm-spec-name">{specialist.name}</span>
          <span className="pill">{agentDisplay}</span>
          <span className="pill tm-spec-model" title={specialist.model}>{modelName}</span>
          <span className="pill">{levelLabel(specialist.permission)}</span>
          {specialist.autoMode && <span className="pill" title="Safe commands run without asking">Auto</span>}
          {!specialist.enabled && <span className="pill">Disabled</span>}
        </span>
      </div>

      <div className="row-actions" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Switch
          id={`sp-enabled-${specialist.id}`}
          title="Enabled"
          checked={specialist.enabled}
          onChange={handleToggle}
          disabled={!linkUp}
        />
        <button type="button" className="btn" disabled={!linkUp} onClick={onEdit}>
          <Icon name="edit" /> Edit
        </button>
        <button
          type="button"
          className={`btn danger${confirming ? ' rt-confirm' : ''}`}
          disabled={!linkUp}
          onClick={confirming ? handleDelete : askDelete}
        >
          <Icon name="trash" /> {confirming ? 'Confirm delete' : 'Delete'}
        </button>
      </div>

      {/* Below the head and its buttons, spanning the card: the buttons no longer narrow it. */}
      <div className="tm-spec-body">
        <span className="tm-good">Good at: {specialist.goodAt}</span>
        {specialist.changedOnDisk && (
          <button type="button" className="btn" disabled={!linkUp} onClick={() => {
            const offer = useSpecialistsStore.getState().imports.find((item) => item.path === specialist.source?.path)
            if (offer) onReviewImport(offer, specialist)
          }}>Changed on disk — review update</button>
        )}

        <dl className="tm-facts tm-facts-3">
          <div>
            <dt>Agent</dt>
            <dd>{agentDisplay}</dd>
          </div>
          <div>
            <dt>Model · effort</dt>
            <dd>
              {modelName} · {specialist.agent === 'agy' ? 'in model id' : specialist.effort}
            </dd>
          </div>
          <div>
            <dt>Permission</dt>
            <dd>{levelLabel(specialist.permission)}</dd>
          </div>
          <div>
            <dt>Auto mode</dt>
            <dd>{specialist.autoMode ? 'On · safe commands run without asking' : 'Off'}</dd>
          </div>
          <div>
            <dt>Folders</dt>
            <dd>{specialist.folders.length ? specialist.folders.join(', ') : "None — only Yuri's workspace"}</dd>
          </div>
          <div>
            <dt>Connectors</dt>
            <dd>{specialist.connectors.join(', ') || 'None'}</dd>
          </div>
          <div>
            <dt>Skills & MCP</dt>
            <dd>{specialist.skills.join(', ') || 'None'}</dd>
          </div>
          <div>
            <dt>Time limit</dt>
            <dd>{specialist.timeLimitMin} min · stops after 10 min idle</dd>
          </div>
        </dl>

        <details className="tm-instr tm-grants" open={grants.length > 0}>
          <summary>Always allowed{grants.length ? ` · ${grants.length}` : ''}</summary>
          {grants.length === 0 ? (
            <p className="tm-dim tm-grants-empty">
              Nothing yet. When you choose Always on one of its permission cards, it is listed here and you can remove it.
            </p>
          ) : (
            <ul className="tm-grants-list" aria-label={`Always allowed for ${specialist.name}`}>
              {grants.map((grant) => (
                <li key={grant.id}>
                  <span className="tm-grants-what">
                    <span className="tm-dim">{grantLabel(grant)}</span>
                    <code>{grant.pattern}</code>
                  </span>
                  <button
                    type="button"
                    className="btn"
                    disabled={!linkUp}
                    onClick={() => removeGrant(grant.id)}
                    aria-label={`Remove: ${grant.pattern}. It will ask again next time.`}
                    title="Remove. It will ask again next time."
                  >
                    <Icon name="trash" /> Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
        </details>

        {specialist.instructions && (
          <details className="tm-instr">
            <summary>Instructions</summary>
            <div className="tm-instr-body"><Markdown source={specialist.instructions} /></div>
          </details>
        )}

        {yuriChangeReason && (
          <div className="tm-yuri-change">
            <span>Changed by Yuri · {yuriChangeReason.reason}</span>
            <button
              type="button"
              className="btn-undo"
              disabled={!linkUp}
              onClick={() => handleUndo(yuriChangeReason.versionId)}
            >
              Undo
            </button>
          </div>
        )}
      </div>

    </div>
  )
}

export default function SpecialistsTab({
  onNewSpecialist,
  onEditSpecialist,
  onSend,
  linkUp,
  onReviewImport,
}: SpecialistsTabProps) {
  const specialists = useSpecialistsStore((s) => s.specialists)
  const changedByYuri = useSpecialistsStore((s) => s.changedByYuri)
  const allImports = useSpecialistsStore((s) => s.imports)
  // A file that is already a specialist's source is not "an agent you can add": offering it again invited a
  // duplicate. It stays in the store for that specialist's "Changed on disk — review update".
  const imports = allImports.filter((offer) => !specialists.some((s) => s.source?.path === offer.path))
  // The cards show each model by its display name, which comes from the agents' model lists; without this the tab
  // showed raw id fragments until the form was opened once (found by the e2e screens, apps/e2e).
  const modelsLoading = useSettingsStore((s) => s.thinkerModels === null)
  useEffect(() => {
    if (linkUp && modelsLoading) onSend({ type: 'get_thinker_models' })
  }, [linkUp, modelsLoading, onSend])

  useEffect(() => {
    if (!linkUp) return
    onSend({ type: 'get_specialist_imports', requestId: `imports-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}` })
  }, [linkUp, onSend])

  // Find latest change per specialist within 7 days
  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000
  const recentChanges = changedByYuri.filter((c) => c.at >= sevenDaysAgo)

  return (
    <div className="viewsec">
      <div className="frow tm-newrow" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <p style={{ margin: 0, fontSize: 13, color: 'var(--mut)' }}>
          Roles on top of an agent. Yuri picks one by its &ldquo;Good at&rdquo; line, or you name it.
        </p>
        <button
          type="button"
          className="btn primary"
          disabled={!linkUp}
          onClick={onNewSpecialist}
        >
          <Icon name="plus" /> New specialist
        </button>
      </div>

      <div className="rows" style={{ marginTop: 12 }}>
        {specialists.length === 0 ? (
          <div className="empty">
            <b>No specialists yet</b>
            <p>Create a specialist or use a starter template to get started.</p>
          </div>
        ) : (
          specialists.map((s) => {
            const lastChange = recentChanges
              .filter((c) => c.specialistId === s.id)
              .sort((a, b) => b.at - a.at)[0]

            return (
              <SpecialistCard
                key={s.id}
                specialist={s}
                yuriChangeReason={
                  lastChange ? { versionId: lastChange.versionId, reason: lastChange.reason } : undefined
                }
                onEdit={() => onEditSpecialist(s)}
                onSend={onSend}
                linkUp={linkUp}
                onReviewImport={onReviewImport}
              />
            )
          })
        )}
      </div>

      {imports.length > 0 && <section className="viewsec tm-imports">
        <h3>Found {imports.length} agents you can add</h3>
        <div className="rule" />
        <div className="rows">
          {imports.map((offer) => (
            <article className="row tm-import-offer" key={offer.path}>
              <div className="row-main">
                <span className="row-title">{offer.name}<span className="pill">{offer.kind === 'claude-agent' ? 'Claude Code' : 'opencode'}</span></span>
                <span className="row-sub">{offer.description || 'No description'}</span>
                {instructionsTooLong(offer.body) && (
                  <span className="tm-import-long">
                    Its instructions are {offer.body.length.toLocaleString()} characters; only {INSTRUCTIONS_MAX.toLocaleString()} fit — you can trim them before adding.
                  </span>
                )}
                {offer.duplicateOf.length > 0 && <span className="tm-import-duplicate">Same name as {offer.duplicateOf.join(', ')}</span>}
              </div>
              <div className="row-actions">
                <button type="button" className="btn primary" disabled={!linkUp} onClick={() => onReviewImport(offer)}>Review &amp; add</button>
                <button type="button" className="btn" disabled={!linkUp} onClick={() => {
                  onSend({ type: 'dismiss_specialist_import', requestId: `dismiss-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, path: offer.path })
                  useSpecialistsStore.getState().dismissImport(offer.path)
                }}>Not now</button>
              </div>
            </article>
          ))}
        </div>
      </section>}

      <div className="viewsec" style={{ marginTop: 24 }}>
        <h3>Also working for Yuri</h3>
        <div className="rule" />
        <div className="rows">
          <div className="row tight">
            <span className="tm-av sm">Y</span>
            <div className="row-main">
              <span className="row-title">Her brain</span>
              <span className="row-sub">opencode · thinks, roll-ups, studies — set in Settings → Her brain</span>
            </div>
          </div>
          <div className="row tight">
            <span className="tm-av sm">CC</span>
            <div className="row-main">
              <span className="row-title">Plain jobs</span>
              <span className="row-sub">A Claude Code or agy job she starts without a specialist (&ldquo;run an agent to…&rdquo;)</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
