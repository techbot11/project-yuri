/**
 * Yuri IDE's OS-level pieces in Electron main: keep the Mac awake while IDE agents work (powerSaveBlocker only —
 * no root helper), the Dock badge count, the window's zoom, and desktop notifications. The renderer decides
 * WHEN (it knows every session's status); main only applies. Electron APIs are injected so this is testable.
 */

export interface PowerApi { start(type: 'prevent-app-suspension'): number; stop(id: number): void; isStarted(id: number): boolean }

/** Holds a power blocker while sessions work; lets go 60 s after the last one stops (a short gap between turns keeps it). */
export class KeepAwake {
  private id: number | null = null
  private release: ReturnType<typeof setTimeout> | null = null
  constructor(private readonly power: PowerApi, private readonly graceMs = 60_000) {}

  set(on: boolean): void {
    if (on) {
      if (this.release) { clearTimeout(this.release); this.release = null }
      if (this.id === null || !this.power.isStarted(this.id)) this.id = this.power.start('prevent-app-suspension')
      return
    }
    if (this.id === null || this.release) return
    this.release = setTimeout(() => this.stop(), this.graceMs)
  }

  stop(): void {
    if (this.release) { clearTimeout(this.release); this.release = null }
    if (this.id !== null) { try { this.power.stop(this.id) } catch { /* already stopped */ } this.id = null }
  }

  get held(): boolean { return this.id !== null }
}

/** A badge count the Dock can show: a whole number from 0 to 999. */
export const badgeCount = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? Math.min(999, Math.max(0, Math.floor(n))) : 0)

/** A zoom factor the window can take: 0.5 to 2. */
export const zoomFactor = (z: unknown): number => (typeof z === 'number' && Number.isFinite(z) ? Math.min(2, Math.max(0.5, z)) : 1)

/** At most `max` notifications per `windowMs`, so a busy (or misbehaving) page cannot flood the screen. */
export class NotifyLimiter {
  private times: number[] = []
  constructor(private readonly max = 10, private readonly windowMs = 60_000) {}
  allow(now = Date.now()): boolean {
    this.times = this.times.filter((t) => now - t < this.windowMs)
    if (this.times.length >= this.max) return false
    this.times.push(now)
    return true
  }
}

/** Notification text from the renderer, trimmed to what a banner shows. */
export function notificationText(v: unknown): { title: string; body: string } | null {
  if (!v || typeof v !== 'object') return null
  const { title, body } = v as { title?: unknown; body?: unknown }
  if (typeof title !== 'string' || !title.trim()) return null
  return { title: title.trim().slice(0, 120), body: typeof body === 'string' ? body.trim().slice(0, 300) : '' }
}
