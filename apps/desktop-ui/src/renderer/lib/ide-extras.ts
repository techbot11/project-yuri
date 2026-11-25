// Yuri IDE Phase 5 views: the shapes the daemon answers with (mirrors apps/daemon/src/ide/{history,plans,usage,
// extensions/claude}.ts) and small pure helpers for the History, Plans, Usage and Extensions views.

export interface IdeHistoryEntry {
  adapterId: 'claude' | 'opencode'; resumeId: string; title: string; firstAt: number; lastAt: number; events: number; cwd: string | null; open: boolean
}
export interface IdePlanEntry { name: string; title: string; mtime: number; size: number }
export interface TokenCounts { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; totalTokens: number }
export interface UsageLimitWindow { label: string; usedPercent: number; resetsAt: string | null; detail?: string | null }
export interface IdeUsage {
  claude: { totals: TokenCounts & { sessions: number }; byModel: (TokenCounts & { model: string })[]; daily: { date: string; totalTokens: number }[];
    firstAt: number | null; lastAt: number | null; limits: { windows: UsageLimitWindow[]; note?: string } | null }
  opencode: { sessions: { sessionId: string; name: string; tokens: number; costUsd: number | null }[]; totalCostUsd: number | null } | null
  /** opencode's own plan limits (OpenCode Go allowance, Console budgets), when its service reports them. */
  opencodeLimits?: { windows: UsageLimitWindow[]; note?: string; usageURL: string | null } | null
}
export interface ExtItem { id: string; name: string; description: string; version?: string; enabled: boolean; sourcePath?: string; canDelete: boolean; canToggle: boolean }
export interface ExtList { global: ExtItem[]; project: ExtItem[]; groups?: { key: string; label: string; version?: string; items: ExtItem[] }[] }
export interface MarketPlugin { name: string; description: string; version?: string; marketplace: string; ref: string; installed: boolean; installedVersion?: string }
export interface Marketplace { name: string; source?: string; origin?: string; location: string; plugins: MarketPlugin[] }
export type ActionResult = { ok: true } | { ok: false; error: string }

/** "just now", "5m ago", "3h ago", "2d ago", then a date. */
export function relativeTime(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)}d ago`
  return new Date(at).toLocaleDateString([], { month: 'short', day: 'numeric', year: new Date(at).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' })
}

/** 950 → "950", 12_400 → "12.4K", 3_200_000 → "3.2M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}K`
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0).replace(/\.0$/, '')}M`
}

export const formatUsd = (n: number): string => n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: n < 1 ? 4 : 2 })

/** History rows under Today / Yesterday / This week / a month heading, newest first. */
export function groupByDay<T extends { lastAt: number }>(rows: T[], now = Date.now()): { label: string; items: T[] }[] {
  const start = new Date(now); start.setHours(0, 0, 0, 0)
  const today = start.getTime()
  const label = (t: number) => t >= today ? 'Today' : t >= today - 86_400_000 ? 'Yesterday' : t >= today - 6 * 86_400_000 ? 'This week'
    : new Date(t).toLocaleDateString([], { month: 'long', year: 'numeric' })
  const out: { label: string; items: T[] }[] = []
  for (const r of [...rows].sort((a, b) => b.lastAt - a.lastAt)) {
    const l = label(r.lastAt)
    const last = out[out.length - 1]
    if (last && last.label === l) last.items.push(r); else out.push({ label: l, items: [r] })
  }
  return out
}

export const gaugeTone = (pct: number): 'ok' | 'warn' | 'danger' => (pct >= 90 ? 'danger' : pct >= 70 ? 'warn' : 'ok')
