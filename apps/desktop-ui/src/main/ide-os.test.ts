import { describe, expect, it, vi } from 'vitest'
import { KeepAwake, NotifyLimiter, badgeCount, notificationText, zoomFactor } from './ide-os'

function power() {
  let next = 1
  const live = new Set<number>()
  return { live, api: { start: vi.fn(() => { live.add(next); return next++ }), stop: vi.fn((id: number) => { live.delete(id) }), isStarted: (id: number) => live.has(id) } }
}

describe('ide-os', () => {
  it('keep-awake holds while working and releases after grace', () => {
    vi.useFakeTimers()
    try {
      const p = power()
      const k = new KeepAwake(p.api, 60_000)
      k.set(true); k.set(true)
      expect(p.api.start).toHaveBeenCalledTimes(1)
      k.set(false)
      vi.advanceTimersByTime(30_000)
      expect(k.held).toBe(true)
      k.set(true)                     // work resumed inside the grace: keep the same blocker
      vi.advanceTimersByTime(60_000)
      expect(k.held).toBe(true)
      k.set(false)
      vi.advanceTimersByTime(60_000)
      expect(k.held).toBe(false)
      expect(p.live.size).toBe(0)
      expect(p.api.start).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })

  it('clamps badge and zoom, and checks notification text', () => {
    expect([badgeCount(-1), badgeCount(3.7), badgeCount(5000), badgeCount('x')]).toEqual([0, 3, 999, 0])
    expect([zoomFactor(0.1), zoomFactor(1.2), zoomFactor(9), zoomFactor(null)]).toEqual([0.5, 1.2, 2, 1])
    expect(notificationText({ title: ' api ', body: 'Needs you' })).toEqual({ title: 'api', body: 'Needs you' })
    expect(notificationText({ body: 'x' })).toBeNull()
  })

  it('limits notifications per minute', () => {
    const l = new NotifyLimiter(2, 60_000)
    expect([l.allow(0), l.allow(1), l.allow(2), l.allow(60_001)]).toEqual([true, true, false, true])
  })
})
