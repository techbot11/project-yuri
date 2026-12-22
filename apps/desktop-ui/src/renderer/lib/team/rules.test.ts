import { describe, expect, it } from 'vitest'
import { alwaysGrantsFor, grantLabel, ownRules, kindLabel, scopeLabel, KIND_LABELS, KIND_PLACEHOLDERS, type RuleKind } from './rules'

describe('rules helper functions', () => {
  it('returns human-readable kind labels for all kinds', () => {
    expect(kindLabel('shell')).toBe('Command')
    expect(kindLabel('edit')).toBe('Edit folder')
    expect(kindLabel('read')).toBe('Read folder')
    expect(kindLabel('connector')).toBe('Connector tool')
    expect(kindLabel('other')).toBe('Other tool')
    expect(kindLabel('guidance')).toBe('Guidance')
    expect(kindLabel('unknown_kind')).toBe('unknown_kind')
  })

  it('has placeholders for all valid kinds', () => {
    const kinds: RuleKind[] = ['shell', 'edit', 'read', 'connector', 'other', 'guidance']
    for (const k of kinds) {
      expect(KIND_PLACEHOLDERS[k]).toBeDefined()
      expect(KIND_LABELS[k]).toBeDefined()
    }
  })

  it('formats scope labels correctly', () => {
    const specialists = [
      { id: 'spec-1', name: 'Code reviewer' },
      { id: 'spec-2', name: 'Researcher' },
    ]

    // Unscoped
    expect(scopeLabel(null, specialists)).toBe('All specialists')
    expect(scopeLabel(undefined, specialists)).toBe('All specialists')
    expect(scopeLabel('', specialists)).toBe('All specialists')

    // Scoped to existing specialist
    expect(scopeLabel('spec-1', specialists)).toBe('Code reviewer')
    expect(scopeLabel('spec-2', specialists)).toBe('Researcher')

    // Scoped to removed specialist
    expect(scopeLabel('spec-unknown', specialists)).toBe('a removed specialist')
  })
})

describe('what you always allowed from a permission card', () => {
  const rule = (over: Record<string, unknown>) => ({ id: 'r', kind: 'shell', pattern: 'ls', decision: 'allow', source: 'user_edit', createdAt: 1, specialistId: null, ...over }) as any
  const policy = [
    rule({ id: 'a', source: 'card_always', specialistId: 'sp1', pattern: 'git push origin main', createdAt: 10 }),
    rule({ id: 'b', source: 'card_always', specialistId: 'sp2', pattern: 'rm -rf build', createdAt: 20 }),
    rule({ id: 'c', source: 'user_verdict', specialistId: 'sp1', pattern: 'pnpm test', createdAt: 30 }),
    rule({ id: 'd', source: 'card_always', specialistId: 'sp1', kind: 'other', pattern: 'WebFetch', createdAt: 40 }),
  ]
  it('lists one specialist\'s grants, newest first', () => {
    expect(alwaysGrantsFor(policy, 'sp1').map((r) => r.id)).toEqual(['d', 'a'])
    expect(alwaysGrantsFor(policy, 'sp3')).toEqual([])
  })
  it('keeps them out of the Rules tab: they are exact grants, not editable rules', () => {
    expect(ownRules(policy).map((r) => r.id)).toEqual(['c'])
  })
  it('says what a grant covers in plain words', () => {
    expect(grantLabel(policy[0])).toBe('Runs this command')
    expect(grantLabel(policy[3])).toBe('Uses this tool')
    expect(grantLabel(rule({ kind: 'edit' }))).toBe('Edits this file')
    expect(grantLabel(rule({ kind: 'read' }))).toBe('Reads this file')
    expect(grantLabel(rule({ kind: 'connector' }))).toBe('Uses this tool')
  })
})

