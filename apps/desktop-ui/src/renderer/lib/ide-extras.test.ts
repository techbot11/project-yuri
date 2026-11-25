import { describe, expect, it } from 'vitest'
import { formatTokens, gaugeTone, groupByDay, relativeTime } from './ide-extras'

describe('ide-extras', () => {
  const now = new Date(2026, 10, 25, 15, 0, 0).getTime()

  it('relative time', () => {
    expect(relativeTime(now - 10_000, now)).toBe('just now')
    expect(relativeTime(now - 5 * 60_000, now)).toBe('5m ago')
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe('3h ago')
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe('2d ago')
    expect(relativeTime(now - 40 * 86_400_000, now)).toMatch(/Oct/)
  })

  it('formats token counts', () => {
    expect([formatTokens(950), formatTokens(1500), formatTokens(12_400), formatTokens(3_200_000), formatTokens(45_000_000)]).toEqual(['950', '1.5K', '12K', '3.2M', '45M'])
  })

  it('groups history by day', () => {
    const rows = [{ lastAt: now - 1000 }, { lastAt: now - 20 * 3_600_000 }, { lastAt: now - 3 * 86_400_000 }, { lastAt: now - 60 * 86_400_000 }]
    expect(groupByDay(rows, now).map((g) => [g.label, g.items.length])).toEqual([['Today', 1], ['Yesterday', 1], ['This week', 1], ['September 2026', 1]])
  })

  it('gauge tone by percent', () => {
    expect([gaugeTone(10), gaugeTone(75), gaugeTone(95)]).toEqual(['ok', 'warn', 'danger'])
  })
})
