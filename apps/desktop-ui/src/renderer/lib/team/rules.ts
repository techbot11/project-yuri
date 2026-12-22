export type RuleKind = 'shell' | 'edit' | 'read' | 'connector' | 'other' | 'guidance'

export const KIND_LABELS: Record<RuleKind, string> = {
  shell: 'Command',
  edit: 'Edit folder',
  read: 'Read folder',
  connector: 'Connector tool',
  other: 'Other tool',
  guidance: 'Guidance',
}

export const KIND_INPUT_LABELS: Record<RuleKind, string> = {
  shell: 'Command',
  edit: 'Edit folder',
  read: 'Read folder',
  connector: 'Connector or MCP tool',
  other: 'Other tool',
  guidance: 'Guidance',
}

export const KIND_PLACEHOLDERS: Record<RuleKind, string> = {
  shell: 'pnpm test:e2e',
  edit: '/Users/you/project/docs',
  read: '/Users/you/project/docs',
  connector: 'mcp__github__get_issue or mcp__github__*',
  other: 'TodoWrite',
  guidance: 'Never touch the payments code',
}

export function kindLabel(kind: string): string {
  if (kind in KIND_LABELS) {
    return KIND_LABELS[kind as RuleKind]
  }
  return kind
}

export function scopeLabel(
  specialistId: string | null | undefined,
  specialists: Array<{ id: string; name: string }>,
): string {
  if (!specialistId) {
    return 'All specialists'
  }
  const match = specialists.find((s) => s.id === specialistId)
  return match ? match.name : 'a removed specialist'
}

/** A rule as the store holds it; `card_always` is what the user always allowed for one specialist from a card. */
interface StoredRule { id: string; kind: string; source: string; specialistId: string | null; createdAt: number }

/** One specialist's grants from its permission cards, newest first (Team → Specialists lists and deletes them). */
export function alwaysGrantsFor<T extends StoredRule>(policy: readonly T[], specialistId: string): T[] {
  return policy.filter((rule) => rule.source === 'card_always' && rule.specialistId === specialistId)
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** The rules the Rules tab shows and edits: a card grant is exact, not a pattern, so it is not one of them. */
export function ownRules<T extends StoredRule>(policy: readonly T[]): T[] {
  return policy.filter((rule) => rule.source !== 'card_always')
}

/** What a grant covers, in a few words. */
export function grantLabel(rule: Pick<StoredRule, 'kind'>): string {
  if (rule.kind === 'shell') return 'Runs this command'
  if (rule.kind === 'edit') return 'Edits this file'
  if (rule.kind === 'read') return 'Reads this file'
  return 'Uses this tool'
}
