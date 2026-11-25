// Yuri IDE: usage per agent. Claude Code: tokens from its transcripts (by model, last 30 days) and plan limits
// when its SDK reports them. opencode: the tokens and cost its own messages report, for the IDE's sessions.
// No price is ever made up.

import { useEffect, useState } from 'react'
import '../../../styles/ide-extras.css'
import { ideRequest } from '../../../lib/ide-messages'
import { formatTokens, formatUsd, gaugeTone, type IdeUsage, type UsageLimitWindow } from '../../../lib/ide-extras'

export default function UsageDialog({ onClose }: { onClose(): void }) {
  const [u, setU] = useState<IdeUsage | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { void ideRequest<IdeUsage>('ide_usage').then(setU).catch((e) => setError((e as Error).message)) }, [])
  const c = u?.claude
  const maxDay = Math.max(1, ...(c?.daily ?? []).map((d) => d.totalTokens))
  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <div className="ide-dialog ide-x-dialog" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="Usage">
        <h3>Usage</h3>
        {error && <div className="ide-error" role="alert">{error}</div>}
        {!u && !error && <div className="ide-empty">Counting… (this reads every Claude Code transcript)</div>}
        {c && (
          <div className="ide-x-body">
            <section className="ide-usage-card">
              <div className="ide-x-head"><strong>Claude Code</strong><span className="ide-x-meta">{c.totals.sessions} sessions · {formatTokens(c.totals.totalTokens)} tokens</span></div>
              {c.limits ? <Gauges limits={c.limits} /> : <p className="ide-hint">Plan limits aren't available (Claude Code did not report them).</p>}
              <table className="ide-usage-table">
                <thead><tr><th>Model</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th><th>Total</th></tr></thead>
                <tbody>{c.byModel.map((m) => (
                  <tr key={m.model}><td>{m.model}</td><td>{formatTokens(m.inputTokens)}</td><td>{formatTokens(m.outputTokens)}</td><td>{formatTokens(m.cacheReadTokens)}</td><td>{formatTokens(m.cacheCreationTokens)}</td><td>{formatTokens(m.totalTokens)}</td></tr>
                ))}</tbody>
              </table>
              {c.daily.length > 0 && (
                <div className="ide-usage-days" aria-label="Tokens per day, last 30 days">
                  {c.daily.map((d) => <span key={d.date} title={`${d.date}: ${formatTokens(d.totalTokens)}`} style={{ height: `${Math.max(4, (d.totalTokens / maxDay) * 100)}%` }} />)}
                </div>
              )}
              <p className="ide-hint">Claude Code's transcripts carry tokens, not prices, so no cost is shown.</p>
            </section>
            <section className="ide-usage-card">
              <div className="ide-x-head"><strong>opencode</strong>{u.opencode?.totalCostUsd != null && <span className="ide-x-meta">{formatUsd(u.opencode.totalCostUsd)} as opencode reports it</span>}</div>
              {u.opencodeLimits ? (
                <>
                  <Gauges limits={u.opencodeLimits} />
                  {u.opencodeLimits.usageURL && <p className="ide-hint">Details: <span className="ide-x-meta" style={{ userSelect: 'text' }}>{u.opencodeLimits.usageURL}</span></p>}
                </>
              ) : <p className="ide-hint">No plan limits from opencode (its service isn't running, or you aren't on OpenCode Go or a Console workspace).</p>}
              {!u.opencode ? <p className="ide-hint">No opencode sessions in Yuri IDE, or your opencode service isn't running.</p> : (
                <table className="ide-usage-table">
                  <thead><tr><th>Session</th><th>Tokens</th><th>Cost</th></tr></thead>
                  <tbody>{u.opencode.sessions.map((s) => <tr key={s.sessionId}><td>{s.name}</td><td>{formatTokens(s.tokens)}</td><td>{s.costUsd == null ? '—' : formatUsd(s.costUsd)}</td></tr>)}</tbody>
                </table>
              )}
            </section>
          </div>
        )}
        <div className="ide-dialog-actions"><button type="button" className="btn" onClick={onClose}>Close</button></div>
      </div>
    </div>
  )
}

function Gauges({ limits }: { limits: { windows: UsageLimitWindow[]; note?: string } }) {
  return (
    <div className="ide-usage-gauges">
      {limits.note && <span className="ide-x-meta">{limits.note}</span>}
      {limits.windows.map((w) => (
        <div key={w.label} className="ide-usage-gauge" data-tone={gaugeTone(w.usedPercent)}>
          <span>{w.label}</span>
          <span className="ide-usage-bar"><span style={{ width: `${w.usedPercent}%` }} /></span>
          <span className="ide-x-meta">{w.usedPercent}% used{w.resetsAt ? ` · resets ${w.resetsAt}` : ''}{w.detail ? ` · ${w.detail}` : ''}</span>
        </div>
      ))}
    </div>
  )
}
