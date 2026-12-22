import type { AgentInfo } from '../brain-choice'
import type { SpecialistPermissionUI } from '../../stores/specialists'

/** Mirrors `SPECIALIST_COLORS` in packages/shared-types/src/specialist.ts (the renderer does not depend on that
 *  package, as with SpendSource): change both. Bright particle-renderer hues, distinct from Yuri's own (lib/orb.ts). */
export const SPECIALIST_COLORS = [
  { id: 'teal', hex: '#4fd1c5' }, { id: 'violet', hex: '#b38cf5' }, { id: 'sky', hex: '#5fb4ff' },
  { id: 'lime', hex: '#a5d86b' }, { id: 'rose', hex: '#f47fb0' }, { id: 'gold', hex: '#f3cf63' },
  { id: 'mint', hex: '#7be3a8' }, { id: 'lilac', hex: '#d79cf0' },
] as const
export type SpecialistColor = (typeof SPECIALIST_COLORS)[number]['id']

/** Mirrors `SPECIALIST_TIME_LIMITS` / `DEFAULT_TIME_LIMIT` in packages/shared-types/src/specialist.ts: change both. */
export const SPECIALIST_TIME_LIMITS = [15, 30, 60] as const
export type SpecialistTimeLimit = (typeof SPECIALIST_TIME_LIMITS)[number]
export const DEFAULT_TIME_LIMIT: SpecialistTimeLimit = 60

/** Mirrors `SPECIALIST_LIMITS.instructions` in packages/shared-types/src/specialist.ts: change both. */
export const INSTRUCTIONS_MAX = 8000

export function instructionsTooLong(instructions: string): boolean {
  return instructions.length > INSTRUCTIONS_MAX
}

/** The colour the daemon would assign next: least used, ties in palette order (shared-types `pickColor`). */
export function pickColor(used: readonly string[]): SpecialistColor {
  const counts = new Map<string, number>(SPECIALIST_COLORS.map(({ id }) => [id, 0]))
  for (const id of used) counts.set(id, (counts.get(id) ?? 0) + 1)
  return SPECIALIST_COLORS.reduce((best, c) => (counts.get(c.id)! < counts.get(best.id)! ? c : best)).id
}

export function specialistHex(color: string): string {
  return SPECIALIST_COLORS.find((entry) => entry.id === color)?.hex ?? SPECIALIST_COLORS[0].hex
}

/** Maps permission level to spec display phrase. */
export function levelLabel(perm: SpecialistPermissionUI): string {
  switch (perm) {
    case 'readonly':
      return 'Read-only'
    case 'ask':
      return 'Asks first'
    case 'edits':
      return 'Edits its folders'
  }
}

/** What the Auto mode switch does at this level (a read-only specialist never rests on Yuri's judgment for a command). */
export function autoModeHint(perm: SpecialistPermissionUI): string {
  return perm === 'readonly'
    ? 'Safe read-only commands inside its folders run without asking. Any other command still asks you.'
    : 'Safe read-only commands inside its folders run without asking and Yuri decides the rest. Deleting, installing, the network, secrets and commands that reach outside its folders still ask you.'
}

/** Resolves a specialist model to its friendly label, or its short id when unavailable. */
export function modelDisplayName(agents: AgentInfo[] | undefined, agent: string, model: string): string {
  return agents?.find((item) => item.agent === agent)?.models.find((item) => item.model === model)?.label
    ?? model.split('/').pop()
    ?? model
}

/**
 * Shows $ for a reported cost, or formatted tokens for agy when cost is null.
 * Never invents cost when unreported.
 */
export function costText(row: {
  costUsd: number | null
  tokensIn?: number
  tokensOut?: number
  brain?: string
}): string {
  if (row.costUsd !== null && row.costUsd !== undefined) {
    return `$${row.costUsd.toFixed(2)}`
  }
  const isAgy = row.brain === 'agy' || row.brain === 'antigravity'
  if (isAgy) {
    const total = (row.tokensIn ?? 0) + (row.tokensOut ?? 0)
    if (total >= 1000) {
      const k = total / 1000
      // If integer k, show e.g. "1k tok", else 1 decimal e.g. "16.5k tok"
      const kStr = Number.isInteger(k) ? String(k) : parseFloat(k.toFixed(1)).toString()
      return `${kStr}k tok`
    }
    return `${total} tok`
  }
  return 'not reported'
}

export interface LevelSupportOption {
  ok: boolean
  reason?: string
}

export interface LevelSupport {
  readonly: LevelSupportOption
  ask: LevelSupportOption
  edits: LevelSupportOption
}

/**
 * Checks which permission levels the chosen agent supports based on its capabilities (spec §6.3, §7.1).
 * - readonly: opencode and claude enforce it; agy does not.
 * - ask: supported by all (agy offers shell-only approvals).
 * - edits: opencode and claude have auditedEdits / grants; agy cannot audit edits.
 */
export function levelSupport(agent?: AgentInfo | null): LevelSupport {
  if (!agent) {
    return {
      readonly: { ok: true },
      ask: { ok: true },
      edits: { ok: true },
    }
  }

  // The daemon's own rules (specialists/validate.ts levelSupport), so the form never offers a level the save
  // then refuses: agy without its approval hook ("approvals: none") once showed "Asks first" and failed to save.
  const caps = agent.capabilities
  const isAgy = agent.agent === 'agy'
  const asks = caps.approvals !== 'none'
  const enforced = caps.enforcedReadonly ?? !isAgy
  const audited = caps.auditedEdits ?? !isAgy
  const label = isAgy ? 'Antigravity' : 'This agent'
  return {
    readonly: enforced
      ? { ok: true }
      : { ok: false, reason: `${label} cannot enforce read-only (no tool-free / enforced read-only mode)` },
    ask: asks
      ? { ok: true, ...(caps.approvals === 'shell-only' ? { reason: `${label} asks for shell commands only` } : {}) }
      : { ok: false, reason: `${label} can't ask you to approve requests — install its approval hook in Settings` },
    edits: audited && asks
      ? { ok: true }
      : { ok: false, reason: `${label} has no audited edits capability` },
  }
}
