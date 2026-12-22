import { useState, useEffect } from 'react'
import { useSpecialistsStore, type PolicyRuleUI } from '../../../stores/specialists'
import { Switch, Icon } from '../../ui'
import { Overlay } from '../connector-ui'
import {
  kindLabel,
  scopeLabel,
  KIND_INPUT_LABELS,
  KIND_PLACEHOLDERS,
  type RuleKind,
  ownRules,
} from '../../../lib/team/rules'

export interface RulesTabProps {
  onSend: (msg: Record<string, unknown>) => void
  linkUp: boolean
}

function requestId(): string {
  return `rule_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

interface RuleFormData {
  kind: RuleKind
  pattern: string
  decision: 'allow' | 'deny'
  specialistId: string
}

export default function RulesTab({ onSend }: RulesTabProps) {
  // What was always allowed from a permission card is listed under its specialist, not here.
  const policy = ownRules(useSpecialistsStore((s) => s.policy))
  const builtins = useSpecialistsStore((s) => s.builtins)
  const specialists = useSpecialistsStore((s) => s.specialists)
  const opResults = useSpecialistsStore((s) => s.opResults)

  const [formMode, setFormMode] = useState<'closed' | 'add' | 'edit'>('closed')
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null)
  const [lastReqId, setLastReqId] = useState<string | null>(null)

  const [formData, setFormData] = useState<RuleFormData>({
    kind: 'shell',
    pattern: '',
    decision: 'allow',
    specialistId: '',
  })

  const currentOpResult = lastReqId ? opResults[lastReqId] : undefined
  const formError =
    currentOpResult && !currentOpResult.ok
      ? (currentOpResult.errors?.rule as string | undefined) ?? 'Failed to save rule'
      : null

  const handleOpenAdd = () => {
    setEditingRuleId(null)
    setLastReqId(null)
    setFormData({
      kind: 'shell',
      pattern: '',
      decision: 'allow',
      specialistId: '',
    })
    setFormMode('add')
  }

  const handleOpenEdit = (rule: PolicyRuleUI) => {
    setEditingRuleId(rule.id)
    setLastReqId(null)
    setFormData({
      kind: rule.kind as RuleKind,
      pattern: rule.pattern,
      decision: rule.decision,
      specialistId: rule.specialistId ?? '',
    })
    setFormMode('edit')
  }

  const handleCloseForm = () => {
    setFormMode('closed')
    setEditingRuleId(null)
    setLastReqId(null)
  }

  const handleSave = (e?: React.FormEvent) => {
    if (e) {
      e.preventDefault()
    }
    const reqId = requestId()
    setLastReqId(reqId)

    if (formMode === 'add') {
      onSend({
        type: 'add_specialist_rule',
        requestId: reqId,
        rule: {
          kind: formData.kind,
          pattern: formData.pattern,
          decision: formData.decision,
          specialistId: formData.specialistId ? formData.specialistId : null,
        },
      })
    } else if (formMode === 'edit' && editingRuleId) {
      onSend({
        type: 'update_specialist_rule',
        requestId: reqId,
        id: editingRuleId,
        patch: {
          pattern: formData.pattern,
          decision: formData.decision,
          specialistId: formData.specialistId ? formData.specialistId : null,
        },
      })
    }
  }

  // Check if save succeeded and close form
  useEffect(() => {
    if (lastReqId && opResults[lastReqId]?.ok && formMode !== 'closed') {
      handleCloseForm()
    }
  }, [lastReqId, opResults, formMode])

  const handleDelete = (id: string) => {
    const reqId = requestId()
    onSend({
      type: 'delete_specialist_rule',
      requestId: reqId,
      id,
    })
  }

  const handleToggleDefault = (key: string, next: boolean) => {
    const reqId = requestId()
    onSend({
      type: 'set_default_rule',
      requestId: reqId,
      key,
      enabled: next,
    })
  }

  const modalTitle = formMode === 'edit' ? 'Edit rule' : 'Add rule'

  return (
    <div className="viewsec tm-rules">
      {/* 1. Your rules */}
      <section className="tm-rules-section">
        <div className="tm-rules-header-row">
          <div>
            <h3 className="tm-rules-heading">Your rules</h3>
          </div>
          <button type="button" className="btn primary" onClick={handleOpenAdd}>
            <Icon name="plus" size={13} />
            <span>Add rule</span>
          </button>
        </div>

        <div className="rows tm-rules-rows" style={{ marginTop: 12 }}>
          {policy.length === 0 ? (
            <div className="empty">
              <b>No custom rules yet</b>
              <p>Add rules or verdict decisions to guide your specialists.</p>
            </div>
          ) : (
            policy.map((rule) => {
              const isGuidance = rule.kind === 'guidance'
              return (
                <article className="row tm-rule-row" key={rule.id}>
                  <div className="tm-rule-main">
                    <div className="tm-rule-header">
                      {isGuidance ? (
                        <span>Guidance for Yuri's judgment</span>
                      ) : (
                        <>
                          <strong>{rule.decision === 'allow' ? 'Allow' : 'Never'}</strong>
                          <span className="tm-dim">·</span>
                          <span>{kindLabel(rule.kind)}</span>
                        </>
                      )}
                      <code>{rule.pattern}</code>
                    </div>
                    <div className="tm-rule-subinfo">
                      <span className="tm-dim">{scopeLabel(rule.specialistId, specialists)}</span>
                      <span className="tm-dim">·</span>
                      <span className="tm-dim">
                        {rule.source === 'user_verdict' ? 'from a verdict' : 'added by you'}
                      </span>
                    </div>
                  </div>
                  <div className="tm-rule-actions">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => handleOpenEdit(rule)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="btn danger"
                      onClick={() => handleDelete(rule.id)}
                    >
                      Delete
                    </button>
                  </div>
                </article>
              )
            })
          )}
        </div>
      </section>

      {/* 2. Always asks you (built in, locked) */}
      <section className="tm-rules-section" style={{ marginTop: 24 }}>
        <h3 className="tm-rules-heading">Always asks you</h3>
        <p className="tm-dim tm-rules-sub">These always come to you. No rule can change them.</p>
        <div className="rows tm-rules-rows">
          {builtins.hardLines.length === 0 ? (
            <p className="tm-dim">No hard lines loaded.</p>
          ) : (
            builtins.hardLines.map((line, idx) => (
              <article className="row tm-rule-row tm-rule-locked" key={idx}>
                <div className="tm-rule-main">
                  <span className="tm-rule-desc">{line}</span>
                </div>
                <div className="tm-rule-status">
                  <span className="tm-rule-lock-badge" title="Built in; no rule or switch can change it">Locked</span>
                </div>
              </article>
            ))
          )}
        </div>
      </section>

      {/* 3. Allowed or refused by default (built in) */}
      <section className="tm-rules-section" style={{ marginTop: 24 }}>
        <h3 className="tm-rules-heading">Allowed or refused by default</h3>
        <p className="tm-dim tm-rules-sub">Your own rules below take priority over these.</p>
        <div className="rows tm-rules-rows">
          {builtins.defaults.length === 0 ? (
            <p className="tm-dim">No default rules loaded.</p>
          ) : (
            builtins.defaults.map((def) => (
              <article className="row tm-rule-row" key={def.key}>
                <div className="tm-rule-main">
                  <div className="tm-rule-header">
                    <strong>{def.decision === 'allow' ? 'Allow' : 'Never'}</strong>
                    <span className="tm-dim">·</span>
                    <span>{kindLabel(def.kind)}</span>
                    <code>{def.pattern}</code>
                    {def.editorsOnly && (
                      <span className="pill tm-rule-pill">Specialists that may edit</span>
                    )}
                  </div>
                </div>
                <div className="tm-rule-switch">
                  <Switch
                    id={`def-rule-${def.key}`}
                    title=""
                    checked={def.enabled}
                    onChange={(next) => handleToggleDefault(def.key, next)}
                  />
                </div>
              </article>
            ))
          )}
        </div>
      </section>

      {formMode !== 'closed' && (
        <Overlay
          title={modalTitle}
          head={<h2>{modalTitle}</h2>}
          onClose={handleCloseForm}
        >
          <form onSubmit={handleSave} autoComplete="off">
            <div className="field">
              <label className="flabel" htmlFor="rule-kind">Kind</label>
              {formMode === 'edit' ? (
                <input
                  id="rule-kind"
                  type="text"
                  disabled
                  value={KIND_INPUT_LABELS[formData.kind]}
                />
              ) : (
                <select
                  id="rule-kind"
                  value={formData.kind}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      kind: e.target.value as RuleKind,
                      // For guidance, default to allow if not already set
                      decision: e.target.value === 'guidance' ? 'allow' : prev.decision,
                    }))
                  }
                >
                  <option value="shell">Command</option>
                  <option value="edit">Edit folder</option>
                  <option value="read">Read folder</option>
                  <option value="connector">Connector or MCP tool</option>
                  <option value="other">Other tool</option>
                  <option value="guidance">Guidance</option>
                </select>
              )}
            </div>

            <div className="field">
              <label className="flabel" htmlFor="rule-pattern">
                {formData.kind === 'guidance' ? 'Guidance text' : 'Pattern'}
              </label>
              <input
                id="rule-pattern"
                type="text"
                placeholder={KIND_PLACEHOLDERS[formData.kind]}
                value={formData.pattern}
                onChange={(e) => setFormData((prev) => ({ ...prev, pattern: e.target.value }))}
              />
            </div>

            {formData.kind !== 'guidance' && (
              <div className="field">
                <label className="flabel">Decision</label>
                <div className="seg" role="group" aria-label="Rule decision">
                  <button
                    type="button"
                    aria-pressed={formData.decision === 'allow'}
                    onClick={() => setFormData((prev) => ({ ...prev, decision: 'allow' }))}
                  >
                    Allow
                  </button>
                  <button
                    type="button"
                    aria-pressed={formData.decision === 'deny'}
                    onClick={() => setFormData((prev) => ({ ...prev, decision: 'deny' }))}
                  >
                    Never
                  </button>
                </div>
              </div>
            )}

            <div className="field">
              <label className="flabel" htmlFor="rule-scope">Applies to</label>
              <select
                id="rule-scope"
                value={formData.specialistId}
                onChange={(e) => setFormData((prev) => ({ ...prev, specialistId: e.target.value }))}
              >
                <option value="">All specialists</option>
                {specialists.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>

            {formError && <div className="ferror">{formError}</div>}

            <div className="frow" style={{ marginTop: 14 }}>
              <button type="submit" className="btn primary">
                Save
              </button>
              <button type="button" className="btn" onClick={handleCloseForm}>
                Cancel
              </button>
            </div>
          </form>
        </Overlay>
      )}
    </div>
  )
}
